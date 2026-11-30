# Exercise the real native consent modal. rfd 0.16.0 (5d32eec3a7930eb43b7e864eb773831bbd3d91b4)
# uses MessageBoxW / TaskDialogIndirect with IDOK=1, IDCANCEL=2 on Windows.
param([Parameter(Mandatory=$true)][int]$TargetPid,
      [Parameter(Mandatory=$true)][string]$Title,
      [Parameter(Mandatory=$true)][ValidateSet('OK','Cancel')][string]$Choice)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class NativeConsentWindows {
    public delegate bool EnumProc(IntPtr hwnd, IntPtr arg);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr arg);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr hwnd, int id);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr hwnd, EnumProc proc, IntPtr arg);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp);
    static string Title(IntPtr hwnd) { var s = new StringBuilder(1024); GetWindowText(hwnd,s,s.Capacity); return s.ToString(); }
    static string Class(IntPtr hwnd) { var s = new StringBuilder(256); GetClassName(hwnd,s,s.Capacity); return s.ToString(); }
    public static string[] Snapshot(int pid) {
        var result = new List<string>();
        EnumWindows((hwnd,arg) => { uint actual; GetWindowThreadProcessId(hwnd,out actual);
            if(actual==(uint)pid) {
                result.Add("class="+Class(hwnd)+"; title="+Title(hwnd)+"; visible="+IsWindowVisible(hwnd));
                EnumChildWindows(hwnd,(child,unused) => { result.Add("  child class="+Class(child)+"; id="+GetDlgCtrlID(child)+"; title="+Title(child)+"; visible="+IsWindowVisible(child)+"; enabled="+IsWindowEnabled(child)); return true; },IntPtr.Zero);
            }
            return true;
        },IntPtr.Zero);
        return result.ToArray();
    }
    public static bool Click(int pid,string title,int id) {
        bool clicked=false;
        EnumWindows((hwnd,arg) => { uint actual; GetWindowThreadProcessId(hwnd,out actual);
            if(actual!=(uint)pid || !IsWindowVisible(hwnd) || Title(hwnd)!=title || Class(hwnd)!="#32770") return true;
            var button=GetDlgItem(hwnd,id);
            if(button==IntPtr.Zero) {
                EnumChildWindows(hwnd,(child,unused) => {
                    if(GetDlgCtrlID(child)==id && Class(child)=="Button" && IsWindowVisible(child) && IsWindowEnabled(child)) { button=child; return false; }
                    return true;
                },IntPtr.Zero);
            }
            SetForegroundWindow(hwnd);
            // Classic message box: BM_CLICK on the actual enabled button.
            if(button!=IntPtr.Zero && IsWindowEnabled(button) && IsWindowVisible(button)) {
                clicked=PostMessage(button,0x00F5,IntPtr.Zero,IntPtr.Zero);
            } else {
                // Common-controls TaskDialogIndirect can host controls below the immediate HWND.
                // TDM_CLICK_BUTTON is the documented native action, not an application consent bypass.
                // https://learn.microsoft.com/windows/win32/controls/tdm-click-button
                clicked=PostMessage(hwnd,0x0400+102,new IntPtr(id),IntPtr.Zero);
            }
            if(clicked) {
                // Posting a message is not proof that the dialog accepted it.
                // Wait for this exact HWND to close; the JS harness also checks the native result.
                for(int i=0;i<40 && IsWindow(hwnd) && IsWindowVisible(hwnd);i++) System.Threading.Thread.Sleep(50);
                clicked=!IsWindow(hwnd)||!IsWindowVisible(hwnd);
            }
            return !clicked;
        },IntPtr.Zero);
        return clicked;
    }
}
'@
$id = if ($Choice -eq 'OK') { 1 } else { 2 }
$deadline = [DateTime]::UtcNow.AddSeconds(20)
do {
    if ([NativeConsentWindows]::Click($TargetPid,$Title,$id)) {
        Write-Output "Native dialog '$Title': $Choice (Win32 control ID $id)"
        exit 0
    }
    Start-Sleep -Milliseconds 150
} while ([DateTime]::UtcNow -lt $deadline)
Write-Output "Native window inventory for target process:"
[NativeConsentWindows]::Snapshot($TargetPid) | Write-Output
throw "Expected native dialog '$Title' with '$Choice' for process $TargetPid was not found."
