#requires -Version 5.1
<#
    黄金矿工：经典版  —— 屏幕识别型辅助（叠加层 + 自动出手）

    用法
      1) Steam 里把游戏跑起来（窗口化/无边框全屏都行）
      2) 双击 启动辅助.bat
      3) 游戏画面上会直接盖出：瞄准线、每个矿物的类别圈、这一钩会抓到谁、"自动"指示灯

    热键
      F7   显示 / 隐藏叠加层
      F8   自动出手 开 / 关（关掉后只剩提示，不点鼠标）
      F9   只抓值钱的（开：忽略石头骨头；关：什么都抓）
      F10  退出

    校准 / 自检
      powershell -ExecutionPolicy Bypass -File GoldMinerAssist.ps1 -SelfTest
          合成一张假画面跑一遍识别，逐条打印断言结果（改代码后先跑这个）
      powershell -ExecutionPolicy Bypass -File GoldMinerAssist.ps1 -AnalyzePng 截图.png
          打印识别到的泥土区、绞盘、绳子角度、矿物清单
      powershell -ExecutionPolicy Bypass -File GoldMinerAssist.ps1 -RenderPng 截图.png
          把识别结果画到 preview.png，圈得准不准一眼能看

    设计要点
      - 不做任何"固定像素比例"的假设：泥土区（暖色大块）先被找出来，
        绞盘 = 泥土区上沿正中；绳子 = 从绞盘出发、与局部背景反差最大的那条长直线。
      - 反差用"粗背景亮度"比较，不吃美术配色（换皮/换分辨率都不用重调）。
      - 只用屏幕像素 + 鼠标点击，不碰游戏内存、不改游戏文件。
