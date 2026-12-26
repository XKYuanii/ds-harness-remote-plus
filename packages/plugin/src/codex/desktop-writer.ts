import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { spawnCommandAsync } from '../acp/windows-spawn.js'
import { RpcError } from '../safe-error.js'
import { steerUnavailable, turnChanged, unconfirmedSteer } from './desktop-steer.js'
import { mapCodexImageInputs } from './sanitizers.js'

// The public queue receipt identifies the submission, not the process that
// will consume it. On Windows check the holder immediately before enqueue.
// Restart Manager only lists open handles. Never lock, replace or read the
// writer file. Pass its path as data, never as part of the PowerShell source.
const restartManager = String.raw`
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DshWriterCheck {
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
  public static bool Matches(System.IO.Pipes.NamedPipeClientStream pipe, uint expected) {
    uint pid;
    return GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out pid) && pid==expected;
  }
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
$desktop = $parent
$adapter = Join-Path $env:USERPROFILE '.dsh\codex-desktop\DshCodexAdapter.exe'
if ($parent.Path -eq $adapter) {
  $pin = (Get-Content -Raw -LiteralPath ($adapter + '.sha256')).Trim()
  if (!$pin -or $pin -ne (Get-FileHash -Algorithm SHA256 -LiteralPath $adapter).Hash) { exit 1 }
  $bridge = Get-CimInstance Win32_Process -Filter "ProcessId=$($parent.Id)"
  $desktop = Get-Process -Id $bridge.ParentProcessId
  if ($desktop.StartTime -gt $parent.StartTime -or $desktop.SessionId -ne $session) { exit 1 }
}
if ($parent.SessionId -ne $session -or $desktop.Path -notin @((Join-Path $dir 'ChatGPT.exe'), (Join-Path $dir 'Codex.exe'))) { exit 1 }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ((Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid).Sid -ne $sid) { exit 1 }
$child = Get-Process -Id $key.pid
$start = ([int64]$key.started.dwHighDateTime -shl 32) -bor ([int64]$key.started.dwLowDateTime -band 0xffffffffL)
if ($parent.StartTime -gt $child.StartTime -or $child.StartTime.ToFileTimeUtc() -ne $start) { exit 1 }
$last = Get-Writer
if ($last.pid -ne $key.pid -or !$last.started.Equals($key.started) -or $parent.HasExited -or $child.HasExited) { exit 1 }
if ($env:DSH_WRITER_MODE -eq 'check') { Write-Output 'desktop'; exit 0 }
if ($parent.Path -ne $adapter -or $desktop.HasExited) { exit 1 }
$pipe = [IO.Pipes.NamedPipeClientStream]::new('.', ('dsh-codex-steer-v1-' + $parent.Id), [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification)
$pipe.Connect(1000)
if (![DshWriterCheck]::Matches($pipe, $parent.Id) -or $parent.HasExited -or $child.HasExited) { exit 1 }
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
[Console]::OpenStandardInput().CopyTo($pipe)
$pipe.Flush()
$reader = [IO.StreamReader]::new($pipe)
$result = $reader.ReadLine()
$pipe.Dispose()
[Console]::Out.WriteLine($result)
`.trim().replace(/\r?\n/g, '; ')

let inFlight = 0
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i

