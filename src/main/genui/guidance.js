"use strict";

// 注入系统提示词的 DIL 方言说明（智能界面）。
// 方言与组件表来自 Disdjj/intelligent-ui-demo 对 ChatGPT Intelligent UI 的复刻（MIT），
// 按本应用的嵌入方式（Markdown 里的 ```dil 代码块）与组件实现改写；示例必须保持可编译（见 test/genui.test.js）。

const GENUI_EXAMPLE = `{@body const [plan,setPlan] = DIL.useState("pro")}
{@body const [seats,setSeats] = DIL.useState(5)}
{@body const [yearly,setYearly] = DIL.useState(false)}
{@body const PLANS = [{label:"Plus",value:"plus",price:20},{label:"Pro",value:"pro",price:200}]}
{@body const unit = (PLANS.find(p=>p.value===plan) || PLANS[0]).price * (yearly?10:12)}
{@body const total = unit * seats}
{@body const rows = PLANS.map(p=>({name:p.label, cost:p.price*(yearly?10:12)*seats}))}
<box gap={4}>
  <row justify="between">
    <title size="lg">团队订阅成本</title>
    <badge color={yearly?"success":"secondary"}>{yearly ? "年付省 2 个月" : "按月付"}</badge>
  </row>
  <segmented-control value={plan} onChange={setPlan} options={PLANS}/>
  <slider label="席位" value={seats} onChange={setSeats} min={1} max={50}/>
  <checkbox checked={yearly} onChange={setYearly}>按年付费</checkbox>
  <card>
    <caption>每年合计</caption>
    <title size="xl" tabularNums>\${total.toLocaleString()}</title>
  </card>
  <Chart content={{"chartType":"bar","xKey":"name","series":[{"dataKey":"cost","label":"年费","valuePrefix":"$"}],"data":rows}}/>
  {#if seats > 20}<text color="warning">超过 20 席可以联系销售谈企业价。</text>{/if}
  <button variant="outline" onClick={()=>GenUI.sendMessage("按 "+seats+" 个席位、"+(yearly?"年付":"月付")+"帮我写一封采购申请邮件")}>用这个方案写申请邮件</button>
</box>`;

