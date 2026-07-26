# pi desktop

一个 **Codex 桌面端风格**的 pi 图形客户端（中文界面）：Electron 外壳 + pi 官方 RPC 模式后端。

![stack](https://img.shields.io/badge/electron-43-blue) ![pi](https://img.shields.io/badge/pi-RPC-green)

## 功能

**项目与会话（对齐 Codex）**
- 📁 多项目侧边栏：添加/移除项目文件夹，一键切换，记住最近项目
- 📌 会话置顶：置顶会话固定在列表顶部「已置顶」分区，配置持久化
- 💬 每个项目独立会话列表：点击恢复、新建（Ctrl+N）、搜索（Ctrl+F）、删除（移入回收站）
- ✏️ 会话名可编辑，⤒ 一键导出 HTML 会话文件

**附件**
- 🖼️ 图片附件：截图 Ctrl+V 直贴、拖入图片文件、回形针选择，自动缩放至 1568px 并控制体积，经 RPC `images` 字段直发模型
- 📎 文件附件：Excel / Word / PPT / PDF / 压缩包 / 音视频 / 文本等任意文件，以路径引用发给 pi，由 read/bash 等工具直接读取处理
- 🗂️ 支持资源管理器 Ctrl+C 复制的文件（Windows 解析 CF_HDROP，macOS / Linux 同支持）、全窗口拖拽（虚线遮罩提示）、多附件芯片托盘（类型徽标 + 大小 + 一键移除）
- 发送被拒（如模型不支持图片）时自动恢复附件，不白贴

**聊天（pi CLI 极简风格）**
- 无头像无气泡：用户消息 `❯` 前缀行，助手回复全宽纯文本，Markdown 流式渲染、代码块一键复制
- 🔧 工具调用为紧凑单行：`✓ $ 命令 · N 行 · 3.2s`、`✓ 编辑 file +28 −4 · 0.5s`，点击展开输出/diff，默认全部折叠
- 🟢🔴 文件修改 diff 高亮：增添绿色、删除红色 + `+N −M` 统计徽章；新建文件显示行数徽章与内容预览
- 🧠 不展示思考内容，流式时仅显示「思考中」淡斜体动效
- ⏱️ 会话计时：braille 旋转 + 运行指示器、每个工具耗时、每条回复耗时，时长自动单位换算（`8.3s` → `42s` → `1m 5s` → `1h 2m`）
- ⏯️ 停止按钮 / Esc 中断；流式中发送默认进入本地队列（当前回复完成后自动依序发出），队列 chip 上可「插队」立即终止当前回复插入发送，或「取回」连附件一起回到输入框；Esc/停止按钮中断时队列自动暂停（chip 标记「已暂停」，点「发送」继续）
- `/` 斜杠命令自动补全（扩展命令、prompt 模板、skills）
- 🧩 扩展 UI 协议：select/confirm/input/editor 弹窗、notify toast、状态栏、widget
- 🔔 完成提示音：任务完成（含后台会话）播放「叮—咚」双音提醒，窗口失焦时同时闪烁任务栏；顶栏一键开关，选择持久保存，Esc 主动中断时不响

**外观**
- 🎨 6 套主题：深色 / 浅色 / 墨黑 / 海洋 / 森林 / 暖沙
- 🌈 6 种强调色自由组合，首帧前应用避免闪烁，选择持久保存
- 🪟 自定义标题栏（无边框窗口）、消息入场动效、全界面中文
- ✨ Linear / Raycast 式质感设计：全 SVG 线性图标（无 emoji）、中性灰阶分层、半透明描边、分层投影、空状态建议卡片、微交互过渡

**性能（对标 CLI 的切换速度）**
- ⚡ 热进程切换：同项目内切换会话直接在当前进程内 `switch_session`（与 CLI `/resume` 同路径），不再冷启动新进程
- 🔁 项目秒切：切换项目不再清空进程池，切回时直接重挂该项目最近的会话；各项目后台运行中的会话互不打断，完成时 toast + 提示音
- 🏊 会话进程池 + 预热：每个会话一个独立 RPC 进程；空闲时自动为当前项目预热待命进程（不产生磁盘会话文件），新建/切换基本零等待；空闲进程超限自动回收
- 🗂️ 元数据按进程缓存：模型列表 / 斜杠命令 / 思考级别每进程只拉一次，重挂零 RPC 往返
- 📄 历史懒加载：首屏只渲染最后 40 块，滚动到顶部自动向前加载（保持滚动位置不跳屏），大会话秒开
- `content-visibility: auto` 跳过屏外渲染，长会话滚动流畅
- 流式增量渲染：按 part 更新 DOM，避免整条消息反复 Markdown 解析
- 工具输出走 `textContent` 快速路径；会话列表元数据按 mtime+size 缓存，刷新不重扫
- 跨项目重挂时按会话文件头的 cwd 起进程，工具在正确目录执行

**顶栏**
- 模型切换（按 provider 分组）、思考级别切换
- 🔔 完成提示音开关（默认开启）
- 上下文占用 % / token 数 / 会话成本实时统计

## 架构

```
┌──────────────────────── Electron ────────────────────────┐
│  renderer (index.html/app.js)   ←→  IPC (preload 桥)      │
│         ↕                                                 │
│  main process (main.js)                                   │
│    ├─ PiRpcClient ──stdin/stdout JSONL──→ pi --mode rpc   │
│    ├─ sessions.js  扫描 ~/.pi/agent/sessions 列出会话      │
│    └─ config       userData/pi-desktop-config.json        │
└────────────────────────────────────────────────────────────┘
```

- 后端直接 spawn `node <pi>/dist/cli.js --mode rpc`（自动从全局 npm 根解析 pi 安装路径），协议见 pi 的 `docs/rpc.md`
- 事件流（`message_update`/`tool_execution_*`/`queue_update`…）经 IPC 推送到渲染进程驱动 UI
- 主题存于 localStorage，项目列表/最近文件夹存于 userData 配置

## 运行

前置：已全局安装 pi（`npm i -g @earendil-works/pi-coding-agent`）并配置好模型凭据。

```bash
npm install     # 安装 electron（如二进制下载慢：ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/）
npm start       # 启动应用
npm run dev     # 启动 + DevTools
```

## 冒烟测试

```bash
npm run smoke   # 无界面验证 RPC 后端链路
```

带界面的自动化冒烟（自动发 prompt、写日志、截图、定时退出、指定主题）：

```bash
PI_DESKTOP_SMOKE_LOG=smoke.log PI_DESKTOP_SMOKE_SHOT=smoke.png \
PI_DESKTOP_SMOKE_PROMPT="say ok" PI_DESKTOP_SMOKE_THEME=light \
PI_DESKTOP_SMOKE_QUIT_MS=40000 npx electron .
```

## 目录

```
src/main/     main.js（窗口/IPC/RPC 生命周期/项目配置）、rpc-client.js、sessions.js、pi-path.js、preload.js
src/renderer/ index.html、styles.css（主题变量）、app.js（聊天状态机 + 主题系统）、markdown.js
test/         rpc-smoke.js
```

## 已知边界 / Roadmap

- 暂未做：fork/tree 视图、多窗口并行项目、electron-builder 打包、超大会话消息分页加载（当前 `get_messages` 为全量传输）
- 扩展的 `ctx.ui.custom()` 等 TUI 专属能力在 RPC 模式下本身不可用（pi 限制）
