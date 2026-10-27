param([string]$Keys='shift+tab')
Add-Type @'
using System;using System.Runtime.InteropServices;
public class K {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public static void Down(byte v){ keybd_event(v,0,0,UIntPtr.Zero); }
  public static void Up(byte v){ keybd_event(v,0,2,UIntPtr.Zero); }
  public static void Tap(byte v){ Down(v); System.Threading.Thread.Sleep(40); Up(v); System.Threading.Thread.Sleep(60);}
}
'@
switch($Keys){
  'shift+tab' { [K]::Down(0x10); [K]::Tap(0x09); [K]::Up(0x10) }
  'esc' { [K]::Tap(0x1B) }
  'space' { [K]::Tap(0x20) }
  'enter' { [K]::Tap(0x0D) }
}
Write-Output "sent $Keys"
