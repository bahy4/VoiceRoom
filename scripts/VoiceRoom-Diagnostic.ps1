$ErrorActionPreference = 'Stop'

$exe = Join-Path $PSScriptRoot 'VoiceRoom.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    $exe = Join-Path $PSScriptRoot 'VoiceRoom-0.1.0-Portable.exe'
}
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    Write-Host 'Place both diagnostic files alongside VoiceRoom.exe or VoiceRoom-0.1.0-Portable.exe.'
    exit 1
}

$runStarted = Get-Date
$runName = 'run-' + $runStarted.ToString('yyyyMMdd-HHmmss') + '-' + $PID
$logDir = Join-Path $env:TEMP ('VoiceRoom-startup\' + $runName)
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$report = Join-Path $logDir 'startup.txt'

function Write-Report([string]$message) {
    $message | Add-Content -LiteralPath $report -Encoding UTF8
    Write-Host $message
}

Write-Report "VoiceRoom startup diagnostics: $runStarted"
Write-Report "Executable: $(Split-Path -Leaf $exe)"
Write-Report "File size: $((Get-Item -LiteralPath $exe).Length)"
Write-Report "SHA256: $((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash)"
Write-Report "64-bit Windows: $([Environment]::Is64BitOperatingSystem)"
Write-Report "Processor architecture: $env:PROCESSOR_ARCHITECTURE"
try {
    $os = Get-CimInstance Win32_OperatingSystem
    Write-Report "Windows: $($os.Caption), version $($os.Version), build $($os.BuildNumber)"
    $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
    Write-Report "CPU: $($cpu.Name)"
} catch {
    Write-Report "System information unavailable: $($_.Exception.Message)"
}

$oldProcesses = @(Get-Process -Name 'VoiceRoom*' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$env:ELECTRON_LOG_FILE = Join-Path $logDir 'chromium.log'
$profile = "diagnostic-$PID"
Write-Report "Starting a fresh diagnostic profile and waiting up to 60 seconds."
try {
    $process = Start-Process -FilePath $exe -WorkingDirectory $PSScriptRoot `
        -ArgumentList @("--profile=$profile", '--enable-logging=file') `
        -RedirectStandardOutput (Join-Path $logDir 'stdout.txt') `
        -RedirectStandardError (Join-Path $logDir 'stderr.txt') -PassThru
    Write-Report "Launcher PID: $($process.Id)"
    $deadline = (Get-Date).AddSeconds(60)
    $window = $null
    do {
        Start-Sleep -Seconds 1
        $process.Refresh()
        $newProcesses = @(Get-Process -Name 'VoiceRoom*' -ErrorAction SilentlyContinue |
            Where-Object { $_.Id -notin $oldProcesses })
        $window = $newProcesses | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
        if ($window -or ($process.HasExited -and $newProcesses.Count -eq 0)) { break }
    } while ((Get-Date) -lt $deadline)
    if ($window) {
        Write-Report "Window appeared: PID $($window.Id), title $($window.MainWindowTitle)"
    } elseif ($process.HasExited) {
        Write-Report "Launcher exited with code $($process.ExitCode) before a window was detected."
    } else {
        Write-Report 'Launcher is still running after 60 seconds, but no window was detected.'
    }
    $newProcesses | ForEach-Object {
        Write-Report "Process $($_.ProcessName), PID $($_.Id), window handle $($_.MainWindowHandle)"
    }
} catch {
    Write-Report "Launch failed: $($_.Exception.Message)"
}

try {
    $events = @(Get-WinEvent -FilterHashtable @{
        LogName = 'Application'; StartTime = $runStarted.AddSeconds(-5); Id = 1000, 1001, 1002
    } -ErrorAction Stop | Where-Object { $_.Message -match 'VoiceRoom|electron.exe' })
    foreach ($event in $events) {
        Write-Report "Windows event $($event.Id): $($event.TimeCreated)"
        Write-Report $event.Message
    }
} catch {
    Write-Report 'No matching readable application-error events.'
}

Write-Report 'Diagnostics finished. Logs may contain local file paths. Review before sharing.'
Write-Host "Report folder: $logDir"
Start-Process explorer.exe -ArgumentList ('"' + $logDir + '"')
