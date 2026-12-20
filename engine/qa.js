// Follow-up questions over the index, without any language model.
// A small intent parser maps the question to one of a handful of query shapes, runs SQL, and writes the
// answer from the rows. Every answer returns the SQL it ran, so an operator can see where it came from.
// (When the viewer is signed in to Claude, the dashboard can also pass the same rows to Claude for a
// free-form answer; this deterministic path is what everyone else gets.)

import { ZONES, ZONE_IDS } from './site.js';
import { fmtTime, fmtHM, parseClock } from './util.js';

const OBJ = [
  { re: /\b(trucks?|pickups?|pick-ups?|f-?150s?)\b/, where: "subtype = 'pickup'", name: 'pickup truck' },
  { re: /\b(vans?)\b/, where: "subtype = 'van'", name: 'van' },
  { re: /\b(suvs?|4x4s?)\b/, where: "subtype = 'suv'", name: 'SUV' },
  { re: /\b(sedans?|saloons?)\b/, where: "subtype = 'sedan'", name: 'sedan' },
  { re: /\b(hatchbacks?)\b/, where: "subtype = 'hatchback'", name: 'hatchback' },
  { re: /\b(cars?|vehicles?)\b/, where: "cls = 'vehicle'", name: 'vehicle' },
  { re: /\b(persons?|people|man|men|woman|intruders?|loiterers?|someone|humans?|visitors?)\b/, where: "cls = 'person'", name: 'person' },
  { re: /\b(animals?|dogs?|fox(es)?|deer)\b/, where: "cls = 'animal'", name: 'animal' },
  { re: /\b(fires?|smoke|flames?)\b/, where: "cls = 'hazard'", name: 'fire or smoke' },
];
const COLORS = ['blue', 'white', 'black', 'grey', 'red', 'dark'];

function findZone(q) {
  let best = null;
  for (const z of ZONE_IDS) for (const a of ZONES[z].aliases) if (q.includes(a) && (!best || a.length > best.a.length)) best = { z, a };
  return best?.z || null;
}

// Times in the question, mapped onto the mission's clock (a clock earlier than the start is the next day).
function findTimes(q, t0) {
  const out = [];
  const rx = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b|\b(midnight|noon)\b/g;
  let m;
  while ((m = rx.exec(q))) {
    if (m[4]) { out.push(m[4] === 'midnight' ? 0 : 12 * 3600); continue; }
    if (!m[2] && !m[3]) continue; // a bare number is not a time
    let h = Number(m[1]);
    if (m[3] === 'pm' && h < 12) h += 12;
    if (m[3] === 'am' && h === 12) h = 0;
    if (h > 23) continue;
    out.push(h * 3600 + Number(m[2] || 0) * 60);
  }
  const s0 = ((t0 % 86400) + 86400) % 86400;
  const base = t0 - s0;
  return out.map((s) => base + s + (s < s0 ? 86400 : 0));
}