#>
param(
    [string]$AnalyzePng = '',
    [string]$RenderPng = '',
    [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class Ore {
    public int Kind;              // 0 金 1 钻石 2 石头 3 骨头 4 炸药
    public double X, Y, R, Area;
    public double Value, Weight;
    public double Dist, Angle;
    public bool OnRay;
    public static string Name(int k) {
        switch (k) { case 0: return "金"; case 1: return "钻"; case 2: return "石"; case 3: return "骨"; case 4: return "药"; }
        return "?";
    }
}

public class Scene {
    public int FW, FH;
    public bool StageFound;
    public int Left, Right, Top, Bottom;     // 泥土区
    public double PivotX, PivotY;            // 绞盘
    public bool RopeOk;
    public double RopeScore, RopeCover, RopeLenPx;

    public double AimAngle, HookX, HookY, RopeLen;
    public bool Ready;                       // 钩子在家（可以出手）
    public List<Ore> Ores = new List<Ore>();
    public Ore ShotHit;                      // 这一钩会抓到谁（预测）
    public Ore Best;                         // 当前最优目标（按性价比）
    public bool ShootNow;
}

public class GM {
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr h, uint a);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);

    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }

    // 识别参数（要调就调这几行）
    const int    Step        = 2;      // 降采样步长
    const int    Block       = 16;     // 背景块大小（降采样后）
    const int    MidContrast = 30;     // 绳子判定：与背景亮度差
    const double AngleStep   = 0.5;    // 扫角步长（度）
    const double RayTol      = 0.75;   // 命中判定：射线离矿物中心 < R*该系数
    const double ReadyRatio  = 0.45;   // 绳长 < 泥土深度*该值 = 在摆（就绪）；再长就是甩出去了
    const int    ClickCoolMs = 260;

    // ---------- 抓帧 ----------
    public static Bitmap Grab(Rectangle r) {
        if (r.Width < 64 || r.Height < 64) return null;
        Bitmap b = new Bitmap(r.Width, r.Height, PixelFormat.Format32bppArgb);
        using (Graphics g = Graphics.FromImage(b))
            g.CopyFromScreen(r.X, r.Y, 0, 0, new Size(r.Width, r.Height), CopyPixelOperation.SourceCopy);
        return b;
    }

    public static bool GameRect(out IntPtr hwnd, out Rectangle rect) {
        hwnd = IntPtr.Zero; rect = Rectangle.Empty;
        foreach (System.Diagnostics.Process p in System.Diagnostics.Process.GetProcessesByName("GoldMiner")) {
            IntPtr h = p.MainWindowHandle;
            if (h == IntPtr.Zero) continue;
            RECT r; GetClientRect(h, out r);
            if (r.R <= 64 || r.B <= 64) continue;
            POINT pt = new POINT(); pt.X = 0; pt.Y = 0;
            ClientToScreen(h, ref pt);
            hwnd = h;
            rect = new Rectangle(pt.X, pt.Y, r.R, r.B);
            return true;
        }
        return false;
    }

    // ---------- 识别 ----------
    public static Scene Analyze(Bitmap src) {
        int fw = src.Width, fh = src.Height;
        Scene s = new Scene();
        s.FW = fw; s.FH = fh;

        int w = fw / Step, h = fh / Step;
        if (w < 64 || h < 64) return s;

        int[] lum = new int[w * h];
        byte[] rbuf = new byte[w * h], gbuf = new byte[w * h], bbuf = new byte[w * h];

        BitmapData fd = src.LockBits(new Rectangle(0, 0, fw, fh), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        byte[] src4 = new byte[fd.Stride * fh];
        Marshal.Copy(fd.Scan0, src4, 0, src4.Length);
        int stride = fd.Stride;
        src.UnlockBits(fd);

        for (int y = 0; y < h; y++) {
            int sy = y * Step;
            for (int x = 0; x < w; x++) {
                int i = sy * stride + x * Step * 4;
                byte b = src4[i], g = src4[i + 1], r = src4[i + 2];
                int k = y * w + x;
                rbuf[k] = r; gbuf[k] = g; bbuf[k] = b;
                lum[k] = (r * 299 + g * 587 + b * 114) / 1000;
            }
        }

        // 粗背景亮度：块内均值，用来做"相对反差"，不吃美术配色
        int bw = (w + Block - 1) / Block, bh = (h + Block - 1) / Block;
        int[] bgl = new int[bw * bh];
        int[] bgc = new int[bw * bh];
        for (int y = 0; y < h; y++) {
            int by = y / Block;
            for (int x = 0; x < w; x++) {
                int bi = by * bw + x / Block;
                bgl[bi] += lum[y * w + x]; bgc[bi]++;
            }
        }
        for (int i = 0; i < bgl.Length; i++) if (bgc[i] > 0) bgl[i] /= bgc[i];

        // 1) 泥土区：暖色（偏红）且不亮不暗的大块，占满舞台宽度
        bool[] dirt = new bool[w * h];
        for (int k = 0; k < w * h; k++) {
            int r = rbuf[k], g = gbuf[k], b = bbuf[k];
            int l = lum[k];
            dirt[k] = (r - b > 14) && (r - g > -6) && l > 30 && l < 195;
        }
        int[] rowCnt = new int[h];
        for (int y = 0; y < h; y++) { int c = 0; for (int x = 0; x < w; x++) if (dirt[y * w + x]) c++; rowCnt[y] = c; }

        int bestTop = -1, bestBot = -1, run = 0, runTop = 0, need = (int)(w * 0.55);
        for (int y = 0; y < h; y++) {
            if (rowCnt[y] >= need) { if (run == 0) runTop = y; run++; if (run > bestBot - bestTop) { bestTop = runTop; bestBot = y; } }
            else run = 0;
        }
        if (bestTop >= 0 && bestBot - bestTop > h * 0.15 && bestTop > h * 0.05) {
            s.StageFound = true;
            s.Top = bestTop; s.Bottom = bestBot;
            int half = (bestBot - bestTop) / 2;
            int lft = w - 1, rgt = 0;
            for (int x = 0; x < w; x++) {
                int c = 0;
                for (int y = bestTop; y <= bestBot; y++) if (dirt[y * w + x]) c++;
                if (c > half) { if (x < lft) lft = x; if (x > rgt) rgt = x; }
            }
            if (rgt > lft + w * 0.2) { s.Left = lft; s.Right = rgt; }
            else { s.Left = 0; s.Right = w - 1; }
        } else {
            s.Top = (int)(h * 0.42); s.Bottom = h - 1; s.Left = 0; s.Right = w - 1;
        }
        s.PivotX = (s.Left + s.Right) / 2.0;
        s.PivotY = s.Top;

        // 2) 绳子：从绞盘向下扫（原分辨率），找"与背景反差持续最久"的那条直线
        double pivotFx = s.PivotX * Step, pivotFy = s.PivotY * Step;
        double dirtDepth = (s.Bottom - s.Top) * (double)Step;
        double maxR = Math.Min(dirtDepth * 1.05, fh * 1.4);
        double bestScore = 0, bestDeg = 0, bestEnd = 0, bestCover = 0, bestHookX = 0, bestHookY = 0;
        for (double deg = -84; deg <= 84.01; deg += AngleStep) {
            double rad = deg * Math.PI / 180.0;
            double ux = Math.Sin(rad), uy = Math.Cos(rad);
            int hits = 0, last = 0, firstHit = -1, gaps = 0, prevHit = -1;
            for (int r = 5; r < maxR; r += 2) {
                bool hit = false;
                for (int o = -2; o <= 2 && !hit; o++) {          // 横向±2px，容忍细线台阶与抗锯齿
                    int fx = (int)(pivotFx + ux * r - uy * o);
                    int fy = (int)(pivotFy + uy * r + ux * o);
                    if (fx < 2 || fy < 2 || fx >= fw - 2 || fy >= fh - 2) continue;
                    int i = fy * stride + fx * 4;
                    int l = (src4[i + 2] * 299 + src4[i + 1] * 587 + src4[i] * 114) / 1000;
                    int bg = bgl[(fy / Step / Block) * bw + fx / Step / Block];
                    if (Math.Abs(l - bg) >= MidContrast) hit = true;
                }
                if (hit) {
                    if (firstHit < 0) firstHit = r;
                    if (prevHit > 0 && r - prevHit > 6) gaps++;
                    hits++; last = r; prevHit = r;
                }
            }
            if (firstHit < 0 || firstHit > 40 || hits < 12) continue;
            // 分数：打得越远越好；起点晚、中间断裂扣分（细线有锯齿，允许小断口）
            double cover = hits / (double)Math.Max(1, (last - firstHit) / 2 + 1);
            double score = hits * cover - firstHit * 0.6 - gaps * 4.0;
            if (score > bestScore) {
                bestScore = score; bestDeg = deg; bestEnd = last; bestCover = cover;
                bestHookX = pivotFx + ux * last; bestHookY = pivotFy + uy * last;
            }
        }
        s.RopeScore = bestScore; s.RopeCover = bestCover; s.RopeLenPx = bestEnd;
        if (bestScore > 20 && bestCover > 0.6 && bestEnd > fh * 0.06) {
            s.RopeOk = true;
            s.AimAngle = bestDeg;
            s.RopeLen = bestEnd / Step;
            s.HookX = bestHookX / Step; s.HookY = bestHookY / Step;
            s.Ready = bestEnd < dirtDepth * ReadyRatio;
        }

        // 3) 矿物分类（土区内部）
        bool[] mGold = new bool[w * h];
        bool[] mDia = new bool[w * h];
        bool[] mRock = new bool[w * h];
        bool[] mBone = new bool[w * h];
        bool[] mTnt = new bool[w * h];
        for (int y = Math.Max(0, s.Top); y <= Math.Min(h - 1, s.Bottom); y++) {
            for (int x = 0; x < w; x++) {
                int k = y * w + x;
                int r = rbuf[k], g = gbuf[k], b = bbuf[k];
                int mx = Math.Max(r, Math.Max(g, b)), mn = Math.Min(r, Math.Min(g, b));
                int sat = mx == 0 ? 0 : (mx - mn) * 100 / mx;
                int l = lum[k];
                if (r - b > 55 && r > 120 && g > 85 && r - g > 12 && sat > 45) mGold[k] = true;
                else if (r - g > 70 && r > 120 && g < 110 && sat > 55) mTnt[k] = true;
                else if (l > 205 && sat < 32) mDia[k] = true;
                else if (l > 165 && sat < 22) mBone[k] = true;
                else if (l > 55 && l < 165 && sat < 18) mRock[k] = true;
            }
        }
        Collect(mGold, w, h, s, 0);
        Collect(mDia, w, h, s, 1);
        Collect(mRock, w, h, s, 2);
        Collect(mBone, w, h, s, 3);
        Collect(mTnt, w, h, s, 4);

        // 去重：重叠的保留优先级高的一类（钻 > 金 > 药 > 骨 > 石）
        int[] prio = new int[] { 4, 5, 3, 2, 1 };
        List<Ore> keep = new List<Ore>();
        for (int a = 0; a < s.Ores.Count; a++) {
            bool drop = false;
            for (int b2 = 0; b2 < s.Ores.Count; b2++) {
                if (a == b2) continue;
                Ore p = s.Ores[a], q = s.Ores[b2];
                double d = Math.Sqrt((p.X - q.X) * (p.X - q.X) + (p.Y - q.Y) * (p.Y - q.Y));
                if (d < Math.Min(p.R, q.R) * 0.7 && prio[q.Kind] > prio[p.Kind]) { drop = true; break; }
            }
            if (!drop) keep.Add(s.Ores[a]);
        }
        s.Ores = keep;

        foreach (Ore o in s.Ores) {
            o.Dist = Math.Sqrt((o.X - s.PivotX) * (o.X - s.PivotX) + (o.Y - s.PivotY) * (o.Y - s.PivotY));
            o.Angle = Math.Atan2(o.X - s.PivotX, o.Y - s.PivotY) * 180.0 / Math.PI;
        }

        // 4) 这一钩会抓到谁：沿瞄准线走，第一个碰到的矿物
        if (s.RopeOk) {
            for (int r = 10; r < maxR; r += 1) {
                double x = s.PivotX + Math.Sin(s.AimAngle * Math.PI / 180.0) * r;
                double y = s.PivotY + Math.Cos(s.AimAngle * Math.PI / 180.0) * r;
                Ore found = null; double bd = double.MaxValue;
                foreach (Ore o in s.Ores) {
                    double d = Math.Sqrt((o.X - x) * (o.X - x) + (o.Y - y) * (o.Y - y));
                    if (d < o.R * RayTol && d < bd) { bd = d; found = o; }
                }
                if (found != null) { s.ShotHit = found; found.OnRay = true; break; }
            }
        }

        // 5) 最优目标：性价比 = 价值 / (距离 * 重量)
        foreach (Ore o in s.Ores) {
            if (o.Kind == 4) continue;
            double sc = o.Value / Math.Max(1.0, o.Dist * o.Weight);
            if (s.Best == null || sc > s.Best.Value / Math.Max(1.0, s.Best.Dist * s.Best.Weight)) s.Best = o;
        }

        s.ShootNow = s.RopeOk && s.Ready && s.ShotHit != null && s.ShotHit.Kind != 4;
        return s;
    }

    static void Collect(bool[] m, int w, int h, Scene s, int kind) {
        bool[] seen = new bool[w * h];
        int[] q = new int[w * h];
        double minArea = w * h * 0.00006;
        double maxArea = w * h * 0.030;
        for (int i = 0; i < w * h; i++) {
            if (!m[i] || seen[i]) continue;
            int head = 0, tail = 0;
            q[tail++] = i; seen[i] = true;
            long sx = 0, sy = 0; int n = 0;
            int minX = w, maxX = -1, minY = h, maxY = -1;
            while (head < tail) {
                int cur = q[head++];
                int cx = cur % w, cy = cur / w;
                sx += cx; sy += cy; n++;
                if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
                if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
                for (int d = 0; d < 4; d++) {
                    int nx = cx + (d == 0 ? 1 : d == 1 ? -1 : 0);
                    int ny = cy + (d == 2 ? 1 : d == 3 ? -1 : 0);
                    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                    int ni = ny * w + nx;
                    if (m[ni] && !seen[ni]) { seen[ni] = true; q[tail++] = ni; }
                }
            }
            if (n < minArea || n > maxArea) continue;
            int bw = maxX - minX + 1, bh = maxY - minY + 1;
            if (bw < 5 || bh < 5) continue;
            if (bw > bh * 2.6 || bh > bw * 2.6) continue;
            if (n / (double)(bw * bh) < 0.42) continue;
            Ore o = new Ore();
            o.Kind = kind;
            o.X = (double)sx / n; o.Y = (double)sy / n; o.Area = n;
            o.R = Math.Sqrt(n / Math.PI);
            double px = o.R * Step;                       // 换算回原分辨率
            switch (kind) {
                case 0:  // 金：按体积估值
                    if (px < 13) { o.Value = 100; o.Weight = 1.0; }
                    else if (px < 24) { o.Value = 250; o.Weight = 1.3; }
                    else { o.Value = 500; o.Weight = 1.7; }
                    break;
                case 1: o.Value = 600; o.Weight = 0.85; break;   // 钻石
                case 2: o.Value = 18;  o.Weight = 2.2;  break;   // 石头（重）
                case 3: o.Value = 6;   o.Weight = 1.4;  break;   // 骨头
                case 4: o.Value = 0;   o.Weight = 0.1;  break;   // 炸药：别碰
            }
            s.Ores.Add(o);
        }
    }

    // ---------- 画 ----------
    public static void Draw(Graphics g, Scene s, int w, int h) {
        double kx = w / (double)s.FW, ky = h / (double)s.FH;
        double sc = w / (double)s.FW;                      // 识别坐标(降采样) → 屏幕
        using (Font font = new Font("Microsoft YaHei", 11f, FontStyle.Bold)) {
            if (s.RopeOk) {
                double rad = s.AimAngle * Math.PI / 180.0;
                double ux = Math.Sin(rad), uy = Math.Cos(rad);
                double tMax = 4000;
                if (ux > 0.001) tMax = Math.Min(tMax, (s.FW / Step - s.PivotX) / ux);
                if (ux < -0.001) tMax = Math.Min(tMax, (0 - s.PivotX) / ux);
                if (uy > 0.001) tMax = Math.Min(tMax, (s.FH / Step - s.PivotY) / uy);
                float x1 = (float)(s.PivotX * Step * kx), y1 = (float)(s.PivotY * Step * ky);
                float x2 = (float)((s.PivotX + ux * tMax) * Step * kx), y2 = (float)((s.PivotY + uy * tMax) * Step * ky);
                using (Pen glow = new Pen(Color.FromArgb(60, 0, 255, 120), 12f)) g.DrawLine(glow, x1, y1, x2, y2);
                using (Pen line = new Pen(s.Ready ? Color.Lime : Color.Gray, 2.5f)) g.DrawLine(line, x1, y1, x2, y2);
                using (Brush bp = new SolidBrush(Color.DeepSkyBlue))
                    g.FillEllipse(bp, (float)(s.PivotX * Step * kx) - 4, (float)(s.PivotY * Step * ky) - 4, 8, 8);
            }
            foreach (Ore o in s.Ores) {
                Color c; string name = Ore.Name(o.Kind);
                switch (o.Kind) {
                    case 0: c = Color.Gold; break;
                    case 1: c = Color.Cyan; break;
                    case 2: c = Color.Silver; break;
                    case 3: c = Color.Wheat; break;
                    default: c = Color.Red; break;
                }
                float cx = (float)(o.X * Step * kx), cy = (float)(o.Y * Step * ky);
                float rr = (float)(o.R * Step * kx * 1.15);
                bool hot = (o == s.ShotHit);
                using (Pen pen = new Pen(hot ? Color.OrangeRed : Color.FromArgb(190, c), hot ? 3.5f : 2f))
                    g.DrawEllipse(pen, cx - rr, cy - rr, rr * 2, rr * 2);
                if (hot) {
                    using (Brush b = new SolidBrush(Color.OrangeRed))
                        g.DrawString(name + " " + (int)o.Value, font, b, cx + rr + 2, cy - rr - 4);
                } else if (o.Kind != 2 && o.Kind != 3) {
                    using (Brush b = new SolidBrush(Color.FromArgb(220, c)))
                        g.DrawString(((int)o.Value).ToString(), font, b, cx + rr + 1, cy - 8);
                }
            }
            string hud = (s.RopeOk ? string.Format("{0:F1}°{1}", s.AimAngle, s.Ready ? "  就绪" : "  回收中") : "瞄准 未识别")
                       + (s.ShootNow ? "  ▶ 出手" : "");
            using (Brush bg = new SolidBrush(Color.FromArgb(120, 0, 0, 0)))
                g.FillRectangle(bg, 8, 8, 12 * hud.Length + 20, 26);
            using (Brush fb = new SolidBrush(Color.Lime))
                g.DrawString(hud, font, fb, 14, 11);
        }
    }

    // ---------- 叠加层 ----------
    public static void Run() {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new Overlay());
    }

    // ---------- 离线工具 ----------
    public static void RenderFile(string inPath, string outPath) {
        using (Bitmap b = new Bitmap(inPath)) {
            Scene s = Analyze(b);
            using (Bitmap o = new Bitmap(b.Width, b.Height, PixelFormat.Format32bppArgb))
            using (Graphics g = Graphics.FromImage(o)) {
                g.DrawImage(b, 0, 0);
                Draw(g, s, b.Width, b.Height);
                o.Save(outPath);
            }
        }
    }

    public static string AnalyzeFile(string path) {
        using (Bitmap b = new Bitmap(path)) {
            Scene s = Analyze(b);
            System.Text.StringBuilder sb = new System.Text.StringBuilder();
            sb.AppendLine("分辨率 " + b.Width + "x" + b.Height);
            sb.AppendLine("泥土区 " + (s.StageFound ? "已识别" : "用默认值") + "  x " + s.Left * Step + ".." + s.Right * Step + "  y " + s.Top * Step + ".." + s.Bottom * Step);
            sb.AppendLine(string.Format("绞盘 ({0:F0}, {1:F0})", s.PivotX * Step, s.PivotY * Step));
            if (s.RopeOk)
                sb.AppendLine(string.Format("绳子 {0:F1}°  长度{1:F0}  钩爪({2:F0},{3:F0})  {4}",
                    s.AimAngle, s.RopeLen * Step, s.HookX * Step, s.HookY * Step, s.Ready ? "就绪" : "回收中"));
            else sb.AppendLine("绳子 未识别");
            sb.AppendLine("矿物 " + s.Ores.Count + " 个");
            int i = 0;
            foreach (Ore o in s.Ores)
                sb.AppendLine(string.Format("  #{0} {1} ({2:F0},{3:F0}) r={4:F0} 角{5:F1}° 值{6}{7}",
                    i++, Ore.Name(o.Kind), o.X * Step, o.Y * Step, o.R * Step, o.Angle, (int)o.Value, o == s.ShotHit ? "   <= 会抓到" : ""));
            return sb.ToString();
        }
    }

    // ---------- 自检（合成画面，验证几何与命中判定） ----------
    public static int SelfTest() {
        int fail = 0;
        int W = 1200, H = 900, dirtTop = 260;
        using (Bitmap b = new Bitmap(W, H)) {
            using (Graphics g = Graphics.FromImage(b)) {
                g.Clear(Color.FromArgb(58, 52, 44));                      // 天空
                using (Brush db = new SolidBrush(Color.FromArgb(122, 84, 46)))
                    g.FillRectangle(db, 0, dirtTop, W, H - dirtTop);       // 泥土
                Random rnd = new Random(7);
                for (int i = 0; i < 1200; i++) {                          // 泥土噪点，制造反差底噪
                    int x = rnd.Next(W), y = rnd.Next(dirtTop, H);
                    using (Brush nb = new SolidBrush(Color.FromArgb(122 + rnd.Next(-14, 14), 84 + rnd.Next(-12, 12), 46 + rnd.Next(-9, 9))))
                        g.FillRectangle(nb, x, y, 3, 3);
                }
                double deg = 22, rad = deg * Math.PI / 180.0;
                double px = W / 2, py = dirtTop;
                using (Pen rope = new Pen(Color.FromArgb(24, 20, 16), 2f))
                    g.DrawLine(rope, (float)px, (float)py, (float)(px + Math.Sin(rad) * 130), (float)(py + Math.Cos(rad) * 130));
                DrawBlob(g, (int)(px + Math.Sin(rad) * 130), (int)(py + Math.Cos(rad) * 130), 30, Color.FromArgb(255, 200, 40));   // 金（在线上）
                DrawBlob(g, 230, 520, 34, Color.FromArgb(150, 140, 130));   // 石头
                DrawBlob(g, 960, 660, 16, Color.FromArgb(240, 250, 255));   // 钻石
                DrawBlob(g, 380, 740, 26, Color.FromArgb(196, 180, 150));   // 骨头
            }
            try { b.Save("selftest.png", ImageFormat.Png); } catch (Exception) { }
            Scene s = Analyze(b);
            Console.WriteLine("泥土区: " + (s.StageFound ? "OK" : "默认"));
            Console.WriteLine(string.Format("绞盘 x={0:F0} (期望 {1})", s.PivotX * Step, W / 2));
            if (!s.StageFound) { Console.WriteLine("FAIL 泥土区未识别"); fail++; }
            if (Math.Abs(s.PivotX * Step - W / 2) > 12) { Console.WriteLine("FAIL 绞盘横向偏了"); fail++; }
            if (!s.RopeOk) { Console.WriteLine(string.Format("FAIL 绳子未识别 (score={0:F1} cover={1:F2} len={2:F0})", s.RopeScore, s.RopeCover, s.RopeLenPx)); fail++; }
            else {
                Console.WriteLine(string.Format("绳子角度 {0:F1}° (期望 22)  就绪={1} 矿物={2}", s.AimAngle, s.Ready, s.Ores.Count));
                if (Math.Abs(s.AimAngle - 22) > 3) { Console.WriteLine("FAIL 角度偏差过大"); fail++; }
                if (!s.Ready) { Console.WriteLine("FAIL 钩子应判为就绪"); fail++; }
            }
            if (s.RopeOk && s.ShotHit == null) { Console.WriteLine("FAIL 射线没抓到金块"); fail++; }
            else if (s.ShotHit != null) {
                Console.WriteLine("会抓到 " + Ore.Name(s.ShotHit.Kind) + " 值 " + (int)s.ShotHit.Value);
                if (s.ShotHit.Kind != 0) { Console.WriteLine("FAIL 抓错类别"); fail++; }
            }
            int gold = 0, diamond = 0;
            foreach (Ore o in s.Ores) { if (o.Kind == 0) gold++; if (o.Kind == 1) diamond++; }
            if (diamond < 1) { Console.WriteLine("FAIL 钻石没找到"); fail++; }
            if (gold < 1) { Console.WriteLine("FAIL 金块没找到"); fail++; }

            // 无绳子画面：不应崩，且不应judged为就绪
            using (Bitmap e = new Bitmap(800, 600)) {
                using (Graphics g2 = Graphics.FromImage(e)) {
                    g2.Clear(Color.FromArgb(58, 52, 44));
                    using (Brush db2 = new SolidBrush(Color.FromArgb(122, 84, 46))) g2.FillRectangle(db2, 0, 200, 800, 400);
                }
                Scene s2 = Analyze(e);
                if (s2.RopeOk && s2.Ready) { Console.WriteLine("FAIL 空画面误判为就绪"); fail++; }
            }
        }
        Console.WriteLine(fail == 0 ? "SELFTEST PASS" : "SELFTEST FAIL x" + fail);
        return fail;
    }

    static void DrawBlob(Graphics g, int cx, int cy, int r, Color c) {
        using (Brush fb = new SolidBrush(c)) g.FillEllipse(fb, cx - r, cy - r, r * 2, r * 2);
        using (Pen pen = new Pen(Color.FromArgb(c.R * 3 / 4, c.G * 3 / 4, c.B * 3 / 4), 2f)) g.DrawEllipse(pen, cx - r, cy - r, r * 2, r * 2);
    }
}

