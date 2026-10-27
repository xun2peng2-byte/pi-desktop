Add-Type @'
using System;using System.Text;using System.Collections.Generic;using System.Runtime.InteropServices;
public class SW {
  public delegate bool Cb(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT{public int L,T,R,B;}
  public static List<string> All(uint want){
    var r=new List<string>();
    EnumWindows((h,l)=>{ uint pid; GetWindowThreadProcessId(h,out pid); if(pid!=want) return true;
      var cls=new StringBuilder(200); GetClassNameW(h,cls,200);
      var t=new StringBuilder(300); GetWindowTextW(h,t,300);
      RECT rc; GetWindowRect(h,out rc);
      r.Add(h+"|vis="+IsWindowVisible(h)+"|"+cls+"|"+t+"|"+rc.L+","+rc.T+","+rc.R+","+rc.B);
      return true;}, IntPtr.Zero);
    return r;
  }
}
'@
$pidSteam=(Get-Process steam | Select-Object -First 1).Id
Write-Output ("steam pid " + $pidSteam)
[SW]::All([uint32]$pidSteam)