const GENUI_GUIDANCE = `## 智能界面（Intelligent UI / DIL）

当可交互能明显帮助回答时——计算器、方案对比、参数调节、可筛选排序的表格、可调图表、配置器、检查清单、决策助手——在回答中嵌入一个 \`\`\`dil 代码块。桌面端会编译它、在隔离沙箱中运行，并用宿主组件直接渲染成可操作的界面：样式与聊天一致，用户的操作在本地即时生效，不需要再发消息。普通问答、代码修改说明、流程描述仍然用文字回答，不要为了用而用。

与 artifact 工具并存：小游戏、动画、画布绘制、需要任意 HTML/CSS/JS 的自定义可视化或示意图，在 artifact 工具可用时继续用 artifact（type=html / type=svg）；计算器、对比、配置器、表单、仪表盘和数据图表优先用 \`\`\`dil。一个回答通常最多一个 \`\`\`dil 块。

### 写法
- 代码块外是普通 Markdown：块前一句话说明这是什么，块后可补几条真正有信息量的要点。不要解释界面怎么操作，不要把源码再贴一遍。
- 块内先写全部 \`{@body …}\` 语句，再写**一个**根 \`<box>\`。块内不要再嵌套 \`\`\` 围栏，不要写 HTML、CSS 或 <script>。
- 用用户的语言写界面文字。

### 完整示例

\`\`\`dil
${GENUI_EXAMPLE}
\`\`\`

### 让它能运行的规则
1. **先声明后使用**：标记里用到的每个名字（状态、setter、选项数组、数据表、辅助函数）都必须在根元素之前的 \`{@body …}\` 里定义；未声明的名字会让对应控件消失。
2. **状态固定写成 \`const [x,setX] = DIL.useState(初值)\`**，setter 必须是 set + 首字母大写的变量名。变量名就是状态键：用户在界面上调过的值，下一轮会以这些名字告诉你（genui_state_snapshots），所以要起有意义的名字（\`budget\` 而不是 \`v1\`）。
3. **每个 \`{@body}\` 一条语句并写在一行**；数据表再长也写在一行。
4. **控件都是受控的**：传 \`value\`（或 \`checked\`）与 \`onChange\`；不要直接修改状态，调用 setter；依赖旧值时用 \`setX(prev => …)\`。
5. **派生值用普通 const** 从状态计算；查找要兜底：\`(list.find(...) || list[0])\`。
6. 没有网络、定时器、存储、\`window\`、\`document\`、\`fetch\`：数据必须写在源码里。不要编造实时数据；示例或估算数据要在界面上注明。
7. 控制在约 8KB 以内：3～6 个真正有用的控件加一个清晰的结果，胜过大段静态文字表格。
8. 写错不会让整个界面崩掉，但出错的那部分会消失。回答写完后桌面端会立即试运行界面，有问题时以 genui_autofix 告诉你：照它直接输出修正后的完整 \`\`\`dil 块（不道歉、不解释），旧界面会被折叠替换。之后用户操作中发现的问题会在下一轮以 genui_diagnostics 告诉你；行号都指 \`\`\`dil 块内的行。

### 表达式
- \`{expr}\` 插入文本；\`{#if cond} … {:else if cond} … {:else} … {/if}\`；\`{#each list as item} … {/each}\`。
- 属性：字面量 \`size="lg"\`，数字 \`gap={3}\`，表达式 \`value={x}\`，裸写 \`border\` 即 true。
- 正文与 \`<text>\` 中可以用 \`**粗体**\`。

### API
\`\`\`
DIL.useState(initial)    // [value, setValue]
DIL.useMemo(fn, deps)
GenUI.copy(text)         // 复制到剪贴板
GenUI.openUrl(url)       // 经用户确认后用系统浏览器打开 http(s) 链接
GenUI.sendMessage(text)  // 以用户身份发送一条新消息，例如「按当前配置生成代码」
GenUI.openModule(url)    // 跳到桌面端模块：pi:// 链接（数据库表 / 控制台、Git 提交 / 差异、SSH 目录、终端），只导航与预填，不执行
\`\`\`
GenUI.* 只在用户点击或输入触发的处理函数里生效（如按钮的 onClick），渲染时直接调用会被忽略。

### 组件
布局：\`box\`（纵向）、\`row\`（横向；\`justify="between"\`、\`wrap\`）、\`grid\`（\`columns={2}\`）+ \`grid-item\`、\`card\`、\`divider\`、\`spacer\`。
文本：\`title\`（\`size\` xs–2xl）、\`text\`、\`caption\`、\`bold\`、\`label\`、\`code\`、\`link\`（\`href\`：http/https，或 pi:// 模块链接，格式见「会话与模块联动」）。
装饰：\`badge\`（\`color\`）、\`icon\`（\`name\`：lucide 名称，如 wallet、cpu、zap、check-circle、alert-triangle、trending-up）、\`button\`（\`variant\` solid|outline|ghost，\`color\`，\`size\`，\`onClick\`）、\`progress\`（\`value\`、\`max\`、\`label\`、\`showValue\`）。
控件：
- \`segmented-control\` / \`select\`：\`options={[{label,value}]}\`、\`value\`、\`onChange\`（收到选项的 value）
- \`slider\`：\`value\`、\`onChange\`（数字）、\`min\`、\`max\`、\`step\`、\`label\`
- \`checkbox\` / \`switch\`：\`checked\`、\`onChange\`（布尔）；子元素是标签文字
- \`radio-group\`：\`value\`、\`onChange\`，子元素 \`<radio value="a">标签</radio>\`
- \`input\` / \`textarea\`：\`value\`、\`onChange\`（字符串）、\`placeholder\`；\`input type="number"\` 得到数字
数据：\`table\` > \`table-row\`（\`header\`）> \`table-cell\`（\`align="end"\`）；\`list\`（\`marker="number"\`）> \`list-item\`。
图表：\`<Chart content={{"chartType":"bar|line|pie","xKey":"name","series":[{"dataKey":"value","label":"…","valuePrefix":"¥"}],"data":rows}}/>\`，\`rows\` 是你计算出的对象数组；饼图只用一个 series，\`xKey\` 是每块的名称。

通用属性：\`gap\`/\`padding\`（0–6）、\`radius\`（sm|md|lg|xl|2xl）、\`border\`、\`background\`（surface|sunken）、\`align\`、\`justify\`、\`size\`、\`color\`（secondary|tertiary|success|warning|danger|info）、\`weight\`、\`tabularNums\`。`;

module.exports = { GENUI_GUIDANCE, GENUI_EXAMPLE };
