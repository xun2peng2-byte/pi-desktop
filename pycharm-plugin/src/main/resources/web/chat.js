(function () {
  'use strict';

  // ---------------------------------------------------------------- 桥接
  // Kotlin 侧把 __PI_BRIDGE__ 这一行替换成 JBCefJSQuery 的注入代码。
  function send(payload) {
    var request = JSON.stringify(payload);
    /*__PI_BRIDGE__*/
  }

  // ---------------------------------------------------------------- 基础
  var ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
  function esc(s) { return String(s).replace(/[&<>]/g, function (c) { return ESCAPES[c]; }); }
  function attr(s) { return esc(s).replace(/"/g, '&quot;'); }

  // 占位符用 NUL 包起来，正文里不可能出现，转义和正则都不会碰它
  var NUL = '\u0000';

  // ---------------------------------------------------------------- 语法高亮
  var KEYWORDS = {
    py: 'def class return if elif else for while import from as with try except finally raise yield lambda None True False and or not in is pass break continue global nonlocal assert async await del self match case',
    js: 'const let var function return if else for while do class extends new import from export default async await try catch finally throw typeof instanceof of in delete null undefined true false this super yield static get set switch case break continue interface type enum implements readonly public private protected',
    kt: 'fun val var class object interface return if else for while when import package internal private public protected override open data sealed suspend companion init try catch finally throw is as in out null true false this super by lateinit const vararg typealias operator inline reified',
    java: 'public private protected class interface enum extends implements return if else for while switch case break continue new import package static final void int long double float boolean char try catch finally throw throws this super null true false instanceof abstract synchronized record var',
    go: 'func var const type struct interface return if else for range import package go defer chan select switch case default map nil true false break continue fallthrough',
    rs: 'fn let mut const static struct enum impl trait return if else for while loop match use mod pub crate self super where async await move ref dyn true false unsafe type as in',
    sh: 'if then else elif fi for while until do done case esac function return export local readonly declare source echo cd set unset trap exit',
    sql: 'select from where join left right inner outer full on group by order having limit offset insert into update delete set values create table alter drop index view as and or not null is distinct union all case when then else end',
    css: 'important media supports keyframes import charset font-face root'
  };
  var COMMENTS = {
    py: '#[^\\n]*', sh: '#[^\\n]*', yaml: '#[^\\n]*', toml: '#[^\\n]*', ini: '#[^\\n]*|;[^\\n]*',
    rb: '#[^\\n]*', sql: '--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/', xml: '<!--[\\s\\S]*?-->',
    css: '\\/\\*[\\s\\S]*?\\*\\/', json: null
  };
  var ALIASES = {
    python: 'py', python3: 'py', javascript: 'js', typescript: 'js', ts: 'js', tsx: 'js', jsx: 'js',
    node: 'js', kotlin: 'kt', kts: 'kt', golang: 'go', rust: 'rs', bash: 'sh', shell: 'sh', zsh: 'sh',
    console: 'sh', ruby: 'rb', html: 'xml', vue: 'xml', svg: 'xml', yml: 'yaml',
    scss: 'css', less: 'css', patch: 'diff', text: '', plain: '', txt: ''
  };
  var STRINGS = '"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`';
  var specCache = {};

  function normLang(lang) {
    var l = String(lang || '').toLowerCase().trim().split(/[\s:,]/)[0];
    return Object.prototype.hasOwnProperty.call(ALIASES, l) ? ALIASES[l] : l;
  }

  function spec(lang) {
    if (specCache[lang]) return specCache[lang];
    var comment = Object.prototype.hasOwnProperty.call(COMMENTS, lang)
      ? COMMENTS[lang]
      : '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/';
    var parts = [
      '(' + (comment || '(?!x)x') + ')',
      '(' + STRINGS + ')',
      '(\\b\\d[\\w.]*\\b)',
      '([A-Za-z_$][\\w$]*)'
    ];
    var value = {
      re: new RegExp(parts.join('|'), 'g'),
      kw: new Set((KEYWORDS[lang] || '').split(' ').filter(Boolean))
    };
    specCache[lang] = value;
    return value;
  }

  function highlightDiff(code) {
    return code.split('\n').map(function (line) {
      if (/^\+/.test(line)) return '<span class="s">' + esc(line) + '</span>';
      if (/^-/.test(line)) return '<span class="c">' + esc(line) + '</span>';
      if (/^@@/.test(line)) return '<span class="k">' + esc(line) + '</span>';
      return esc(line);
    }).join('\n');
  }

  function highlight(code, lang) {
    var l = normLang(lang);
    if (!l || code.length > 200000) return esc(code);
    if (l === 'diff') return highlightDiff(code);
    var s = spec(l);
    var re = s.re;
    re.lastIndex = 0;
    var out = '';
    var last = 0;
    var m;
    while ((m = re.exec(code)) !== null) {
      if (m.index === re.lastIndex) { re.lastIndex++; continue; }
      out += esc(code.slice(last, m.index));
      var token = m[0];
      if (m[1] !== undefined) out += '<span class="c">' + esc(token) + '</span>';
      else if (m[2] !== undefined) out += '<span class="s">' + esc(token) + '</span>';
      else if (m[3] !== undefined) out += '<span class="n">' + esc(token) + '</span>';
      else if (s.kw.has(token)) out += '<span class="k">' + esc(token) + '</span>';
      else if (code.charAt(re.lastIndex) === '(') out += '<span class="f">' + esc(token) + '</span>';
      else out += esc(token);
      last = re.lastIndex;
    }
    return out + esc(code.slice(last));
  }

  // ---------------------------------------------------------------- Markdown
  var EXT = 'py|pyi|kt|kts|java|js|jsx|mjs|cjs|ts|tsx|vue|go|rs|rb|php|c|h|cc|cpp|hpp|cs|swift|m|mm|scala|sh|bash|zsh|sql|html|htm|css|scss|less|json|yaml|yml|toml|ini|cfg|xml|gradle|properties|md|txt|proto|tf|lua|pl|dart|ipynb';
  var LOC = new RegExp(
    '(?<![\\w/:.\\-])((?:[A-Za-z]:)?[\\w.\\-/\\\\]*[\\w\\-]+\\.(?:' + EXT + ')):(\\d{1,7})(?::\\d{1,5})?(?![\\w])',
    'g'
  );
  var LOC_ONLY = new RegExp(
    '^((?:[A-Za-z]:)?[\\w.\\-/\\\\]*[\\w\\-]+\\.(?:' + EXT + ')):(\\d{1,7})(?::\\d{1,5})?$'
  );
  var SEV = {
    '阻断': 'block', '严重': 'block', '致命': 'block', 'BLOCKER': 'block',
    '建议': 'warn', '警告': 'warn', '风险': 'warn',
    '提示': 'info', '注意': 'info', '说明': 'info'
  };

  var codeStore = [];

  function codeBlock(lang, code) {
    var id = codeStore.push(code) - 1;
    var label = String(lang || '').trim() || '代码';
    return '<div class="code"><div class="head"><span>' + esc(label) + '</span><span class="grow"></span>' +
      '<button class="iconbtn" data-copy="' + id + '">复制</button></div>' +
      '<pre>' + highlight(code, lang) + '</pre></div>';
  }

  function inline(text) {
    var codes = [];
    var s = String(text).replace(/`([^`\n]+)`/g, function (m, c) {
      codes.push(c);
      return NUL + 'C' + (codes.length - 1) + NUL;
    });
    s = esc(s);
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, function (m, t, u) {
      return '<a data-url="' + attr(u) + '">' + t + '</a>';
    });
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    s = s.replace(LOC, function (m, path, line) {
      return '<a class="loc" data-path="' + attr(path) + '" data-line="' + line + '">' + esc(m) + '</a>';
    });
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)"']+)/g, function (m, lead, url) {
      return lead + '<a data-url="' + attr(url) + '">' + url + '</a>';
    });
    s = s.replace(/^\s*\[([^\]]{1,8})\]/, function (m, tag) {
      var kind = SEV[tag];
      return kind ? '<span class="sev sev-' + kind + '">' + esc(tag) + '</span>' : m;
    });
    return s.replace(new RegExp(NUL + 'C(\\d+)' + NUL, 'g'), function (m, i) {
      var raw = codes[+i];
      var chip = '<code class="inline">' + esc(raw) + '</code>';
      // `src/a.py:88` 这种整段就是一个位置的，包成链接
      var loc = LOC_ONLY.exec(raw.trim());
      LOC_ONLY.lastIndex = 0;
      if (!loc) return chip;
      return '<a class="loc-code" data-path="' + attr(loc[1]) + '" data-line="' + loc[2] + '">' + chip + '</a>';
    });
  }

  var FENCE_LINE = new RegExp('^' + NUL + 'F(\\d+)' + NUL + '$');

  function md(src) {
    var fences = [];
    var text = String(src == null ? '' : src).replace(
      /(^|\n)```([^\n`]*)\n?([\s\S]*?)(?:\n?```(?=\n|$)|$)/g,
      function (m, lead, lang, code) {
        fences.push({ lang: lang, code: code.replace(/\n+$/, '') });
        return lead + NUL + 'F' + (fences.length - 1) + NUL;
      }
    );
    var lines = text.split('\n');
    var out = [];
    var stack = [];
    var i = 0;

    function closeLists(indent) {
      while (stack.length && stack[stack.length - 1].indent >= indent) {
        out.push('</li></' + stack.pop().tag + '>');
      }
    }
    function closeAll() { closeLists(-1); }

    while (i < lines.length) {
      var line = lines[i];
      var trimmed = line.trim();

      if (!trimmed) { closeAll(); i++; continue; }

      var fence = FENCE_LINE.exec(trimmed);
      if (fence) {
        closeAll();
        out.push(codeBlock(fences[+fence[1]].lang, fences[+fence[1]].code));
        i++;
        continue;
      }

      var head = /^(#{1,6})\s+(.*)$/.exec(trimmed);
      if (head) {
        closeAll();
        var level = Math.min(head[1].length, 4);
        out.push('<h' + level + '>' + inline(head[2]) + '</h' + level + '>');
        i++;
        continue;
      }

      if (/^([-*_])(\s*\1){2,}$/.test(trimmed)) { closeAll(); out.push('<hr>'); i++; continue; }

      if (/^>\s?/.test(trimmed)) {
        closeAll();
        var quote = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        out.push('<blockquote>' + md(quote.join('\n')) + '</blockquote>');
        continue;
      }

      if (trimmed.indexOf('|') >= 0 && i + 1 < lines.length &&
          /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1])) {
        closeAll();
        var cells = function (row) {
          return row.trim().replace(/^\||\|$/g, '').split('|').map(function (c) { return inline(c.trim()); });
        };
        var html = '<table><thead><tr>' +
          cells(lines[i]).map(function (c) { return '<th>' + c + '</th>'; }).join('') +
          '</tr></thead><tbody>';
        i += 2;
        while (i < lines.length && lines[i].indexOf('|') >= 0 && lines[i].trim()) {
          html += '<tr>' + cells(lines[i]).map(function (c) { return '<td>' + c + '</td>'; }).join('') + '</tr>';
          i++;
        }
        out.push(html + '</tbody></table>');
        continue;
      }

      var item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
      if (item) {
        var indent = item[1].replace(/\t/g, '  ').length;
        var tag = /^\d/.test(item[2]) ? 'ol' : 'ul';
        while (stack.length && stack[stack.length - 1].indent > indent) {
          out.push('</li></' + stack.pop().tag + '>');
        }
        var top = stack[stack.length - 1];
        if (top && top.indent === indent) {
          if (top.tag === tag) {
            out.push('</li><li>');
          } else {
            out.push('</li></' + stack.pop().tag + '>');
            stack.push({ indent: indent, tag: tag });
            out.push('<' + tag + '><li>');
          }
        } else {
          stack.push({ indent: indent, tag: tag });
          out.push('<' + tag + '><li>');
        }
        out.push(inline(item[3]));
        i++;
        continue;
      }

      // 列表项的续行
      if (stack.length && /^\s+\S/.test(line)) {
        out.push('<br>' + inline(trimmed));
        i++;
        continue;
      }

      closeAll();
      var para = [];
      while (i < lines.length) {
        var next = lines[i];
        var nextTrimmed = next.trim();
        if (!nextTrimmed) break;
        if (FENCE_LINE.test(nextTrimmed)) break;
        if (/^#{1,6}\s+/.test(nextTrimmed)) break;
        if (/^([-*+]|\d+[.)])\s+/.test(nextTrimmed)) break;
        if (/^>\s?/.test(nextTrimmed)) break;
        para.push(inline(nextTrimmed));
        i++;
      }
      out.push('<p>' + para.join('<br>') + '</p>');
    }
    closeAll();
    return out.join('');
  }

  // ---------------------------------------------------------------- 视图
  var scroller = document.getElementById('scroller');
  var log = document.getElementById('log');
  var empty = document.getElementById('empty');
  var toBottom = document.getElementById('tobottom');

  var turns = new Map();
  var blocks = new Map();
  var stick = true;
  var dirty = new Set();
  var frame = 0;
  var streamingBlock = null;

  function el(tag, cls, parent) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (parent) parent.appendChild(node);
    return node;
  }

  function updateEmpty() {
    empty.style.display = log.childElementCount > 0 ? 'none' : '';
  }

  function atBottom() {
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
  }

  scroller.addEventListener('scroll', function () {
    stick = atBottom();
    toBottom.classList.toggle('show', !stick);
  }, { passive: true });

  toBottom.addEventListener('click', function () {
    stick = true;
    scroller.scrollTop = scroller.scrollHeight;
    toBottom.classList.remove('show');
  });

  function scheduleRender(id) {
    dirty.add(id);
    if (frame) return;
    frame = requestAnimationFrame(function () {
      frame = 0;
      var wasStick = stick;
      var pending = Array.from(dirty);
      dirty.clear();
      for (var i = 0; i < pending.length; i++) {
        var block = blocks.get(pending[i]);
        if (!block) continue;
        var now = performance.now();
        // 流式期间限制 markdown 重排频率；剩下的推到下一帧，别把渲染线程焊死
        if (block.kind === 'text' && block.live && now - block.rendered < 70) {
          dirty.add(block.id);
          continue;
        }
        renderBlock(block);
        block.rendered = now;
      }
      if (wasStick) scroller.scrollTop = scroller.scrollHeight;
      if (dirty.size) {
        var again = Array.from(dirty);
        dirty.clear();
        setTimeout(function () { again.forEach(scheduleRender); }, 40);
      }
    });
  }

  function renderBlock(block) {
    if (block.kind === 'text') {
      block.content.innerHTML = md(block.raw) + (block.live ? '<span class="cursor"></span>' : '');
    } else if (block.kind === 'thinking') {
      block.content.textContent = block.raw;
      block.summaryText.textContent = block.live
        ? '思考中…'
        : '思考过程 · ' + block.raw.length + ' 字';
    } else if (block.kind === 'tool') {
      block.content.textContent = block.raw;
      block.content.style.display = block.raw ? '' : 'none';
    }
  }

  function makeTurn(id, role) {
    var node = el('section', 'turn ' + role);
    node.dataset.turn = id;
    var head = el('div', 'role', node);
    el('span', 'dot', head);
    el('span', null, head).textContent = role === 'user' ? '我' : 'Pi';
    var actions = el('div', 'actions', head);
    var copy = el('button', 'iconbtn', actions);
    copy.textContent = '复制';
    copy.dataset.copyTurn = id;
    var body = el('div', 'body', node);
    log.appendChild(node);
    var turn = { id: id, el: node, body: body, role: role };
    turns.set(id, turn);
    updateEmpty();
    return turn;
  }

  function ensureTurn(id, role) {
    return turns.get(id) || makeTurn(id, role || 'assistant');
  }

  function makeBlock(op) {
    var turn = ensureTurn(op.turn);
    var block = { id: op.id, kind: op.kind, raw: '', live: true, rendered: 0, turn: turn };
    if (op.kind === 'text') {
      block.content = el('div', 'md', turn.body);
      block.container = block.content;
    } else if (op.kind === 'thinking') {
      var details = el('details', 'thinking', turn.body);
      var summary = el('summary', null, details);
      block.summaryText = el('span', null, summary);
      block.summaryText.textContent = '思考中…';
      block.content = el('div', 'content', details);
      block.container = details;
    } else {
      var card = el('details', 'tool', turn.body);
      card.dataset.state = 'running';
      var toolHead = el('summary', null, card);
      el('span', 'verb', toolHead).textContent = op.name || 'tool';
      el('span', 'arg', toolHead).textContent = op.summary || '';
      el('span', 'state', toolHead);
      block.content = el('pre', 'out', card);
      block.content.style.display = 'none';
      block.container = card;
    }
    blocks.set(op.id, block);
    return block;
  }

  function endLiveBlocks(turnId) {
    blocks.forEach(function (block) {
      if (block.live && (!turnId || (block.turn && block.turn.id === turnId))) {
        block.live = false;
        block.rendered = 0;
        scheduleRender(block.id);
      }
    });
  }

  function apply(ops) {
    for (var i = 0; i < ops.length; i++) {
      var op = ops[i];
      if (op.op === 'clear') {
        log.textContent = '';
        turns.clear();
        blocks.clear();
        dirty.clear();
        codeStore.length = 0;
        streamingBlock = null;
        stick = true;
        updateEmpty();
      } else if (op.op === 'turn') {
        makeTurn(op.id, op.role);
      } else if (op.op === 'block') {
        if (streamingBlock) {
          var previous = blocks.get(streamingBlock);
          if (previous) { previous.live = false; previous.rendered = 0; scheduleRender(previous.id); }
        }
        makeBlock(op);
        streamingBlock = op.kind === 'text' ? op.id : streamingBlock;
        scheduleRender(op.id);
      } else if (op.op === 'append') {
        var target = blocks.get(op.id);
        if (target) { target.raw += op.text; scheduleRender(op.id); }
      } else if (op.op === 'set') {
        var replaced = blocks.get(op.id);
        if (replaced) { replaced.raw = op.text; scheduleRender(op.id); }
      } else if (op.op === 'toolState') {
        var tool = blocks.get(op.id);
        if (tool) {
          tool.container.dataset.state = op.state;
          if (op.text != null) tool.raw = op.text;
          if (op.state !== 'running') { tool.live = false; tool.rendered = 0; }
          scheduleRender(op.id);
        }
      } else if (op.op === 'endTurn') {
        endLiveBlocks(op.id);
        streamingBlock = null;
      } else if (op.op === 'refs') {
        renderRefs(op);
      } else if (op.op === 'notice') {
        renderNotice(op);
      }
    }
  }

  function renderRefs(op) {
    var turn = turns.get(op.turn);
    if (!turn || !op.refs || !op.refs.length) return;
    var existing = turn.el.querySelector('.refs');
    if (existing) existing.remove();
    var row = el('div', 'refs', turn.body);
    el('span', 'label', row).textContent = '相关位置';
    op.refs.forEach(function (ref) {
      var chip = el('button', 'ref', row);
      chip.textContent = ref.path + ':' + ref.line;
      chip.dataset.path = ref.path;
      chip.dataset.line = ref.line;
    });
    if (stick) scroller.scrollTop = scroller.scrollHeight;
  }

  function renderNotice(op) {
    var node = el('div', 'notice ' + (op.kind || 'info'));
    node.textContent = op.text;
    log.appendChild(node);
    updateEmpty();
    if (stick) scroller.scrollTop = scroller.scrollHeight;
  }

  // ---------------------------------------------------------------- 交互
  document.addEventListener('click', function (event) {
    var node = event.target.closest('[data-path],[data-url],[data-copy],[data-copy-turn],[data-quick]');
    if (!node) return;
    if (node.dataset.path) {
      event.preventDefault();
      send({ action: 'open', path: node.dataset.path, line: parseInt(node.dataset.line || '1', 10) });
    } else if (node.dataset.url) {
      event.preventDefault();
      send({ action: 'link', url: node.dataset.url });
    } else if (node.dataset.copy !== undefined) {
      event.preventDefault();
      send({ action: 'copy', text: codeStore[+node.dataset.copy] || '' });
      flash(node, '已复制');
    } else if (node.dataset.copyTurn) {
      event.preventDefault();
      var turn = turns.get(node.dataset.copyTurn);
      if (turn) { send({ action: 'copy', text: turn.body.innerText }); flash(node, '已复制'); }
    } else if (node.dataset.quick) {
      event.preventDefault();
      send({ action: 'quick', id: node.dataset.quick });
    }
  });

  function flash(node, text) {
    var original = node.textContent;
    node.textContent = text;
    setTimeout(function () { node.textContent = original; }, 1100);
  }

  // ---------------------------------------------------------------- 对外接口
  window.__pi = {
    apply: function (ops) { try { apply(ops); } catch (e) { console.error(e); } },
    // 暴露给离线预览/测试用，页面自身不调用
    md: md,
    highlight: highlight,
    config: function (options) {
      document.body.classList.toggle('hide-thinking', options.showThinking === false);
      document.body.classList.toggle('hide-tools', options.showTools === false);
    },
    theme: function (vars) {
      var root = document.documentElement;
      Object.keys(vars).forEach(function (key) { root.style.setProperty(key, vars[key]); });
    },
    quickActions: function (items) {
      var box = empty.querySelector('.quick');
      box.textContent = '';
      items.forEach(function (item) {
        var button = el('button', null, box);
        button.dataset.quick = item.id;
        button.appendChild(document.createTextNode(item.title));
        if (item.hint) el('span', 'hint', button).textContent = item.hint;
      });
    }
  };

  send({ action: 'ready' });
})();