export function makeQA(store, { siteId = 'SITE-01', t0 = 0, t1 = 86400 } = {}) {
  const S = [siteId];
  const q1 = (sql, params = []) => store.query(sql, [...S, ...params]);

  function objects() {
    const r = q1(`SELECT cls, label, COUNT(*) AS n, SUM(sightings) AS sightings, SUM(entries) AS entries, MIN(first_ts) AS first_ts
      FROM tracks WHERE site_id = ? AND state IN ('active','archived') GROUP BY cls, label ORDER BY cls, first_ts`);
    const by = {};
    for (const x of r.rows) (by[x.cls] = by[x.cls] || []).push(x);
    const part = (cls, word) => {
      const l = by[cls] || [];
      if (!l.length) return null;
      const n = l.reduce((a, x) => a + x.n, 0);
      return `${n} ${word}${n === 1 ? '' : 's'} (${l.slice(0, 6).map((x) => `${x.label}${x.entries ? `, entered ${x.entries}×` : ''}`).join('; ')}${l.length > 6 ? '; …' : ''})`;
    };
    const parts = [part('vehicle', 'vehicle'), part('person', 'person'), part('animal', 'animal'), part('hazard', 'fire/smoke event')].filter(Boolean);
    return { intent: 'objects', answer: parts.length ? `I tracked ${parts.join('; ')}. Single unconfirmed sightings are not counted.` : 'No confirmed objects in this mission.', ...r };
  }

  function objectEvents(o, color, zone, w) {
    // Filter on the track's voted type, not on any single (possibly mistaken) detection.
    const cond = [o.where.replace(/(subtype|cls)/, 't.$1'), 'd.stale = 0', "t.state IN ('active','archived')"];
    const p = [];
    if (color) { cond.push('t.color = ?'); p.push(color); }
    if (zone) { cond.push('d.zone = ?'); p.push(zone); }
    if (w) { cond.push('d.ts BETWEEN ? AND ?'); p.push(w[0], w[1]); }
    const r = q1(`SELECT t.track_id, t.label, MIN(d.ts) AS first_ts, MAX(d.ts) AS last_ts, COUNT(*) AS sightings,
        GROUP_CONCAT(DISTINCT d.zone) AS zones, t.entries
      FROM detections d JOIN tracks t ON t.site_id = d.site_id AND t.track_id = d.track_id
      WHERE d.site_id = ? AND ${cond.join(' AND ')} GROUP BY t.track_id ORDER BY first_ts`, p);
    const desc = `${color ? color + ' ' : ''}${o.name}`;
    const answer = r.rows.length
      ? `${r.rows.length} ${desc} track${r.rows.length === 1 ? '' : 's'}${zone ? ` at the ${ZONES[zone].name.toLowerCase()}` : ''}: ` +
        r.rows.slice(0, 8).map((x) => `${x.label} (${x.track_id}) ${fmtHM(x.first_ts)}–${fmtHM(x.last_ts)}, ${x.sightings} sightings${x.entries ? `, ${x.entries} entr${x.entries === 1 ? 'y' : 'ies'}` : ''}`).join('; ') + (r.rows.length > 8 ? '; …' : '.')
      : `No confirmed ${desc} events${zone ? ` at the ${ZONES[zone].name.toLowerCase()}` : ''}.`;
    return { intent: 'object_events', answer, ...r };
  }

  function entries(q) {
    const r = q1(`SELECT track_id, label, entries, exits, entry_times FROM tracks WHERE site_id = ? AND cls = 'vehicle' AND entries > 0 AND state IN ('active','archived') ORDER BY first_ts`);
    const words = q.replace(/how many times|did|the|enter(ed)?|come in|arrive[d]?|times|\?/g, ' ').split(/\s+/).filter((w) => w.length > 2);
    const match = r.rows.filter((x) => words.some((w) => x.label.toLowerCase().includes(w.replace(/f150/, 'f-150'))));
    const rows = match.length ? match : r.rows;
    const fmt = (x) => `${x.label} entered ${x.entries} time${x.entries === 1 ? '' : 's'} (${JSON.parse(x.entry_times).map((e) => fmtHM(e.t) + (e.inferred ? ', not seen at the gate' : '')).join('; ')})`;
    const answer = rows.length ? rows.map(fmt).join('. ') + '.' : 'No vehicle entries recorded.';
    return { intent: 'entries', answer, ...r, rows };
  }

  function windowEvents(w, zone) {
    const p = [w[0], w[1]];
    let zc = '';
    if (zone) { zc = ' AND (zone = ? OR zone IS NULL)'; p.push(zone); }
    const a = q1(`SELECT ts, alert_id, priority, message FROM alerts WHERE site_id = ? AND ts BETWEEN ? AND ?${zc} ORDER BY ts`, p);
    const e = q1(`SELECT ts, kind, text FROM events WHERE site_id = ? AND ts BETWEEN ? AND ? AND kind IN ('entry','exit','sighting') ORDER BY ts LIMIT 40`, [w[0], w[1]]);
    const rows = [...a.rows.map((x) => ({ ts: x.ts, what: `${x.priority} alert ${x.alert_id}: ${x.message}` })), ...e.rows.filter((x) => !zone || x.text.toLowerCase().includes(ZONES[zone].name.toLowerCase())).map((x) => ({ ts: x.ts, what: x.text }))].sort((x, y) => x.ts - y.ts);
    const answer = rows.length ? `Between ${fmtHM(w[0])} and ${fmtHM(w[1])}${zone ? ` at the ${ZONES[zone].name.toLowerCase()}` : ''}: ` + rows.slice(0, 10).map((x) => x.what).join(' ') + (rows.length > 10 ? ` (and ${rows.length - 10} more)` : '') : `Nothing recorded between ${fmtHM(w[0])} and ${fmtHM(w[1])}${zone ? ` at the ${ZONES[zone].name.toLowerCase()}` : ''}.`;
    return { intent: 'time_window', answer, rows, sql: `${a.sql}; ${e.sql}`, params: a.params, ms: a.ms + e.ms };
  }

  function alerts(q) {
    const p = [];
    let c = '';
    const pm = /\bp([1-3])\b/.exec(q);
    if (pm) { c += ' AND priority = ?'; p.push(`P${pm[1]}`); }
    const r = q1(`SELECT ts, alert_id, priority, score, message FROM alerts WHERE site_id = ?${c} ORDER BY ts`, p);
    const answer = r.rows.length ? `${r.rows.length} alert${r.rows.length === 1 ? '' : 's'}: ` + r.rows.slice(0, 10).map((x) => `${x.alert_id} ${x.priority} ${x.message}`).join(' ') : 'No alerts.';
    return { intent: 'alerts', answer, ...r };
  }

  function why(id) {
    const isInc = /^inc/i.test(id);
    const r = isInc
      ? q1('SELECT incident_id AS id, title, priority, score, factors, counterfactual, recommendation, evidence, notes FROM incidents WHERE site_id = ? AND incident_id = ?', [id.toUpperCase()])
      : q1('SELECT alert_id AS id, message AS title, priority, score, factors, counterfactual, recommendation, evidence FROM alerts WHERE site_id = ? AND alert_id = ?', [id.toUpperCase()]);
    const x = r.rows[0];
    if (!x) return { intent: 'why', answer: `I have no record of ${id.toUpperCase()}.`, ...r };
    const f = JSON.parse(x.factors || '[]');
    const cf = JSON.parse(x.counterfactual || 'null');
    const rec = JSON.parse(x.recommendation || 'null');
    const answer = `${x.id} (${x.title}) scored ${x.score}, ${x.priority}: ${f.map((y) => `${y.label} ${y.points > 0 ? '+' : ''}${y.points}`).join(', ')}.` +
      (cf ? ` ${cf.text}` : '') + (rec ? ` Recommended: ${rec.drone} ${rec.human}` : '') + ` Evidence frames: ${JSON.parse(x.evidence || '[]').join(', ')}.`;
    return { intent: 'why', answer, ...r };
  }

  function track(id) {
    const r = q1('SELECT ts, frame_id, zone, action, text FROM detections WHERE site_id = ? AND track_id = ? AND stale = 0 ORDER BY ts', [id.toUpperCase()]);
    const t = store.all('SELECT label, entries, entry_times, known_id, known_strength FROM tracks WHERE site_id = ? AND track_id = ?', [siteId, id.toUpperCase()])[0];
    if (!t) return { intent: 'track', answer: `No entity ${id.toUpperCase()}.`, ...r };
    const path = [];
    for (const x of r.rows) if (x.zone && path[path.length - 1]?.zone !== x.zone) path.push({ zone: x.zone, ts: x.ts });
    const answer = `${t.label} (${id.toUpperCase()}${t.known_id ? `, matched to ${t.known_id} by ${t.known_strength}` : ''}): seen ${r.rows.length} times, ${fmtHM(r.rows[0]?.ts ?? 0)}–${fmtHM(r.rows[r.rows.length - 1]?.ts ?? 0)}. Path: ${path.slice(0, 12).map((p) => `${ZONES[p.zone].name} ${fmtHM(p.ts)}`).join(' → ')}${path.length > 12 ? ' → …' : ''}.`;
    return { intent: 'track', answer, ...r };
  }

  function search(text) {
    const words = text.replace(/[^a-z0-9 -]/g, ' ').trim();
    const r = store.fts
      ? q1(`SELECT f.ts, f.frame_id, f.caption FROM captions_fts c JOIN frames f ON f.frame_id = c.docid AND f.site_id = ? WHERE c.caption MATCH ? ORDER BY f.ts LIMIT 50`, [words])
      : q1(`SELECT ts, frame_id, caption FROM frames WHERE site_id = ? AND caption LIKE ? ORDER BY ts LIMIT 50`, [`%${words}%`]);
    const answer = r.rows.length ? `${r.rows.length}${r.rows.length === 50 ? '+' : ''} frames mention "${words}". First: frame ${r.rows[0].frame_id} at ${fmtHM(r.rows[0].ts)}: "${r.rows[0].caption}".` : `No frames mention "${words}".`;
    return { intent: 'search', answer, ...r };
  }

  function summary() {
    const inc = store.all("SELECT incident_id, type, title, zone, priority, opened FROM incidents WHERE site_id = ? AND priority IN ('P1','P2','P3') AND status != 'retracted' ORDER BY priority, opened", S);
    const tr = store.all("SELECT cls, COUNT(*) AS n, SUM(entries) AS e FROM tracks WHERE site_id = ? AND state IN ('active','archived') GROUP BY cls", S);
    const n = Object.fromEntries(tr.map((x) => [x.cls, x]));
    const owner = store.all("SELECT entries FROM tracks WHERE site_id = ? AND known_id = 'K1' ORDER BY entries DESC LIMIT 1", S)[0];
    const sec = inc.filter((i) => !['drone_safety', 'sensor_integrity'].includes(i.type));
    const ops = inc.length - sec.length;
    const top = sec.filter((i) => i.priority === 'P1').slice(0, 3);
    const lead = `Over ${fmtHM(t0)}–${fmtHM(t1)} the drone tracked ${n.vehicle?.n || 0} vehicles and ${n.person?.n || 0} people`;
    const mid = sec.length ? `, and the agent raised ${sec.length} security incident${sec.length === 1 ? '' : 's'}${top.length ? `, the most serious being ${top.map((i) => `${i.title.toLowerCase()}${i.zone ? ` at the ${ZONES[i.zone].name.toLowerCase()}` : ''} (${fmtHM(i.opened)})`).join(' and ')}` : ''}` : ', with no security incidents';
    const tail = `${ops ? ` plus ${ops} drone or sensor issue${ops === 1 ? '' : 's'}` : ''}${owner?.entries ? `, while the owner's F-150 came and went ${owner.entries} time${owner.entries === 1 ? '' : 's'} without alarm` : ''}.`;
    return { intent: 'summary', answer: lead + mid + tail, rows: inc, sql: 'incidents + tracks', ms: 0 };
  }

  function ask(question) {
    const q = String(question || '').toLowerCase().trim();
    if (!q) return { intent: 'none', answer: 'Ask about objects, times, places, alerts or a specific entity (for example V-01).', rows: [] };
    const idm = /\b(al-\d{3}|inc-\d{3})\b/.exec(q);
    if (idm && /why|explain|reason|what/.test(q)) return why(idm[1]);
    const tm = /\b([vpah]-\d{2})\b/.exec(q);
    if (tm) return track(tm[1]);
    if (/summar|brief|overview|what happened today|recap|sum up/.test(q)) return summary();
    if (/how many times|enter(ed)?\b.*\?|entries|arriv/.test(q) && /enter|arriv|come in|entr/.test(q)) return entries(q);
    if (/what (objects|things)|which objects|list (the )?objects|what did (you|the drone) see|objects (were )?in/.test(q)) return objects();
    const zone = findZone(q);
    const times = findTimes(q, t0);
    let w = null;
    if (times.length >= 2) w = [Math.min(times[0], times[1]), Math.max(times[0], times[1])];
    else if (times.length === 1) w = /after|since/.test(q) ? [times[0], t1] : /before|until/.test(q) ? [t0, times[0]] : [times[0] - 900, times[0] + 900];
    else if (/tonight|at night|overnight/.test(q)) w = [t0 + ((22 * 3600 - (t0 % 86400) + 86400) % 86400), t1];
    const ms = /\b(mentioning|mentions?|search(?:ing)?(?: for)?|containing|with the word)\b/.exec(q);
    if (ms) return search(q.slice(ms.index + ms[0].length).replace(/^\s*(of|for|the word)\s*/, '').replace(/["'?]/g, ''));
    if (/\balerts?\b|\bp[1-3]\b|alarm/.test(q) && !OBJ.some((o) => o.re.test(q))) return w ? windowEvents(w, zone) : alerts(q);
    const o = OBJ.find((x) => x.re.test(q));
    if (o) return objectEvents(o, COLORS.find((c) => new RegExp(`\\b${c}\\b`).test(q)) || null, zone, w);
    if (w || zone) return windowEvents(w || [t0, t1], zone);
    return search(q.replace(/[?]/g, ''));
  }

  return { ask, summary, objects, objectEvents, entries, windowEvents, alerts, why, track, search };
}

export const EXAMPLE_QUESTIONS = [
  'What objects were in the video?', 'Show all truck events', 'How many times did the blue F-150 enter?',
  'What happened at the main gate after 23:50?', 'Why was AL-001 raised?', 'Show P1 alerts', 'Frames mentioning hoodie', 'Summarise the mission',
];
