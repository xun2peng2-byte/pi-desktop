param([long]$Hwnd=0,[string]$Out='E:\pycharmProjects\pi-desktop\.gm_re\win.png')
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;using System.Runtime.InteropServices;
public class CW {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out RECT r);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int n);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct RECT{public int L,T,R,B;}
  public static void Force(IntPtr h){
    uint pid; uint fg=GetWindowThreadProcessId(GetForegroundWindow(),out pid);
    uint me=GetCurrentThreadId();
    AttachThreadInput(me,fg,true);
    ShowWindow(h,9); BringWindowToTop(h); SetActiveWindow(h); SetForegroundWindow(h); SetFocus(h);
    AttachThreadInput(me,fg,false);
  }
}
'@
$h=[IntPtr]$Hwnd
[CW]::Force($h)
Start-Sleep -Milliseconds 700
$r=New-Object CW+RECT; [CW]::GetWindowRect($h,[ref]$r)|Out-Null
$w=$r.R-$r.L; $ht=$r.B-$r.T
Write-Output "rect $($r.L),$($r.T) ${w}x${ht}"
if($w -gt 0 -and $ht -gt 0){
 $bmp=New-Object System.Drawing.Bitmap $w,$ht
 $g=[System.Drawing.Graphics]::FromImage($bmp)
 $g.CopyFromScreen($r.L,$r.T,0,0,$bmp.Size)
 $bmp.Save($Out); $g.Dispose(); $bmp.Dispose(); Write-Output "saved"
}
