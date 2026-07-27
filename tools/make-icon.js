// 生成应用图标：与左上角 brand-mark 一致的蓝色 π（Georgia 粗体）。
// 用离屏 Electron 窗口渲染 canvas -> assets/icon.png，再封装为 assets/icon.ico。
// 用法：node tools/make-icon.js
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const OUT_DIR = path.join(ROOT, "assets");
const SIZE = 256;
const COLOR = "#0a84ff"; // 与深色主题 --accent 一致

const { app, BrowserWindow } = require("electron");

app.commandLine.appendSwitch("disable-gpu");

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: SIZE,
    height: SIZE,
    show: false,
    frame: false,
    webPreferences: { offscreen: true },
  });

  const html = `<!doctype html><html><body style="margin:0">
    <canvas id="c" width="${SIZE}" height="${SIZE}"></canvas>
    <script>
      const c = document.getElementById("c");
      const ctx = c.getContext("2d");
      ctx.clearRect(0, 0, ${SIZE}, ${SIZE});
      ctx.fillStyle = "${COLOR}";
      ctx.font = "700 ${Math.round(SIZE * 0.82)}px Georgia, 'Times New Roman', serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("π", ${SIZE / 2}, ${SIZE / 2 + SIZE * 0.03});
      document.title = "done";
    </script></body></html>`;

  await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
  await new Promise((r) => setTimeout(r, 300)); // 等字体就绪
  // 直接读 canvas 像素，保证背景透明（capturePage 会带上不透明底色）
  const dataUrl = await win.webContents.executeJavaScript(
    `document.getElementById("c").toDataURL("image/png")`
  );
  const { nativeImage } = require("electron");
  const img = nativeImage.createFromDataURL(dataUrl);
  const png = img.resize({ width: SIZE, height: SIZE, quality: "best" }).toPNG();

  // 校验：角上像素必须全透明，否则任务栏会出现底色框
  const bmp = nativeImage.createFromBuffer(png).getBitmap();
  const cornerAlpha = bmp[3]; // BGRA 中第一个像素的 alpha
  if (cornerAlpha !== 0) {
    console.error(`[make-icon] 警告：角像素 alpha=${cornerAlpha}，背景不透明！`);
    process.exitCode = 1;
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, "icon.png"), png);
  fs.writeFileSync(path.join(OUT_DIR, "icon.ico"), pngToIco(png));
  console.log("[make-icon] 已生成 assets/icon.png 与 assets/icon.ico");

  win.destroy();
  app.quit();
});

// 把 256x256 PNG 封装成 ICO（Vista+ 支持 PNG 压缩条目）
function pngToIco(png) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(1, 4); // count

  const entry = Buffer.alloc(16);
  entry.writeUInt8(0, 0); // width 256 -> 0
  entry.writeUInt8(0, 1); // height 256 -> 0
  entry.writeUInt8(0, 2); // palette
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(png.length, 8); // data size
  entry.writeUInt32LE(6 + 16, 12); // data offset

  return Buffer.concat([header, entry, png]);
}
