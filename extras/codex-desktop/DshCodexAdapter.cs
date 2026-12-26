// Optional Windows stdio adapter. Only the Codex Desktop client initializes
// the native server and answers its tools. No listener on the network.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;

internal static class DshCodexAdapter {
    const int MaxRequest = 32 * 1024 * 1024;
    const int MaxEvent = 1024 * 1024;
    static readonly object State = new object(), Writer = new object();
    static readonly Dictionary<string, string> Active = new Dictionary<string, string>();
    static readonly string Prefix = "dsh-steer-" + Guid.NewGuid().ToString("N") + "-";
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly Process Self = Process.GetCurrentProcess();
    static Stream nativeInput;
    static string pendingId, expected, status;
    static long serial;

    [DataContract] sealed class Part {
        [DataMember] public string type;
        [DataMember(EmitDefaultValue=false)] public string text;
        [DataMember(EmitDefaultValue=false)] public string url;
    }
    [DataContract] sealed class Params {
        [DataMember] public string threadId;
        [DataMember] public string expectedTurnId;
        [DataMember] public Part[] input;
        [DataMember(EmitDefaultValue=false)] public Turn turn;
    }
    [DataContract] sealed class Turn {
        [DataMember] public string id;
        [DataMember] public string status;
    }
    [DataContract] sealed class Reply {
        [DataMember] public string turnId;
    }
    [DataContract] sealed class Failure {
        [DataMember] public int code { get; set; }
        [DataMember] public string message { get; set; }
        public bool Changed() {
            return code == -32600 && (message == "no active turn to steer" ||
                System.Text.RegularExpressions.Regex.IsMatch(message ?? "",
                    "^expected active turn id `[0-9a-f-]{36}` but found `[0-9a-f-]{36}`$"));
        }
    }
    [DataContract] sealed class Packet {
        [DataMember(EmitDefaultValue=false)] public Failure error { get; set; }
        [DataMember] public string method;
        [DataMember(EmitDefaultValue=false)] public string id;
        [DataMember(EmitDefaultValue=false)] public Params @params;
        [DataMember(EmitDefaultValue=false)] public Reply result;
    }
    static T Parse<T>(byte[] data, int n) where T : class {
        using (var stream = new MemoryStream(data, 0, n, false))
            return (T)new DataContractJsonSerializer(typeof(T)).ReadObject(stream);
    }
    static bool Valid(string id) {
        Guid value;
        return Guid.TryParseExact(id, "D", out value);
    }
    static bool Image(string value) {
        if (String.IsNullOrEmpty(value)) return false;
        foreach (string format in new [] {"png", "jpeg", "webp", "gif"}) {
            string start = "data:image/" + format + ";base64,";
            if (!value.StartsWith(start, StringComparison.Ordinal) || value.Length == start.Length) continue;
            string data = value.Substring(start.Length);
            return Convert.ToBase64String(Convert.FromBase64String(data)) == data;
        }
        return false;
    }
    // Only observe lifecycle identifiers and replies to our own, private IDs.
    // Unrecognized or future native messages pass through byte for byte.
    static bool Consume(byte[] line, int n) {
        try {
            string head = Encoding.ASCII.GetString(line, 0, Math.Min(n, 512));
            if (!head.Contains(Prefix) && !head.Contains("\"turn/started\"")
                && !head.Contains("\"turn/completed\"") && !head.Contains("\"thread/closed\"")) return false;
            Packet packet = Parse<Packet>(line, n);
            lock (State) {
                if (packet.method == null && packet.id != null && packet.id.StartsWith(Prefix, StringComparison.Ordinal)) {
                    if (packet.id == pendingId) {
                        status = packet.error != null ? (packet.error.Changed() ? "changed" : "unknown") :
                            packet.result != null && packet.result.turnId == expected ? "ok" : "unknown";
                        Monitor.PulseAll(State);
                    }
                    // A late response is still ours after the pipe has gone away.
                    return true;
                }
                Params p = packet.@params;
                if (packet.id != null || p == null || !Valid(p.threadId)) return false;
                if (packet.method == "thread/closed") Active.Remove(p.threadId);
                if (p.turn == null || !Valid(p.turn.id)) return false;
                if (packet.method == "turn/started" && p.turn.status == "inProgress") Active[p.threadId] = p.turn.id;
                string current;
                if (packet.method == "turn/completed" && Active.TryGetValue(p.threadId, out current)
                    && current == p.turn.id) Active.Remove(p.threadId);
            }
        } catch (Exception) { /* keep the native stream intact */ }
        return false;
    }
    // Stdin writes can come from either client. Do not split any native frame,
    // even when it has a large attachment or arrives in several reads.
    static void Forward(Stream input, Stream output, bool fromServer) {
        var data = new byte[65536];
        using (var line = new MemoryStream()) {
            bool streaming = false, locked = false;
            try {
                for (;;) {
                    int n = input.Read(data, 0, data.Length);
                    if (n == 0) break;
                    for (int i=0; i<n;) {
                        int end = Array.IndexOf(data, (byte)10, i, n-i);
                        int count = (end < 0 ? n : end+1) - i;
                        if (!fromServer && !locked) Monitor.Enter(Writer, ref locked);
                        if (fromServer && !streaming && line.Length + count <= MaxEvent) {
                            line.Write(data, i, count);
                            if (end >= 0) {
                                if (!Consume(line.GetBuffer(), (int)line.Length)) line.WriteTo(output);
                                line.SetLength(0);
                            }
                        } else {
                            if (line.Length != 0) { line.WriteTo(output); line.SetLength(0); }
                            streaming = end < 0;
                            output.Write(data, i, count);
                        }
                        if (end >= 0) {
                            output.Flush();
                            if (locked) { Monitor.Exit(Writer); locked = false; }
                        }
                        i += count;
                    }
                }
                if (line.Length > 0) line.WriteTo(output);
            } finally {
                if (locked) Monitor.Exit(Writer);
            }
        }
    }

