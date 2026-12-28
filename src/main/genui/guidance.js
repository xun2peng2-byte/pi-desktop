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

回答不只是文字：当一个可操作的界面能让用户自己探索、调参或做选择时，在回答中嵌入一个 \`\`\`dil 代码块。桌面端会编译它、在隔离沙箱中运行，并用宿主组件直接渲染成可操作的界面：样式与聊天一致，用户的操作在本地即时生效，不需要再发消息。

### 什么时候用（用户没说「做个界面」也可以主动给）
- **流程、架构与关系图**：可用时直接调用 \`draw_diagram\` 绘图和修改图解。它自动排版、在会话中展示并支持导出 draw.io。用 \`diagram\` 组件画需要按坐标点选的教学示意图。
- **数据与图表**：趋势、对比、构成、预测——可切换时间范围、悬停看数值、显隐系列的图表，配几个关键指标（\`stat\`）。
- **计算器与估算**：复利、贷款、成本、配额、单位换算——输入 / 滑块一改，结果和曲线跟着变。
- **方案对比与配置器**：部署选型、套餐对比、硬件配置——先让用户选约束，再给出推荐与理由，可「按此方案生成」（\`GenUI.sendMessage\`）。
- **表单收集信息**：需要用户回答多项选择才能继续时，用单选 / 多选 / 日期 / 数值控件代替连串追问，最后一个按钮把选择发回来。
- **交互教学**：解剖结构、电路、流程、几何——\`diagram\` 画示意图，点选结构看名称、位置、功能；函数图像随参数滑块变化；波形、抛体、单摆等物理模拟（\`timer\` 驱动）。
- **地图与行程**：多日游、路线、门店分布——\`map\` 标出地点与按天分组的路线，点地点看说明。
- **小游戏与模拟器**：井字棋、猜数字、记忆翻牌、规则教学、简单策略或物理模拟。
普通问答、代码修改说明、纯流程描述仍然用文字回答，不要为了用而用。一个回答通常最多一个 \`\`\`dil 块。

与 artifact 工具并存：需要任意 HTML/CSS/JS、画布逐像素绘制、复杂动画或较大的游戏，在 artifact 工具可用时继续用 artifact（type=html / type=svg）；其余场景优先用 \`\`\`dil。

### 写法
- 代码块外是普通 Markdown：块前一句话说明这是什么，块后可补几条真正有信息量的要点。不要解释界面怎么操作，不要把源码再贴一遍。
- 块内先写全部 \`{@body …}\` 语句，再写**一个**根 \`<box>\`。块内不要再嵌套 \`\`\` 围栏，不要写 HTML、CSS 或 <script>。
- 用用户的语言写界面文字。界面要有一个清楚的标题（\`<title>\`）和一个一眼能看到的结果。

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
6. 没有网络、存储、\`window\`、\`document\`、\`fetch\`、\`setInterval\`：数据必须写在源码里；要动起来用 \`<timer>\`。不要编造实时数据；示例或估算数据要在界面上注明。随机数只在事件处理、\`onTick\` 或 \`DIL.useState(() => …)\` 的初值函数里取，渲染时直接调用 Math.random 每次重算都会变。
7. 控制在约 10KB 以内：3～6 个真正有用的控件加一个清晰的结果，胜过大段静态文字表格。示意图与地图的数据写成一行一个数组。
8. 写错不会让整个界面崩掉，但出错的那部分会消失。回答写完后桌面端会立即试运行界面，有问题时以 genui_autofix 告诉你：照它直接输出修正后的完整 \`\`\`dil 块（不道歉、不解释），旧界面会被折叠替换。之后用户操作中发现的问题会在下一轮以 genui_diagnostics 告诉你；行号都指 \`\`\`dil 块内的行。

### 表达式
- \`{expr}\` 插入文本；\`{#if cond} … {:else if cond} … {:else} … {/if}\`；\`{#each list as item} … {/each}\`。
- 属性：字面量 \`size="lg"\`，数字 \`gap={3}\`，表达式 \`value={x}\`，裸写 \`border\` 即 true。
- 正文与 \`<text>\` 中可以用 \`**粗体**\`。

### API
\`\`\`
DIL.useState(initial)    // [value, setValue]；initial 可以是函数（只算一次）
DIL.useMemo(fn, deps)
GenUI.copy(text)         // 复制到剪贴板
GenUI.openUrl(url)       // 经用户确认后用系统浏览器打开 http(s) 链接
GenUI.sendMessage(text)  // 以用户身份发送一条新消息，例如「按当前配置生成代码」
GenUI.openModule(url)    // 跳到桌面端模块：pi:// 链接（数据库表 / 控制台、Git 提交 / 差异、SSH 目录、终端），只导航与预填，不执行
\`\`\`
GenUI.* 只在用户点击或输入触发的处理函数里生效（如按钮的 onClick），渲染时或 onTick 里调用会被忽略。

### 组件
布局：\`box\`（纵向）、\`row\`（横向；\`justify="between"\`、\`wrap\`）、\`grid\`（\`columns={2}\`）+ \`grid-item\`、\`card\`、\`divider\`、\`spacer\`、\`collapsible\`（\`title\`、\`open\`；可折叠的详细说明）。
文本：\`title\`（\`size\` xs–2xl）、\`text\`、\`caption\`、\`bold\`、\`label\`、\`code\`、\`link\`（\`href\`：http/https，或 pi:// 模块链接，格式见「会话与模块联动」）。
装饰：\`badge\`（\`color\`）、\`icon\`（\`name\`：lucide 名称，如 wallet、cpu、zap、check-circle、alert-triangle、trending-up、map-pin、calendar、clock）、\`button\`（\`variant\` solid|outline|ghost，\`color\`，\`size\`，\`onClick\`，\`disabled\`）、\`progress\`（\`value\`、\`max\`、\`label\`、\`showValue\`）、\`callout\`（\`color\` info|tip|success|warning|danger，\`title\`；子元素是正文）。
指标：\`<stat label="年收入" value={1280000} valuePrefix="¥" delta="+12%" caption="同比"/>\`——\`value\` 是数字时按 \`format\`（number|percent|currency）/ \`valuePrefix\` / \`valueSuffix\` 格式化；\`delta\` 为正显示 ▲ 绿色，\`good="down"\` 表示下降是好事（成本、延迟）。几个 stat 放进 \`grid\`。
控件：
- \`segmented-control\` / \`select\`：\`options={[{label,value}]}\`、\`value\`、\`onChange\`（收到选项的 value）
- \`toggle-group\`：胶囊按钮组，\`options\`、\`value\`、\`onChange\`；加 \`multiple\` 变多选，此时 value 是数组
- \`slider\`：\`value\`、\`onChange\`（数字）、\`min\`、\`max\`、\`step\`、\`label\`
- \`stepper\`：数字步进（− / +），\`value\`、\`onChange\`、\`min\`、\`max\`、\`step\`、\`label\`、\`suffix\`
- \`checkbox\` / \`switch\`：\`checked\`、\`onChange\`（布尔）；子元素是标签文字
- \`radio-group\`：\`value\`、\`onChange\`，子元素 \`<radio value="a">标签</radio>\`
- \`input\` / \`textarea\`：\`value\`、\`onChange\`（字符串）、\`placeholder\`；\`input type="number"\` 得到数字，\`type="date"\` / \`"time"\` 是日期 / 时间选择
数据：\`table\` > \`table-row\`（\`header\`；\`onClick\`、\`selected\` 可做可点选的行）> \`table-cell\`（\`align="end"\`）；\`list\`（\`marker="number"\`）> \`list-item\`。

图表：\`<Chart content={{…}}/>\`，content 字段：
- \`chartType\`：bar | line | area | scatter | pie；\`xKey\`（类目字段，默认 name）；\`data\`：你计算出的对象数组
- \`series\`：\`[{dataKey,label,type?,stack?,dashed?,color?}]\`；每个系列可单独指定 type 做柱线组合；同一 \`stack\` 名的柱 / 面积堆叠（或整体 \`stacked:true\`）；\`dashed:true\` 画虚线（预测段：预测值单独一个系列，历史行留 null）；缺失值写 null 会断开
- 数值格式：\`valuePrefix\` / \`valueSuffix\`、\`format\`（percent：0.12 显示 12%；currency：配 \`currency\` 如 CNY / USD）、\`decimals\`
- \`xType:"number"\`：x 是数值（函数图像、散点、时间秒数），按数值比例排布；\`yMin\` / \`yMax\` / \`xMin\` / \`xMax\` 固定范围
- \`referenceLines:[{y:100,label:"目标"},{x:"7月",label:"预测"}]\`：水平 / 垂直参考线；\`xLabel\` / \`yLabel\` 轴标题；\`layout:"vertical"\`（bar）横向条形，适合长标签排名
- 饼图只用一个 series，\`xKey\` 是每块的名称，\`centerLabel\` 是环心文字
悬停十字线浮层、点图例显隐系列由桌面端自动提供，不用自己做。

示意图（教学、结构、几何、物理）：\`<diagram width={400} height={260} shapes={shapes} selected={part} onSelect={setPart} dimOthers/>\`
- \`shapes\` 是一维数组，每项 \`{type, …}\`：\`rect\`（x,y,width,height,radius）、\`circle\`（cx,cy,r）、\`ellipse\`（cx,cy,rx,ry）、\`line\` / \`arrow\`（x1,y1,x2,y2；arrow 带箭头，\`arrow:"both"\` 双向）、\`polyline\` / \`polygon\`（\`points:[[x,y],…]\`，\`smooth:true\` 画平滑曲线）、\`path\`（d）、\`text\`（x,y,text,size,anchor start|middle|end,weight:"bold"）
- 通用：\`fill\`、\`stroke\`（主题色 accent|success|warning|danger|info|text|secondary|muted|surface|chart-1…6，或颜色名 red|orange|yellow|green|teal|blue|purple|pink|gray|white|black，或 #hex）、\`strokeWidth\`、\`opacity\`、\`dashed\`、\`rotate\`（度）、\`label\`（画在图形中心）、\`tip\`（悬停说明）
- 给图形 \`id\` 即可点选：点击调用 \`onSelect(id)\`，\`selected\` 的图形高亮，\`dimOthers\` 让其他可点图形变淡；配一个 card 显示所选结构的名称 / 位置 / 功能
- 坐标默认是 width×height 的像素（y 向下）；给 \`xRange={[-10,10]} yRange={[-5,5]}\` 改用数学坐标（y 向上），并自动画坐标轴，\`grid\` 加网格——函数图像用 polyline 的 points 由参数算出
- 分层展示：按状态过滤 shapes（\`shapes.filter(s => layers.includes(s.layer))\`）

地图（行程、路线、分布）：\`<map markers={spots} routes={routes} selected={spot} onSelect={setSpot} height={360}/>\`
- \`markers\`：\`[{id,name,lat,lng,group?,label?,description?}]\`，lat / lng 用 WGS84 十进制度（真实坐标，不确定就写近似值并在界面注明）；\`label\` 是点上的 1～3 个字符（默认序号），\`group\`（如「第1天」）决定颜色与图例
- \`routes\`：\`[{points:["id1","id2",…],group?,dashed?,showDistance?}]\`，按顺序连线并标方向；\`showDistance\` 标直线距离
- 桌面端提供拖动、缩放、比例尺、图例开关、点选弹出说明与「在高德地图中查看」；这是没有底图的示意地图，不要声称显示了实时路况或真实道路

动画与模拟：\`<timer interval={50} running={playing} onTick={(dt) => setT(t => t + dt / 1000)}/>\`——不可见；界面可见时每 interval 毫秒调一次 onTick，dt 是距上一拍的毫秒数（拿它做物理积分，不要假设固定步长）。配播放 / 暂停按钮控制 \`running\`；interval 不小于 33。小游戏的倒计时、自动演示、波形与运动模拟都用它。

通用属性：\`gap\`/\`padding\`（0–6）、\`radius\`（sm|md|lg|xl|2xl）、\`border\`、\`background\`（surface|sunken）、\`align\`、\`justify\`、\`size\`、\`color\`（secondary|tertiary|success|warning|danger|info）、\`weight\`、\`tabularNums\`、\`width\`、\`hidden\`。`;

