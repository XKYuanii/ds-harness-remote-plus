# Launch one Codex desktop instance with the optional Remote Plus adapter.
# This never changes the installed app, user environment, auth or Remote config.
[CmdletBinding()]
param([switch]$BuildOnly)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Windows is required.' }
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $PSScriptRoot 'DshCodexAdapter.cs'
if ($BuildOnly) {
    $folder = $PSScriptRoot
} else {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Start from a normal, non-administrator Windows session.'
    }
    $package = Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1
    if (!$package.InstallLocation) { throw 'Install the Windows Codex desktop app first.' }
    $appRoot = Join-Path $package.InstallLocation 'app'
    $app = Join-Path $appRoot 'ChatGPT.exe'
    $native = Join-Path $appRoot 'resources\codex.exe'
    if (!(Test-Path -LiteralPath $app -PathType Leaf) -or !(Test-Path -LiteralPath $native -PathType Leaf)) {
        throw 'Unrecognized Codex desktop layout.'
    }
    if (Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $app -or $_.Path -eq (Join-Path $appRoot 'Codex.exe') }) {
        throw 'Quit Codex Desktop normally first. No program was stopped.'
    }
    if ($env:CODEX_APP_SERVER_WS_URL -or $env:CODEX_CLI_PATH) {
        throw 'A custom Codex transport or CLI is already configured. No changes made.'
    }
    $folder = Join-Path $env:USERPROFILE '.dsh\codex-desktop'
    $null = New-Item -Path $folder -ItemType Directory -Force
    if ((Get-Item -LiteralPath $folder -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Use a regular local directory for the adapter.'
    }
}
$exe = Join-Path $folder 'DshCodexAdapter.exe'
& $compiler /nologo /target:exe /optimize+ /r:System.Runtime.Serialization.dll "/out:$exe" $source
if ($LASTEXITCODE -ne 0) { throw 'Adapter build failed.' }
if ($BuildOnly) { Write-Output $exe; return }
[IO.File]::WriteAllText(($exe + '.sha256'), (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash)
$launch = [Diagnostics.ProcessStartInfo]::new($app)
$launch.UseShellExecute = $false
$launch.WorkingDirectory = $appRoot
$launch.EnvironmentVariables['DSH_CODEX_NATIVE_CLI'] = $native
$launch.EnvironmentVariables['CODEX_CLI_PATH'] = $exe
$null = [Diagnostics.Process]::Start($launch)
