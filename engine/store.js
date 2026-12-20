// The frame-by-frame index: a SQLite database with the same schema and queries in Node (node:sqlite, used by
// tests and the scale benchmark) and in the browser (sql.js, SQLite compiled to WebAssembly).
//
// Every row carries site_id and drone_id, so one database (or one shard per site) can hold many drones and
// properties. Composite indexes match the questions people actually ask: "this site, this kind of object,
// over this time range", "this site, this time window", "everything about this entity". Captions also go
// into a full-text index (FTS4, available in both builds) for free-text search such as "hoodie".

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS frames (
  site_id TEXT, drone_id TEXT, frame_id INTEGER, ts INTEGER, caption TEXT, stale INTEGER,
  x REAL, y REAL, alt REAL, battery REAL, mode TEXT, view TEXT, n_det INTEGER,
  PRIMARY KEY (site_id, drone_id, frame_id));
CREATE TABLE IF NOT EXISTS detections (
  det_id INTEGER PRIMARY KEY, site_id TEXT, drone_id TEXT, frame_id INTEGER, ts INTEGER, idx INTEGER,
  cls TEXT, subtype TEXT, color TEXT, make TEXT, plate TEXT, action TEXT, zone TEXT, conf REAL,
  hedged INTEGER, track_id TEXT, stale INTEGER, text TEXT);
CREATE TABLE IF NOT EXISTS tracks (
  site_id TEXT, track_id TEXT, cls TEXT, subtype TEXT, color TEXT, label TEXT, known_id TEXT, known_strength TEXT, first_ts INTEGER, last_ts INTEGER,
  sightings INTEGER, entries INTEGER, exits INTEGER, entry_times TEXT, attrs TEXT, state TEXT, zone TEXT, merged TEXT, origin TEXT,
  PRIMARY KEY (site_id, track_id));
CREATE TABLE IF NOT EXISTS events (
  site_id TEXT, ts INTEGER, track_id TEXT, kind TEXT, text TEXT, frame_id INTEGER);
CREATE TABLE IF NOT EXISTS incidents (
  site_id TEXT, incident_id TEXT, type TEXT, sub TEXT, title TEXT, label TEXT, zone TEXT, track_id TEXT,
  opened INTEGER, last INTEGER, status TEXT, priority TEXT, score REAL, factors TEXT, counterfactual TEXT,
  recommendation TEXT, evidence TEXT, alerts TEXT, notes TEXT, PRIMARY KEY (site_id, incident_id));
CREATE TABLE IF NOT EXISTS alerts (
  site_id TEXT, alert_id TEXT, incident_id TEXT, ts INTEGER, frame_id INTEGER, type TEXT, sub TEXT, priority TEXT,
  score REAL, zone TEXT, track_id TEXT, label TEXT, title TEXT, message TEXT, escalation INTEGER, escalated_from TEXT,
  factors TEXT, counterfactual TEXT, recommendation TEXT, evidence TEXT, detail TEXT, PRIMARY KEY (site_id, alert_id));
CREATE TABLE IF NOT EXISTS telemetry (
  site_id TEXT, drone_id TEXT, ts INTEGER, x REAL, y REAL, alt REAL, heading REAL, battery REAL, mode TEXT,
  task TEXT, link REAL, wind REAL);
