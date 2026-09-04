# Pi Review — PyCharm 插件

在 PyCharm 侧栏里用 [Pi](https://github.com/earendil-works/pi) 读代码、做 code review。
**默认只读**：启动 pi 时禁用了 `edit`/`write` 工具，它不会改你的任何文件。

## 它能干什么

- **一键审查**：未提交改动（走 `git diff`）、当前文件、当前选区、与某个分支的差异。
- **点击跳转**：回答里的 `相对路径:行号` —— 包括写成 `` `src/a.py:88` `` 的 —— 都是链接，
  点一下直接跳到编辑器对应位置。系统提示词强制模型用这个格式。
- **看得懂的输出**：Markdown 渲染、按 IDE 编辑器配色高亮的代码块、可折叠的思考过程、
  一行一个的工具调用卡片（点开才看完整参数和输出）。
- **跟随主题**：所有颜色和字体都取自当前 IDE 主题与编辑器配色方案，换主题即时生效。

## 用法

工具窗口在右侧，叫 **Pi Review**。

| 操作 | 快捷键 |
| --- | --- |
| 聚焦输入框（带上当前文件/选区） | `Alt+I` |
| 把选区挂到输入框 | `Alt+Shift+P` |
| 审查未提交改动 | `Alt+Shift+R` |
| 发送 / 换行 | `Enter` / `Shift+Enter` |
| 把焦点还给编辑器 | `Esc` |

编辑器右键菜单里还有「审查这段代码 / 解释 / 追踪调用关系 / 分析报错堆栈 / 总结当前文件」。

**选中一段代码**，选区末尾会浮出一枚小胶囊「π 解释 | 审查 | ⌄」：点「解释」或「审查」直接进侧栏出结果，
「⌄」展开右键菜单里的全部动作。不想要可以在设置里关掉。

回答期间再按 `Enter` 发送的内容会作为 steer 插进当前这轮，不用等它说完。

## 设置

**设置 → 工具 → Pi Review**：pi 可执行文件路径（留空自动探测）、会话目录、
追加的系统提示词、是否显示思考过程与工具调用、对话区字号、默认模型与思考等级。

只读开关和模型切换在工具窗口的工具栏上，按项目记忆。

> macOS 上从 Dock 启动的 IDE 拿不到登录 shell 的 `PATH`，插件会主动去读登录 shell 的环境，
> 所以 `~/.npm-global/bin/pi` 这类位置也能找到。实在找不到就在设置里手填路径。

## 构建

从仓库根目录：

```text
pnpm run pycharm:package     # 打出 build/distributions/*.zip
pnpm run pycharm:import      # 打包并装进检测到的 PyCharm，装完重启 IDE
```

也可以直接在本目录跑 `./gradlew buildPlugin`。

需要 JDK 17+ 来跑 Gradle；编译用的 JDK 21 由 Gradle toolchain 自动解决
（`settings.gradle.kts` 里配了 foojay resolver，本机没有会自动下）。

`gradle.properties` 里的 `pycharmVersion` 决定编译用的平台版本。
不想下那 1GB 的安装包，就填 `pycharmLocal` 指向本机已装的 PyCharm：

```properties
pycharmLocal=/Applications/PyCharm.app
```

## 结构

```
core/     pi 子进程：命令行拼装、JSONL 分帧、RPC 请求路由
model/    RPC 事件 → 视图增量指令；提示词、文件引用、编辑器上下文
service/  项目级会话服务（合帧后再上屏）、设置、历史会话
ui/       工具窗口面板、输入区、主题映射、JCEF 对话视图
web/      对话区的 HTML/CSS/JS：Markdown、高亮、折叠、点击跳转
```

关键设计：**事件在读线程上归约成增量指令，按 ~30fps 合并成一批再交给 EDT**。
流式输出时相邻的同块 append 会在入队时就合并掉，所以「一秒一百个 token」
落到 UI 上是「一秒 30 次、每次一个字符串」，长会话也不会卡。
