"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const test = require("node:test");

const rendererDir = path.join(__dirname, "..", "src", "renderer");

test("renderer scripts compile together in index.html order", () => {
  const html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
  const files = html
    .split('<script src="')
    .slice(1)
    .map((part) => part.split('"', 1)[0]);
  const source = files
    .map((file) => `// ${file}\n${fs.readFileSync(path.join(rendererDir, file), "utf8")}`)
    .join("\n");

  new vm.Script(source, { filename: "renderer-page-scripts.js" });
});
