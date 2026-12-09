# Win32 evidence for scripts/probe-visual-startup.mjs, independent of the WebView: the process's main window and its
# screen, a capture of the primary screen with pixel statistics of a region, and an OS mouse click.
#   state   -ProcessId <pid>                          JSON: handle, title, visible, minimized, dpi, window and client
#                                                     rects in screen pixels, the screen's bounds and working area
#   capture -Out <png> -X -Y -Width -Height           saves the primary screen; JSON: the region's sampled colour
#                                                     count, its dominant colour and that colour's share
#   click   -ProcessId <pid> -X -Y                    brings the window forward and clicks at screen point X,Y
param(
    [Parameter(Mandatory)][ValidateSet('state', 'capture', 'click')][string]$Op,
    [int]$ProcessId,
    [string]$Out,
    [int]$X,
    [int]$Y,
    [int]$Width,
    [int]$Height
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class OcWin {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
}
'@
# physical pixels for every coordinate below, whatever the display scale
[void][OcWin]::SetProcessDPIAware()

function Get-MainWindow([int]$id) {
    $process = Get-Process -Id $id
    $process.Refresh()
    return $process
}

switch ($Op) {
    'state' {
        $process = Get-MainWindow $ProcessId
        $handle = $process.MainWindowHandle
        if ($handle -eq [IntPtr]::Zero) { [ordered]@{ handle = 0 } | ConvertTo-Json -Compress; break }
        $window = New-Object OcWin+RECT; [void][OcWin]::GetWindowRect($handle, [ref]$window)
        $client = New-Object OcWin+RECT; [void][OcWin]::GetClientRect($handle, [ref]$client)
        $origin = New-Object OcWin+POINT; [void][OcWin]::ClientToScreen($handle, [ref]$origin)
        $screen = [System.Windows.Forms.Screen]::FromHandle($handle)
        [ordered]@{
            handle    = [int64]$handle
            title     = $process.MainWindowTitle
            visible   = [OcWin]::IsWindowVisible($handle)
            minimized = [OcWin]::IsIconic($handle)
            dpi       = [OcWin]::GetDpiForWindow($handle)
            window    = [ordered]@{ left = $window.Left; top = $window.Top; right = $window.Right; bottom = $window.Bottom }
            client    = [ordered]@{ left = $origin.X; top = $origin.Y; width = $client.Right; height = $client.Bottom }
            screen    = [ordered]@{ left = $screen.Bounds.Left; top = $screen.Bounds.Top; width = $screen.Bounds.Width; height = $screen.Bounds.Height }
            workArea  = [ordered]@{ left = $screen.WorkingArea.Left; top = $screen.WorkingArea.Top; width = $screen.WorkingArea.Width; height = $screen.WorkingArea.Height }
        } | ConvertTo-Json -Compress -Depth 4
    }
    'capture' {
        $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        $bitmap = New-Object System.Drawing.Bitmap -ArgumentList $bounds.Width, $bounds.Height
        $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
        $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
        $bitmap.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
        # the region clipped to the screen, sampled on a grid of at most 200 by 200 points
        $left = [Math]::Max(0, $X); $top = [Math]::Max(0, $Y)
        $right = [Math]::Min($bounds.Width, $X + $Width); $bottom = [Math]::Min($bounds.Height, $Y + $Height)
        $counts = @{}
        $samples = 0
        if ($right -gt $left -and $bottom -gt $top) {
            $stepX = [Math]::Max(1, [int](($right - $left) / 200)); $stepY = [Math]::Max(1, [int](($bottom - $top) / 200))
            for ($py = $top; $py -lt $bottom; $py += $stepY) {
                for ($px = $left; $px -lt $right; $px += $stepX) {
                    $key = '{0:x6}' -f ($bitmap.GetPixel($px, $py).ToArgb() -band 0xffffff)
                    $counts[$key] = 1 + [int]$counts[$key]
                    $samples++
                }
            }
        }
        $top1 = $counts.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 1
        [ordered]@{
            screen   = [ordered]@{ width = $bounds.Width; height = $bounds.Height }
            region   = [ordered]@{ left = $left; top = $top; right = $right; bottom = $bottom }
            samples  = $samples
            colours  = $counts.Count
            dominant = if ($top1) { '#' + $top1.Key } else { $null }
            share    = if ($samples -gt 0 -and $top1) { [Math]::Round($top1.Value / $samples, 4) } else { $null }
        } | ConvertTo-Json -Compress -Depth 3
        $graphics.Dispose(); $bitmap.Dispose()
    }
    'click' {
        $process = Get-MainWindow $ProcessId
        [void][OcWin]::SetForegroundWindow($process.MainWindowHandle)
        [void][OcWin]::SetCursorPos($X, $Y)
        # MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP
        [OcWin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
        [OcWin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
        [ordered]@{ clicked = $true; x = $X; y = $Y } | ConvertTo-Json -Compress
    }
}