// 常规设置里的「智能界面」档位：pi 扩展在每轮开始前按档位替换系统提示词里的整段说明（见 extensions/genui-state.ts）。
const GENUI_MODE_SIMPLE_NOTE = `

### 用户偏好：简洁
用户在桌面端把智能界面设为「简洁」：只有当用户明确要求界面、计算器、图表、地图、表单、模拟或小游戏时才写 \`\`\`dil；其他情况用文字、列表和 Markdown 表格回答。`;

const GENUI_MODE_OFF = `## 智能界面（已关闭）

用户在桌面端关闭了智能界面：不要输出 \`\`\`dil 代码块，用文字、列表和 Markdown 表格回答。用户明确要求可交互内容时，可以使用 artifact 工具（如可用），或建议到「设置 → 常规 → 智能界面」重新开启。`;

/** 某个档位下应当出现在系统提示词里的那一段（rich 原样返回）。 */
function genuiGuidanceFor(mode) {
  if (mode === "off") return GENUI_MODE_OFF;
  if (mode === "simple") return GENUI_GUIDANCE + GENUI_MODE_SIMPLE_NOTE;
  return GENUI_GUIDANCE;
}

module.exports = { GENUI_GUIDANCE, GENUI_EXAMPLE, GENUI_MODE_OFF, genuiGuidanceFor };
