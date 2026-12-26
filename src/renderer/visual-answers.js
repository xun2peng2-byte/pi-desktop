"use strict";

// 普通 Markdown 表格也能直接探索数据。只识别整列格式一致的数值，保留原表供核对。
function chartColumns(headers, rows) {
  if (headers.length < 2 || headers.length > 32 || rows.length < 2 || rows.length > 100) return [];
  if (rows.some((row) => row.length !== headers.length || !row[0])) return [];
  const columns = [];
  for (let i = 1; i < headers.length; i++) {
    const label = headers[i];
    if (!label || /^(?:id|编号|序号|年份|电话|邮编|版本号)$/i.test(label)) continue;
    const values = rows.map((row) => /^([￥¥$€£]?)\s*([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(%|ms|s|秒|分钟|小时|天|元|万元|人|个|次|GB|MB|KB)?$/i.exec(row[i]));
    if (values.some((v) => !v || v[1] !== values[0][1] || v[3] !== values[0][3])) continue;
    const data = values.map((v, j) => ({ name: rows[j][0], value: Number(v[2].replaceAll(",", "")) }));
    if (data.some((item) => !Number.isFinite(item.value) || Math.abs(item.value) > Number.MAX_SAFE_INTEGER)) continue;
    columns.push({ label, data, valuePrefix: values[0][1], valueSuffix: values[0][3] || "" });
  }
  return columns;
}

if (typeof module !== "undefined" && module.exports) module.exports = { chartColumns };

if (typeof window !== "undefined") window.VisualAnswers = (() => {
  let mode = "rich";

  function setMode(next) {
    mode = next || "rich";
  }

  class TableChart extends HTMLElement {
    init(table, columns) {
      this.innerHTML = '<div class="visual-table-tools"><div role="group" aria-label="切换数据视图">' +
        '<button type="button" aria-pressed="true" data-chart="table">表格</button>' +
        '<button type="button" aria-pressed="false" data-chart="bar">柱状图</button>' +
        '<button type="button" aria-pressed="false" data-chart="line">折线图</button>' +
        '</div><select aria-label="图表指标" hidden></select></div><div class="dil-root visual-plot" hidden></div>';
      this.table = table;
      this.columns = columns;
      this.plot = this.lastElementChild;
      this.select = this.querySelector("select");
      for (const [i, column] of columns.entries()) this.select.add(new Option(column.label, String(i)));
      this.select.onchange = () => this.draw();
      for (const btn of this.querySelectorAll("button")) btn.onclick = () => this.switchTo(btn.dataset.chart);
    }

    async switchTo(type) {
      this.type = type;
      if (type !== "table" && !this.chart) {
        try {
          const renderer = await ensureGenuiRenderer();
          if (!this.isConnected || type !== this.type) return;
          this.chart ||= renderer.mount(this.plot);
        } catch {
          toast("图表加载失败，已保留原表格", "warning");
          return;
        }
      }
      this.table.hidden = type !== "table";
      this.plot.hidden = type === "table";
      this.select.hidden = this.plot.hidden || this.columns.length === 1;
      for (const btn of this.querySelectorAll("button")) btn.setAttribute("aria-pressed", String(type === btn.dataset.chart));
      if (!this.plot.hidden) this.draw();
    }

    draw() {
      const { data, ...metric } = this.columns[this.select.selectedIndex];
      this.chart.update({ t: "chart", p: {
        type: this.type, xAxis: "name", data, series: [{ dataKey: "value", ...metric }],
      } });
    }

    disconnectedCallback() {
      this.chart?.destroy();
      this.chart = null;
    }

    connectedCallback() {
      if (this.type && this.type !== "table") this.switchTo(this.type);
    }
  }
  customElements.define("pi-table-chart", TableChart);

  function enhance(node) {
    if (mode !== "rich") return;
    const cells = (row) => Array.from(row.cells, (cell) => cell.textContent.trim());
    for (const wrap of node.querySelectorAll(".md-table-wrap")) {
      const table = wrap.querySelector("table");
      if (!table?.tHead || !table.tBodies.length || table.rows.length > 101 || wrap.previousElementSibling?.matches("pi-table-chart")) continue;
      const columns = chartColumns(cells(table.tHead.rows[0]), Array.from(table.tBodies[0].rows, cells));
      if (!columns.length) continue;
      const widget = document.createElement("pi-table-chart");
      widget.init(wrap, columns);
      wrap.before(widget);
    }
  }

  return { setMode, enhance };
})();