// Check ownership in the same process that connects to the private pipe.
// Only send the payload on stdin after PID validation and a fresh peer check.
async function contactWriter(
  threadId: string, mode: 'check' | 'status' | 'steer', payload = '', assertCurrent?: () => void,
): Promise<string> {
  const missing = () => mode === 'check' ? new RpcError('CODEX_DESKTOP_REQUIRED',
    'Open the saved conversation in Codex Desktop on Windows. No message was sent.') : steerUnavailable()
  const root = process.env.SystemRoot
  const home = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  if (process.platform !== 'win32' || !root || !isAbsolute(root) || !isAbsolute(home) || !uuid.test(threadId)) throw missing()
  if (inFlight >= 3) throw new RpcError('CODEX_DESKTOP_CHECK_BUSY', 'Too many simultaneous desktop checks. No message was sent.')
  inFlight++
  let submitted = false
  try {
    const exe = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = await spawnCommandAsync(exe, ['-NoProfile', '-NonInteractive', '-Command', inspect], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, DSH_WRITER_FILE: join(home, 'thread-writer-locks', threadId + '.lock'), DSH_WRITER_MODE: mode },
    })
    return await new Promise<string>((resolve, reject) => {
      let buffer = ''
      let ready = false
      let stopped = false
      const failed = () => {
        if (stopped) return
        stopped = true
        clearTimeout(timer)
        reject(submitted ? unconfirmedSteer() : missing())
        if (child.exitCode === null) child.kill()
      }
      const timer = setTimeout(failed, mode === 'steer' ? 15_000 : 7_000)
      child.stderr.resume()
      child.stdin.on('error', failed)
      child.stdout.on('error', failed)
      child.on('error', failed)
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (data: string) => {
        if (stopped) return
        buffer += data
        if (buffer.length > 256) return failed()
        if (mode === 'check' || ready || !buffer.includes('\n')) return
        if (buffer.trim() !== 'ready') return failed()
        ready = true
        buffer = ''
        try {
          assertCurrent?.()
        } catch (error) {
          reject(error)
          return failed()
        }
        submitted = mode === 'steer'
        child.stdin.end(payload + '\n', 'utf8')
      })
      child.on('close', code => {
        clearTimeout(timer)
        if (code !== 0 || (!ready && mode !== 'check')) failed()
        else { stopped = true; resolve(buffer.trim()) }
      })
    })
  } catch (error) {
    if (submitted) throw unconfirmedSteer()
    if (error instanceof RpcError) throw error
    throw missing()
  } finally {
    inFlight--
  }
}

export async function requireActiveDesktop(threadId: string): Promise<void> {
  if (await contactWriter(threadId, 'check') !== 'desktop') {
    throw new RpcError('CODEX_DESKTOP_REQUIRED', 'Open the original Codex desktop conversation.')
  }
}

const probes = new Map<string, Promise<string | null | undefined>>()
export async function liveDesktopTurn(threadId: string, candidate: string): Promise<string | null | undefined> {
  if (process.platform !== 'win32' || !uuid.test(threadId) || !uuid.test(candidate)) return undefined
  const current = probes.get(threadId)
  if (current) return current
  const read = async () => {
    try {
      await access(join(homedir(), '.dsh', 'codex-desktop', 'DshCodexAdapter.exe.sha256'))
    } catch { return undefined }
    try {
      const result = await contactWriter(threadId, 'status', JSON.stringify({ threadId }))
      if (result.startsWith('active ') && uuid.test(result.slice(7))) return result.slice(7)
      return result === 'idle' ? undefined : null
    } catch { return null }
  }
  const task = read().finally(() => { probes.delete(threadId) })
  probes.set(threadId, task)
  return task
}

export async function steerWindowsDesktop(
  params: Record<string, unknown>, assertCurrent: () => void,
): Promise<{ turnId: string }> {
  const threadId = params.threadId as string
  const expectedTurnId = params.expectedTurnId as string
  if (!uuid.test(expectedTurnId)) throw turnChanged()
  const payload = JSON.stringify(mapCodexImageInputs({ threadId, expectedTurnId, input: params.input }))
  if (Buffer.byteLength(payload) >= 32 * 1024 * 1024) {
    throw new RpcError('INVALID_MESSAGE', 'This message exceeds the Windows desktop insertion limit.')
  }
  const response = await contactWriter(threadId, 'steer', payload, assertCurrent)
  if (response === 'changed') throw turnChanged()
  if (response === 'busy' || response === 'invalid') throw steerUnavailable()
  try { assertCurrent() } catch { throw unconfirmedSteer() }
  if (response !== 'ok') throw unconfirmedSteer()
  return { turnId: expectedTurnId }
}
