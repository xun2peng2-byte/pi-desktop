Add-Type @'
using System;using System.Text;using System.Collections.Generic;using System.Runtime.InteropServices;
public class AW {
  public delegate bool Cb(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int val, int sz);
  [StructLayout(LayoutKind.Sequential)] public struct RECT{public int L,T,R,B;}
  public static List<string> All(){
    var r=new List<string>();
    EnumWindows((h,l)=>{
      uint pid; GetWindowThreadProcessId(h,out pid);
      var cls=new StringBuilder(200); GetClassNameW(h,cls,200);
      var t=new StringBuilder(300); GetWindowTextW(h,t,300);
      RECT rc; GetWindowRect(h,out rc);
      int cl=-1; DwmGetWindowAttribute(h,14,out cl,4);
      r.Add(pid+"|"+h+"|vis="+IsWindowVisible(h)+"|cloak="+cl+"|"+cls+"|"+t+"|"+rc.L+","+rc.T+","+rc.R+","+rc.B);
      return true;}, IntPtr.Zero);
    return r;
  }
}
'@
$pids=@(40752,29280,31196,27364)
[AW]::All() | Where-Object { $p=($_ -split '\|')[0]; $pids -contains [int]$p } | Where-Object { $_ -notmatch '\|vis=False\|cloak=-1\|Chrome_.*\|$' -or $_ -match 'Chrome_WidgetWin_1' }
