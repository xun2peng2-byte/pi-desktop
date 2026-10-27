Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public class P {
  [StructLayout(LayoutKind.Sequential)] public struct POINT{public int X,Y;}
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint ga);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT{public int L,T,R,B;}
  public static string Desc(IntPtr h){
    var t=new StringBuilder(300); GetWindowTextW(h,t,300);
    var c=new StringBuilder(300); GetClassNameW(h,c,300);
    uint pid; GetWindowThreadProcessId(h,out pid);
    RECT r; GetWindowRect(h,out r);
    IntPtr root=GetAncestor(h,2);
    return "hwnd="+h+" pid="+pid+" class="+c+" title="+t+" rect="+r.L+","+r.T+","+r.R+","+r.B+" root="+root;
  }
}
'@
[P]::SetCursorPos(1400,745) | Out-Null
Start-Sleep -Milliseconds 200
$p=New-Object P+POINT; [P]::GetCursorPos([ref]$p) | Out-Null
$w=[P]::WindowFromPoint($p)
Write-Output ("cursor=" + $p.X + "," + $p.Y)
Write-Output ("under=" + [P]::Desc($w))
Write-Output ("fg=" + [P]::Desc([P]::GetForegroundWindow()))
