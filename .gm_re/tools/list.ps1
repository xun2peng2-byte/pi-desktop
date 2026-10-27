Add-Type @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class E {
  public delegate bool Cb(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  public static List<string> All(){
    var r=new List<string>();
    EnumWindows((h,l)=>{
      uint pid; GetWindowThreadProcessId(h,out pid);
      var t=new StringBuilder(512); GetWindowTextW(h,t,512);
      var c=new StringBuilder(256); GetClassNameW(h,c,256);
      if(IsWindowVisible(h) && t.Length>0) r.Add(pid+"|"+h+"|"+c+"|"+t);
      return true;}, IntPtr.Zero);
    return r;
  }
}
'@
[E]::All() | Where-Object { $_ -match '^\d+\|' } | ForEach-Object { $_ }
