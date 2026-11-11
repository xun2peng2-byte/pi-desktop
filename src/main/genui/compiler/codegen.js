'use strict';
/**
 * AST → JavaScript, in the shape of the captured artifact:
 *
 *   - every text run goes to a constant pool, referenced as `__dilConstants["n"]`
 *   - every expression is wrapped in `__dilSafe(() => expr, fallback, site)`, so one bad
 *     expression degrades locally instead of blanking the whole interface; `site` indexes
 *     the compile result's `sites` table, so the host can say *where* a swallowed error came from
 *   - elements become `__dil.jsx(tag, props, ...children)`
 *
 * Host components (unknown PascalCase tags) are emitted as a *string* tag; the host
 * renderer decides what, if anything, stands behind the name.
 */
const { SHIMS, kindOf } = require('./components');
const { isExpression } = require('./validate');

/** A JSON-parseable object/array literal can go to the constant pool (no eval). */
function hoistable(expr) {
  const t = expr.trim();
  if (t.length < 24 || !(t.startsWith('[') || t.startsWith('{'))) return false;
  try {
    const v = JSON.parse(t);
    return v != null && typeof v === 'object';
  } catch {
    return false;
  }
}

/**
 * @param {{ site?: (pos: number, label: string, kind: string) => number }} [options]
 *        `site` registers a guard location (and what a failure there costs: `kind` is
 *        text | each | if | prop | element) and returns its index (see compiler/index.js)
 */
function createGenerator({ site = () => -1 } = {}) {
  const invalid = []; // { code, pos } — fragments replaced because they do not parse
  /** The expression itself, or `fallback` if it is not valid JavaScript. */
  const expr = (code, pos, fallback = 'undefined') => {
    if (isExpression(code)) return code;
    invalid.push({ code: 'invalid_expression', action: 'replaced', pos, snippet: code.slice(0, 80) });
    return fallback;
  };
  const constants = {};
  let constSeq = 0;
  const components = new Set();
  const shims = new Set();

  const constant = (value) => {
    const key = String(constSeq++);
    constants[key] = value;
    return `__dilConstants[${JSON.stringify(key)}]`;
  };

  const gen = (node) => {
    switch (node.type) {
      case 'text':
        return constant(node.value);
      case 'expr':
        return `__dilSafe(()=>(${expr(node.code, node.pos, 'null')}),null,${site(node.pos, `{${node.code}}`, 'text')})`;
      case 'if':
        return genIf(node);
      case 'each': {
        // the list is guarded too: a missing array must not take the tree down
        const body = genBranch(node.body);
        const list = expr(node.list, node.pos, '[]');
        const item = /^[A-Za-z_$][\w$]*$|^[[{][\s\S]*[\]}]$/.test(node.item.trim()) ? node.item : 'item';
        const at = site(node.pos, `{#each ${node.list} as ${node.item}}`, 'each');
        return `__dilSafe(()=>((${list}).map((${item})=>__dilSafe(()=>(${body}),null,${at}))),null,${at})`;
      }
      case 'element':
        return genElement(node);
      default:
        return ''; // `stmt` is hoisted, not part of the tree
    }
  };

  const genIf = (node) => {
    let out = 'null';
    for (let i = node.branches.length - 1; i >= 0; i--) {
      const b = node.branches[i];
      const body = genBranch(b.body);
      out = b.cond == null ? body : `(__dilSafe(()=>(${expr(b.cond, node.pos, 'false')}),false,${site(node.pos, `{#if ${b.cond}}`, 'if')}))?${body}:${out}`;
    }
    return out;
  };

  const genBranch = (nodes) => {
    const kids = nodes.map(gen).filter(Boolean);
    if (!kids.length) return 'null';
    if (kids.length === 1) return kids[0];
    return `__dil.jsx(__dil.Fragment,null,${kids.join(',')})`;
  };

  /** Can evaluating this attribute throw? JSON literals (`{3}`, `{true}`, `{[…]}`) cannot. */
  const isDynamic = (attr) => {
    if (attr.kind !== 'expr' && attr.kind !== 'raw') return false;
    try {
      JSON.parse(attr.value.trim());
      return false;
    } catch {
      return true;
    }
  };

  const genProp = (attr, kind) => {
    const key = JSON.stringify(attr.name);
    switch (attr.kind) {
      case 'boolean':
        return `${key}:true`;
      case 'string':
        return `${key}:${JSON.stringify(attr.value)}`;
      case 'raw':
        return `${key}:${expr(attr.value, attr.pos)}`;
      default: {
        const value = expr(attr.value.trim() || 'undefined', attr.pos);
        // shim props are evaluated eagerly inside the shim, so guard them like the artifact
        if (kind === 'shim') return `${key}:__dilSafe(()=>(${value}),void 0,${site(attr.pos, `${attr.name}={${attr.value}}`, 'prop')})`;
        return `${key}:${hoistable(value) ? constant(JSON.parse(value)) : value}`;
      }
    }
  };

  const genElement = (node) => {
    const kind = kindOf(node.name);
    const props = [];
    if (kind === 'shim') shims.add(node.name);
    if (kind === 'host') components.add(node.name);
    for (const a of node.attrs) props.push(genProp(a, kind));

    const tag = kind === 'shim' ? SHIMS[node.name].fn : JSON.stringify(node.name);
    // The element is the unit of degradation (as in the artifact): it is guarded when
    // anything it evaluates *itself* can throw — a dynamic prop, or an expression
    // child — and those direct expression children are then inlined bare. A failure
    // removes this one element; siblings and ancestors still render.
    const guarded = kind !== 'intrinsic' || node.attrs.some(isDynamic) || node.children.some((c) => c.type === 'expr');
    const kids = node.children
      .map((c) => (guarded && c.type === 'expr' ? `(${expr(c.code, c.pos, 'null')})` : gen(c)))
      .filter(Boolean);
    const call = `__dil.jsx(${[tag, props.length ? `{${props.join(',')}}` : 'null', ...kids].join(',')})`;
    return guarded ? `__dilSafe(()=>(${call}),null,${site(node.pos, `<${node.name}>`, 'element')})` : call;
  };

  return {
    generate(nodes) {
      return {
        tree: genBranch(nodes),
        constants,
        components: [...components],
        shimSources: [...shims].map((name) => SHIMS[name].source),
        invalid,
      };
    },
  };
}

module.exports = { createGenerator };
