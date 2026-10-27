"use strict";

(function exposeReleaseNotes(root, factory) {
  const catalog = factory();
  if (typeof module === "object" && module.exports) module.exports = catalog;
  root.PI_RELEASE_NOTES = catalog;
})(typeof globalThis !== "undefined" ? globalThis : this, function createReleaseNotesCatalog() {
  const releases = [
    {
      version: "1.5.25",
      date: "2026-10-20",
      title: "组件式智能界面、SQL Server 数据源与逆向 MCP",
      highlights: [
        "新增组件式智能界面（DIL）并自动内嵌展示，与自由 HTML 界面并存。",
        "新增 SQL Server 数据源支持。",
        "新增开发期破限提示词开关并接入打包剥离流程。",
        "优化会话历史分支游标与输入性能。",
        "新增开发期 metis-reverse 逆向 MCP 开关，可选目录、安装依赖与技能配置。",
        "新增 Seep「交给模型」开关，开启后会话注册 seep MCP 并由模型按需自动调用。",
      ],
    },
    {
      version: "1.5.24",
      date: "2026-10-08",
      title: "完整运行时在线更新，无需重新安装",
      highlights: [
        "Windows 更新包包含 Pi、便携 Node 和完整应用依赖，兼容旧版更新器，直接在线升级无需重新安装。",
        "启动会话前校验真实 Pi RPC，依赖缺失或内核版本不符时优先从包内完整运行时离线恢复。",
        "更新前后校验运行时，文件替换失败自动恢复旧应用，并保留用户配置与会话。",
      ],
    },
    {
      version: "1.5.23",
      date: "2026-10-08",
      title: "修复 Windows 下载包启动失败并更新完整安装包",
      highlights: [
        "重新发布完整 Windows 安装包与绿色包，内置通过验收的 Pi 1.0.0 及完整运行时依赖。",
        "打包后使用包内 Node 校验桌面扩展与真实 RPC 启动，缺失 cross-spawn 等依赖时阻止发布。",
      ],
    },
    {
      version: "1.5.22",
      date: "2026-09-30",
      title: "PI Desktop v1.5.22 更新",
      highlights: [
        "PI Desktop v1.5.22 更新",
      ],
    },
    {
      version: "1.5.21",
      date: "2026-10-03",
      title: "新增阿里云下载与更新站点（routercode.top/pi-desktop）",
      highlights: [
        "新增阿里云下载与更新站点（routercode.top/pi-desktop）",
        "客户端同时检查两个更新站点，任一站点不可用都不影响自动更新",
      ],
    },
    {
      version: "1.5.20",
      date: "2026-09-22",
      title: "远程控制与数据库操作可靠性改进",
      highlights: [
        "退出后保留手机配对，后台会话待确认时在桌面与手机及时提醒。",
        "网格刷新与翻页前保护未提交修改，SQL 控制台对危险语句显示数据源确认。",
        "Oracle 日期按本地时间展示，长数字保持精度，CLOB 内容可读取。",
        "切换内核或系统代理时让运行中的会话完成当前任务；关闭窗口前显示会话清单确认。",
      ],
    },
    {
      version: "1.5.19",
      date: "2026-09-21",
      title: "新增 WSL 运行环境与工作区检查点，升级富文本输入和浏览器诊断",
      highlights: [
        "新增统一常规设置面板，可选择 Windows 或指定 WSL 发行版运行 Pi、Codex 与 DeepSeek Harness。",
        "新增工作区检查点及文件、目录引用，支持分支前还原工作区并过滤敏感文件。",
        "输入框升级为富文本编辑器，粘贴内容可保留加粗、列表、表格、链接等语义格式。",
        "浏览器诊断统一使用 Playwright 采集，新增诊断快照、网络详情与经确认启用的 Trace 录制。",
        "Codex 远程压缩改用 SSE 流式端点，供应商设置与额度卡片交互更紧凑。",
        "通知未读状态改为按会话追踪，修复 Responses summary 运行时补丁。",
      ],
    },
    {
      version: "1.5.18",
      date: "2026-09-15",
      title: "手机远程页补齐主题切换与选择抽屉，DeepSeek 内核不再导入空会话",
      highlights: [
        "手机远程控制页新增主题切换（跟随系统 / 浅色 / 深色），并补齐项目筛选、会话切换与新建会话的自绘底部选择抽屉。",
        "手机端可以预览会话项目目录内的文件：文本与图片直接打开，超过 1.5MB 的文件只提示回电脑查看。",
        "切换到 DeepSeek 内核时不再导入 dsh 自身的空会话，会话列表只留下真正聊过或改过名的会话。",
        "终端面板新增最小化按钮，可以在不关闭面板的情况下收起。",
        "桌面端断线重连后按 epoch 重置消息游标，乐观消息加入回显超时与快照核销，不再重复上屏。",
        "新增 Pi RPC 冒烟测试与冷启动超时校验，及时暴露内置 Pi 的启动异常。",
      ],
    },
    {
      version: "1.5.17",
      date: "2026-09-14",
      title: "新增 DeepSeek Harness 内核，自更新改用 fetch + merge",
      highlights: [
        "新增 DeepSeek Harness 内核适配与通用外部会话支持，可在 Pi、Codex 与 DSH 内核之间切换。",
        "应用自更新改用 fetch + merge，支持本地分叉提交的合并，本地改动不再中断更新。",
        "更新提示徽标移至标签栏，窗口失焦时通过系统通知提醒新版本。",
        "优化启动性能与配置写入，修复浏览器进程残留与全新克隆启动即崩的问题。",
        "修复 Windows 下 npm 全局 dsh 的 .cmd 启动失败，并清理临时上传文件。",
        "修复切换到 DeepSeek 内核后会话列表被 dsh 自己会话表里的空会话灌满的问题：切过去不再冒出没有历史、时间全是“刚刚”的条目。",
        "新增 Agent 权限档位选择框：DSH 内核可选「工作区（权限请求转给用户确认）」或「完全访问（自动放行）」，Codex 内核可选只读 / 工作区 / 完全访问，切换无需重启内核。",
        "修复从列表点开 DSH 会话后再点顶栏「Pi」切不回去、必须重启软件的缺陷：顶栏跟随真实内核，且不再把「显示的内核」当成「正在跑的内核」。",
      ],
    },
    {
      version: "1.5.16",
      date: "2026-09-11",
      title: "修复失效项目目录导致的启动失败与带口令私钥的传输挂起",
      highlights: [
        "修复项目目录被移动或删除后启动失败的问题，失效目录自动回退为空项目。",
        "修复带口令私钥的 SSH/SFTP 上传下载长时间挂起并报超时的缺陷：Windows 版 sshpass 在 sftp 结束后不会自己退出，改由完成标记回收并回传真实退出码。",
        "上传下载失败时立即返回错误，不再等到超时。",
      ],
    },
    {
      version: "1.5.15",
      date: "2026-09-11",
      title: "新增统一通知中心并合并模型与推理等级选择",
      highlights: [
        "新增统一通知中心，汇总提示、历史记录与未读徽标，窗口失焦时推送 Windows/macOS 原生通知。",
        "模型与推理等级合并为输入框内的统一控件，支持搜索、分组与快速模式切换。",
        "发送按钮旁新增上下文占用环，展示上下文构成、token 明细与会话成本。",
        "文件右键菜单支持复制文件本体，思考行改为折叠展示，长会话更易阅读。",
      ],
    },
    {
      version: "1.5.14",
      date: "2026-08-26",
      title: "增强多内核会话、PyCharm 集成与项目工作区",
      highlights: [
        "支持在 Pi 与 Codex 会话内核之间切换，并保留对应的历史会话与用量信息。",
        "PyCharm 插件改为独立 Pi CLI 集成，提供代码审查面板、项目上下文、会话管理和配置入口。",
        "项目会话按所属项目分组，最近列表聚焦无项目会话，支持折叠、展开和更清晰的新建入口。",
        "增强数据库连接恢复、扩展管理、Git 操作与更新安全校验，提升长时间工作稳定性。",
        "优化侧栏滚动、会话状态展示和原生用量解析，改善大项目与长会话使用体验。",
      ],
    },
    {
      version: "1.5.13",
      date: "2026-08-17",
      title: "统一工具提示并优化会话摘要展示",
      highlights: [
        "界面控件统一使用自定义 Tooltip，提升提示样式与交互的一致性。",
        "会话压缩与分支摘要支持按需展开，长会话浏览更紧凑。",
        "Completion review 默认收起并支持展开查看，减少过程信息对最终答复的干扰。",
      ],
    },
    {
      version: "1.5.12",
      date: "2026-08-14",
      title: "增强识图与供应商管理并完善发布运行时",
      highlights: [
        "识图新增失败自动回退与模型择优，修复识图等待中会话被误清理的问题。",
        "供应商密钥支持分组管理，模型与运行阶段展示更清晰。",
        "接入 OpenCode Go，扩展数据库作用域发现，前端项目支持通过 SFTP 发布。",
        "会话审阅栏支持多项目，并优化发布隔离与运行阶段状态展示。",
        "不同安装目录的版本使用隔离的 Pi 与 Node 运行时，并完善无系统 Node 环境下的启动检查。",
      ],
    },
    {
      version: "1.5.11",
      date: "2026-08-11",
      title: "增强会话审阅与供应商导入",
      highlights: [
        "会话审阅栏新增 Git 工作区变更统计，实时展示暂存、未暂存、未跟踪文件和变更行数。",
        "支持按 Agent 扫描并选择性导入 CC Switch 供应商，同时保留清晰的供应商名称。",
        "优化冷启动连接、频道资源复用和 Pi 维护任务顺序，缩短进入工作区的等待时间。",
        "减少审阅栏无效轮询和重复渲染，并限制超长会话的首屏分页范围。",
      ],
    },
    {
      version: "1.5.10",
      date: "2026-08-10",
      title: "重构会话工作台并增强终端与运行时",
      highlights: [
        "重新组织会话顶栏、输入区和右侧审阅栏，集中展示变更、任务与活动状态。",
        "新增内嵌终端与多标签终端面板，并完善流式用量、首响应耗时和当前回合文件统计。",
        "支持发现和管理通用 Agent Skills 目录，技能资源无需复制即可启用。",
        "新增供应商快速切换入口，并优化会话模型、思考强度和上下文设置。",
        "升级自包含 Pi 运行时的检查与自愈流程，改进启动加载、跨平台打包和更新可靠性。",
      ],
    },
    {
      version: "1.5.9",
      date: "2026-08-07",
      title: "新增完整更新日志与升级后首次提示",
      highlights: [
        "升级后首次打开应用时展示尚未读过的版本更新内容。",
        "版本信息窗口新增历史版本更新说明入口，可查看全部正式版本。",
        "官网新增更新日志时间线，应用与官网共用同一份版本数据。",
        "助手回答新增复制操作，复制时保留可见 Markdown 并排除思考内容。",
        "文件变更摘要默认展示前三项，其余文件可展开查看并保留差异状态。",
      ],
    },
    {
      version: "1.5.8",
      date: "2026-08-07",
      title: "增强对话导航、Git 工作流与前端交付",
      highlights: [
        "新增会话轮次快速导航，并为失败消息提供恢复操作。",
        "完善 Git 提交处理、面板交互及前端项目打包流程。",
        "收紧官网发布认证，支持大文件断点续传与发布后校验。",
      ],
    },
    {
      version: "1.5.7",
      date: "2026-08-06",
      title: "增强 SSH、项目排序与扩展管理",
      highlights: [
        "SSH 连接新增密钥认证、凭据导入和更可靠的会话状态管理。",
        "项目置顶排序与会话导航行为保持一致。",
        "完善扩展管理交互及工具活动展示。",
      ],
    },
    {
      version: "1.5.6",
      date: "2026-08-06",
      title: "完善上下文引用与会话编辑",
      highlights: [
        "支持文件、项目和 Skill 作为对话上下文引用。",
        "新增用户消息编辑、撤回、分支切换和空项目对话。",
        "增强会话过程展示与站点发布完成处理。",
      ],
    },
    {
      version: "1.5.5",
      date: "2026-08-05",
      title: "增强站点发布、技能导入与模型管理",
      highlights: [
        "新增站点发布进度、取消操作和安全 SSH 运行时校验。",
        "合并导入 Codex 与 Agents 技能并处理重复项。",
        "支持供应商模型发现、补全和 cc-switch 配置导入。",
        "集成桌面补丁工具并提升发布归档兼容性。",
      ],
    },
    {
      version: "1.5.4",
      date: "2026-08-05",
      title: "新增一键发布下载站点流程",
      highlights: [
        "从桌面端完成打包、清单生成、上传和线上版本切换。",
        "发布产物同时提供安装版、绿色版与增量更新包。",
        "新增公开下载页和发布文件完整性校验。",
      ],
    },
    {
      version: "1.5.3",
      date: "2026-08-05",
      title: "扩展工程工作台与运行可观测性",
      highlights: [
        "数据库表格分页支持直达首页和末页，并增加连接池安全守卫。",
        "新增总 Token 用量看板、模型统计、缓存命中率和延迟指标。",
        "新增桌面主题、背景壁纸及持久化外观设置。",
        "重构会话进程池、批量任务管理与截断响应恢复。",
        "支持 Codex 资源导入并统一 PI Desktop 产品名称。",
      ],
    },
    {
      version: "1.5.2",
      date: "2026-07-30",
      title: "新增项目快捷操作与代理行为规则",
      highlights: [
        "项目右键菜单支持在 IDE 或终端中打开并复制路径。",
        "向代理注入任务面板生命周期和批量操作规则。",
      ],
    },
    {
      version: "1.5.1",
      date: "2026-07-29",
      title: "增强工作区标签与 Git 文件操作",
      highlights: [
        "工作区标签支持重命名、固定和拖拽排序。",
        "数据库标签显示数据库与表信息。",
        "Git 追踪文件支持回滚、删除和加入 .gitignore。",
      ],
    },
    {
      version: "1.5.0",
      date: "2026-07-29",
      title: "引入多项目 Git 与数据库标签工作区",
      highlights: [
        "Git 面板按项目打开多个独立标签。",
        "数据库连接和查询结果支持多标签并采用 PyCharm 式命名。",
      ],
    },
    {
      version: "1.4.9",
      date: "2026-07-29",
      title: "数据库查询结果支持多标签",
      highlights: ["数据库控制台查询结果可切换、关闭并独立保留。"],
    },
    {
      version: "1.4.8",
      date: "2026-07-29",
      title: "新增聊天文件引用与选中 SQL 运行",
      highlights: [
        "聊天输入支持文件引用 chip，项目上下文更明确。",
        "SQL 控制台可仅运行当前选中的语句。",
      ],
    },
    {
      version: "1.4.7",
      date: "2026-07-29",
      title: "加快应用冷启动",
      highlights: ["启用 V8 编译缓存，减少后续启动时的脚本编译开销。"],
    },
    {
      version: "1.4.6",
      date: "2026-07-29",
      title: "补充 Git 推送状态",
      highlights: ["Git 提交历史新增推送状态徽章，远端同步状态更清晰。"],
    },
    {
      version: "1.4.5",
      date: "2026-07-29",
      title: "优化自动续跑提示与结束判断",
      highlights: [
        "隐藏内部自动重试提示，减少会话噪声。",
        "收窄前言型伪结束检测，降低错误续跑概率。",
      ],
    },
    {
      version: "1.4.4",
      date: "2026-07-29",
      title: "修复工具调用缺失导致的会话中断",
      highlights: ["网关遗漏工具调用时，在 agent settled 后自动恢复执行。"],
    },
    {
      version: "1.4.3",
      date: "2026-07-29",
      title: "提升 Windows 运行时兼容性",
      highlights: [
        "修复 Windows 下 npm 命令调用。",
        "完善便携 Node 运行时下载与解压流程。",
      ],
    },
    {
      version: "1.4.2",
      date: "2026-07-28",
      title: "完善 AI 提交信息与任务面板",
      highlights: [
        "优化 Git 提交信息生成质量。",
        "增强任务面板状态处理和错误反馈。",
      ],
    },
    {
      version: "1.4.1",
      date: "2026-07-28",
      title: "统一会话、Git 与数据库标签栏",
      highlights: [
        "会话、Git 和数据库统一进入工作区标签页。",
        "修复多合并候选下自更新无法 fast-forward 的问题。",
      ],
    },
    {
      version: "1.4.0",
      date: "2026-07-28",
      title: "新增数据库管理面板与便携 Node",
      highlights: [
        "新增数据库连接、结构浏览、SQL 控制台与结果表格。",
        "重构 Git 分支弹窗和标签管理。",
        "内置便携 Node 运行时，降低目标电脑环境依赖。",
      ],
    },
    {
      version: "1.3.0",
      date: "2026-07-28",
      title: "增强 Git 历史与 Pi 更新可靠性",
      highlights: [
        "Git 面板新增提交详情与历史过滤。",
        "内置 Pi 原子更新和运行时损坏自愈。",
      ],
    },
    {
      version: "1.2.0",
      date: "2026-07-28",
      title: "新增完整 Git 管理面板",
      highlights: [
        "支持分支、合并、拉取、推送和勾选文件提交。",
        "支持由 AI 生成提交信息。",
      ],
    },
    {
      version: "1.1.0",
      date: "2026-07-27",
      title: "加入绿色版增量更新与工作区设置",
      highlights: [
        "绿色版支持下载增量包、原子替换并自动重启。",
        "新增提示词创建、侧边栏折叠和版本主动检查。",
      ],
    },
    {
      version: "1.0.0",
      date: "2026-07-27",
      title: "首个正式版本",
      highlights: [
        "提供项目会话、附件、本地发送队列和代码代理工作区。",
        "支持扩展管理、应用自更新与免安装运行时。",
        "集成模型配置、工具调用和会话历史。",
      ],
    },
  ];

  function versionParts(value) {
    const match = String(value || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)$/);
    return match ? match.slice(1).map(Number) : null;
  }

  function compareVersions(left, right) {
    const a = versionParts(left);
    const b = versionParts(right);
    if (!a || !b) return null;
    for (let index = 0; index < 3; index += 1) {
      if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
    }
    return 0;
  }

  function find(version) {
    const normalized = String(version || "").replace(/^v/i, "");
    return releases.find((release) => release.version === normalized) || null;
  }

  function unseenSince(lastSeenVersion, currentVersion) {
    const current = find(currentVersion);
    if (!current) return [];
    if (!lastSeenVersion || compareVersions(lastSeenVersion, current.version) === null) return [current];
    if (compareVersions(lastSeenVersion, current.version) >= 0) return [];
    return releases.filter((release) =>
      compareVersions(release.version, lastSeenVersion) > 0 &&
      compareVersions(release.version, current.version) <= 0
    );
  }

  for (const release of releases) {
    Object.freeze(release.highlights);
    Object.freeze(release);
  }
  Object.freeze(releases);

  return Object.freeze({
    currentVersion: releases[0].version,
    releases,
    compareVersions,
    find,
    unseenSince,
  });
});
