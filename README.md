# PI Desktop

中文 AI 桌面工作台，支持 Pi、Codex 和 Google Antigravity 三种会话内核，可用 [PI Remote 安卓端](https://sub.superlower.bond/pi-desktop/android/) 继续电脑上的会话。

![stack](https://img.shields.io/badge/electron-43-blue) ![pi](https://img.shields.io/badge/pi-RPC-green)

## 下载安装

| 电脑 | 下载最新版 | 安装方法 |
| --- | --- | --- |
| Windows x64 | [Windows 安装包](https://github.com/xun2peng2-byte/pi-desktop/releases/latest/download/pi-desktop-setup-win-x64.exe) | 双击 EXE，点「安装」。首屏可更改安装位置、快捷方式和开机启动选项。 |
| Mac，Apple 芯片（M 系列） | [Mac ARM64 版](https://github.com/xun2peng2-byte/pi-desktop/releases/latest/download/pi-desktop-mac-arm64.dmg) | 打开 DMG，将 PI Desktop 拖到「应用程序」。 |
| Mac，Intel 处理器 | [Mac Intel 版](https://github.com/xun2peng2-byte/pi-desktop/releases/latest/download/pi-desktop-mac-x64.dmg) | 打开 DMG，将 PI Desktop 拖到「应用程序」。 |

在 Mac 的「关于本机」里查看芯片或处理器。当前 GitHub 的 Mac 版使用临时签名，未经 Apple 公证，首次打开时系统可能拦截。请先确认下载来源，参阅 [Apple 安全说明](https://support.apple.com/zh-cn/102445)。升级时请下载新版 DMG，退出应用后替换旧版。

以上安装包都内置 Node.js 和 Pi。[所有版本](https://github.com/xun2peng2-byte/pi-desktop/releases)中的 `Source code (zip)` 是源码，`app-*.zip` 和 `patch-*.zip` 供 Windows 客户端更新使用。

## 功能

### 从 Ctrl+K 开始

按 Ctrl+K（macOS 用 ⌘K），输入名称或关键词搜索。命令面板会在本机记录最近常用的入口，文件列表按输入内容异步更新。

| 想做的事 | 打开方式 |
| --- | --- |
| 找文件、命令或 Skill | 输入文件名、斜杠命令或技能名称。选择模板后可继续补充参数。 |
| 切换工作环境 | 输入内核名、会话权限、Git 分支、SSH 连接名、数据库名或终端工作流名。工作流先填入终端，执行前可修改。 |
| 恢复文件 | 搜索「工作区检查点」，或在本轮文件栏点「预览与回退」。选择轮次、看差异、勾选文件。最近一次回退可撤销，回退后又有修改时会停止。 |
| 搜索替换 | 在编辑器点「全文」或按 Ctrl+Shift+H。按字面量查找，勾选需要替换的文件。文件版本不一致时整批停止。 |
| 对照编辑 | 打开两个文本文件并点「分屏」。点击右侧文件名把它切到主编辑区。选中代码后点「选区 AI」，可放入主对话、侧聊或生成可撤销的行内修改。 |
| 查定义、找类型错误 | 在 JS / TS 源码上按 F12 或点「定义」。按需启动本地 TypeScript 语言服务，分析当前缓冲区和项目源码。 |
| 查提交和储藏 | 打开 Git 面板的「储藏」查看差异并应用、弹出或删除。右键文件选择「历史与逐行归属」，或点编辑器的「历史」。可把提交差异发给侧聊解释。 |

Git 检查点使用独立索引，回退保留暂存区。普通目录用本机压缩备份，跳过依赖、构建目录、符号链接和常见密钥文件。每个文件最多 1 MiB，单个快照最多 12 MiB 和 3000 项。超限时跳过该快照，避免用不完整的目录数据做恢复。每会话保留最近 80 轮。

项目搜索面向 UTF-8 源文件，单文件上限 2 MiB，跳过环境文件、二进制和链接。大项目按批次展示，搜索最多扫描 2 万项。定义与诊断最多加载 800 个关联文件，使用默认编译选项，复杂项目的最终结果以项目自己的编译器为准。

### 工具审查与会话权限

- 打开「常规设置 → 终端」查看最近 200 条 SSH 和数据库审查记录。审查记录只保留时间、操作类型、风险等级、决定和简短理由。会话本身仍可能保存命令和输出。
- 默认在本地判断操作风险和用户目标。选择辅助审查模型后，非只读或敏感操作会额外消耗模型额度，向选定的 Pi 模型发送经过规则过滤的用户目标片段和操作类别。过滤无法识别所有隐私内容，处理敏感任务时建议保留本地规则。模型超时、判断冲突或授权不明确时需要人工确认，原有只读限制和高危审批仍生效。
- 在模型菜单的「协作模式」中可选择允许的供应商、是否允许使用父模型、锁定默认模型和设置推理等级。取消全部供应商会阻止新任务，点「所有供应商」恢复。最近任务显示 Token 和可用的成本数据。
- Codex 和 Antigravity 的会话权限保存在本机。切换或恢复 Antigravity 会话时会检查权限，复制历史文件不会复制本机的专属授权。
- Windows 安装版在添加安装目录或其子目录为项目时要求确认。后台会话新开的浏览器默认使用无头进程。浏览器工具也可在首次调用时传入 `background: true`。
- 对话报错优先显示操作建议。展开「错误详情」可查看和复制原始错误，转发前请检查是否包含凭据。

### 自动化与协作

- 搜索「自动化」新建规则。任务默认停用，勾选「启用」并保存后生效。在此可立即试运行、停止、查看执行历史和删除。配置只保存到本机。
- 定时规则按电脑本地时间使用五段 Cron。例如每天凌晨两点填 `0 2 * * *`。应用运行时每 15 秒检查一次，同一任务不重入。错过的分钟不会补跑。
- Hooks 可选轮次结束、工具开始、工具结束、测试失败和 Git 面板提交前。动作支持通知、运行指定程序或交给指定模型。程序使用绝对路径，参数每行一个，工作目录必须是已添加项目。只启用可信的命令，避免在配置或输出里放密钥。
- Git 面板提交前的检查失败会阻止提交。Pi 和桌面桥接工具会等待执行前的检查。Codex 与 ACP 原生工具的开始事件用于异步检查和通知。外部终端中的 Git 提交不受面板规则控制。
- 搜索「协作任务与蜂群」，或在模型菜单打开协作模式。三种内核均可派发任务，指定执行模型或只读审查角色，按需创建独立 Git 工作树。开启后已有会话可能需要重新加载或新建会话。切换协作模型会中止原任务并在原目录以新任务继续。
- 聊天、侧聊、SSH 助手、执行模型和一次性 AI 命令共用代理进程上限，默认 14，可用环境变量 PI_DESKTOP_MAX_AGENT_PROCESSES 调整到 2–64。达到上限时拒绝新进程，保留现有任务。
- 手机端在会话菜单中可查看协作进度、卡住和配额告警，催办或切换模型。通知只发给已配对设备。部署新版网页或安装配套客户端后可用。


**常规设置（顶栏齿轮）**
- 按工作环境、外观与提醒、模型与连接、应用四个分类集中管理设置；主题、提示音、系统代理、供应商与模型、扩展、手机远程控制及重启入口均在这里。
- 智能体环境：Windows 原生或 WSL，可选择已安装的发行版。环境更改保存后重启生效。
- 无项目任务文件夹：可输入绝对路径或选择文件夹；重启后的新无项目会话使用该目录，已有文件和会话保留在原处。
- 默认文件打开位置：系统默认、检测到的 IDE（例如 PyCharm / VS Code）或自定义应用，保存后立即生效。

WSL 模式下，Pi 使用所选发行版中的 Linux 版 Node.js（22.19+）运行内置 CLI，Windows 版 Node 不会用作替代。桌面工具桥接与本机代理需要 WSL 能访问 Windows localhost（例如使用镜像网络）。

**项目与会话（对齐 Codex）**
- 📁 多项目侧边栏：添加/移除项目文件夹，一键切换，记住最近项目
  - 点击「项目」可收起或展开整个列表。点击项目名左侧的文件夹可单独折叠会话，当前对话保持不变。搜索时临时展开匹配项，清空搜索后恢复原来的折叠状态。
- 📌 会话置顶：置顶会话固定在列表顶部「已置顶」分区，配置持久化
- 💬 每个项目独立会话列表：点击恢复、新建（Ctrl+N）、搜索（Ctrl+Shift+F）、删除（移入回收站）
- 🔍 输入至少两个字符即可跨会话搜索正文、已保存的可见思考、工具名、文件路径、命令和 SQL。点击「工具」或「思考」命中项，可加载更早的记录并展开对应内容。
- 🔎 会话内查找（Ctrl+F）：CSS Highlight 高亮不改写 DOM，流式渲染不冲突，Enter/Shift+Enter 在匹配间跳转
- 📄 文件预览侧栏（借鉴 DSH）：点击聊天里的文件引用、工具行（读取/编辑/写入）或本轮改动里的文件，在聊天右侧预览；多文件标签、可拖宽、按会话记住。代码带行号与轻量高亮并按 `:行号` 定位，Markdown / CSV / HTML 可切换预览与源码，图片（Ctrl+滚轮缩放）、PDF、音视频直接查看；HTML 在沙箱中渲染，默认禁止脚本。文件变化时自动刷新；Ctrl+点击仍用默认应用打开，Ctrl+Alt+B 展开/收起
- ✏️ 会话名可编辑，⤒ 一键导出 HTML / Markdown 会话文件

**跨会话记忆（常规设置 → 跨会话记忆）**
- 默认关闭，由用户启用（包括 WSL）。全局偏好跨项目共享，项目事实仅在相同工作目录使用，无项目任务只使用全局记忆。
- 模型通过 `memory` 工具自动保存当前用户消息中长期有效的偏好和事实；可关闭自动保存，仅接受“请记住…”等明确请求。不产生额外后台模型调用。历史摘要检索单独开启。
- 设置中可查看、添加、编辑、删除、清空全局与当前项目记忆；支持暂停当前会话的记忆读取和写入。暂停不是无痕模式，聊天记录仍保留，删除聊天不删除记忆。
- 条目保存在用户数据目录的 `memory.json`，启用后作为上下文发送给当前模型供应商。每次模型请求读取最新条目，更新有版本冲突检查，损坏文件不自动覆盖；常见凭据格式会被拒绝，但这不是敏感数据识别或沙箱安全保证。
- Pi、Codex 和 Antigravity 共用本地检索。最多 2000 条，每条 1000 字符。按问题用 SQLite FTS5 检索，最多取 8 条、约 5000 字符。也可启用本地稀疏词向量余弦排序。可用 memory 工具的 list 和 search 主动查找。
- 开启「检索项目历史摘要」后，仅从同项目最近 32 个会话的文件尾部提取已有摘要或最后回复片段，跳过当前和已暂停会话。相关文字会发送给当前模型，启用前请确认项目允许。删除本地条目不会撤回已发送的上下文。

**附件**
- 🖼️ 图片附件：截图 Ctrl+V 直贴、拖入图片文件、回形针选择，自动缩放至 1568px 并控制体积，经 RPC `images` 字段直发模型
- 📎 文件附件：Excel / Word / PPT / PDF / 压缩包 / 音视频 / 文本等任意文件，以路径引用发给 pi，由 read/bash 等工具直接读取处理
- 🗂️ 支持资源管理器 Ctrl+C 复制的文件（Windows 解析 CF_HDROP，macOS / Linux 同支持）、全窗口拖拽（虚线遮罩提示）、多附件芯片托盘（类型徽标 + 大小 + 一键移除）
- 发送被拒（如模型不支持图片）时自动恢复附件，不白贴

**聊天与阅读**
- 在主聊天中选中文字，点「添加到对话」将选段作为引用插入主输入框，或点「在侧边聊天中提问」将选段带到右侧。引用最多保留前 12000 个字符，可以展开查看或移除，写好问题后再发送。
- 点顶栏的「侧边聊天」或输入 `/side` 打开侧栏，`/side 问题` 可预填草稿。侧边聊天使用当前模型，结合选段和本标签的近期问答独立回复，不调用项目工具。主任务可以继续运行。拖动分隔线可调宽度，窄窗口中收起侧栏即可回到主聊天。
- 侧边标签按主会话分开，收起再打开会保留对话和草稿。关闭标签或退出窗口会清除对应内容。要保留某条侧边回答，可用「添加到主对话」将文字放进主输入框。
- 按 `Ctrl+Shift+H`（macOS 用 `⌘+Shift+H`）或点顶栏的列表按钮查找已加载的提问。输入关键词后按 Enter 跳到第一条匹配，也可以用 ↑ / ↓ 选择，按 Esc 关闭。更早的提问可在列表底部继续载入。
- 宽窗口右侧的每条刻度代表一轮对话，悬停预览问题，点击跳转。上翻阅读时，新回复不会强制滚到底部。点「回到最新」可恢复跟随。
- 助手回复支持 Markdown 流式渲染、正文图片和代码块复制。代码生成结束后，可点复制旁的换行按钮折行阅读，复制时仍保留原始代码。
- 工作步骤提供「简洁 / 标准 / 详细 / 完全展开」四档。点击批次展开工具行，再点工具行查看输出或差异，Ctrl/Cmd+点击可在右侧审阅栏查看。新配置默认「标准 + 回答结束后收起」，已有选择保持不变。
- 提交后等待识图或后端响应时，可以继续写下一条消息。运行时保留停止按钮，有草稿或附件时可以选择「排到下轮」或「补充本轮」。
- 🔧 工具调用为紧凑单行：`✓ $ 命令 · N 行 · 3.2s`、`✓ 编辑 file +28 −4 · 0.5s`，点击展开输出/diff，默认全部折叠
- 🟢🔴 文件修改 diff 高亮：增添绿色、删除红色 + `+N −M` 统计徽章；新建文件显示行数徽章与内容预览
- 输入框上方按会话显示「N 个文件已更改 +新增 -删除」，点击打开本会话的文件明细和差异；成功的编辑、写入、补丁操作按完整会话历史累计，分页或压缩之前的记录也会计入。同一项目的会话独立统计，审阅栏「工作区」另行查看项目 Git 变更
- 模型提供可展示的思考内容时，默认折叠显示摘要，点击可展开。
- ⏱️ 会话计时：braille 旋转 + 运行指示器、每个工具耗时、每条回复耗时，时长自动单位换算（`8.3s` → `42s` → `1m 5s` → `1h 2m`）
- ⏯️ 停止按钮 / Esc 中断；运行中发送有两种方式（借鉴 DSH 的 Queue / Steer）：「排队发送」进入本地队列，当前回复完成后自动依序发出；「插话发送」不中断当前回复，在当前工具调用结束后作为用户消息送进本轮。Enter 用常规设置 →「繁忙时的发送行为」，Ctrl+Enter 用另一种，输入框为空时 Ctrl+Enter 把排队消息全部插话。队列项可插话、行内编辑、取回（连附件回到输入框）、删除，多条时可折叠，也可「插队」（终止当前回复后立即发送）。Esc/停止按钮中断时未送达的插话退回队列，队列自动暂停（chip 标记「已暂停」，点「发送」继续）
- 暂停后继续输入的消息会排到队尾。点队列中的「发送」可以继续，也可先编辑、取回或删除。回复失败或被中断时，后续消息暂停发送。
- 发送失败时，消息和附件保留在原会话的本地队列，可重试或取回。取回消息会放在当前草稿前面。退出应用前请处理队列，队列和附件只保存在内存中。
- 光标在输入开头时按 ↑ / ↓ 召回已发送的文字。文字草稿按会话保存在本机。
- 🔁 用户消息一键「重新生成」：fork 原消息并重发（原会话进回收站可恢复），也可编辑后重发
- ⌨️ 快捷键速查面板（Ctrl+/）
- `/` 斜杠命令自动补全（扩展命令、prompt 模板、skills）
- 🧩 扩展 UI 协议：select/confirm/input/editor 弹窗、notify toast、状态栏、widget
- 🔔 完成提示音：任务完成（含后台会话）播放「叮—咚」双音提醒，窗口失焦时同时闪烁任务栏；在常规设置 → 外观与提醒中开关，选择持久保存，Esc 主动中断时不响
- 🔔 通知中心：顶栏铃铛收纳全部 toast 历史（未读红点、一键清空），错过的提示可追溯
- 🗜️ 上下文 ≥85% 时会话内主动提醒，一键压缩上下文；回落后再次接近上限会重新提醒

**智能交互回答（Intelligent UI）**

模型会按问题选择组件式界面（DIL）、自动排版的图解（`draw_diagram`）或自由 HTML / SVG（`artifact`）。

- 主聊天和侧边聊天默认开启「丰富（自动判断）」，可在「设置 → 常规 → 智能界面」切换为「简洁（仅在明确要求时）」或「关闭」。侧边聊天里调过的参数只随本标签的追问发送。
- 丰富模式下，含 2 到 100 行数据、数值列单位一致的 Markdown 表格可在本地切换为柱状图或折线图，还可切换指标，操作时无需再向模型提问。

*直接在会话里画图*
- 在主聊天里说「画一张订单支付流程图，区分成功与失败」，再追问「失败后加一次重试，第二次失败再取消订单」。支持工具调用的模型会按意图调用内置的 `draw_diagram`，无需勾选功能、配置绘图 MCP 或申请生图密钥。
- 流程图、架构图、依赖关系图等支持横向或纵向自动排版，时序图按消息先后排列。单图最多 60 个节点、100 条连线。模型提供节点和连线，排版和预览均在本机完成。
- 图解直接显示在回答里。用 ＋ / − 缩放，点百分比适应画布，拖动查看细节。右下方可导出可编辑的 `.drawio`，更多菜单可导出 SVG 或查看旧版本。外部编辑后的文件不会自动同步到会话。
- 支持 Pi、Codex 和 Antigravity ACP。Codex 新会话在创建时登记动态工具，旧会话恢复时通过仅本次连接可用的本机 MCP 接入桌面工具。工具检索由 Codex 处理，授权弹窗只对单次调用有效。

*组件式界面（DIL，参照 ChatGPT Intelligent UI 的实现方式）*
- 模型直接在回答里写一个 ` ```dil ` 代码块：Markdown 正文 + `{@body}` 状态与计算语句 + 类 JSX 的宿主组件标签（滑块、分段控件、表格、图表等 30 余个）。界面紧接着前后的文字出现在对话中，不需要工具调用。
- 主进程编译器边收边编译（永不抛错：写到一半的源码也能产出可运行程序，单个表达式出错只影响对应元素）；编译产物在隔离沙箱中运行，宿主只接收一棵可序列化的元素树，用自带组件渲染，样式随 6 套主题与强调色变化。流式生成时同一个界面原地更新，用户可以边生成边操作。
- 沙箱：隐藏的 `pi-genui://runner/` iframe（opaque origin，CSP `default-src 'none'`，启动脚本按 sha256 固定）中每个界面一个 Worker；模型代码没有 DOM、网络、存储与宿主访问，超时或刷屏的 Worker 会被终止。`GenUI.copy / openUrl / sendMessage` 只在用户点击或输入后生效，打开链接仍需确认。
- 状态回环：`useState` 的变量名即状态键，用户的操作按会话保存，重新打开会话时界面停在离开时的状态；下一轮开始前，用户改动过的值以隐藏上下文交给模型，不必复述。界面右下角可查看源码或恢复初始状态。
- 通知与会话清单中的摘要把界面显示为「［交互界面：标题］」，不显示源码；手机远程页与导出文件中仍显示源码。

*自由 HTML / SVG（Artifact）*
- 小游戏、动画、画布与自定义图示使用 `artifact` 工具生成 HTML / SVG，直接出现在对话中，不再自动弹出右侧面板。
- 界面按正文呈现：不显示 Artifact 外框、标题栏或版本标签，与文字同宽、同字体并跟随聊天主题；源码、版本、导出与独立标签页操作收在轻量入口中。
- 生成时在同一沙箱内逐步更新只读布局，不再反复加载 iframe；成功保存后启用按钮、输入框和滑块，新界面就绪前保留旧预览。本地交互不需要再次发送消息，内容高度自动展开到对话流中；完成答复不会重置正在操作的界面，历史会话按版本恢复。
- 沿用沙箱与 CSP：页面不能访问宿主文件、数据库、工具或浏览器存储，不能任意联网；外部链接仍需用户确认。界面输入状态只在当前页面保留，重新加载会恢复生成时的初值。
- 文档仍在可编辑侧栏中逐节显示；HTML / SVG 保留源码、版本、导出和独立标签页入口。需要支持 `artifact` 工具的智能体与模型。

**数据库工作台**
- 结构对比保留表同步脚本。点「对象与双栏 DDL」可并排查看表、视图、触发器、函数和存储过程定义，按名称筛选并比较差异。展示范围取决于引擎支持和当前用户的元数据权限。非表对象只供查看。
- ER 图支持切换 Schema、导出 SVG、PNG 或 Mermaid。勾选「推断关联」后，会尝试将 user_id 或 userId 等列连接到唯一匹配的主表。虚线表示推断，未写入数据库。
- 🗄️ 数据源：MySQL / PostgreSQL / SQL Server / Oracle / ClickHouse / SQLite / 内置 PGlite 沙箱；驱动按需一键安装，SSH 隧道与 SSL/TLS（prefer / require / verify-full，支持 CA、客户端证书与私钥），密码加密存储，数据源可勾选只读保护
- 🌳 结构树：库 / schema 可见性子集与搜索、表 / 视图 / 列（类型、注释、主键）、行数估算、DDL 查看
- 📊 数据网格：WHERE 条件 + 多列排序 + 分页、单元格内联编辑、待定更改手动 / 自动提交、添加 / 克隆 / 删除行、列显示切换、JSON 单元格美化
- 📋 网格快捷操作：Ctrl+C / Ctrl+V 按 TSV 复制粘贴（与 Excel 互通）、Ctrl+F 页内查找、右键「只看 / 排除该值」本地列过滤、自动刷新间隔（Update Interval）
- 🧾 SQL 控制台：语法高亮与表 / 别名 / 列补全、运行当前 / 选中 / 全部语句、格式化（保留注释）、EXPLAIN、执行历史、Ctrl+F 查找、打开与另存 .sql 文件
- 🔐 事务与取消：批量提交在单事务中执行，任一项失败整批回滚（影响 0 行按并发冲突提示）；停止查询发送服务器端取消（ClickHouse KILL QUERY / Oracle break，其余断开连接兜底）
- 🧳 导入导出：全表分页导出 CSV / JSON / INSERT 语句；CSV / TSV 导入自动匹配表头（否则按列顺序）并在事务中写入
- 🔗 关联数据：外键自动采集，单元格右键「→ 关联行 / ← 引用本行」一键跳转目标表并带过滤条件
- 🤖 AI：自然语言生成 SQL、报错一键修复（仅发送表结构，不发送数据行）
- ♻️ 会话不丢：数据源 / 连接全局共享；控制台内容与打开的表页按数据库标签持久化，重启后原样恢复
- 🔀 下拉统一：全应用下拉框（数据库面板、控制台库/schema、供应商、用量、外观、Git、扩展）共用同一封装组件 `UiSelect`（`.pv-select` 结构 + 统一键盘 / 点外关闭行为），不再出现原生 `<select>` 样式

**浏览器 Agent（Playwright + CDP）**
- 🌐 `browser` 工具：启动独立可见 Chromium，保持会话级标签页状态，支持打开、导航、snapshot、点击、填写、键盘、鼠标、页面脚本和关闭；一次运行结束（agent_settled）后自动关闭会话与浏览器进程，下一次调用按需重新拉起
- 📸 浏览器截图作为图片和项目内 artifact 返回，适用于前端页面、Canvas、游戏和视觉回归
- 🛠️ 浏览器诊断：统一 Playwright 事件源，Console 带时间 / 页面 / 源码位置，页面异常保留调用栈；Network 记录成功、待完成、重定向与失败请求，支持按请求 ID 查看脱敏请求头与耗时，经用户确认后按需读取文本响应体
- 🧾 调试证据：`browser diagnostics` 保存 JSON 快照，工具失败自动保存并回传路径；关闭时有错误也会保存。`trace_start` 经用户确认后录制 Playwright Trace，`trace_stop` 或关闭会话时保存 ZIP。默认不录制；Trace 含未脱敏截图 / DOM / 网络数据，不应公开上传。JSON 不含响应体，仅对常见凭证字段脱敏，并非任意业务数据的匿名化保证。产物保留在项目 `.pi/browser-artifacts/`，可手动删除
- 诊断输出超过 50KB 或 2000 行时转为完整文件，不丢弃记录；本仓库已忽略默认产物目录，其他项目需自行将 `.pi/browser-artifacts/` 加入忽略规则，自定义产物路径也不要提交凭证或私人数据
- 🧭 `browser-use` Skill：指导模型按「snapshot → 操作 → 截图 / 诊断 → 修改 → 再验证」闭环执行
- 需要系统已安装 Chrome、Edge 或 Chromium；也可用 `PI_DESKTOP_BROWSER_EXECUTABLE` 指定绝对路径。当前版本使用独立 headed 浏览器，不读取个人浏览器 profile

**图片生成 Agent（OpenAI Images 兼容接口）**
- 🎨 `generate_image` 工具：按 prompt 生成 PNG / WebP / JPEG，直接保存到当前项目并把图片回传给模型
- 🧩 供应商管理器支持「支持生图」模型标记和生图模型选择；默认识别 `gpt-image-*` / `dall-e` / `imagen` / `flux` 等模型
- 🔁 `image-generation` Skill 指导模型执行「生成素材 → 写入代码 → 浏览器截图验证 → 迭代」闭环
- 供应商需提供 OpenAI Images 兼容的 `/images/generations` 接口；生成配置保存在 `models.json` 的 `imageModel` 字段

例如在供应商模型编辑中添加 `gpt-image-1.5` 并勾选「支持生图」，或在 `models.json` 中配置（Key 建议使用环境变量）：

```json
{
  "providers": {
    "openai": {
      "api": "openai-completions",
      "baseUrl": "https://api.openai.com/v1",
      "apiKey": "$OPENAI_API_KEY",
      "models": [{ "id": "gpt-image-1.5", "imageGeneration": true }]
    }
  },
  "imageModel": { "provider": "openai", "model": "gpt-image-1.5" }
}
```

**会话内核**

Pi 通过内置扩展提供工具，Codex 使用动态工具，Antigravity ACP 使用会话专属的本机 HTTP MCP。图解、Artifact、交互界面、浏览器、数据库、SSH、识图、生图、记忆、Windows 窗口调试与协作共享现有桌面服务。外部客户端的「终端 MCP」仍由用户控制。会话内工具不会改写其他客户端的全局配置。

计划模式可在输入区开启，或输入 /plan 和任务。原生内核会在只读轮次收集方案并等待审批，通过后按原会话权限继续。ACP 快速思考借助当前模型的最低思考档位，关闭后恢复原档位。ACP 补充指令会先取消当前生成，再在原会话继续。

在「设置 → 模型与连接 → 供应商与模型 → 订阅账号」连接官方客户端。打开聊天框的模型菜单，选择「自动」或固定 Pi、Codex、Google。菜单顶部和输入区会显示当前会话使用的内核。

| 选择 | 自动模式行为 |
| --- | --- |
| 通过 ChatGPT 登录的 Codex CLI | 使用本机 Codex App Server。已有 Pi ChatGPT 订阅需与 CLI 账号一致、模型 ID 匹配才自动切换。 |
| Google Antigravity | 使用 `agy acp`。Google AI Ultra 中有相同官方模型 ID 时可自动切换。 |
| 普通 API 或其他供应商 | 使用 Pi，即使模型名称中包含 GPT 或 Gemini。 |

在全新配置中，如果没有选过模型或登录 Pi，优先选择已登录的 Codex，其次使用 Google 的可用模型。固定内核和已保存的模型优先。旧会话保留已有历史与原内核。跨内核切换有历史的会话时，PI Desktop 会在同一项目另开会话。运行任务和等待审批时请先完成本轮。

使用 Codex 内核时，点输入框左下角「＋」旁的盾牌可切换当前会话的权限。新会话使用「默认权限」，允许修改工作区，额外权限需确认。「只读」限制文件写入和命令联网。「完全访问」会关闭 Codex 的命令沙箱和逐次审批，允许在当前系统账号的权限范围内联网、执行命令和读写项目外的文件。开启前会要求确认。选择保存在本机，继续同一会话时仍然有效，也适用于通过 PI Remote 在此会话发起的任务。运行中请先停止或等本轮结束再切换。

登录、账号和凭据由各客户端独立管理。ChatGPT 订阅需要在 Codex CLI 中用 ChatGPT 登录。API Key 登录不算订阅登录。内置 Pi 仍可用自己的订阅授权。若从已有订阅进入但官方内核缺少对应账号或模型，选择器会说明 Pi 的使用状态。使用来自官方 CLI 的模型时，缺少登录会提示重新连接。

**远程连接**

入口在「设置 → 模型与连接 → 远程连接」。两种连接单独开关、配对和撤销。

- **PI 手机端** 支持 [PI Remote 安卓版](https://sub.superlower.bond/pi-desktop/android/) 和浏览器。点「生成配对二维码」后，在安卓应用中扫码或粘贴链接。配对后可关闭设置页，电脑重启 PI Desktop 后会重连。已加密保存的有效配对会自动转为长期配对。点「添加手机」可再次显示二维码。详见[安卓使用与构建说明](android/README.md)。
- **Codex 官方连接** 使用 Codex CLI 的远程控制服务，支持读取主机状态、允许连接、获取官方手动配对码、查看或撤销设备。客户端只提供扫码时，可通过「打开官方设置」到已安装的 Codex 桌面应用操作。此配对码与 PI 手机端二维码不能混用。
- **其他设备** 可读取当前项目和账号最近的 Codex 对话、打开已配对设备及 Codex SSH 设置，也可进入 PI 的 SSH 工作区。外部链接需要安装对应官方客户端。
- 电脑需要联网并保持 PI Desktop 运行。可选「保持电脑唤醒」只在接通电源且相应连接开启时生效。PI 手机端的二维码和链接含控制权限，请勿分享。撤销某台手机会使这次配对的共享密钥失效，其他设备也需要重新配对。

**安卓更新、附件和 Fast**

PI Remote 1.0.5 起支持自动更新。旧版需先覆盖安装一次，然后点电脑名称 →「应用更新」。Android 12 及以上可允许应用安装更新。系统需要确认时按提示继续。开发者可用 `pnpm publish:android` 独立发布安卓端。

配合新版 PI Desktop，点输入框的「＋」选择文件、照片或拍照。文件合计最多 64 MiB。使用 Codex 内核时，点闪电或模型菜单里的「速度」切换 Fast，设置跟随会话保存。

**手机熄屏和调试**

PI Remote 安卓版 1.0.3 和配套网页可在「电脑电源」里开启「熄屏在线」。此功能需要支持它的 Windows 版 PI Desktop。手机断开后电脑继续运行，原配对有效时重启应用会恢复设置。电池供电时也会防止自动睡眠，建议接电。关闭模式会请求亮屏并恢复此前的电源设置。退出 PI Desktop、停止或撤销配对会结束本次保活。Windows 的手动休眠、合盖或低电量策略仍然生效。

电脑收到输入可能短暂亮屏，收到亮屏通知后 PI 会再次请求熄屏。此功能不会锁定 Windows，无法保证屏幕内容始终不可见。请在可信环境使用。Windows 锁屏时部分窗口调试需要解锁，应用不会自动解锁。

PI Remote 安卓版 1.0.4 和配套网页在对话中折叠显示执行过程。点击「已运行命令」可展开命令、耗时、输出和错误。连续命令合并为一行，常规文件读取和搜索不占用会话空间。点击「窗口截图」或「浏览器截图」可展开预览入口。

Pi 内置浏览器在熄屏模式下新建无头调试会话，现有浏览器会话保留。Pi 的 `window_debug` 支持按 PID 检查项目内 Windows 程序的主窗口、读取可操作控件、输入测试文字、点击、选择、切换和截图，操作前需确认。Codex 可通过已有命令工具在项目目录运行 `node "<应用目录>/src/main/window-debug.js" --help`，遵循原有审批和沙箱设置。只对支持相应接口的应用生效。

PI Remote 安卓版 1.0.2 和配套网页可直接查看对话中的项目图片。点缩略图或文件引用，底部的「远程文件」面板会显示预览、文件名、大小和电脑上的路径。再次点图片可以放大，右上角的下载按钮保存原文件。项目文件需要在电脑端仍可访问，单文件下载上限为 64 MiB。

网页端使用本地会话缓存、WebSocket 心跳和断线恢复。网页上的「移除配对」会清除该浏览器的配对及会话缓存。自建中继和网页推送请参考[站点部署说明](deploy/pi-desktop-site/README.md)。

**扩展与插件管理（pi 本体之外的一切）**
- 🧩 在常规设置 → 模型与连接中打开扩展管理器：扩展 / 技能 / 提示词模板 / 主题 / pi 包 五个分类，实时计数
- 🔛 每项资源带启用开关：与 `pi config` 完全相同的 pattern 规则写入 `settings.json`（`-path` 禁用、`+path` 强制启用），pi 原生认可
- 📂 自动扫描 `~/.pi/agent/` 约定目录与 `settings.json` 显式路径，识别目录型扩展/技能（含 `index.ts` / `SKILL.md`），解析文件头/frontmatter 显示描述
- ➕ 一键新建扩展：生成可运行的 .ts 模板（注册示例命令），创建后自动打开所在文件夹
- 🗑️ 删除移入回收站（仅限配置目录内文件，防误删）；settings 显式路径条目标注来源
- 📦 pi 包管理：安装（`npm:` / `git:` / URL / 本地路径）、单个更新、全部更新、移除，实时流式输出日志；显示安装路径与「未安装」状态
- 🩺 加载错误诊断：打开管理器自动起探测进程检查扩展加载，坏扩展行内红色「加载失败」徽标 + 点击展开完整报错（语法错误带行号），tab 红点提醒
- 🔍 错误全部可展开：包操作失败后日志区保留、「展开完整错误」查看原始输出；操作失败 toast 带「查看详情」弹出完整错误弹窗（可复制）
- ♨️ 任何改动后自动热重启空闲 pi 进程（运行中的会话不受影响），新配置即刻生效

**外观**
- 🎨 6 套主题：深色 / 浅色 / 墨黑 / 海洋 / 森林 / 暖沙
- 🌈 6 种强调色自由组合，首帧前应用避免闪烁，选择持久保存
- 🪟 自定义标题栏（无边框窗口）、消息入场动效、全界面中文
- ✨ Linear / Raycast 式质感设计：全 SVG 线性图标（无 emoji）、中性灰阶分层、半透明描边、分层投影、空状态建议卡片、微交互过渡

**性能（对标 CLI 的切换速度）**
- ⚡ 热进程切换：同项目内切换会话直接在当前进程内 `switch_session`（与 CLI `/resume` 同路径），不再冷启动新进程
- 🔁 项目秒切：切换项目不再清空进程池，切回时直接重挂该项目最近的会话；各项目后台运行中的会话互不打断，完成时 toast + 提示音
- 🏊 会话进程池按需启动：保留活动频道和后台运行频道；活动会话运行时后台准备一个备用频道供新建会话秒开，运行结束即回收，避免备用 pi 进程长期占用内存；空闲频道（不含当前会话）默认最多保留 2 个、闲置 5 分钟回收，可用 `PI_DESKTOP_MAX_IDLE_CHANNELS` / `PI_DESKTOP_IDLE_CHANNEL_TTL_MS` 调整
- 🗂️ 元数据按进程缓存：模型列表 / 斜杠命令 / 思考级别每进程只拉一次，重挂零 RPC 往返
- 首屏以最近 40 条历史为起点，按对话轮次调整，滚动到顶部再从 JSONL 向前加载。同一分支的首屏预览与频道恢复可共用一次读取。
- 在会话内查找时会搜索已加载的全部消息。查找栏可继续加载更早的记录，Windows 使用 `Ctrl+F`，macOS 使用 `⌘F`。
- 在项目内工作时，首次新建「无项目」会话会按需启动后端。悬停在入口可提前准备，编辑区会先打开。
- 折叠工具结果只传元数据，首次展开时才读取正文；大会话不再通过 RPC / IPC 全量复制
- `content-visibility: auto` 跳过屏外渲染，长会话滚动流畅
- 流式增量渲染：按 part 更新 DOM，避免整条消息反复 Markdown 解析
- 工具输出走 `textContent` 快速路径；会话列表元数据按 mtime+size 缓存，刷新不重扫
- 跨项目重挂时按会话文件头的 cwd 起进程，工具在正确目录执行

**顶栏**
- 🎛️ 输入框右下角的「模型 + 推理等级」控件：弹层显示当前模型与思考强度，点任一行从右侧抽出抽屉式列表（模型按 provider 分组、可搜索；思考级别含自动档），列表与两行互不覆盖；未登录 Codex 账户时不显示 Fast 开关
- ⚙️ 统一常规设置入口；用量、数据库、终端、通知中心、会话管理保留在顶栏直接打开
- 🕐 输入框下方的运行指标行：`轮/步 · 输出 tok/s`、`会话 tokens · 缓存命中率`、`上下文占用`（占用环随百分比变色），悬停可看输入/输出/缓存读写明细、上下文总量与系统/工具/对话构成；没有数据时整行自动隐藏
- ⬆️ 应用更新提示：启动与每 10 分钟自动检查（开发环境 `git fetch` main 分支 / 绿色版轮询更新服务器 latest.json），有更新时左栏底部工具区（会话 / Git / 数据库等视图都常驻）出现呼吸蓝点徽标与 toast，窗口不在前台时另推送系统通知；点击徽标打开更新弹窗（git：新提交列表 / 绿色版：版本号与更新说明），一键更新并自动重启；git 模式未提交改动自动 stash 暂存、更新后恢复（冲突时保留 stash 并明确提示）、失败自动回退 ORIG_HEAD，依赖清单有变化时先自动 `pnpm install` 再重启（避免更新后缺依赖启动即崩）；绿色版模式下载完整应用与运行时包，校验后退出，由辅助脚本备份、替换和验证文件并拉起新版本，失败时回滚

**自定义供应商与模型（models.json，全图形化编辑）**
- 🔌 供应商表单：Base URL / API 类型（OpenAI Completions·Responses / Anthropic / Google）/ API Key / 自定义请求头 / 兼容模式，编辑时保留 oauth、modelOverrides 等未暴露字段
- 🧠 模型子表单全图形化：思考开关、图片输入开关、上下文窗口与最大输出（支持 `258k` / `1m` 简写自动换算）
- 🎚️ 思考强度映射（thinkingLevelMap）：7 个级别（off/minimal/low/medium/high/xhigh/max）逐级别填写映射值，`null` 显式关闭；仅思考模型可编辑。OpenAI Completions 的显式映射优先于禁用 reasoning_effort 的兼容设置，旧配置启动时自动修复；兼容模式仅控制 developer 角色
- 💰 价格管理：输入 / 输出 / 缓存读取 / 缓存写入 四宫格（USD / 百万 tokens），驱动会话成本统计；全空则不记录
- 🛡️ 全量保真：模型以原对象为基础编辑，`api` / `baseUrl` / `headers` / 单模型 `compat` 等未暴露字段保存后不丢失；ID 查重、数字格式校验
- ♨️ 保存后自动热重启空闲 pi 进程，新模型与定价即刻生效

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

- 后端直接 spawn 内置便携 Node 与 Pi 的 `--mode rpc`，只使用经过验收的包内运行时，不回退到全局 npm；协议见 pi 的 `docs/rpc.md`
- 事件流（`message_update`/`tool_execution_*`/`queue_update`…）经 IPC 推送到渲染进程驱动 UI
- 浏览器 Agent 由主进程 `BrowserManager` 持有 Playwright 浏览器，`browser-tools.ts` 通过本机随机令牌 HTTP 桥接到 Pi 扩展；页面操作、Console / Network 与 Trace 统一使用 Playwright
- 主题存于 localStorage，项目列表/最近文件夹存于 userData 配置

## 运行

源码运行需要 [Node.js](https://nodejs.org/)（>=22.19）与 pnpm 10。**无需手动安装 pi**。

**clone 后启动**：

```bash
pnpm install
pnpm start      # 首次自动解压内置 Electron（约 10 秒），之后秒启
pnpm workbench  # 开发者工作台：不监听源码，不自动刷新/重启
pnpm dev        # 开发模式：DevTools + 源码安全重载
```

开发模式下，`src/renderer/` 和 `release-notes.js` 的修改会在当前频道空闲后重载页面；`src/main/`、`tools/` 和内置扩展的修改会等待所有会话完成后自动重启 Electron。运行中的 `pi --mode rpc` 频道不会被中途停止，因此源码修改期间可以继续当前会话。`pnpm start` 保持无监听的普通启动行为。

**开发者工作台**：推荐执行 `pnpm workbench` 后点击右上角 **DEV**，在独立窗口使用工作台；该模式不监听源码、不自动刷新或重启，也不自动打开 Chromium DevTools。可生成 AI 源码提案，人工审批后串行运行写入、检查、测试、构建及 ZIP 打包；带取消、条件恢复、SQLite 证据、离线 PE 指纹采集，并可连接 Seep-Reverse-Lab 的本地知识库与 MCP 工具。模块与入口均从生产包排除。`pnpm dev` 仍保留原有热重载行为。详见 [devtools/README.md](devtools/README.md)。

启动脚本 `tools/start.js` 会自动完成一切：

| 依赖 | 处理策略 |
|------|---------|
| **Electron** | `vendor/electron`（已解压）→ `assets/electron-v43.2.0-win32-x64.zip`（自动解压）→ `node_modules/electron`（手动 install 时） |
| **pi CLI** | 优先使用 `vendor/pi`。验收版本为 `1.9.0`，Windows 离线包为 `assets/pi-runtime-v1.9.0-win32-x64.tar.gz`。候选版本需要通过 RPC、扩展、落盘与上下文自检。 |
| **Node** | 复用内置便携 Node，缺失时自动下载到 `vendor/node/`（不污染系统，不依赖用户的全局 Node） |
| **应用依赖** | `node_modules` 与 `package.json` / `pnpm-lock.yaml` 不一致时（缺依赖或清单刚被更新）自动执行 `pnpm install`，更新后无需手动补装 |

**pi 版本更新保护**：后台每天最多检查一次，只发现新版本、不替换运行中的内核。关于窗口显示验收基线与兼容状态；手动验证/更新需要所有频道空闲，候选通过自检后原子切换，失败保留旧版并回滚。未验收的 npm `latest` 不自动安装。

**新版 Pi 管理**：扩展管理器新增「内置与信任」「MCP」页，可管理 `builtin:*`、codemode/tool_search、桌面工具暴露策略、项目资源信任、全局/项目 MCP 配置预览与备份、连接检测和 OAuth。原生与旧 MCP 适配器可切换；旧包与配置保留，原生不支持 SSE / MCP Apps。模型管理增加 ChatGPT 登录、三类模型目录及图片限制/缓存/采样高级配置；生图保留 OpenAI Images 兼容实现，并接入 OpenRouter 原生运行时。导出菜单可浏览分页分支元数据并无摘要切换。实现与验证边界见 [新版 Pi 适配交付说明](docs/pi-0.99.1-implementation.md)；1.0.0 的变化与适配见 [Pi 1.0.0 适配说明](docs/pi-1.0.0-adaptation-research.md)。

**打包自包含版本（目标机器免安装 Node）：**

```bash
pnpm pack       # 当前平台的可运行目录 / .app
pnpm pack:zip   # 同时生成完整 ZIP
pnpm pack:dmg   # macOS：生成 .app、App ZIP 和拖拽安装 DMG
```

Windows 产物位于 `release/pi-desktop-win32-x64/`；Apple Silicon 产物位于
`release/pi-desktop-darwin-arm64/PI Desktop.app` 和 `release/installer/*.dmg`。
打包器会内置 Electron、Node、pi CLI 和密码 SSH 运行时。

macOS 默认使用 ad-hoc 签名供本机测试。对外发布时指定 Developer ID，并可接入 Apple 公证：

```bash
CSC_NAME="Developer ID Application: Example Corp (TEAMID)" pnpm pack:dmg
CSC_NAME="Developer ID Application: Example Corp (TEAMID)" \
APPLE_NOTARY_PROFILE="pi-desktop-notary" pnpm pack:dmg
```

`APPLE_NOTARY_PROFILE` 是预先通过 `xcrun notarytool store-credentials` 保存的 keychain profile。

绿色版自包含所有运行时，**目标机器不需要安装 Node / npm / git**：

| 组件 | 打包内容 | 说明 |
|------|---------|------|
| Electron | `vendor/electron`（解压态） | Windows 目录或 macOS `.app` 应用壳 |
| pi CLI | `vendor/pi` → `resources/app/runtime/pi` | 完整更新携带只读恢复种子；损坏的用户数据目录副本在启动频道前离线恢复 |
| Node | `vendor/node/<平台-架构>` → `resources/app/runtime/node` | 直接复用完整安装中的便携 Node，供 Pi 与扩展安装使用 |
| Git Bash | Windows 包内的 `runtime/git-bash.tar.zst` | 第一次准备时通过系统 tar 解压到用户数据目录。后续启动复用同版本，支持硬链接的磁盘可减少重复文件占用 |
| SSH | Windows OpenSSH + sshpass / macOS 系统 OpenSSH + 内置 sshpass | 两个平台都支持密码 SSH 连接 |
| tools | `tools/pi-runtime.js`、`node-runtime.js` | 主进程 pi 更新/便携 Node 下载逻辑 |

首次启动发布包时，桌面端会检查内置的 Pi 和桌面扩展。相同版本可在 24 小时内复用成功的检查结果。启动时仍会比对运行时、依赖和工具的文件元数据，发现变化后重新自检。

**发布应用更新：**

Windows x64 普通打包默认接收 GitHub 更新，发布方式见下文。使用 `--update --update-url=...` 时仍由指定站点下发更新。

静态站点更新清单使用 Ed25519 签名。站点私钥默认位于
`~/.pi-desktop/update-signing-private.pem`，也可用 `PI_UPDATE_SIGNING_KEY` 指向发布机上的同一私钥文件。
私钥必须保存在发布机密钥存储并做离线加密备份，不能提交仓库；加载时会验证其公钥与客户端内置公钥一致，误用其他私钥会直接中止发布。

```bash
# 1. 打包并生成完整应用与运行时更新产物（更新服务器地址随包写入 update.json）
node tools/pack.js --update --update-url=https://你的服务器/update/<平台-架构>/latest.json --zip

# 2. 把 release/update/ 下的清单和包上传到平台更新目录：
#    latest.json        更新清单（版本号 / 包地址 / 更新说明）
#    app-<版本>.zip     Windows 完整应用与运行时包，或 macOS 完整签名 App ZIP
```

应用自更新按运行环境自动选路。

| 环境 | 机制 |
|------|------|
| 开发环境（仓库内运行） | `git fetch` 检测 main 分支 → `git pull --ff-only` → `app.relaunch()` |
| Windows 打包版 | 下载完整应用与运行时 ZIP → 校验真实 Pi RPC → 退出后备份、替换、再次校验并重启；失败回滚 |
| macOS 安装版 | 下载并校验完整 App ZIP 与代码签名 → 退出后原子替换 `.app` 并重启 |

说明：
- Windows 更新包包含 `resources/app` 的完整快照，Pi、Node、SSH/Bash 与全部应用依赖均随包分发；Pi/Node 移至 `runtime/`，兼容旧更新器的 `/XD vendor`，不再只换代码而保留损坏的内核。macOS 为保证签名完整性始终更新整个 `.app`
- 打包程序在开启任何频道前通过独立 worker 检查实际 RPC，缺失依赖或内核版本不符时优先从包内种子恢复，不修改凭据、配置与会话。旧更新器还会跳过依赖内部名为 `vendor` 的目录，首次升级用带 SHA-256 校验的兼容归档补齐，并恢复完整 Node/npm；新版更新器仅精确保留顶层旧目录，覆盖前备份、失败时回滚
- macOS 对外更新必须使用 Developer ID 签名并完成 Apple 公证；客户端会拒绝 ad-hoc、发布团队不一致或未通过 Gatekeeper 的更新包
- 更新后 `update.json` 随新包保留，更新渠道配置不丢；也可用环境变量 `PI_DESKTOP_UPDATE_URL` 覆盖
- 日常应用、Pi 与 Node 更新无需重装。当前 Electron 外壳固定为 43.2.0；跨 Electron 外壳版本升级仍需发布完整程序包，与本次依赖恢复无关

## GitHub 自动发布 Windows 和 macOS 安装包

推送到 `xun2peng2-byte/pi-desktop` 的 `main` 分支后，`.github/workflows/windows-update.yml` 统一选择版本号，在 Windows x64、Apple 芯片 Mac 和 Intel Mac 上分别构建。Windows 用 Inno Setup 安装，macOS 挂载 DMG 并复制应用，检查处理器架构和应用签名。三个构建都通过 Pi RPC、实际启动和新建会话检查后才一起发布。也可以从 Actions 手动运行。连续推送时只发布仍在分支顶端的提交。

工作流以 `package.json` 版本为下限，若已有同版或更高的 GitHub Release，则递增补丁号。版本只写入本次构建目录。GitHub 更新使用独立的 Ed25519 密钥，私钥由 Actions Secret `PI_GITHUB_UPDATE_SIGNING_KEY_PEM` 提供，公钥固定在 `src/main/github-updates.js`，不与静态站点混用。

每次正式发布都会更新 GitHub 的 Latest 标记，三个安装包文件名固定，README 的下载链接会自动指向最新版本。Windows 更新清单 `latest.json` 中的 `installer`、`macos.arm64` 和 `macos.x64` 分别记录三个安装包的大小和 SHA-256。GitHub 版 DMG 仅用于手动安装，不参与 macOS 自动更新。

### Windows 客户端更新

每次发布均提供完整更新包 `app-<版本>.zip`。

首次发布、运行时构建输入变化或手动选中 Actions 的 `refresh_runtime` 时会重建运行时基准。普通推送复用最近一次基准中已验签的 Pi、Node、SSH 和 Git Bash，另发累计增量包 `patch-<版本>.zip`。新版客户端优先下载增量包，在临时目录中校验并复用未变的文件。只有本机文件缺失或校验不匹配时，才需要读取缓存或下载对应的基准包。请保留基准发布及附件。旧版客户端仍可通过 Latest 获取完整更新包。

私有仓库需要本机 Git 已保存有仓库读取权限的 GitHub 登录，也可通过 `PI_DESKTOP_GITHUB_TOKEN` 指定仅授予此仓库 Contents 读取权限的令牌。不要把令牌写入安装包或 `update.json`。客户端启动约 8 秒后检查，此后每 10 分钟检查一次，也可以从“关于”手动检查。用户确认“更新并重启”后才下载安装。

老版客户端需要先安装一次带 GitHub 更新器的 Windows 包。新版本的 `resources/app/update.json` 指向 `https://api.github.com/repos/xun2peng2-byte/pi-desktop/releases/latest`。如曾设置 `PI_DESKTOP_UPDATE_URL`，环境变量会优先于包内配置。

## 旧版 OneDev 站点发布

OneDev 通过 `.onedev-buildspec.yml` 监听 `main` 分支上的 semver tag（例如 `v1.5.3`）。
流水线在 Windows 构建机上准备 Electron/pi 运行时、执行单元测试，再用 `tools/ci-release.ps1`
把产物发到个人服务器的 [PI Desktop 站点](https://sub.superlower.bond/pi-desktop/)。默认整站上传
（页面 + 安装包 + 更新包），带 `-NoInstaller` 时只推当前平台的更新包，安装包保持线上版本。

在 OneDev 项目的 **设置 → 构建 → Job Secrets** 中新增两个密钥，值直接粘贴密钥文件内容：

```text
PI_SITE_SSH_KEY_PEM          发布用 SSH 私钥（个人站点的发布账号）
PI_UPDATE_SIGNING_KEY_PEM    更新清单 Ed25519 私钥（~/.pi-desktop/update-signing-private.pem 内容）
```

`.onedev-buildspec.yml` 通过 `@secret:...@` 注入这两个变量，`tools/ci-release.ps1` 把它们落成临时文件后
交给 `tools/publish-site.js`；地址、SSH 端口和站点目录由 `tools/publish-targets.js` 管理。私有网关发布脚本需单独设置 `PI_RELEASE_GATEWAY`，避免把私有网关凭据发往公开下载站。
Job Properties 里的 `PI_RELEASE_WITH_INSTALLER=1` 表示一并生成 Inno Setup 安装程序并整站上传。

发布前先在 `package.json` 更新版本号，再创建匹配的 tag 并推送：

```powershell
git tag v1.5.3
git push origin v1.5.3
```

流水线默认跳过 Inno Setup（只上传更新包）；配置 `PI_RELEASE_WITH_INSTALLER=1` 且在 Windows 构建机安装 Inno Setup 后会整站上传页面与安装程序。
更新包是当前 `resources/app` 的完整快照（包括全部应用运行时），客户端无需逐版本升级即可跳到清单中的最新版本。
站点按平台并存：macOS 与 Windows 各自发布时只替换自己平台的条目，`release.json` 里另一个平台的下载入口保持不变；
历史版本的更新包不再自动清理，需要时手动删除站点目录里的旧 `app-<版本>.zip`。

## 自动化检查

在 Windows 开发目录安装锁定依赖并准备 Electron 和 Pi 运行时。验证命令如下。

    pnpm test
    pnpm test:devtools
    pnpm smoke
    pnpm smoke:workbench
    pnpm smoke:mobile
    pnpm smoke:pi
    pnpm smoke:codex
    pnpm smoke:acp
    node tools/perf-smoke.js --app="绝对路径/pi-desktop.exe"
    node test/workbench-smoke.js "绝对路径/pi-desktop.exe"

pnpm test 执行 ESLint、扩展语法与 preload 契约一致性检查，并运行 test:coverage 和 test:critical。全部测试加载的源码和关键模块分别检查覆盖率，门槛均为行 75%、分支 60%、函数 70%。修改 preload 后运行 pnpm ipc:types，审查 src/shared 中的契约差异。

GitHub Actions 在 Windows 上检查桌面、手机网页和 Android 工程，OneDev 发布前运行主测试与桌面冒烟。安卓构建使用本地 SDK，详见 [PI Remote 构建说明](android/README.md)。

桌面冒烟使用临时用户目录、隐藏窗口和临时调试端口。Codex 和 ACP 检查需要对应 CLI。打包版忽略通过环境变量传入的脚本、主题、提示词、项目切换和截图路径。测试控制程序从应用进程外连接自己的隔离实例。

## 目录

```
src/main/     main.js（窗口/IPC/RPC 生命周期/项目配置）、rpc-client.js、sessions.js、pi-path.js、preload.js
              db/（数据源持久化与加密、连接守卫池、mysql/postgres/sqlite/pglite/oracle/clickhouse 适配器、事务提交、导入导出）
              extensions.js（扩展/技能/提示词/主题/包管理 + 加载诊断）、updater.js（git 自更新）
src/renderer/ index.html、styles.css（主题变量）、app.js（聊天状态机 + 主题系统）、markdown.js
tools/        start.js（免安装智能启动 + pi 更新检查）、pi-runtime.js、node-runtime.js、
              prepare-electron.js、pack.js（绿色版打包）
assets/       electron-v43.2.0-win32-x64.zip（Electron 官方运行时）
               pi-runtime-v1.9.0-win32-x64.tar.gz（源码开发的 pi CLI 离线运行时，发布包不携带）
test/         单元测试与隔离 CDP 端到端检查
```

## 已知边界 / Roadmap

- 分支已支持轻量分页浏览与无摘要切换；暂未做：完整图形树、多窗口并行项目
- 结构同步目前只生成表的变更脚本。视图、触发器和例程请先审查双栏差异，再在目标库控制台手动执行。
- 跨会话搜索跳过大于 25 MiB 的会话文件、工具输出、已遮蔽的思考和常见凭据。只检索部分工具参数，过滤不保证完全脱敏。页内查找可以搜索已展开的工具输出和思考。
- 扩展的 `ctx.ui.custom()` 等 TUI 专属能力在 RPC 模式下本身不可用（pi 限制）
