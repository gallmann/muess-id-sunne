"""Thread-safe SQLite caching layer for Muess id Sunne."""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from contextlib import closing
from typing import Any


class CacheDB:
    """Lightweight SQLite key-value cache with TTL support."""

    def __init__(self, db_path: str | None = None) -> None:
        if db_path is None:
            db_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cache.db")
        self.db_path = db_path
        self._lock = threading.Lock()
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=15.0, check_same_thread=False)
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        return conn

    def _init_db(self) -> None:
        with self._lock:
            with closing(self._connect()) as conn:
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS kv_cache (
                        namespace TEXT NOT NULL,
                        key TEXT NOT NULL,
                        value_json TEXT NOT NULL,
                        updated_at REAL NOT NULL,
                        PRIMARY KEY (namespace, key)
                    )
                    """
                )
                conn.commit()

    def get(self, namespace: str, key: str, ttl_seconds: float | None = None) -> Any | None:
        now = time.time()
        with self._lock:
            with closing(self._connect()) as conn:
                row = conn.execute(
                    "SELECT value_json, updated_at FROM kv_cache WHERE namespace = ? AND key = ?",
                    (namespace, key),
                ).fetchone()
                if not row:
                    return None
                val_json, updated_at = row
                if ttl_seconds is not None and (now - updated_at) > ttl_seconds:
                    return None
                try:
                    return json.loads(val_json)
                except json.JSONDecodeError:
                    return None

    def set(self, namespace: str, key: str, value: Any) -> None:
        now = time.time()
        val_json = json.dumps(value, separators=(",", ":"), ensure_ascii=False)
        with self._lock:
            with closing(self._connect()) as conn:
                conn.execute(
                    """
                    INSERT INTO kv_cache (namespace, key, value_json, updated_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(namespace, key) DO UPDATE SET
                        value_json = excluded.value_json,
                        updated_at = excluded.updated_at
                    """,
                    (namespace, key, val_json, now),
                )
                conn.commit()


GLOBAL_CACHE = CacheDB()
