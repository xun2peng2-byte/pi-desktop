Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public class C {
  public delegate bool Cb(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int val, int sz);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  public static IntPtr Find(string m){IntPtr f=IntPtr.Zero;
    EnumWindows((h,l)=>{var t=new StringBuilder(400);GetWindowTextW(h,t,400);if(IsWindowVisible(h)&&t.ToString().Contains(m)){f=h;return false;}return true;},IntPtr.Zero);
    return f;}
  public static string Info(IntPtr h){
    int cloaked=-1; DwmGetWindowAttribute(h,14,out cloaked,4);   // DWMWA_CLOAKED
    int style=GetWindowLong(h,-16);
    return "cloaked="+cloaked+" visible="+IsWindowVisible(h)+" style=0x"+style.ToString("X8")+" iconic="+((style&0x20000000)!=0);
  }
}
'@
$h=[C]::Find('Gold Miner')
Write-Output ("hwnd="+$h+" " + [C]::Info($h))