// ================= 叠加层窗口 =================
public class Overlay : Form {
    Scene scene;
    IntPtr game;
    Rectangle gameRect;
    DateTime lastFind = DateTime.MinValue;
    DateTime lastClick = DateTime.MinValue;
    bool show = true, autoFire = false, onlyRich = true;
    bool f7was, f8was, f9was, f10was;
    Timer timer;
    NotifyIcon tray;
    ToolStripMenuItem showItem, autoItem, richItem;

    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr h, uint a);

    public Overlay() {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        BackColor = Color.Magenta;
        TransparencyKey = Color.Magenta;
        DoubleBuffered = true;
        Bounds = new Rectangle(0, 0, 100, 100);

        ContextMenuStrip menu = new ContextMenuStrip();
        showItem = new ToolStripMenuItem("显示线条  (F7)");
        showItem.Checked = true;
        showItem.Click += delegate { show = !show; showItem.Checked = show; if (!show) scene = null; Invalidate(); };
        autoItem = new ToolStripMenuItem("自动出手  (F8)");
        autoItem.Click += delegate { autoFire = !autoFire; autoItem.Checked = autoFire; };
        richItem = new ToolStripMenuItem("只抓值钱的  (F9)");
        richItem.Checked = true;
        richItem.Click += delegate { onlyRich = !onlyRich; richItem.Checked = onlyRich; };
        menu.Items.Add(showItem);
        menu.Items.Add(autoItem);
        menu.Items.Add(richItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("退出  (F10)", null, delegate { Application.Exit(); });

        tray = new NotifyIcon();
        tray.Icon = SystemIcons.Application;
        tray.Text = "黄金矿工 辅助";
        tray.ContextMenuStrip = menu;
        tray.Visible = true;
        tray.DoubleClick += delegate { show = !show; showItem.Checked = show; if (!show) scene = null; Invalidate(); };

        timer = new Timer();
        timer.Interval = 30;
        timer.Tick += delegate { Tick(); };
        timer.Start();
    }

    protected override CreateParams CreateParams {
        get {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x00000020    // WS_EX_TRANSPARENT  鼠标穿透
                        | 0x00000080    // WS_EX_TOOLWINDOW
                        | 0x08000000;   // WS_EX_NOACTIVATE   不抢焦点
            return cp;
        }
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    protected override void OnHandleCreated(EventArgs e) {
        base.OnHandleCreated(e);
        SetWindowDisplayAffinity(Handle, 0x00000011);   // 自己不进截图，避免把自己的线认成绳子
    }

    void Tick() {
        bool f7 = (GetAsyncKeyState(0x76) & 0x8000) != 0;
        if (f7 && !f7was) { show = !show; showItem.Checked = show; if (!show) scene = null; }
        f7was = f7;
        bool f8 = (GetAsyncKeyState(0x77) & 0x8000) != 0;
        if (f8 && !f8was) { autoFire = !autoFire; autoItem.Checked = autoFire; tray.Text = autoFire ? "黄金矿工 辅助 · 自动出手" : "黄金矿工 辅助"; }
        f8was = f8;
        bool f9 = (GetAsyncKeyState(0x78) & 0x8000) != 0;
        if (f9 && !f9was) { onlyRich = !onlyRich; richItem.Checked = onlyRich; }
        f9was = f9;
        bool f10 = (GetAsyncKeyState(0x79) & 0x8000) != 0;
        if (f10 && !f10was) Application.Exit();
        f10was = f10;

        if (!show) { if (Visible) Hide(); return; }

        if ((DateTime.Now - lastFind).TotalMilliseconds > 1200) {
            Rectangle r;
            GM.GameRect(out game, out r);
            gameRect = r;
            lastFind = DateTime.Now;
        }
        if (game == IntPtr.Zero || gameRect.Width < 64) { if (Visible) Hide(); return; }

        Bitmap frame = GM.Grab(gameRect);
        if (frame == null) { if (Visible) Hide(); return; }
        try {
            scene = GM.Analyze(frame);
        } finally { frame.Dispose(); }

        bool fg = (GetForegroundWindow() == game);
        if (!fg) { if (Visible) Hide(); return; }

        if (Bounds.X != gameRect.X || Bounds.Y != gameRect.Y || Bounds.Width != gameRect.Width || Bounds.Height != gameRect.Height)
            Bounds = gameRect;
        if (!Visible) Show();

        if (autoFire) {
            bool want = scene.ShootNow;
            if (onlyRich && scene.ShotHit != null && scene.ShotHit.Value < 100) want = false;
            if (want && (DateTime.Now - lastClick).TotalMilliseconds > 300) {
                lastClick = DateTime.Now;
                int cx = gameRect.X + gameRect.Width / 2;
                int cy = gameRect.Y + gameRect.Height / 2;
                Point old = Cursor.Position;
                SetCursorPos(cx, cy);
                mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
                System.Threading.Thread.Sleep(20);
                mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
                SetCursorPos(old.X, old.Y);
            }
        }
        Invalidate();
    }

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);

    protected override void OnPaint(PaintEventArgs e) {
        e.Graphics.Clear(Color.Magenta);
        if (scene != null) GM.Draw(e.Graphics, scene, ClientSize.Width, ClientSize.Height);
    }
}
'@

if ($SelfTest) { exit ([GM]::SelfTest()) }
if ($AnalyzePng) { Write-Output ([GM]::AnalyzeFile($AnalyzePng)); exit 0 }
if ($RenderPng) {
    $out = Join-Path (Split-Path -Parent $PSScriptRoot) 'preview.png'
    if ($PSScriptRoot) { $out = Join-Path $PSScriptRoot 'preview.png' }
    [GM]::RenderFile($RenderPng, $out)
    Write-Output ("preview -> " + $out)
    exit 0
}
[GM]::Run()
