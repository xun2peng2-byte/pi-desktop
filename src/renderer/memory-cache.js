"use strict";

(function exposeMemoryCache(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.PiMemoryCache = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  class LruCache {
    constructor(limit) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("LRU limit must be a positive integer");
      this.limit = limit;
      this.items = new Map();
    }

    get size() {
      return this.items.size;
    }

    get(key) {
      if (!this.items.has(key)) return undefined;
      const value = this.items.get(key);
      this.items.delete(key);
      this.items.set(key, value);
      return value;
    }

    set(key, value) {
      this.items.delete(key);
      this.items.set(key, value);
      while (this.items.size > this.limit) {
        this.items.delete(this.items.keys().next().value);
      }
      return this;
    }

    delete(key) {
      return this.items.delete(key);
    }

    clear() {
      this.items.clear();
    }

    keys() {
      return this.items.keys();
    }
  }

  function textFingerprint(value) {
    const text = String(value || "");
    let first = 2166136261;
    let second = 2246822507;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      first = Math.imul(first ^ code, 16777619);
      second = Math.imul(second ^ code, 3266489909);
    }
    return `${text.length}:${first >>> 0}:${second >>> 0}`;
  }

  return { LruCache, textFingerprint };
});
