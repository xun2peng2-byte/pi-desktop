"use strict";

// 终端提示符跟踪：接收 shell 集成发来的 OSC 133（A 提示符开始、B 输入开始、C 命令执行、D 命令结束）
// 和 pi 自定义的 OSC 6973（当前目录、PATH、历史文件、已装插件），据此从屏幕缓冲区读出用户正在输入的命令。
// 没有集成的 shell（自定义 shell、ssh 进去的远程机器）收不到 B 标记，读到的输入始终为空，补全自然不出现。
(function initTerminalPrompt(root, factory) {
  const promptApi = factory();
  if (typeof module === "object" && module.exports) module.exports = promptApi;
  if (root) root.TerminalPrompt = promptApi;
})(typeof window !== "undefined" ? window : globalThis, () => {
  const PI_OSC = 6973;
  const MAX_INPUT_ROWS = 20;
  // zsh-autosuggestions 默认用 fg=8 画光标后的灰色预测，那不是用户输入。
  const GHOST_COLOR = 8;

  function createTracker(terminal) {
    const state = { phase: "unknown", marker: null, x: 0, cwd: "", gitBranch: "", path: "", histfile: "", plugins: [] };
    const disposables = [
      terminal.parser.registerOscHandler(133, (data) => {
        onPromptMark(String(data).split(";")[0]);
        return true;
      }),
      terminal.parser.registerOscHandler(PI_OSC, (data) => {
        onPiReport(String(data));
        return true;
      }),
    ];

    function onPromptMark(kind) {
      if (kind === "A") state.phase = "prompt";
      else if (kind === "B") markInputStart();
      else if (kind === "C") state.phase = "running";
      else if (kind === "D") state.phase = "done";
    }

    // 标记在解析到它的那一刻落在光标处；提示符因窗口缩放、Ctrl+L 重画时会再次收到 B，位置随之更新。
    function markInputStart() {
      const buffer = terminal.buffer.active;
      if (buffer.type !== "normal") return;
      if (state.marker) state.marker.dispose();
      state.marker = terminal.registerMarker(0) || null;
      state.x = buffer.cursorX;
      state.phase = state.marker ? "input" : "unknown";
    }

    function onPiReport(data) {
      const index = data.indexOf(";");
      const key = index < 0 ? data : data.slice(0, index);
      const value = index < 0 ? "" : data.slice(index + 1);
      if (key === "Cwd") state.cwd = value;
      else if (key === "GitBranch") state.gitBranch = value;
      else if (key === "Path") state.path = value;
      else if (key === "Histfile") state.histfile = value;
      else if (key === "Plugins") state.plugins = value ? value.split(",") : [];
    }

    /** 用户按了回车：命令交给 shell 执行，直到下一个提示符前都不算输入（bash 3.2 没有 C 标记）。 */
    function markSubmitted() {
      if (state.phase === "input") state.phase = "running";
    }

    /** 光标前的输入；不在提示符处、多行输入、全屏程序里返回 null。atWordEnd 为假表示光标停在一个词中间。 */
    function readInput() {
      const marker = state.marker;
      if (state.phase !== "input" || !marker || marker.isDisposed || marker.line < 0) return null;
      const buffer = terminal.buffer.active;
      if (buffer.type !== "normal") return null;
      const startY = marker.line;
      const cursorY = buffer.baseY + buffer.cursorY;
      const cursorX = buffer.cursorX;
      if (cursorY < startY || (cursorY === startY && cursorX < state.x) || cursorY - startY > MAX_INPUT_ROWS) return null;
      let text = "";
      for (let y = startY; y <= cursorY; y += 1) {
        const line = buffer.getLine(y);
        // 续行不是软换行：shell 在等多行命令的下一行（如未闭合的引号），这种情况不补全。
        if (!line || (y > startY && !line.isWrapped)) return null;
        text += cellText(line, y === startY ? state.x : 0, y === cursorY ? cursorX : terminal.cols);
      }
      return { text, atWordEnd: !wordContinues(buffer.getLine(cursorY), cursorX) };
    }

    function dispose() {
      for (const item of disposables) item.dispose();
      if (state.marker) state.marker.dispose();
      state.marker = null;
    }

    return { state, readInput, markSubmitted, dispose };
  }

  // 宽字符占两格、第二格宽度为 0，按单元格取字才不会把中文算重。
  function cellText(line, from, to) {
    let text = "";
    const end = Math.min(to, line.length);
    for (let x = from; x < end; x += 1) {
      const cell = line.getCell(x);
      if (!cell || cell.getWidth() === 0) continue;
      text += cell.getChars() || " ";
    }
    return text;
  }

  function wordContinues(line, x) {
    const cell = line && x < line.length ? line.getCell(x) : null;
    const chars = cell ? cell.getChars() : "";
    if (!chars || chars === " ") return false;
    return !(cell.isDim() || (cell.isFgPalette() && cell.getFgColor() === GHOST_COLOR));
  }

  return { createTracker, cellText, PI_OSC };
});
