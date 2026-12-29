const normalized = value => String(value).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

export function infer(tables, physical) {
  const aliases = new Map();
  for (const table of tables) {
    const key = normalized(table.name);
    const keys = new Set([key, key.replace(/ies$/, "y"), key.replace(/s$/, "")]);
    for (const alias of keys) aliases.set(alias, aliases.has(alias) ? null : table);
  }
  const edges = [];
  const occupied = new Set(physical.map(e => JSON.stringify([e.from, e.fromCol])));
  for (const table of tables) {
    for (const column of table.columns) {
      if (occupied.has(JSON.stringify([table.name, column.name]))) continue;
      const match = /^(.+)_id$/.exec(normalized(column.name));
      if (!match) continue;
      const parent = aliases.get(match[1]);
      if (!parent || parent === table) continue;
      const keys = parent.columns.filter(c => c.isPk);
      if (keys.length > 1) continue;
      const id = keys[0] || parent.columns.find(c => normalized(c.name) === "id");
      if (!id || !["id", match[0]].includes(normalized(id.name))) continue;
      edges.push({ from: table.name, fromCol: column.name, to: parent.name, toCol: id.name, virtual: true, name: "命名推断" });
    }
  }
  return edges;
}

export function mermaid(tables, edges) {
  const lines = ["erDiagram"];
  const safe = text => String(text).replace(/[^\p{L}\p{N}_]/gu, "_") || "field";
  const names = new Map(tables.map((t, i) => [t.name, "T" + i + "_" + safe(t.name)]));
  for (const table of tables) {
    lines.push("  " + names.get(table.name) + " {");
    for (const column of table.columns) {
      lines.push("    " + safe(column.type || "string") + " " + safe(column.name) + (column.isPk ? " PK" : ""));
    }
    lines.push("  }");
  }
  for (const edge of edges) {
    lines.push("  " + names.get(edge.to) + (edge.virtual ? " ||..o{ " : " ||--o{ ") + names.get(edge.from) +
      ' : "' + safe(edge.fromCol) + " to " + safe(edge.toCol) + (edge.virtual ? " inferred" : "") + '"');
  }
  return lines.join("\n") + "\n";
}

export async function rasterize(svg, width, height) {
  const scale = Math.min(2, 8192 / width, 8192 / height, Math.sqrt(16000000 / (width * height)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const image = new Image();
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  await image.decode();
  canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("关系图转换为 PNG 失败");
  return new Uint8Array(await blob.arrayBuffer());
}