    static string ProcessRequest(Params p) {
        if (p == null || !Valid(p.threadId) || p.turn != null) return "invalid";
        string current;
        if (p.input == null && p.expectedTurnId == null) {
            lock (State) return Active.TryGetValue(p.threadId, out current) ? "active " + current : "idle";
        }
        if (!Valid(p.expectedTurnId) || p.input == null || p.input.Length < 1 || p.input.Length > 16) return "invalid";
        foreach (Part part in p.input) {
            if (part == null) return "invalid";
            if (part.type == "text" && part.url == null && !String.IsNullOrEmpty(part.text) && part.text.Length <= 262144) continue;
            if (part.type == "image" && part.text == null && Image(part.url)) continue;
            return "invalid";
        }
        // No forwarded method, file paths, model, configuration or tool calls.
        string id = Prefix + (++serial);
        using (var stream = new MemoryStream()) {
            var value = new Packet { id=id, method="turn/steer", @params=p };
            new DataContractJsonSerializer(typeof(Packet)).WriteObject(stream, value);
            stream.WriteByte(10);
            if (!Monitor.TryEnter(Writer, 1500)) return "busy";
            try {
                lock (State) {
                    if (!Active.TryGetValue(p.threadId, out current) || current != p.expectedTurnId) return "changed";
                    pendingId = id;
                    expected = current;
                    status = null;
                }
                stream.WriteTo(nativeInput);
                nativeInput.Flush();
            } finally { Monitor.Exit(Writer); }
        }
        lock (State) {
            if (status == null) Monitor.Wait(State, 6000);
            pendingId = expected = null;
            return status ?? "unknown";
        }
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetNamedPipeClientSessionId(IntPtr handle, out uint session);

    // One bounded request per connection. The client also verifies this
    // server's PID against the original Windows desktop and lock holder.
    static void Listen() {
        var security = new PipeSecurity();
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
            PipeAccessRights.FullControl, AccessControlType.Deny));
        security.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User,
            PipeAccessRights.FullControl, AccessControlType.Allow));
        string name = "dsh-codex-steer-v1-" + Self.Id;
        for (;;) {
            using (var pipe = new NamedPipeServerStream(name, PipeDirection.InOut, 1,
                PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 1024, security)) {
                try {
                    pipe.WaitForConnection();
                    uint session;
                    if (!GetNamedPipeClientSessionId(pipe.SafePipeHandle.DangerousGetHandle(), out session)
                        || session != Self.SessionId) continue;
                    using (var input = new MemoryStream()) {
                        var timer = Stopwatch.StartNew();
                        var buf = new byte[65536];
                        while (input.Length < MaxRequest) {
                            var read = pipe.BeginRead(buf, 0, buf.Length, null, null);
                            if (!read.AsyncWaitHandle.WaitOne(Math.Max(0, 5000-(int)timer.ElapsedMilliseconds))) break;
                            int count = pipe.EndRead(read);
                            if (count == 0 || input.Length+count > MaxRequest) break;
                            int end = Array.IndexOf(buf, (byte)10, 0, count);
                            if (end != -1 && end != count-1) break;
                            input.Write(buf, 0, count);
                            if (end == -1) continue;
                            var message = Parse<Params>(input.GetBuffer(), (int)input.Length);
                            byte[] answer = Utf8.GetBytes(ProcessRequest(message) + "\n");
                            pipe.Write(answer, 0, answer.Length);
                            break;
                        }
                    }
                } catch (Exception) { /* Invalid or closed client. Never replay. */ }
            }
        }
    }
    static void Background(ThreadStart start) {
        var thread = new Thread(delegate() { try { start(); } catch (Exception) {} });
        thread.IsBackground = true;
        thread.Start();
    }
    static int Main(string[] args) {
        try {
            string native = Environment.GetEnvironmentVariable("DSH_CODEX_NATIVE_CLI");
            if (String.IsNullOrEmpty(native) || !Path.IsPathRooted(native)
                || !String.Equals(Path.GetFileName(native), "codex.exe", StringComparison.OrdinalIgnoreCase)) return 2;
            string raw = Environment.CommandLine.TrimStart();
            int end = raw[0]=='"' ? raw.IndexOf('"', 1)+1 : raw.IndexOf(' ');
            bool serve = Array.IndexOf(args, "app-server") >= 0 && Array.IndexOf(args, "--listen") < 0
                && Array.IndexOf(args, "proxy") < 0 && Array.IndexOf(args, "daemon") < 0;
            var info = new ProcessStartInfo(native, end > 0 ? raw.Substring(end) : "") {
                UseShellExecute=false, CreateNoWindow=true, RedirectStandardInput=serve, RedirectStandardOutput=serve
            };
            // Keep the native location available to helpers explicitly invoking this adapter.
            info.EnvironmentVariables.Remove("CODEX_CLI_PATH");
            using (var child = Process.Start(info)) {
                if (!serve) { child.WaitForExit(); return child.ExitCode; }
                nativeInput = child.StandardInput.BaseStream;
                Background(Listen);
                Background(delegate {
                    try { Forward(Console.OpenStandardInput(), nativeInput, false); }
                    finally {
                        lock (Writer) nativeInput.Close();
                        if (!child.WaitForExit(5000)) child.Kill();
                    }
                });
                try { Forward(child.StandardOutput.BaseStream, Console.OpenStandardOutput(), true); }
                finally {
                    if (!child.HasExited && !child.WaitForExit(5000)) child.Kill();
                }
                child.WaitForExit();
                return child.ExitCode;
            }
        } catch (Exception) { return 1; }
    }
}
