Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public class N {
  public delegate bool Cb(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int n);
  public static IntPtr Find(string m){IntPtr f=IntPtr.Zero;
    EnumWindows((h,l)=>{var t=new StringBuilder(400);GetWindowTextW(h,t,400);if(IsWindowVisible(h)&&t.ToString().Contains(m)){f=h;return false;}return true;},IntPtr.Zero);
    return f;}
}
'@
$h=[N]::Find('Gold Miner')
[N]::ShowWindow($h,6)|Out-Null   # minimize
Start-Sleep -Milliseconds 800
[N]::ShowWindow($h,9)|Out-Null   # restore
Start-Sleep -Milliseconds 300
[N]::ShowWindow($h,3)|Out-Null   # maximize
Write-Output "resized"
