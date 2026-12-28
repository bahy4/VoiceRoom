param(
    [Parameter(Mandatory)][int]$FocusProcessId,
    [ValidateSet('F9', 'Mouse4')][string]$Binding = 'F9'
)

$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class SmokePushToTalk {
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr window, int command);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr window);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint caller, uint target, bool attach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flags);
}
'@

$shell = New-Object -ComObject WScript.Shell
$peer = Get-Process -Id $FocusProcessId
$window = $peer.MainWindowHandle
if ($window -eq [IntPtr]::Zero) { throw 'The test peer has no visible window.' }
$null = [SmokePushToTalk]::ShowWindowAsync($window, 9)
$null = $shell.AppActivate($FocusProcessId)
$null = [SmokePushToTalk]::SetForegroundWindow($window)
Start-Sleep -Milliseconds 200
$foregroundProcess = [uint32]0
$foregroundThread = [SmokePushToTalk]::GetWindowThreadProcessId(
    [SmokePushToTalk]::GetForegroundWindow(), [ref]$foregroundProcess
)
if ($foregroundProcess -ne $FocusProcessId -and $foregroundThread) {
    $currentThread = [SmokePushToTalk]::GetCurrentThreadId()
    if ([SmokePushToTalk]::AttachThreadInput($currentThread, $foregroundThread, $true)) {
        try {
            $null = [SmokePushToTalk]::BringWindowToTop($window)
            $null = [SmokePushToTalk]::SetForegroundWindow($window)
        } finally {
            $null = [SmokePushToTalk]::AttachThreadInput($currentThread, $foregroundThread, $false)
        }
    }
}
$null = [SmokePushToTalk]::GetWindowThreadProcessId(
    [SmokePushToTalk]::GetForegroundWindow(), [ref]$foregroundProcess
)
if ($foregroundProcess -ne $FocusProcessId) {
    throw "The test peer does not have focus (expected PID $FocusProcessId, foreground PID $foregroundProcess)."
}

if ($Binding -eq 'F9') {
    [SmokePushToTalk]::keybd_event(0x78, 0, 0, [UIntPtr]::Zero)
    try { Start-Sleep -Milliseconds 2500 }
    finally { [SmokePushToTalk]::keybd_event(0x78, 0, 2, [UIntPtr]::Zero) }
    exit
}

$initial = New-Object SmokePushToTalk+Point
$point = New-Object SmokePushToTalk+Point
$bounds = New-Object SmokePushToTalk+Rect
if (![SmokePushToTalk]::GetCursorPos([ref]$initial) -or
    ![SmokePushToTalk]::GetWindowRect($window, [ref]$bounds)) {
    throw 'Could not locate cursor or test window.'
}
$point.X = ($bounds.Left + $bounds.Right) / 2
$point.Y = ($bounds.Top + $bounds.Bottom) / 2
$target = [SmokePushToTalk]::GetAncestor([SmokePushToTalk]::WindowFromPoint($point), 2)
if ($target -ne $window) { throw 'Another window covers the test peer.' }
$null = [SmokePushToTalk]::SetCursorPos($point.X, $point.Y)
try {
    $current = New-Object SmokePushToTalk+Point
    if (![SmokePushToTalk]::GetCursorPos([ref]$current) -or $current.X -ne $point.X -or $current.Y -ne $point.Y -or
        [SmokePushToTalk]::GetForegroundWindow() -ne $window) { throw 'The test peer lost pointer or focus.' }
    [SmokePushToTalk]::mouse_event(0x80, 0, 0, 1, [UIntPtr]::Zero)
    try { Start-Sleep -Milliseconds 2500 }
    finally { [SmokePushToTalk]::mouse_event(0x100, 0, 0, 1, [UIntPtr]::Zero) }
} finally {
    if ([SmokePushToTalk]::GetCursorPos([ref]$current) -and $current.X -eq $point.X -and $current.Y -eq $point.Y) {
        $null = [SmokePushToTalk]::SetCursorPos($initial.X, $initial.Y)
    }
}
