import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_RULES, mergeRules } from "./config.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export class MonitorDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.migrate();
  }

  close() {
    this.db.close();
  }

  inTransaction(fn) {
    this.db.exec("BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        total_stores INTEGER DEFAULT 0,
        active_stores INTEGER DEFAULT 0,
        notified_count INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'running',
        error TEXT
      );

      CREATE TABLE IF NOT EXISTS stores (
        store_id TEXT PRIMARY KEY,
        store_name TEXT NOT NULL,
        url TEXT NOT NULL,
        latest_discount REAL NOT NULL DEFAULT 0,
        latest_reseller TEXT NOT NULL DEFAULT '',
        previous_discount REAL,
        last_seen_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_stores_name ON stores(store_name COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_stores_discount ON stores(latest_discount DESC);

      CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER NOT NULL,
        store_id TEXT NOT NULL,
        discount REAL NOT NULL,
        reseller TEXT NOT NULL DEFAULT '',
        fetched_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_snapshots_store_time
        ON snapshots(store_id, fetched_at DESC);
      CREATE INDEX IF NOT EXISTS idx_snapshots_run
        ON snapshots(run_id);

      CREATE TABLE IF NOT EXISTS blacklist (
        store_id TEXT PRIMARY KEY,
        store_name TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        added_by TEXT NOT NULL DEFAULT 'cli',
        reason TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        store_id TEXT NOT NULL,
        discount REAL NOT NULL,
        reason TEXT NOT NULL,
        notified_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_notifications_store_time
        ON notifications(store_id, notified_at DESC);

      CREATE TABLE IF NOT EXISTS store_overrides (
        store_id TEXT PRIMARY KEY,
        min_discount REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  // ---- Rules persistence ----

  getRules(fallbackRules = DEFAULT_RULES) {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key = 'rules'")
      .get();
    if (!row) {
      return mergeRules(DEFAULT_RULES, fallbackRules);
    }
    try {
      const saved = JSON.parse(row.value);
      return mergeRules(mergeRules(DEFAULT_RULES, fallbackRules), saved);
    } catch {
      return mergeRules(DEFAULT_RULES, fallbackRules);
    }
  }

  saveRules(rules) {
    const merged = mergeRules(DEFAULT_RULES, rules);
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at)
         VALUES ('rules', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(merged), Date.now());
    return merged;
  }

  // ---- Runs & Snapshots ----

  getCompletedRunCount() {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM runs WHERE status = 'ok'")
      .get();
    return Number(row?.cnt || 0);
  }

  startRun(startedAt = Date.now()) {
    const info = this.db
      .prepare("INSERT INTO runs (started_at, status) VALUES (?, 'running')")
      .run(startedAt);
    return Number(info.lastInsertRowid);
  }

  finishRun(runId, { totalStores, activeStores, notifiedCount, finishedAt = Date.now() }) {
    this.db
      .prepare(
        `UPDATE runs
         SET finished_at = ?, total_stores = ?, active_stores = ?, notified_count = ?, status = 'ok'
         WHERE id = ?`
      )
      .run(finishedAt, totalStores, activeStores, notifiedCount, runId);
  }

  failRun(runId, error, finishedAt = Date.now()) {
    this.db
      .prepare(
        `UPDATE runs
         SET finished_at = ?, status = 'error', error = ?
         WHERE id = ?`
      )
      .run(finishedAt, String(error?.message || error || "unknown error"), runId);
  }

  getPreviousStoresMap() {
    const rows = this.db
      .prepare("SELECT store_id, store_name, latest_discount, latest_reseller, last_seen_at FROM stores")
      .all();
    const map = new Map();
    for (const r of rows) {
      map.set(r.store_id, {
        storeId: r.store_id,
        storeName: r.store_name,
        discount: Number(r.latest_discount),
        reseller: r.latest_reseller,
        lastSeenAt: Number(r.last_seen_at),
      });
    }
    return map;
  }

  /**
   * Aggregated stats over snapshots within lookbackDays (excluding zero-discount out-of-stock rows).
   */
  getHistoricalStatsMap(lookbackDays, nowMs = Date.now()) {
    const cutoff = nowMs - lookbackDays * DAY_MS;
    const rows = this.db
      .prepare(
        `SELECT
           store_id,
           COUNT(*) AS sample_count,
           AVG(discount) AS avg_discount,
           MAX(discount) AS max_discount,
           MIN(discount) AS min_discount
         FROM snapshots
         WHERE fetched_at >= ? AND discount > 0
         GROUP BY store_id`
      )
      .all(cutoff);

    const map = new Map();
    for (const r of rows) {
      map.set(r.store_id, {
        count: Number(r.sample_count),
        avg: Number(r.avg_discount),
        max: Number(r.max_discount),
        min: Number(r.min_discount),
      });
    }
    return map;
  }

  saveRunSnapshots(runId, stores, fetchedAt) {
    const upsertStore = this.db.prepare(`
      INSERT INTO stores (
        store_id, store_name, url, latest_discount, latest_reseller, previous_discount, last_seen_at
      )
      VALUES (?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(store_id) DO UPDATE SET
        store_name = excluded.store_name,
        url = excluded.url,
        previous_discount = stores.latest_discount,
        latest_discount = excluded.latest_discount,
        latest_reseller = excluded.latest_reseller,
        last_seen_at = excluded.last_seen_at
    `);

    const insertSnapshot = this.db.prepare(`
      INSERT INTO snapshots (run_id, store_id, discount, reseller, fetched_at)
      VALUES (?, ?, ?, ?, ?)
    `);

    this.inTransaction(() => {
      for (const s of stores) {
        upsertStore.run(s.storeId, s.storeName, s.url, s.discount, s.reseller, fetchedAt);
        insertSnapshot.run(runId, s.storeId, s.discount, s.reseller, fetchedAt);
      }
    });
  }

  pruneOldSnapshots(retentionDays, nowMs = Date.now()) {
    const cutoff = nowMs - retentionDays * DAY_MS;
    const info = this.db
      .prepare("DELETE FROM snapshots WHERE fetched_at < ?")
      .run(cutoff);
    return Number(info.changes || 0);
  }

  // ---- Blacklist ----

  getBlacklistSet() {
    const rows = this.db.prepare("SELECT store_id FROM blacklist").all();
    return new Set(rows.map((r) => r.store_id));
  }

  isBlacklisted(storeId) {
    const row = this.db
      .prepare("SELECT 1 FROM blacklist WHERE store_id = ?")
      .get(String(storeId));
    return Boolean(row);
  }

  listBlacklist() {
    return this.db
      .prepare(
        `SELECT b.store_id, b.store_name, b.added_at, b.added_by, b.reason,
                COALESCE(s.latest_discount, 0) AS latest_discount
         FROM blacklist b
         LEFT JOIN stores s ON s.store_id = b.store_id
         ORDER BY b.added_at DESC`
      )
      .all()
      .map((r) => ({
        storeId: r.store_id,
        storeName: r.store_name,
        addedAt: Number(r.added_at),
        addedBy: r.added_by,
        reason: r.reason,
        latestDiscount: Number(r.latest_discount),
      }));
  }

  addToBlacklist({ storeId, storeName, addedBy = "cli", reason = "", addedAt = Date.now() }) {
    const info = this.db
      .prepare(
        `INSERT INTO blacklist (store_id, store_name, added_at, added_by, reason)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(store_id) DO UPDATE SET
           store_name = excluded.store_name,
           reason = CASE WHEN excluded.reason != '' THEN excluded.reason ELSE blacklist.reason END`
      )
      .run(String(storeId), String(storeName), addedAt, String(addedBy), String(reason));
    return Number(info.changes || 0) > 0;
  }

  removeFromBlacklist(storeId) {
    const info = this.db
      .prepare("DELETE FROM blacklist WHERE store_id = ?")
      .run(String(storeId));
    return Number(info.changes || 0) > 0;
  }

  // ---- Store lookup & queries ----

  getStoreById(storeId) {
    const r = this.db
      .prepare(
        `SELECT store_id, store_name, url, latest_discount, latest_reseller, previous_discount, last_seen_at
         FROM stores WHERE store_id = ?`
      )
      .get(String(storeId));
    if (!r) return null;
    return {
      storeId: r.store_id,
      storeName: r.store_name,
      url: r.url,
      discount: Number(r.latest_discount),
      reseller: r.latest_reseller,
      previousDiscount: r.previous_discount === null ? null : Number(r.previous_discount),
      lastSeenAt: Number(r.last_seen_at),
    };
  }

  findStores(query, limit = 15) {
    const q = String(query || "").trim();
    if (!q) {
      return this.getTopStores({ limit, minDiscount: 0, includeBlacklisted: true });
    }
    const exactId = this.getStoreById(q);
    if (exactId) {
      return [exactId];
    }
    const rows = this.db
      .prepare(
        `SELECT store_id, store_name, url, latest_discount, latest_reseller, previous_discount, last_seen_at
         FROM stores
         WHERE store_name LIKE ? COLLATE NOCASE
         ORDER BY
           CASE WHEN lower(store_name) = lower(?) THEN 0
                WHEN lower(store_name) LIKE lower(?) THEN 1
                ELSE 2 END,
           latest_discount DESC,
           store_name ASC
         LIMIT ?`
      )
      .all(`%${q}%`, q, `${q}%`, limit);

    return rows.map((r) => ({
      storeId: r.store_id,
      storeName: r.store_name,
      url: r.url,
      discount: Number(r.latest_discount),
      reseller: r.latest_reseller,
      previousDiscount: r.previous_discount === null ? null : Number(r.previous_discount),
      lastSeenAt: Number(r.last_seen_at),
    }));
  }

  getTopStores({ limit = 15, minDiscount = 0.01, includeBlacklisted = false } = {}) {
    const sql = includeBlacklisted
      ? `SELECT s.store_id, s.store_name, s.url, s.latest_discount, s.latest_reseller, s.previous_discount, s.last_seen_at,
                CASE WHEN b.store_id IS NOT NULL THEN 1 ELSE 0 END AS blacklisted
         FROM stores s
         LEFT JOIN blacklist b ON b.store_id = s.store_id
         WHERE s.latest_discount >= ?
         ORDER BY s.latest_discount DESC, s.store_name ASC
         LIMIT ?`
      : `SELECT s.store_id, s.store_name, s.url, s.latest_discount, s.latest_reseller, s.previous_discount, s.last_seen_at,
                0 AS blacklisted
         FROM stores s
         LEFT JOIN blacklist b ON b.store_id = s.store_id
         WHERE s.latest_discount >= ? AND b.store_id IS NULL
         ORDER BY s.latest_discount DESC, s.store_name ASC
         LIMIT ?`;

    return this.db
      .prepare(sql)
      .all(minDiscount, limit)
      .map((r) => ({
        storeId: r.store_id,
        storeName: r.store_name,
        url: r.url,
        discount: Number(r.latest_discount),
        reseller: r.latest_reseller,
        previousDiscount: r.previous_discount === null ? null : Number(r.previous_discount),
        lastSeenAt: Number(r.last_seen_at),
        blacklisted: Boolean(r.blacklisted),
      }));
  }

  getStoreHistorySummary(storeId, nowMs = Date.now()) {
    const store = this.getStoreById(storeId);
    if (!store) return null;

    const statQuery = this.db.prepare(
      `SELECT COUNT(*) AS cnt, AVG(discount) AS avg_d, MAX(discount) AS max_d, MIN(discount) AS min_d
       FROM snapshots
       WHERE store_id = ? AND fetched_at >= ? AND discount > 0`
    );

    const d7 = statQuery.get(store.storeId, nowMs - 7 * DAY_MS);
    const d30 = statQuery.get(store.storeId, nowMs - 30 * DAY_MS);
    const override = this.db
      .prepare("SELECT min_discount FROM store_overrides WHERE store_id = ?")
      .get(store.storeId);

    return {
      store,
      blacklisted: this.isBlacklisted(store.storeId),
      overrideMinDiscount: override ? Number(override.min_discount) : null,
      stats7d:
        d7 && Number(d7.cnt) > 0
          ? {
              count: Number(d7.cnt),
              avg: Number(d7.avg_d),
              max: Number(d7.max_d),
              min: Number(d7.min_d),
            }
          : null,
      stats30d:
        d30 && Number(d30.cnt) > 0
          ? {
              count: Number(d30.cnt),
              avg: Number(d30.avg_d),
              max: Number(d30.max_d),
              min: Number(d30.min_d),
            }
          : null,
    };
  }

  // ---- Per-store overrides (/watch) ----

  getOverridesMap() {
    const rows = this.db
      .prepare("SELECT store_id, min_discount FROM store_overrides")
      .all();
    const map = new Map();
    for (const r of rows) {
      map.set(r.store_id, Number(r.min_discount));
    }
    return map;
  }

  setStoreOverride(storeId, minDiscount) {
    this.db
      .prepare(
        `INSERT INTO store_overrides (store_id, min_discount, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(store_id) DO UPDATE SET
           min_discount = excluded.min_discount,
           updated_at = excluded.updated_at`
      )
      .run(String(storeId), Number(minDiscount), Date.now());
  }

  removeStoreOverride(storeId) {
    const info = this.db
      .prepare("DELETE FROM store_overrides WHERE store_id = ?")
      .run(String(storeId));
    return Number(info.changes || 0) > 0;
  }

  listStoreOverrides() {
    return this.db
      .prepare(
        `SELECT o.store_id, o.min_discount, o.updated_at,
                COALESCE(s.store_name, o.store_id) AS store_name,
                COALESCE(s.latest_discount, 0) AS latest_discount
         FROM store_overrides o
         LEFT JOIN stores s ON s.store_id = o.store_id
         ORDER BY store_name ASC`
      )
      .all()
      .map((r) => ({
        storeId: r.store_id,
        storeName: r.store_name,
        minDiscount: Number(r.min_discount),
        latestDiscount: Number(r.latest_discount),
        updatedAt: Number(r.updated_at),
      }));
  }

  // ---- Notifications / Cooldown ----

  getLastNotificationsMap() {
    const rows = this.db
      .prepare(
        `SELECT n.store_id, n.discount, n.reason, n.notified_at
         FROM notifications n
         INNER JOIN (
           SELECT store_id, MAX(notified_at) AS max_time
           FROM notifications
           GROUP BY store_id
         ) latest ON latest.store_id = n.store_id AND latest.max_time = n.notified_at`
      )
      .all();

    const map = new Map();
    for (const r of rows) {
      map.set(r.store_id, {
        discount: Number(r.discount),
        reason: r.reason,
        notifiedAt: Number(r.notified_at),
      });
    }
    return map;
  }

  recordNotifications(alerts, notifiedAt = Date.now()) {
    const stmt = this.db.prepare(
      "INSERT INTO notifications (store_id, discount, reason, notified_at) VALUES (?, ?, ?, ?)"
    );
    this.inTransaction(() => {
      for (const a of alerts) {
        stmt.run(a.store.storeId, a.store.discount, a.reasonSummary, notifiedAt);
      }
    });
  }

  // ---- System summary ----

  getSystemStats() {
    const lastRun = this.db
      .prepare("SELECT * FROM runs ORDER BY id DESC LIMIT 1")
      .get();
    const okRuns = this.getCompletedRunCount();
    const storeCounts = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN latest_discount > 0 THEN 1 ELSE 0 END) AS active
         FROM stores`
      )
      .get();
    const blCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM blacklist").get();
    const ovCount = this.db.prepare("SELECT COUNT(*) AS cnt FROM store_overrides").get();
    const snapRange = this.db
      .prepare("SELECT COUNT(*) AS cnt, MIN(fetched_at) AS first_at, MAX(fetched_at) AS last_at FROM snapshots")
      .get();

    return {
      lastRun: lastRun
        ? {
            id: Number(lastRun.id),
            startedAt: Number(lastRun.started_at),
            finishedAt: lastRun.finished_at ? Number(lastRun.finished_at) : null,
            totalStores: Number(lastRun.total_stores || 0),
            activeStores: Number(lastRun.active_stores || 0),
            notifiedCount: Number(lastRun.notified_count || 0),
            status: lastRun.status,
            error: lastRun.error || null,
          }
        : null,
      completedRuns: okRuns,
      totalStores: Number(storeCounts?.total || 0),
      activeStores: Number(storeCounts?.active || 0),
      blacklistCount: Number(blCount?.cnt || 0),
      overridesCount: Number(ovCount?.cnt || 0),
      snapshotCount: Number(snapRange?.cnt || 0),
      firstSnapshotAt: snapRange?.first_at ? Number(snapRange.first_at) : null,
      lastSnapshotAt: snapRange?.last_at ? Number(snapRange.last_at) : null,
    };
  }
}
