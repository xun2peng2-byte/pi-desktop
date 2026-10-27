Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public class F {
  public delegate bool Cb(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetActiveWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr h);
  public static string Title(IntPtr h){var t=new StringBuilder(512);GetWindowTextW(h,t,512);return t.ToString();}
  public static IntPtr Find(string m){
    IntPtr found=IntPtr.Zero;
    EnumWindows((h,l)=>{ if(IsWindowVisible(h)&&Title(h).Contains(m)){found=h;return false;} return true;}, IntPtr.Zero);
    return found;
  }
  public static void Force(IntPtr h){
    uint pid; uint fg=GetWindowThreadProcessId(GetForegroundWindow(),out pid);
    uint me=GetCurrentThreadId();
    AttachThreadInput(me,fg,true);
    BringWindowToTop(h); SetActiveWindow(h); SetForegroundWindow(h); SetFocus(h);
    AttachThreadInput(me,fg,false);
  }
}
'@
$h=[F]::Find('Gold Miner')
Write-Output "hwnd=$h"
[F]::Force($h)
Start-Sleep -Milliseconds 500
$fg=[F]::GetForegroundWindow()
Write-Output ("foreground=" + $fg + " title=" + [F]::Title($fg))
