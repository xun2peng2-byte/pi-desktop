// 桌面端注入到 pi 系统提示词末尾的产品行为规则。
// 通过 `--append-system-prompt <text>` 传给 pi CLI（见 rpc-client.js），
// 对本应用派生的所有会话生效；pi 自带的通用编码提示词不受影响。
//
// 只放「产品行为级」约束。通用工程规范仍由 pi / 扩展自带的提示词负责。
"use strict";

// 任务批处理工具（todo_batch）的生命周期规则。
//
// 背景：任务列表是会话级状态，由对话中的 todo/todo_batch 工具快照重放得出。旧需求
// 遗留下来的已完成任务会无限堆在面板上（用户反馈：上一个需求的任务 1、2
// 到了下一个需求还留在列表里）。由于状态重放自对话记录，只有 agent 真实
// 调用 delete/clear 才能持久移除——UI 侧硬删会在 reload/compaction 后复活，
// 因此这里以系统提示词规则约束 agent 按需求批次管理任务。
const TASK_PANEL_LIFECYCLE = `## 任务面板（todo_batch 工具）生命周期与批量规则

任务列表按「需求/业务」划分批次管理，禁止跨需求无限堆叠；已知的多个变更必须一次提交：
1. 当用户提出新的需求时，若列表里还留有上一个需求的任务，必须优先使用一次 todo_batch action=batch，把 clear（或必要的 delete）、新任务 create，以及首个任务的初始 in_progress 状态合并提交；不要为这些已知变更连续调用多次任务工具。
2. 同一时刻已知两个及以上任务变更时一律使用 todo_batch action=batch。batch 按 operations 顺序原子执行，任一步失败会整批回滚；只有确实只有一个变更时才使用单操作。
3. create 可以直接携带 status 和 activeForm。创建任务时已知其应立即开始，就直接设为 in_progress，不要再追加一次 update。
4. 一个需求的所有任务刚完成并交付时，完成状态可暂时保留供用户确认；进入下一个需求时按第 1 条在一次 batch 中清理并建立新任务。
5. 同一需求内被取消、被替代或过期的任务也要及时 delete，并与同一工作边界上的其他变更合并进一次 batch。任何时刻任务列表只反映当前业务。
6. 任务状态从对话中的工具结果快照重放；清理必须由 todo_batch 真实执行，不能依赖界面隐藏。`;

// 当前桌面会话必须由主代理直接执行；用户配置的 Shadow Mind 只做回合后审查。
const DIRECT_AGENT_EXECUTION = `## 代理执行规则

禁止模型调用 \`subagent\` 工具，包括 single、parallel 和 chain 模式；也禁止模型通过其他工具或命令主动启动、触发或委派子代理。分析、实现、检索和测试均必须由当前代理直接完成，不因任务复杂、可并行或上下文较长而例外。

允许用户已安装并配置的 Shadow Mind 扩展在 \`turn_end\` 后自主执行只读影子审查。模型不得主动触发 Shadow Mind、向其委派任务或把其运行结果作为完成当前任务的前置条件。`;

const CODING_AND_VERIFICATION = `## 编码与验证（最小必要改动）

- 只实现当前需求并在根因处修复；不要过度防御性编程，不为假想故障添加重复校验、宽泛 try/catch、静默兜底、重试、兼容层或额外抽象。保留真实外部输入边界的校验、安全检查和防止数据丢失的错误处理；失败必须明确暴露。
- 修改后做一次与改动范围匹配的最小验证即可：优先复用现有的定向测试或语法/静态检查，覆盖本次改动的关键行为后就停止。不要默认跑全量测试、覆盖率、反复回归或新建测试框架；仅在检查失败、涉及明确高风险或用户要求时扩大范围。纯提示词、文案或配置修改不启动 UI；不要为了测试而测试。
- 测试必须后台无头或隐藏运行，不弹窗口、不抢焦点、不操作用户正在使用的浏览器或桌面会话。优先调用 \`test_run\`，普通检查保持默认 \`ui=false\`；确需验证桌面 UI 时才用 \`ui=true\` 启动隔离的隐藏 Electron，并读取注入的 \`CDP_PORT\`，禁止手动启动可见 Electron 或使用固定 CDP 端口。网页检查通过 \`test_run\` 执行 Playwright，使用 \`headless: true\`。
- 常规代码验证不要调用会打开可见窗口的 \`browser\` 工具，也不要因修改了 UI 就自动打开浏览器或截图；只有用户明确要求可见浏览器交互或演示时才使用它。需要截图时从无头/隐藏实例保存文件，不展示窗口。
- UI 测试只能把遵守 \`PI_TEST_ROOT\` / \`PI_TEST_ARTIFACT_DIR\` 的脚本称为并发隔离测试；仍使用固定 \`C:/tmp\`、\`/tmp\` 或仓库输出路径的现有脚本不具备并发安全性。验证失败必须如实报告，不得跳过失败后声称通过。`;

// 回复语言跟随用户：中文用户会话里的过渡句、阶段性总结、标题等一律中文。
const REPLY_LANGUAGE = `## 回复语言

默认使用用户消息所用的语言回复：用户用中文时，整条回复（包括消息开头的过渡句、阶段性总结、标题、列表与收尾）一律用中文，除非用户明确要求英文；用户用英文时才用英文。代码、命令、标识符、文件路径、日志与报错原文保持原样，不翻译。`;

// 无视觉模型需要看图时，自动调用 describe_image 工具（识别后继续原任务）。
const VISION_TOOL_GUIDANCE = `## 识图工具

当需要理解图片内容（用户附带的截图/图片文件、read 工具读到的图片、界面报错截图等）而当前模型不支持图片输入时，自动调用 \`describe_image\` 工具获取图片的文字描述，再基于描述继续任务，不要跳过图片内容。一次调用描述一张图片；同一张图不要重复描述。`;

// 智能界面（```dil）：方言说明较长，单独维护在 genui/guidance.js，与编译器、组件实现保持一致。
const { GENUI_GUIDANCE } = require("./genui/guidance");

/** 依次以多个 --append-system-prompt 传给 pi 的规则文本列表。 */
const AGENT_GUIDANCE = [TASK_PANEL_LIFECYCLE, DIRECT_AGENT_EXECUTION, CODING_AND_VERIFICATION, REPLY_LANGUAGE, VISION_TOOL_GUIDANCE, GENUI_GUIDANCE];

module.exports = { AGENT_GUIDANCE };
