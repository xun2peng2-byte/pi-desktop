Add-Type @'
using System;using System.Runtime.InteropServices;
public class A {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public static void Tap(byte v){ keybd_event(v,0,0,UIntPtr.Zero); System.Threading.Thread.Sleep(50); keybd_event(v,0,2,UIntPtr.Zero); System.Threading.Thread.Sleep(50);}
  public static void AltTab(){ keybd_event(0x12,0,0,UIntPtr.Zero); Tap(0x09); keybd_event(0x12,0,2,UIntPtr.Zero); System.Threading.Thread.Sleep(700);}
}
'@
[A]::AltTab
Start-Sleep -Milliseconds 900
[A]::AltTab
Write-Output "alttab x2"
