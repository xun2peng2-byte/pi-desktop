// 侧栏编辑器运行时入口：tools/build-editor.js 用 esbuild 打成同目录的 pi-editor.js（经典脚本，挂 window.PiEditor）。
// 渲染层是 file:// 下的经典脚本、不能直接 import，所以只暴露文件预览侧栏用到的那几样。
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  Decoration,
  ViewPlugin,
  WidgetType,
} from "@codemirror/view";
import { EditorState, Compartment, Prec, RangeSetBuilder, StateField, StateEffect } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { syntaxHighlighting, defaultHighlightStyle, bracketMatching, indentOnInput } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { unifiedMergeView, MergeView, goToNextChunk, goToPreviousChunk } from "@codemirror/merge";
import { oneDark } from "@codemirror/theme-one-dark";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";

window.PiEditor = {
  EditorView,
  EditorState,
  Compartment,
  Prec,
  RangeSetBuilder,
  StateField,
  StateEffect,
  Decoration,
  ViewPlugin,
  WidgetType,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  syntaxHighlighting,
  defaultHighlightStyle,
  bracketMatching,
  indentOnInput,
  unifiedMergeView,
  MergeView,
  goToNextChunk,
  goToPreviousChunk,
  oneDark,
  searchKeymap,
  highlightSelectionMatches,
  languages: { javascript, python, markdown, json, css, html },
};
