// Read fixed commands from the parent process, never from a socket. No power
// plan changes, global hooks, simulated input or workstation lock are needed.
using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public sealed class PiRemoteDisplay : NativeWindow
{
    static Guid DisplayStatus = new Guid("2B84C20E-AD23-4DDF-93DB-05FFBD7EFCA5");
    const int WM_POWERBROADCAST = 0x218, PBT_POWERSETTINGCHANGE = 0x8013;
    const int WM_SYSCOMMAND = 0x112, SC_MONITORPOWER = 0xF170, Stop = 0x8001;

    [DllImport("user32.dll")]
    static extern IntPtr RegisterPowerSettingNotification(IntPtr window, ref Guid setting, int flags);
    [DllImport("user32.dll")]
    static extern bool UnregisterPowerSettingNotification(IntPtr registration);
    [DllImport("user32.dll", EntryPoint = "PostMessageW")]
    static extern bool PostMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")]
    static extern uint SetThreadExecutionState(uint flags);

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == Stop) { Application.ExitThread(); return; }
        if (m.Msg == WM_POWERBROADCAST && m.WParam.ToInt64() == PBT_POWERSETTINGCHANGE
            && m.LParam != IntPtr.Zero && Marshal.ReadInt32(m.LParam, 16) == 4
            && DisplayStatus.Equals(Marshal.PtrToStructure(m.LParam, typeof(Guid))))
        {
            int state = Marshal.ReadInt32(m.LParam, 20);
            Console.WriteLine(state == 0 ? "off" : state == 1 ? "on" : "dim");
        }
        // DefWindowProc handles SC_MONITORPOWER on our own hidden window.
        base.WndProc(ref m);
    }

    void ReadCommands()
    {
        try {
            string line;
            while ((line = Console.ReadLine()) != null) {
                if (line != "off" && line != "on") continue;
                if (line == "on") SetThreadExecutionState(2); // One-shot ES_DISPLAY_REQUIRED.
                if (!PostMessage(Handle, WM_SYSCOMMAND, (IntPtr)SC_MONITORPOWER,
                    (IntPtr)(line == "off" ? 2 : -1))) break;
            }
        } catch (System.IO.IOException) {
            // Parent closed the pipe.
        } finally {
            PostMessage(Handle, Stop, IntPtr.Zero, IntPtr.Zero);
        }
    }

    [STAThread]
    public static void Main()
    {
        var window = new PiRemoteDisplay();
        window.CreateHandle(new CreateParams());
        var registration = RegisterPowerSettingNotification(window.Handle, ref DisplayStatus, 0);
        try {
            if (registration == IntPtr.Zero) throw new InvalidOperationException();
            Console.WriteLine("ready");
            new Thread(window.ReadCommands) { IsBackground = true }.Start();
            Application.Run();
        } finally {
            if (registration != IntPtr.Zero) UnregisterPowerSettingNotification(registration);
            window.DestroyHandle();
        }
    }
}
