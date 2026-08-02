"use strict";

/**
 * Caches one asynchronously built value until its owner is invalidated.
 * Concurrent readers share the same build; an invalidation during a build
 * prevents that stale result from becoming the next cache hit.
 */
class AsyncRevisionCache {
  constructor(options = {}) {
    this.revision = 0;
    this.value = undefined;
    this.cachedAt = 0;
    this.pending = null;
    this.maxAgeMs = Number.isFinite(options.maxAgeMs) ? Math.max(0, options.maxAgeMs) : Infinity;
    this.now = typeof options.now === "function" ? options.now : Date.now;
  }

  invalidate() {
    this.revision += 1;
    this.value = undefined;
    this.cachedAt = 0;
  }

  hasValue() {
    return this.value !== undefined && this.now() - this.cachedAt <= this.maxAgeMs;
  }

  get(build) {
    if (this.hasValue()) return Promise.resolve(this.value);
    if (this.pending && this.pending.revision === this.revision) return this.pending.promise;

    const revision = this.revision;
    const promise = Promise.resolve()
      .then(build)
      .then((value) => {
        if (this.revision === revision) {
          this.value = value;
          this.cachedAt = this.now();
        }
        return value;
      })
      .finally(() => {
        if (this.pending && this.pending.promise === promise) this.pending = null;
      });
    this.pending = { revision, promise };
    return promise;
  }
}

module.exports = { AsyncRevisionCache };
