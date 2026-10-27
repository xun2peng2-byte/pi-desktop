param([string]$Out='E:\pycharmProjects\pi-desktop\.gm_re\shot.png',[string]$Match='Gold Miner')
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public class W {
  public delegate bool Cb(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int n);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h,out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h,ref POINT p);
  [StructLayout(LayoutKind.Sequential)] public struct RECT{public int L,T,R,B;}
  [StructLayout(LayoutKind.Sequential)] public struct POINT{public int X,Y;}
  public static IntPtr Find(string m){
    IntPtr found=IntPtr.Zero;
    EnumWindows((h,l)=>{
      var t=new StringBuilder(512); GetWindowTextW(h,t,512);
      if(IsWindowVisible(h) && t.ToString().Contains(m)){found=h;return false;}
      return true;}, IntPtr.Zero);
    return found;
  }
}
'@
$h=[W]::Find($Match)
if($h -eq [IntPtr]::Zero){Write-Output "NOWIN";exit 1}
[W]::ShowWindow($h,9)|Out-Null
[W]::SetForegroundWindow($h)|Out-Null
Start-Sleep -Milliseconds 800
$r=New-Object W+RECT; [W]::GetClientRect($h,[ref]$r)|Out-Null
$p=New-Object W+POINT; [W]::ClientToScreen($h,[ref]$p)|Out-Null
$w=$r.R-$r.L; $ht=$r.B-$r.T
Write-Output "client ${w}x${ht} at $($p.X),$($p.Y)"
$bmp=New-Object System.Drawing.Bitmap $w,$ht
$g=[System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($p.X,$p.Y,0,0,$bmp.Size)
$bmp.Save($Out); $g.Dispose(); $bmp.Dispose()
