param([string]$Out='E:\pycharmProjects\pi-desktop\.gm_re\pw.png',[int]$X=-1,[int]$Y=-1)
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public class Q {
  public delegate bool Cb(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetWindowDC(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h,out RECT r);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,uint m,IntPtr w,IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT{public int L,T,R,B;}
  public static IntPtr Find(string m){
    IntPtr f=IntPtr.Zero;
    EnumWindows((h,l)=>{var t=new StringBuilder(400);GetWindowTextW(h,t,400);if(IsWindowVisible(h)&&t.ToString().Contains(m)){f=h;return false;}return true;},IntPtr.Zero);
    return f;
  }
  public static void ClickAt(IntPtr h,int x,int y){
    PostMessage(h,0x0200,IntPtr.Zero,(IntPtr)((y<<16)|(x&0xFFFF)));            // WM_MOUSEMOVE
    System.Threading.Thread.Sleep(50);
    PostMessage(h,0x0201,(IntPtr)1,(IntPtr)((y<<16)|(x&0xFFFF)));               // WM_LBUTTONDOWN
    System.Threading.Thread.Sleep(60);
    PostMessage(h,0x0202,IntPtr.Zero,(IntPtr)((y<<16)|(x&0xFFFF)));             // WM_LBUTTONUP
  }
}
'@
$h=[Q]::Find('Gold Miner')
$r=New-Object Q+RECT; [Q]::GetClientRect($h,[ref]$r)|Out-Null
if($X -ge 0){ [Q]::ClickAt($h,$X,$Y) | Out-Null; Write-Output "posted click $X,$Y" ; Start-Sleep -Milliseconds 800 }
$bmp=New-Object System.Drawing.Bitmap ($r.R-$r.L),($r.B-$r.T)
$g=[System.Drawing.Graphics]::FromImage($bmp)
$hdc=$g.GetHdc()
[Q]::PrintWindow($h,$hdc,2)|Out-Null   # PW_RENDERFULLCONTENT
$g.ReleaseHdc($hdc); $g.Dispose()
$bmp.Save($Out); $bmp.Dispose()
Write-Output "saved $Out"
