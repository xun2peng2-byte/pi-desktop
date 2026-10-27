param([string]$Out='E:\pycharmProjects\pi-desktop\.gm_re\play.png',[int]$X=0,[int]$Y=0)
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public class Y {
  public delegate bool Cb(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Cb c, IntPtr l);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f,uint dx,uint dy,uint d,UIntPtr e);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h,out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h,ref POINT p);
  [StructLayout(LayoutKind.Sequential)] public struct RECT{public int L,T,R,B;}
  [StructLayout(LayoutKind.Sequential)] public struct POINT{public int X,Y;}
  public static IntPtr Find(string m){IntPtr f=IntPtr.Zero;
    EnumWindows((h,l)=>{var t=new StringBuilder(400);GetWindowTextW(h,t,400);if(IsWindowVisible(h)&&t.ToString().Contains(m)){f=h;return false;}return true;},IntPtr.Zero);
    return f;}
  public static void Force(IntPtr h){
    uint pid; uint fg=GetWindowThreadProcessId(GetForegroundWindow(),out pid);
    uint me=GetCurrentThreadId();
    AttachThreadInput(me,fg,true);
    ShowWindow(h,9); BringWindowToTop(h); SetActiveWindow(h); SetForegroundWindow(h); SetFocus(h);
    AttachThreadInput(me,fg,false);
  }
  public static void Click(int x,int y){
    SetCursorPos(x,y); System.Threading.Thread.Sleep(100);
    mouse_event(0x0002,0,0,0,UIntPtr.Zero); System.Threading.Thread.Sleep(60);
    mouse_event(0x0004,0,0,0,UIntPtr.Zero);
  }
}
'@
$h=[Y]::Find('Gold Miner')
[Y]::Force($h)
Start-Sleep -Milliseconds 600
if($X -gt 0 -or $Y -gt 0){ [Y]::Click($X,$Y); Start-Sleep -Milliseconds 900 }
$r=New-Object Y+RECT; [Y]::GetClientRect($h,[ref]$r)|Out-Null
$p=New-Object Y+POINT; [Y]::ClientToScreen($h,[ref]$p)|Out-Null
$w=$r.R-$r.L; $ht=$r.B-$r.T
$bmp=New-Object System.Drawing.Bitmap $w,$ht
$g=[System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($p.X,$p.Y,0,0,$bmp.Size)
$bmp.Save($Out); $g.Dispose(); $bmp.Dispose()
Write-Output "fg=$([Y]::GetForegroundWindow()) game=$h size=${w}x${ht}"
