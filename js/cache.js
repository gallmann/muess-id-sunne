/**
 * Lightweight TTL key-value cache backed by localStorage when available,
 * with automatic in-memory fallback (Node.js tests, private mode, quota limits).
 */

const PREFIX = "mis:v1:";

const MAX_AGE_BY_NS = {
  icon_ch: 7200,
  transit_now: 7200,
  meteoswiss: 86400 * 7,
  geocode: 86400 * 14,
  meteoswiss_link: 86400 * 14,
  elevation: 86400 * 30,
};
const DEFAULT_MAX_AGE_S = 86400 * 7;

function fallbackMaxAge(namespace) {
  return MAX_AGE_BY_NS[namespace] ?? DEFAULT_MAX_AGE_S;
}

function namespaceFromFullKey(fk) {
  if (typeof fk !== "string" || !fk.startsWith(PREFIX)) return "";
  const rest = fk.slice(PREFIX.length);
  const idx = rest.indexOf(":");
  return idx >= 0 ? rest.slice(0, idx) : "";
}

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
  constructor(options = {}) {
    this._memory = new Map();
    this._storageOverride =
      options && Object.prototype.hasOwnProperty.call(options, "storage")
        ? options.storage
        : undefined;
    try {
      this.prune();
    } catch {
      // Ignore storage errors during startup cleanup
    }
  }

  _storage() {
    return this._storageOverride !== undefined
      ? this._storageOverride
      : getLocalStorage();
  }

  _fullKey(namespace, key) {
    return `${PREFIX}${namespace}:${key}`;
  }

  _isExpiredEntry(entry, namespace, nowSec) {
    if (!entry || typeof entry !== "object") return true;
    if (typeof entry.expiresAt === "number" && Number.isFinite(entry.expiresAt)) {
      return nowSec > entry.expiresAt;
    }
    const updatedAt = Number(entry.updatedAt);
    if (!Number.isFinite(updatedAt)) return true;
    return nowSec - updatedAt > fallbackMaxAge(namespace);
  }

  prune(nowSec = Date.now() / 1000) {
    let removed = 0;
    for (const [fk, entry] of this._memory.entries()) {
      const ns = namespaceFromFullKey(fk);
      if (this._isExpiredEntry(entry, ns, nowSec)) {
        this._memory.delete(fk);
        removed++;
      }
    }

    const ls = this._storage();
    if (!ls) return removed;

    const keys = [];
    try {
      for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (typeof k === "string" && k.startsWith(PREFIX)) {
          keys.push(k);
        }
      }
    } catch {
      return removed;
    }

    for (const fk of keys) {
      const ns = namespaceFromFullKey(fk);
      let shouldRemove = false;
      try {
        const raw = ls.getItem(fk);
        if (!raw) {
          shouldRemove = true;
        } else {
          const entry = JSON.parse(raw);
          shouldRemove = this._isExpiredEntry(entry, ns, nowSec);
        }
      } catch {
        shouldRemove = true;
      }
      if (shouldRemove) {
        this._memory.delete(fk);
        try {
          ls.removeItem(fk);
          removed++;
        } catch {
          // Ignore storage removal errors
        }
      }
    }

    return removed;
  }

  _evictOldest(ls, excludeFk) {
    const items = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (typeof k !== "string" || !k.startsWith(PREFIX) || k === excludeFk) {
        continue;
      }
      let updatedAt = 0;
      try {
        const raw = ls.getItem(k);
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && typeof parsed === "object" && Number.isFinite(parsed.updatedAt)) {
          updatedAt = parsed.updatedAt;
        }
      } catch {
        updatedAt = -Infinity;
      }
      items.push({ k, updatedAt });
    }
    if (!items.length) return;
    items.sort((a, b) => a.updatedAt - b.updatedAt);
    const evictCount = Math.max(1, Math.ceil(items.length * 0.4));
    for (let i = 0; i < evictCount; i++) {
      const victim = items[i].k;
      this._memory.delete(victim);
      try {
        ls.removeItem(victim);
      } catch {
        // Ignore storage errors
      }
    }
  }

  get(namespace, key, ttlSeconds = null) {
    const fk = this._fullKey(namespace, key);
    const nowSec = Date.now() / 1000;

    let entry = this._memory.get(fk);
    if (!entry) {
      const ls = this._storage();
      if (ls) {
        try {
          const raw = ls.getItem(fk);
          if (raw) {
            entry = JSON.parse(raw);
            this._memory.set(fk, entry);
          }
        } catch {
          this.delete(namespace, key);
          return null;
        }
      }
    }

    if (!entry || typeof entry !== "object") return null;
    if (typeof entry.expiresAt === "number" && nowSec > entry.expiresAt) {
      this.delete(namespace, key);
      return null;
    }
    if (ttlSeconds !== null && nowSec - entry.updatedAt > ttlSeconds) {
      this.delete(namespace, key);
      return null;
    }
    return entry.value;
  }

  set(namespace, key, value, ttlSeconds = null) {
    const fk = this._fullKey(namespace, key);
    const nowSec = Date.now() / 1000;
    const entry =
      ttlSeconds !== null && ttlSeconds !== undefined && Number.isFinite(ttlSeconds)
        ? { updatedAt: nowSec, expiresAt: nowSec + ttlSeconds, value }
        : { updatedAt: nowSec, value };
    this._memory.set(fk, entry);

    const ls = this._storage();
    if (!ls) return;

    let serialized;
    try {
      serialized = JSON.stringify(entry);
    } catch {
      return;
    }

    try {
      ls.setItem(fk, serialized);
    } catch {
      try {
        this.prune(nowSec);
        ls.setItem(fk, serialized);
      } catch {
        try {
          this._evictOldest(ls, fk);
          ls.setItem(fk, serialized);
        } catch {
          // Ignore quota errors; in-memory cache still holds the value
        }
      }
    }
  }

  delete(namespace, key) {
    const fk = this._fullKey(namespace, key);
    this._memory.delete(fk);
    const ls = this._storage();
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
