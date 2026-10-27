param([string]$Out='E:\pycharmProjects\pi-desktop\.gm_re\flush.png')
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public class Z {
  public delegate bool Cb(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("dwmapi.dll")] public static extern int DwmFlush();
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h,out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h,ref POINT p);
  [StructLayout(LayoutKind.Sequential)] public struct RECT{public int L,T,R,B;}
  [StructLayout(LayoutKind.Sequential)] public struct POINT{public int X,Y;}
  public static IntPtr Find(string m){IntPtr f=IntPtr.Zero;
    EnumWindows((h,l)=>{var t=new StringBuilder(400);GetWindowTextW(h,t,400);if(IsWindowVisible(h)&&t.ToString().Contains(m)){f=h;return false;}return true;},IntPtr.Zero);
    return f;}
}
'@
$h=[Z]::Find('Gold Miner')
for($i=0;$i -lt 3;$i++){ [Z]::DwmFlush() | Out-Null; Start-Sleep -Milliseconds 100 }
$r=New-Object Z+RECT; [Z]::GetClientRect($h,[ref]$r)|Out-Null
$p=New-Object Z+POINT; [Z]::ClientToScreen($h,[ref]$p)|Out-Null
$w=$r.R-$r.L; $ht=$r.B-$r.T
$bmp=New-Object System.Drawing.Bitmap $w,$ht
$g=[System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($p.X,$p.Y,0,0,$bmp.Size)
$bmp.Save($Out); $g.Dispose(); $bmp.Dispose()
Write-Output "flushed+captured"
