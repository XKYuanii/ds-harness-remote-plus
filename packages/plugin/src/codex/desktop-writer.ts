import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { execFileCommand } from '../acp/windows-spawn.js'
import { RpcError } from '../safe-error.js'

// The public queue receipt identifies the submission, not the process that
// will consume it. On Windows check the holder immediately before enqueue.
// Restart Manager only lists open handles. Never lock, replace or read the
// writer file. Pass its path as data, never as part of the PowerShell source.
const restartManager = String.raw`
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DshWriterCheck {
  [StructLayout(LayoutKind.Sequential)]
  public struct ProcessKey {
    public uint pid;
    public System.Runtime.InteropServices.ComTypes.FILETIME started;
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct Entry {
    public ProcessKey process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string name;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string service;
    public uint type, status, session;
    public int restartable;
  }
  [DllImport("Rstrtmgr.dll", CharSet=CharSet.Unicode)]
  static extern int RmStartSession(out uint handle, uint flags, StringBuilder key);
  [DllImport("Rstrtmgr.dll", CharSet=CharSet.Unicode)]
  static extern int RmRegisterResources(uint handle, uint n, string[] files, uint apps, IntPtr appList, uint services, IntPtr serviceList);
  [DllImport("Rstrtmgr.dll")]
  static extern int RmGetList(uint handle, out uint needed, ref uint size, [In,Out] Entry[] list, ref uint reason);
  [DllImport("Rstrtmgr.dll")]
  static extern int RmEndSession(uint handle);
  public static Entry[] Query(string file) {
    uint h, size=8, n, reason=0;
    if(RmStartSession(out h,0,new StringBuilder(33))!=0)throw new Exception("session");
    try {
      if(RmRegisterResources(h,1,new string[]{file},0,IntPtr.Zero,0,IntPtr.Zero)!=0)throw new Exception("registration");
      var entries=new Entry[size];
      if(RmGetList(h,out n,ref size,entries,ref reason)!=0)throw new Exception("list");
      Array.Resize(ref entries,(int)size);
      return entries;
    } finally { RmEndSession(h); }
  }
}
`.replace(/\s+/g, ' ')

// The launch helper requires single-line arguments. Only fixed code enters
// this command, never the requested thread id, message or a host path.
const inspect = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition '${restartManager}'
$file = $env:DSH_WRITER_FILE
if (!(Test-Path -LiteralPath $file -PathType Leaf)) { exit 1 }
$root = (Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation
if (!$root) { exit 1 }
$dir = Join-Path $root 'app'
$worker = Join-Path $dir 'resources\codex.exe'
$session = (Get-Process -Id $PID).SessionId
function Get-Writer {
  $list = @([DshWriterCheck]::Query($file))
  if ($list.Count -ne 1 -or $list[0].session -ne $session) { exit 1 }
  return $list[0].process
}
$key = Get-Writer
$process = Get-CimInstance Win32_Process -Filter "ProcessId=$($key.pid)"
if ($process.ExecutablePath -ne $worker -or $process.CommandLine -notmatch '(?:^|\s)app-server(?:\s|$)') { exit 1 }
$parent = Get-Process -Id $process.ParentProcessId
if ($parent.SessionId -ne $session -or $parent.Path -notin @((Join-Path $dir 'ChatGPT.exe'), (Join-Path $dir 'Codex.exe'))) { exit 1 }
$child = Get-Process -Id $key.pid
$start = ([int64]$key.started.dwHighDateTime -shl 32) -bor ([int64]$key.started.dwLowDateTime -band 0xffffffffL)
if ($parent.StartTime -gt $child.StartTime -or $child.StartTime.ToFileTimeUtc() -ne $start) { exit 1 }
$last = Get-Writer
if ($last.pid -ne $key.pid -or !$last.started.Equals($key.started) -or $parent.HasExited -or $child.HasExited) { exit 1 }
Write-Output 'desktop'
`.trim().replace(/\r?\n/g, '; ')

let inFlight = 0
export async function requireActiveDesktop(threadId: string): Promise<void> {
  const missing = () => new RpcError('CODEX_DESKTOP_REQUIRED',
    'Open the saved conversation in Codex Desktop on Windows. No message was sent.')
  const root = process.env.SystemRoot
  const home = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  if (process.platform !== 'win32' || !root || !isAbsolute(root) || !isAbsolute(home)
    || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(threadId)) throw missing()
  if (inFlight >= 3) throw new RpcError('CODEX_DESKTOP_CHECK_BUSY', 'Too many simultaneous desktop checks. No message was sent.')
  inFlight++
  try {
    const exe = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const { stdout } = await execFileCommand(exe, ['-NoProfile', '-NonInteractive', '-Command', inspect], {
      windowsHide: true, timeout: 7_000, maxBuffer: 16_384,
      env: { ...process.env, DSH_WRITER_FILE: join(home, 'thread-writer-locks', threadId + '.lock') },
    })
    if (stdout.trim() !== 'desktop') throw missing()
  } catch {
    // Do not expose local paths, app metadata, or PowerShell diagnostics.
    throw missing()
  } finally {
    inFlight--
  }
}