CREATE TABLE IF NOT EXISTS decisions (site_id TEXT, ts INTEGER, frame_id INTEGER, text TEXT, command TEXT);
CREATE INDEX IF NOT EXISTS ix_det_cls_ts ON detections (site_id, cls, ts);
CREATE INDEX IF NOT EXISTS ix_det_sub_ts ON detections (site_id, subtype, ts);
CREATE INDEX IF NOT EXISTS ix_det_ts ON detections (site_id, ts);
CREATE INDEX IF NOT EXISTS ix_det_track ON detections (site_id, track_id, ts);
CREATE INDEX IF NOT EXISTS ix_det_zone_ts ON detections (site_id, zone, ts);
CREATE INDEX IF NOT EXISTS ix_frames_ts ON frames (site_id, drone_id, ts);
CREATE INDEX IF NOT EXISTS ix_alerts_ts ON alerts (site_id, ts);
CREATE INDEX IF NOT EXISTS ix_events_ts ON events (site_id, ts);
CREATE INDEX IF NOT EXISTS ix_tel_ts ON telemetry (site_id, drone_id, ts);
`;
export const FTS = `CREATE VIRTUAL TABLE IF NOT EXISTS captions_fts USING fts4(caption);`;

// Thin adapter so the same code runs on node:sqlite (DatabaseSync) and sql.js (Database).
export class Store {
  constructor(db, kind) {
    this.db = db;
    this.kind = kind;
    this.fts = false;
    db.exec(SCHEMA);
    try { db.exec(FTS); this.fts = true; } catch { this.fts = false; }
  }

  static async open() {
    if (typeof process !== 'undefined' && process.versions?.node && typeof window === 'undefined') {
      const { DatabaseSync } = await import('node:sqlite');
      return new Store(new DatabaseSync(':memory:'), 'node');
    }
    if (!globalThis.initSqlJs) throw new Error('sql.js not loaded');
    const SQL = await globalThis.initSqlJs(globalThis.SQLJS_CONFIG || {});
    return new Store(new SQL.Database(), 'sqljs');
  }

  run(sql, params = []) {
    if (this.kind === 'node') return this.db.prepare(sql).run(...params);
    this.db.run(sql, params);
    return null;
  }

  all(sql, params = []) {
    if (this.kind === 'node') return this.db.prepare(sql).all(...params);
    const st = this.db.prepare(sql);
    st.bind(params);
    const rows = [];
    while (st.step()) rows.push(st.getAsObject());
    st.free();
    return rows;
  }

  // Insert many rows with one prepared statement inside one transaction.
  bulk(sql, rows) {
    if (!rows.length) return;
    rows = rows.map((r) => r.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v)));
    this.db.exec('BEGIN');
    try {
      if (this.kind === 'node') { const st = this.db.prepare(sql); for (const r of rows) st.run(...r); }
      else { const st = this.db.prepare(sql); for (const r of rows) { st.run(r); } st.free(); }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // Timed query: returns rows plus the SQL and how long it took (shown in the dashboard).
  query(sql, params = []) {
    const t0 = (globalThis.performance || Date).now();
    const rows = this.all(sql, params);
    const ms = (globalThis.performance || Date).now() - t0;
    return { rows, sql: sql.replace(/\s+/g, ' ').trim(), params, ms: Math.round(ms * 100) / 100 };
  }
}

const J = (x) => (x === undefined || x === null ? null : JSON.stringify(x));

// Write everything one agent produced for one mission into the index.
export function indexRun(store, agent, { siteId = 'SITE-01', droneId = 'DRN-01' } = {}) {
  const tk = agent.tracker;
  const resolve = (id) => (id && tk ? tk.get(id)?.id || id : id);
  store.bulk('INSERT INTO frames VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', agent.frames.map((f) => [
    siteId, droneId, f.frameId, f.t, f.caption, f.stale ? 1 : 0, f.x, f.y, f.alt, f.battery, f.mode, (f.view || []).join(','), f.nDet]));
  if (store.fts) store.bulk('INSERT INTO captions_fts (docid, caption) VALUES (?,?)', agent.frames.map((f) => [f.frameId, f.caption]));
  store.bulk('INSERT INTO detections (site_id, drone_id, frame_id, ts, idx, cls, subtype, color, make, plate, action, zone, conf, hedged, track_id, stale, text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    agent.detections.map((d) => [siteId, droneId, d.frameId, d.t, d.idx, d.cls, d.subtype, d.color, d.make, d.plate, d.action, d.zone, d.conf, d.hedged ? 1 : 0, resolve(d.trackId), d.stale ? 1 : 0, d.text]));
  if (tk) {
    store.bulk('INSERT INTO tracks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', tk.tracks.filter((t) => !['merged'].includes(t.state)).map((t) => [
      siteId, t.id, t.cls, tk.attrs(t).subtype, tk.attrs(t).color, tk.label(t), t.known?.id || null, t.known?.strength || null, t.firstSeen, t.lastSeen, t.sightings,
      t.entries.length, t.exits.length, J(t.entries.map((e) => ({ t: e.t, inferred: e.inferred }))), J(tk.attrs(t)), t.state,
      tk.stableZone ? tk.stableZone(t) : t.zone, J(t.merged || []), t.origin || null]));
  }
  store.bulk('INSERT INTO events VALUES (?,?,?,?,?,?)', agent.logs.map((l) => [siteId, l.t, resolve(l.trackId) || null, l.kind, l.text, l.frameId]));
  if (agent.incidents) {
    store.bulk('INSERT INTO incidents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', agent.incidents.map((i) => [
      siteId, i.id, i.type, i.sub, i.title, i.label, i.zone, resolve(i.trackId), i.opened, i.last, i.status, i.priority, i.score,
      J(i.factors), J(i.counterfactual), J(i.recommendation), J(i.evidence), J(i.alerts), J(i.notes)]));
  }
  store.bulk('INSERT INTO alerts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', agent.alerts.map((a) => [
    siteId, a.alertId, a.incidentId || null, a.t, a.frameId, a.type, a.sub || null, a.priority, a.score ?? null, a.zone || null,
    resolve(a.trackId) || null, a.label || null, a.title, a.message, a.escalation ? 1 : 0, a.escalatedFrom || null,
    J(a.factors), J(a.counterfactual), J(a.recommendation), J(a.evidence), a.detail || null]));
  store.bulk('INSERT INTO telemetry VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', agent.telemetry.map((t) => [
    siteId, droneId, t.t, t.x, t.y, t.alt, t.heading, t.battery, t.mode, t.task, t.link, t.wind]));
  if (agent.decisions) store.bulk('INSERT INTO decisions VALUES (?,?,?,?,?)', agent.decisions.map((d) => [siteId, d.t, d.frameId, d.text, d.command]));
}
