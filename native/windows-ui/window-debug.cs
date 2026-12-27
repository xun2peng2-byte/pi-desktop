// Inspect one project application's main window. No desktop capture, global
// keystrokes or pointer movement. Use the process and control IDs from inspect.
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class PiProjectWindow {
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr handle, IntPtr dc, uint options);
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int left, top, right, bottom; }
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] static extern IntPtr GetWindowDpiAwarenessContext(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    static Rect Bounds(IntPtr handle) {
        SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(handle));
        Rect result;
        if (!GetWindowRect(handle, out result)) throw new InvalidOperationException();
        return result;
    }
    [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr control);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr control, out uint pid);
    [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr control, int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetClassName(IntPtr control, StringBuilder text, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wParam, string text,
        uint flags, uint timeout, out IntPtr result);
    // Some older WinForms applications report every native control as a Pane.
    public static string NativeAction(IntPtr parent, IntPtr child, uint pid) {
        uint owner;
        if (child == IntPtr.Zero || !IsChild(parent, child) ||
            GetWindowThreadProcessId(child, out owner) == 0 || owner != pid) return "";
        var buf = new StringBuilder(256);
        GetClassName(child, buf, buf.Capacity);
        string name = buf.ToString().ToUpperInvariant();
        if (name.StartsWith("WINDOWSFORMS10.")) name = name.Split('.')[1];
        int style = GetWindowLongW(child, -16);
        if (name == "EDIT") {
            if ((style & 32) != 0) return "password";
            return (style & 2048) == 0 ? "fill" : "";
        }
        if (name != "BUTTON") return "";
        switch (style & 15) {
            case 0: case 1: return "invoke";
            case 2: case 3: case 5: case 6: return "toggle";
            case 4: case 9: return "select";
            case 11: return "invoke"; // BS_OWNERDRAW
            default: return "";
        }
    }
    public static void Apply(IntPtr parent, IntPtr child, uint pid, string action, string text) {
        if (NativeAction(parent, child, pid) != action) throw new InvalidOperationException();
        IntPtr result;
        bool fill = action == "fill";
        if (SendMessageTimeout(child, fill ? 12u : 245u, IntPtr.Zero,
                fill ? text : null, 2, 2000, out result) == IntPtr.Zero ||
                (fill && result == IntPtr.Zero)) throw new InvalidOperationException();
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
    public static string FinalPath(string name) {
        using (var file = File.Open(name, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
            var text = new StringBuilder(32768);
            uint size = GetFinalPathNameByHandle(file.SafeFileHandle, text, 32768, 0);
            if (size == 0 || size >= 32768) throw new IOException();
            return text.ToString();
        }
    }

    sealed class Request {
        public int pid { get; set; }
        public string cwd { get; set; }
        public string action { get; set; }
        public string @ref { get; set; }
        public string value { get; set; }
    }

    static readonly Dictionary<string, AutomationPattern> Patterns = new Dictionary<string, AutomationPattern> {
        { "invoke", InvokePattern.Pattern }, { "toggle", TogglePattern.Pattern },
        { "select", SelectionItemPattern.Pattern }, { "fill", ValuePattern.Pattern }
    };

    static int Fail(string code) { Console.Error.WriteLine(code); return 1; }

    static int Screenshot(AutomationElement window, IntPtr handle) {
        var rect = Bounds(handle);
        int width = rect.right - rect.left, height = rect.bottom - rect.top;
        if (width <= 0 || height <= 0 || (long)width * height > 16000000) return Fail("BAD_SIZE");
        using (var bitmap = new Bitmap(width, height))
        using (var stream = new MemoryStream()) {
            using (var graphics = Graphics.FromImage(bitmap)) {
                IntPtr dc = graphics.GetHdc();
                try {
                    // PW_RENDERFULLCONTENT works on Chromium. Standard WinForms
                    // controls need the normal WM_PRINT path to include children.
                    uint flags = window.Current.ClassName.StartsWith("Chrome_WidgetWin") ? 2u : 0u;
                    if (!PrintWindow(handle, dc, flags)) return Fail("NO_IMAGE");
                } finally { graphics.ReleaseHdc(dc); }
            }
            bitmap.Save(stream, ImageFormat.Png);
            Console.WriteLine(Convert.ToBase64String(stream.ToArray()));
        }
        return 0;
    }

    static bool ApplyPattern(AutomationElement node, Request request) {
        object pattern;
        if (!node.TryGetCurrentPattern(Patterns[request.action], out pattern)) return false;
        switch (request.action) {
            case "invoke": ((InvokePattern)pattern).Invoke(); break;
            case "toggle": ((TogglePattern)pattern).Toggle(); break;
            case "select": ((SelectionItemPattern)pattern).Select(); break;
            case "fill": ((ValuePattern)pattern).SetValue(request.value); break;
        }
        return true;
    }

    static int Run(Request request, Process process, JavaScriptSerializer json) {
        string root = @"\\?\" + request.cwd.TrimEnd('\\') + @"\";
        if (process.SessionId != Process.GetCurrentProcess().SessionId ||
            !FinalPath(process.MainModule.FileName).StartsWith(root, StringComparison.OrdinalIgnoreCase))
            return Fail("OUTSIDE_PROJECT");
        IntPtr handle = process.MainWindowHandle;
        if (handle == IntPtr.Zero) return Fail("NO_WINDOW");
        var window = AutomationElement.FromHandle(handle);
        if (window.Current.ProcessId != process.Id) return Fail("NO_WINDOW");
        if (request.action == "screenshot") return Screenshot(window, handle);
        bool inspect = request.action == "inspect";
        if (!inspect && !Patterns.ContainsKey(request.action)) return Fail("BAD_ACTION");
        var controls = new List<object>();
        var nodes = window.FindAll(TreeScope.Descendants, Automation.ControlViewCondition);
        string prefix = process.StartTime.Ticks + ".";
        foreach (AutomationElement node in nodes) {
            var info = node.Current;
            if (info.ProcessId != process.Id || info.IsPassword) continue;
            IntPtr child = (IntPtr)info.NativeWindowHandle;
            string native = NativeAction(handle, child, (uint)process.Id);
            if (native == "password") continue;
            string id = prefix + String.Join(".", node.GetRuntimeId());
            if (inspect) {
                var actions = new List<string>();
                foreach (var pair in Patterns) {
                    object pattern;
                    if (node.TryGetCurrentPattern(pair.Value, out pattern) &&
                        (pair.Key != "fill" || !((ValuePattern)pattern).Current.IsReadOnly)) actions.Add(pair.Key);
                }
                if (actions.Count == 0 && native.Length > 0) actions.Add(native);
                string label = info.Name ?? "";
                controls.Add(new { @ref = id, type = info.ControlType.ProgrammaticName.Replace("ControlType.", ""),
                    name = label.Substring(0, Math.Min(label.Length, 160)), enabled = info.IsEnabled, actions });
                if (controls.Count >= 160) break;
            } else if (request.@ref == id && info.IsEnabled) {
                if (!ApplyPattern(node, request)) {
                    if (native != request.action) return Fail("STALE_CONTROL");
                    Apply(handle, child, (uint)process.Id, native, request.value);
                }
                Console.WriteLine("ok");
                return 0;
            }
        }
        if (!inspect) return Fail("STALE_CONTROL");
        Console.WriteLine(json.Serialize(controls));
        return 0;
    }

    [MTAThread]
    public static int Main() {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        try {
            var json = new JavaScriptSerializer();
            var request = json.Deserialize<Request>(Console.ReadLine());
            using (var process = Process.GetProcessById(request.pid)) return Run(request, process, json);
        } catch (ElementNotAvailableException) { return Fail("STALE_CONTROL"); }
        catch (Exception) { return Fail("NOT_AVAILABLE"); }
    }
}
