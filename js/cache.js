/**
 * Lightweight TTL key-value cache backed by localStorage when available,
 * with automatic in-memory fallback (Node.js tests, private mode, quota limits).
 */

const PREFIX = "mis:v1:";

function getLocalStorage() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore restricted storage access
  }
  return null;
}

export class CacheStore {
  constructor() {
    this._memory = new Map();
  }

  _fullKey(namespace, key) {
    return `${PREFIX}${namespace}:${key}`;
  }

  get(namespace, key, ttlSeconds = null) {
    const fk = this._fullKey(namespace, key);
    const nowSec = Date.now() / 1000;

    let entry = this._memory.get(fk);
    if (!entry) {
      const ls = getLocalStorage();
      if (ls) {
        try {
          const raw = ls.getItem(fk);
          if (raw) {
            entry = JSON.parse(raw);
            this._memory.set(fk, entry);
          }
        } catch {
          return null;
        }
      }
    }

    if (!entry || typeof entry !== "object") return null;
    if (ttlSeconds !== null && nowSec - entry.updatedAt > ttlSeconds) {
      this.delete(namespace, key);
      return null;
    }
    return entry.value;
  }

  set(namespace, key, value) {
    const fk = this._fullKey(namespace, key);
    const entry = { updatedAt: Date.now() / 1000, value };
    this._memory.set(fk, entry);

    const ls = getLocalStorage();
    if (ls) {
      try {
        ls.setItem(fk, JSON.stringify(entry));
      } catch {
        // Ignore quota errors; in-memory cache still holds the value
      }
    }
  }

  delete(namespace, key) {
    const fk = this._fullKey(namespace, key);
    this._memory.delete(fk);
    const ls = getLocalStorage();
    if (ls) {
      try {
        ls.removeItem(fk);
      } catch {
        // Ignore storage errors
      }
    }
  }
}

export const GLOBAL_CACHE = new CacheStore();
