'use strict';
/**
 * 编译诊断 → 严重级别与一句中文说明。界面状态条、「让模型修复」消息与下一轮的
 * genui_diagnostics 共用这份文字，所以写给人看，也写给模型看（说清楚哪里错、结果是什么）。
 *
 *   error    整个界面没能按源码运行（退回纯文本）
 *   warning  局部内容缺失或结构是猜出来的
 *   info     编译器已经自动修好，不打扰用户也不回传模型
 */

const quote = (v) => String(v == null ? '' : v);

const MESSAGES = {
  source_truncated: ['warning', () => '源码超过 200KB，超出部分已截断'],
  invalid_program: ['error', () => '整段程序无法解析，界面退回了纯文本'],
  invalid_statement: ['warning', () => '这条 {@body} 语句不是合法的 JavaScript，已被忽略，它声明的名字都不可用'],
  invalid_expression: ['warning', () => '表达式不是合法的 JavaScript，已按空值处理'],
  unterminated_braced_value: ['warning', (d) => `${d.directive ? `{${d.directive === 'body' ? '@body' : `#${d.directive}`}} 的` : ''}花括号没有闭合`],
  unclosed_block: ['warning', (d) => `{#${quote(d.directive)}} 块没有闭合（缺少 {/${quote(d.directive)}}）`],
  mismatched_block_close: ['warning', (d) => `块结束标记不匹配：应为 {/${quote(d.expected)}}，实际是 {/${quote(d.found)}}`],
  malformed_terminator: ['warning', () => '无法识别的块结束标记'],
  malformed_each: ['warning', () => '{#each} 应写成 {#each 列表 as 项}'],
  unknown_block: ['warning', (d) => `没有 {#${quote(d.directive)}} 这种块，已忽略`],
  empty_app_directive: ['warning', () => '空的 {@body} 语句'],
  unterminated_tag: ['warning', (d) => `标签 ${quote(d.tag)} 没有写完`],
  unclosed_tag: ['warning', (d) => `<${quote(d.tag)}> 没有闭合`],
  mismatched_tag: ['warning', (d) => `闭合标签不匹配：应为 </${quote(d.expected)}>，实际是 ${quote(d.found)}`],
  malformed_attribute: ['warning', (d) => `<${quote(d.tag)}> 的属性写法有误`],
  unterminated_string: ['warning', (d) => `<${quote(d.tag)}> 的属性字符串没有闭合`],
  implicit_state: ['info', (d) => `控件用到的状态 ${quote(d.name)} 没有声明，已自动补上`],
  stripped_code_fence: ['info', () => '块内的 ``` 围栏已忽略'],
};

/** 片段压成一行，过长截断：只用来指认位置，不是源码转储。 */
function snippetOf(code, max = 60) {
  const text = String(code == null ? '' : code).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 给诊断补上 severity 与 message（未知代码按 warning 处理），snippet 统一压成一行。 */
function describeDiagnostic(d) {
  const [severity, text] = MESSAGES[d.code] || ['warning', () => `编译诊断 ${d.code}`];
  const out = { ...d, severity, message: text(d) };
  if (d.snippet != null) out.snippet = snippetOf(d.snippet);
  return out;
}

module.exports = { describeDiagnostic, snippetOf, MESSAGES };
