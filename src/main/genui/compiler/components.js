'use strict';
/**
 * The compiler's view of the component vocabulary.
 *
 *   intrinsic  lowercase tags rendered by the host renderer (`box`, `chart`, …)
 *   shim       PascalCase tags the compiler lowers itself (`<Chart content>`)
 *   host       any other PascalCase tag: the desktop host has no such component and
 *              renders a quiet placeholder, so a made-up name cannot reach real UI
 */

const INTRINSIC = new Set([
  'box', 'row', 'column', 'grid', 'grid-item', 'card', 'divider', 'spacer',
  'text', 'title', 'caption', 'bold', 'label', 'code', 'icon', 'badge',
  'button', 'input', 'textarea', 'checkbox', 'radio', 'radio-group', 'select',
  'slider', 'segmented-control', 'table', 'table-row', 'table-cell',
  'list', 'list-item', 'progress', 'chart', 'pie-chart', 'image', 'link',
  'diagram', 'map', 'timer', 'stat', 'callout', 'collapsible', 'toggle-group', 'stepper',
]);

function isIntrinsic(name) {
  return INTRINSIC.has(name) || /^[a-z][a-z0-9-]*$/.test(name);
}

/**
 * `<Chart content={…}/>` is not a host widget: the compiler swaps it for a shim that
 * validates the model's chart spec and lowers it to intrinsic `chart` / `pie-chart`
 * (the artifact calls it `DilChartContentPropShim`; the stream labels it
 * `charts_widget_v2`). Written fresh for the replica — same contract, smaller body.
 */
const CHART_SHIM = `function DilChartContentPropShim({content=undefined,fallback=null}){
const TYPES = ["bar","line","area","scatter","pie"];
const c = __dilSafe(()=>(content ?? {}),{});
const data = __dilSafe(()=>(Array.isArray(c.data) && c.data.every(r=>r && typeof r==="object" && !Array.isArray(r)) ? c.data : []),[]);
const valid = __dilSafe(()=>(TYPES.includes(c.chartType) && data.length>0),false);
const raw = __dilSafe(()=>(Array.isArray(c.series) ? c.series.filter(s=>s && typeof s.dataKey==="string") : []),[]);
const series = __dilSafe(()=>((raw.length ? raw : [{dataKey:"value"}]).map(s=>({type:TYPES.includes(s.type)&&s.type!=="pie"?s.type:c.chartType,dataKey:s.dataKey,label:s.label ?? s.dataKey,stack:s.stack,color:s.color,dashed:s.dashed,format:s.format ?? c.format,currency:s.currency ?? c.currency,decimals:s.decimals ?? c.decimals,valuePrefix:s.valuePrefix ?? c.valuePrefix,valueSuffix:s.valueSuffix ?? c.valueSuffix}))),[]);
const xKey = __dilSafe(()=>(typeof c.xKey==="string" ? c.xKey : "name"),"name");
const vertical = __dilSafe(()=>(c.chartType==="bar" && c.layout==="vertical"),false);
if (!valid) {
if (!TYPES.includes(c.chartType) && DIL.fault) DIL.fault({name:"ChartError",message:"<Chart> 的 chartType 只能是 bar、line、area、scatter 或 pie（收到 "+JSON.stringify(c.chartType ?? null)+"），图表没有显示"});
else if (!Array.isArray(c.data) && DIL.fault) DIL.fault({name:"ChartError",message:"<Chart> 的 data 必须是对象数组，图表没有显示"});
return fallback;
}
const meta = c.meta || {};
const s0 = raw[0] || {};
return __dil.jsx("card",{"gap":3},
typeof meta.title==="string" ? __dil.jsx("title",{"size":"sm"},meta.title) : null,
typeof meta.description==="string" ? __dil.jsx("text",{"size":"sm","color":"secondary"},meta.description) : null,
c.chartType==="pie"
  ? __dil.jsx("pie-chart",{"data":data,"series":[{dataKey:typeof c.valueKey==="string"?c.valueKey:(s0.dataKey||"value"),label:s0.label,valuePrefix:s0.valuePrefix ?? c.valuePrefix,valueSuffix:s0.valueSuffix ?? c.valueSuffix,format:s0.format ?? c.format,currency:s0.currency ?? c.currency,decimals:s0.decimals ?? c.decimals}],"xAxis":typeof c.nameKey==="string"?c.nameKey:xKey,"centerLabel":c.centerLabel})
  : __dil.jsx("chart",{"data":data,"series":series,"xAxis":{dataKey:xKey,type:c.xType},"xType":c.xType,"layout":vertical?"vertical":"horizontal","height":c.height,"showDots":c.showDots ?? (data.length<=40),"stacked":c.stacked,"yMin":c.yMin,"yMax":c.yMax,"xMin":c.xMin,"xMax":c.xMax,"zero":c.zero,"referenceLines":c.referenceLines,"xLabel":c.xLabel,"yLabel":c.yLabel}),
typeof meta.footer==="string" ? __dil.jsx("text",{"size":"sm","color":"tertiary"},meta.footer) : null);
}`;

/** Tags the compiler rewrites itself → the function the generated code calls. */
const SHIMS = { Chart: { fn: 'DilChartContentPropShim', source: CHART_SHIM } };

function kindOf(name) {
  if (SHIMS[name]) return 'shim';
  return isIntrinsic(name) ? 'intrinsic' : 'host';
}

module.exports = { INTRINSIC, SHIMS, isIntrinsic, kindOf };
