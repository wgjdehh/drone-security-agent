// Entity memory: turns per-frame detections into tracked entities with stable IDs (V-01, P-03, ...).
//
// Why: a single frame can say "a blue truck at the gate", but only memory can say "the owner's truck
// entered twice today", "this person has been at the gate for four minutes", or "this blue pickup cannot be
// the owner's, because the owner's is parked in the garage".
//
// Per frame:
//  1. Score each detection against each live track of the same class (attributes, place, time, plate).
//     A clear contradiction (pickup vs hatchback, different plate, different make) rules a match out.
//  2. Assign greedily, best score first, at most one detection per track per frame.
//  3. Unmatched detections start *tentative* tracks. Confirmation needs a second sighting within 90 s
//     (one strong sighting is enough only for thick smoke or flames). Single-frame inventions by the vision
//     model therefore never become entities. Tentative tracks expire after 120 s.
//  4. Stitching: when a vehicle track is confirmed, it is merged into an older vehicle track if the two were
//     never seen in the same frame and their attributes agree. Two things seen in one frame stay separate.
//  5. Attributes are weighted votes across sightings, so one "navy" among ten "blue" is ignored.
//  6. Vehicle state machine (confirmed tracks only): outside -> inside counts an entry, observed at the gate
//     or inferred. An unseen entry is inferred only if the gate was actually out of view for 15 s or more in
//     the last 10 minutes; otherwise the track is a duplicate or an invention, not an arrival.
//  7. Absence: if a track's zone stays in view for 4 frames with no matching detection, it has moved on.

import { ADJACENT, INSIDE_ZONES, KNOWN_VEHICLES } from './site.js';
import { colorSim, subtypeSim, plateSim, attireSim } from './parser.js';

const PREFIX = { vehicle: 'V', person: 'P', animal: 'A', hazard: 'H', object: 'O' };
const LEVELS = ['thin', 'thick', 'flames'];

function vote(map, key, w) { if (key) map[key] = (map[key] || 0) + w; }
function top(map) {
  let best = null; let bw = -1;
  for (const [k, w] of Object.entries(map)) if (w > bw) { best = k; bw = w; }
  return best;
}
function hop(a, b) {
  if (!a || !b) return 1;
  if (a === b) return 0;
  if (ADJACENT[a]?.includes(b)) return 1;
  if (ADJACENT[a]?.some((x) => ADJACENT[x]?.includes(b))) return 2;
  return 3;
}
// Fewest hops between any of a track's possible zones and any of a detection's possible zones.
function hops(as, bs) {
  if (!as?.length || !bs?.length) return 1;
  let h = 3;
  for (const a of as) for (const b of bs) h = Math.min(h, hop(a, b));
  return h;
}

export class Tracker {
  constructor({ hysteresis = true, stitching = true, startT = 0 } = {}) {
    this.tracks = [];
    this.n = { V: 0, P: 0, A: 0, H: 0, O: 0 };
    this.hysteresis = hysteresis;
    this.stitching = stitching;
    this.startT = startT;
    this.events = [];
    this.viewLog = []; // [t, zones in view] for the last 3 hours
    this.frameCount = 0;
  }

  live(t) {
    const out = [];
    for (const tr of this.tracks) {
      if (tr.state === 'dismissed' || tr.state === 'merged' || tr.state === 'archived') continue;
      const gap = t - tr.lastSeen;
      if (tr.state === 'tentative' && gap > 120) continue;
      // Memory bound: forget people after an hour and vehicles after six hours out of sight.
      if ((tr.cls === 'vehicle' && gap > 6 * 3600) || (tr.cls !== 'vehicle' && gap > 3600)) { tr.state = 'archived'; continue; }
      out.push(tr);
    }
    return out;
  }

  get(id) {
    let tr = this.tracks.find((x) => x.id === id);
    while (tr && tr.state === 'merged') tr = this.tracks.find((x) => x.id === tr.mergedInto);
    return tr;
  }

  attrs(tr) {
    return {
      subtype: top(tr.votes.subtype), color: top(tr.votes.color), make: top(tr.votes.make),
      attire: top(tr.votes.attire), plate: tr.plate, role: tr.role, level: tr.level,
    };
  }

  score(det, tr, t) {
    if (det.cls !== tr.cls) return -Infinity;
    const gap = t - tr.lastSeen;
    const a = this.attrs(tr);
    const h = hops(tr.zoneCands, det.zone ? [det.zone] : det.zoneCandidates);
    let s = 0;
    if (tr.cls === 'vehicle') {
      const ps = plateSim(det.plate, a.plate);
      if (ps !== null) s += ps >= 0.75 ? 3 : ps < 0.5 ? -4 : 0;
      if (det.make && a.make) s += det.make === a.make ? 1 : -1.5;
      const ss = subtypeSim(det.subtype, a.subtype);
      s += ss <= 0.1 ? -2.5 : (ss - 0.5) * 2;
      s += (colorSim(det.color, a.color) - 0.5) * 2;
      if (h === 0) s += 1; else if (h === 1) s += 0.4; else if (gap < 20) s -= 2; else if (gap < 60 && h >= 2) s -= 0.5;
      if (gap < 30) s += 0.5;
      // Motion continuity: parked stays parked; a parked sighting is unlikely to be a car that was driving 10 s ago.
      const still = (a) => a === 'parked' || a === 'stopped';
      if (still(det.action) && still(tr.lastAction)) s += 0.5;
      else if (gap < 15 && still(det.action) !== still(tr.lastAction)) s -= 0.3;
      if (gap > 600 && ps === null && !(det.make && a.make && det.make === a.make)) s -= 0.8;
      // A vehicle believed inside cannot be the one entering from outside unless it could have left unseen,
      // i.e. the gate was out of view for a while since we last saw it. (The first version only applied this
      // within 10 minutes, so after a charging break the owner's parked truck "became" a look-alike.)
      if (tr.inside && det.action === 'entering' && this.gateUnwatched(tr.lastSeen, t) < 10) s -= 4;
      return s;
    }
    if (tr.cls === 'person') {
      const as = attireSim(det.attire, a.attire);
      if (gap > 600 && as < 0.6) return -Infinity;
      s += (as - 0.5) * 3;
      if (det.role && a.role) s += det.role === a.role ? 0.5 : -1;
      if (h === 0) s += 1.2; else if (h === 1) s += 0.6; else if (gap < 20) s -= 2;
      if (gap < 30) s += 0.6;
      return s;
    }
    if (tr.cls === 'animal') {
      if (gap > 900) return -Infinity;
      s += det.subtype === a.subtype ? 1 : -0.5;
      s += h === 0 ? 1 : h === 1 ? 0.5 : -1;
      return s;
    }
    if (tr.cls === 'hazard') return h === 0 ? 2 : h === 1 ? 1.5 : -Infinity; // smoke is visible from the next zone
    return h === 0 ? 1 : -Infinity;
  }

  // Detections from one frame. `seen` = zones in camera view (from telemetry). `stale` frames are ignored.
  update(dets, t, frameId, seen = [], stale = false) {
    const out = { matched: [], created: [], events: [] };
    if (stale) return out;
    this.viewLog.push([t, seen]);
    while (this.viewLog.length && t - this.viewLog[0][0] > 3 * 3600) this.viewLog.shift();
    this.frameCount += 1;
    const live = this.live(t);
    const pairs = [];
    dets.forEach((d, di) => {
      if (d.cls === 'unknown') return;
      live.forEach((tr) => { const s = this.score(d, tr, t); if (s >= 1) pairs.push({ s, di, tr }); });
    });
    pairs.sort((a, b) => b.s - a.s);
    const usedD = new Set();
    const usedT = new Set();
    for (const p of pairs) {
      if (usedD.has(p.di) || usedT.has(p.tr.id)) continue;
      usedD.add(p.di); usedT.add(p.tr.id);
      out.matched.push({ det: dets[p.di], track: p.tr, score: p.s });
    }
    dets.forEach((d, di) => {
      if (usedD.has(di) || d.cls === 'unknown') return;
      const pfx = PREFIX[d.cls] || 'O';
      this.n[pfx] += 1;
      const tr = {
        id: `${pfx}-${String(this.n[pfx]).padStart(2, '0')}`, cls: d.cls, state: 'tentative',
        votes: { subtype: {}, color: {}, make: {}, attire: {} }, plate: null, plateVotes: {}, role: null, level: null,
        firstSeen: t, lastSeen: t, sightings: 0, confSum: 0, zone: d.zone, zoneCands: d.zone ? [d.zone] : d.zoneCandidates,
        zoneSince: t, zoneLastSeen: t, absent: 0, inside: null, entries: [], exits: [], passes: [], lastAction: null,
        history: [], frames: new Set(), known: null, outsideSeenAt: null, gateEnterAt: null, merged: [],
      };
      this.tracks.push(tr);
      out.created.push(tr);
      out.matched.push({ det: d, track: tr, score: null });
    });
    // Observe after assignment so co-occurrence (same frame) is known for every track.
    for (const m of out.matched) this.observe(m.track, m.det, t, frameId, out);
    if (this.stitching && this.frameCount % 3 === 0) this.consolidate(t, out);
    // Absence reasoning for live tracks not seen in this frame.
    for (const tr of live) {
      if (usedT.has(tr.id)) continue;
      if (tr.zone && seen.includes(tr.zone)) {
        tr.absent += 1;
        if (tr.absent === 4) { tr.zoneGoneAt = t; out.events.push({ t, type: 'left_view', trackId: tr.id, zone: tr.zone }); }
      }
      if (tr.state === 'tentative' && t - tr.lastSeen > 110 && !tr.dismissLogged) {
        tr.state = 'dismissed'; tr.dismissLogged = true; out.events.push({ t, type: 'dismissed', trackId: tr.id });
      }
    }
    this.events.push(...out.events);
    return out;
  }

  observe(tr, d, t, frameId, out) {
    const w = d.conf;
    const gap = t - tr.lastSeen;
    tr.sightings += 1;
    tr.confSum += w;
    vote(tr.votes.subtype, d.subtype && d.subtype !== 'vehicle' ? d.subtype : null, w);
    vote(tr.votes.color, d.color, d.color === 'dark' || d.color === 'light' ? w * 0.3 : w);
    vote(tr.votes.make, d.make, w);
    vote(tr.votes.attire, d.attire, w);
    if (d.plate) {
      vote(tr.plateVotes, d.plate, d.plate.includes('?') ? w * 0.3 : w);
      tr.plate = top(tr.plateVotes);
    }
    if (d.role) tr.role = d.role;
    if (d.level && LEVELS.indexOf(d.level) > LEVELS.indexOf(tr.level)) tr.level = d.level;
    const zone = d.zone || (d.zoneCandidates?.includes(tr.zone) ? tr.zone : null) || tr.zone;
    if (zone !== tr.zone || tr.absent >= 4) { tr.zone = zone; tr.zoneSince = t; }
    // Without a landmark, the entity can only be where it could physically be by now: its last zone or an
    // adjacent one, within the camera's view. (Widening to the whole view let tracks "teleport".)
    if (d.zone) tr.zoneCands = [d.zone];
    else {
      const reach = tr.zone ? [tr.zone, ...(ADJACENT[tr.zone] || [])] : [];
      const both = (d.zoneCandidates || []).filter((z) => reach.includes(z));
      tr.zoneCands = both.length ? both : reach.length ? [tr.zone] : (d.zoneCandidates || []);
    }
    tr.zoneLastSeen = t;
    tr.absent = 0;
    tr.lastSeen = t;
    tr.lastAction = d.action;
    tr.frames.add(frameId);
    const h = { t, frameId, idx: d.idx, zone, action: d.action, conf: d.conf, text: d.text, hedged: d.hedged, gap };
    tr.history.push(h);
    if (tr.history.length > 400) tr.history.shift();

    // Re-acquisition hysteresis: a confirmed track seen again after more than 60 s needs a second sighting
    // within 60 s before it counts as present again (one invented detection must not revive it).
    if (tr.state === 'active') {
      if (gap > 60) tr.reacq = { t, n: 1 };
      else if (tr.reacq) { tr.reacq.n += 1; if (tr.reacq.n >= 2) tr.reacq = null; }
      if (tr.reacq && t - tr.reacq.t > 60) tr.reacq = null;
    }
    if (tr.state === 'tentative') {
      // Smoke must persist: three sightings within 60 s, unless one clear sighting of thick smoke or flames.
      const strongSingle = tr.cls === 'hazard' && !d.hedged && d.level !== 'thin';
      const enough = tr.cls === 'hazard' ? tr.sightings >= 3 && t - tr.firstSeen <= 60 : tr.sightings >= 2 && t - tr.firstSeen <= 90;
      if (!this.hysteresis || enough || strongSingle) {
        tr.state = 'active';
        tr.confirmedAt = t;
        let target = tr;
        if (tr.cls === 'vehicle' && this.stitching) target = this.stitch(tr, t) || tr;
        out.events.push({ t, type: target === tr ? 'confirmed' : 'stitched', trackId: target.id, from: tr.id, zone });
        // Replay the confirmed sightings through the vehicle state machine of the surviving track.
        if (tr.cls === 'vehicle') for (const x of tr.history) this.vehicleState(target, x, out);
      } else if (t - tr.firstSeen > (tr.cls === 'hazard' ? 60 : 90)) {
        tr.firstSeen = t; tr.sightings = 1;
      }
    } else if (tr.cls === 'vehicle') this.vehicleState(tr, h, out);
  }

  // Merge a newly confirmed vehicle track into an older one when nothing contradicts it.
  stitch(nw, t) {
    const a = this.attrs(nw);
    let best = null;
    for (const old of this.tracks) {
      if (old === nw || old.cls !== 'vehicle' || old.state !== 'active' || old.lastSeen >= nw.firstSeen) continue;
      if (old.origin) continue; // a track whose arrival is unexplained must not absorb others
      if (t - old.lastSeen > 1800) continue;
      let together = false;
      for (const f of nw.frames) if (old.frames.has(f)) { together = true; break; }
      if (together) continue;
      const o = this.attrs(old);
      const ss = subtypeSim(a.subtype, o.subtype);
      const cs = colorSim(a.color, o.color);
      const ps = plateSim(a.plate, o.plate);
      // Parking memory: the old vehicle was last seen parked in this very spot and never left, and the new one
      // is parked there too. Then it is almost certainly the same vehicle, so a little colour or type drift is
      // tolerated (they were never seen together, which rules out two vehicles side by side).
      const samSpot = old.inside && ['parked', 'stopped'].includes(old.lastAction) && this.stableZone(old) === nw.zone
        && nw.history.every((h) => ['parked', 'stopped'].includes(h.action));
      const [minS, minC] = samSpot ? [0.3, 0.4] : [0.6, 0.6];
      if (ss < minS || cs < minC || (ps !== null && ps < 0.75) || (a.make && o.make && a.make !== o.make)) continue;
      const s = ss + cs + (ps !== null ? 2 : 0) + (a.make && a.make === o.make ? 1 : 0) + (samSpot ? 1 : 0) - (t - old.lastSeen) / 1800;
      if (!best || s > best.s) best = { s, old };
    }
    if (!best) return null;
    this.absorb(best.old, nw);
    return best.old;
  }

  // Seconds the gate was out of view between t0 and t1 (from the view log).
  gateUnwatched(t0, t1) {
    let unwatched = 0; let prev = null;
    for (const [tt, z] of this.viewLog) {
      if (tt <= t0 || tt > t1) { prev = tt; continue; }
      if (!z.includes('main_gate')) unwatched += prev !== null ? tt - prev : 0;
      prev = tt;
    }
    return unwatched;
  }

  // Could a vehicle first seen in `zone` at time t have arrived without being seen?
  // It must have come through the gate after the last time `zone` was in view (when it was not there),
  // so the gate must have been out of view for at least 10 s inside that window.
  couldArriveUnseen(zone, t) {
    let since = null;
    for (let i = this.viewLog.length - 1; i >= 0; i--) {
      const [tt, z] = this.viewLog[i];
      if (tt < t && z.includes(zone)) { since = tt; break; }
    }
    if (since === null) since = t - 900;
    let unwatched = 0; let prev = null;
    for (const [tt, z] of this.viewLog) {
      if (tt <= since || tt > t) { prev = tt; continue; }
      if (!z.includes('main_gate')) unwatched += prev !== null ? tt - prev : 0;
      prev = tt;
    }
    return unwatched >= 20; // a vehicle needs about 20 s to pass through the gate area
  }

  // Most frequent zone over recent sightings: where a parked vehicle actually is, despite noisy labels.
  stableZone(tr) {
    const c = {};
    // For a vehicle on site, only zones inside count: where it was before it came in is not where it is now.
    const ok = (z) => z && (!(tr.cls === 'vehicle' && tr.inside) || INSIDE_ZONES.has(z));
    for (const h of tr.history.slice(-10)) if (ok(h.zone) && tr.lastSeen - h.t <= 120) c[h.zone] = (c[h.zone] || 0) + 1;
    return top(c) || tr.zone;
  }

  // Merge vehicle tracks that are really one vehicle: their sightings interleave in time, they never
  // appear in the same frame, their attributes agree, and nearby-in-time sightings are in the same or an
  // adjacent zone. This repairs the split that greedy matching creates once two similar tracks exist.
  consolidate(t, out) {
    const vs = this.tracks.filter((tr) => tr.cls === 'vehicle' && tr.state === 'active' && t - tr.lastSeen < 600);
    for (let i = 0; i < vs.length; i++) {
      for (let j = i + 1; j < vs.length; j++) {
        const [a, b] = vs[i].firstSeen <= vs[j].firstSeen ? [vs[i], vs[j]] : [vs[j], vs[i]];
        if (a.state !== 'active' || b.state !== 'active') continue;
        if (b.firstSeen > a.lastSeen) continue; // sequential, handled by stitching at confirmation
        let together = false;
        for (const f of b.frames) if (a.frames.has(f)) { together = true; break; }
        if (together) continue;
        const A = this.attrs(a); const B = this.attrs(b);
        // Parking memory applies here too: two parked tracks in the same spot that never share a frame.
        const parkedHere = (tr) => tr.history.slice(-20).filter((h) => ['parked', 'stopped'].includes(h.action)).length >= 0.8 * Math.min(20, tr.history.length);
        const samSpot = a.inside && parkedHere(a) && parkedHere(b) && this.stableZone(a) === this.stableZone(b);
        const [minS, minC] = samSpot ? [0.3, 0.4] : [0.6, 0.6];
        if (a.origin || subtypeSim(A.subtype, B.subtype) < minS || colorSim(A.color, B.color) < minC) continue;
        const ps = plateSim(A.plate, B.plate);
        if ((ps !== null && ps < 0.75) || (A.make && B.make && A.make !== B.make)) continue;
        if (a.known && b.known && a.known.id !== b.known.id) continue;
        // Nearby-in-time sightings must be in the same or an adjacent zone; up to 20% may disagree,
        // because the vision model sometimes names the wrong landmark.
        let bad = 0; let checks = 0;
        for (const hb of b.history) {
          let near = null;
          for (const ha of a.history) if (Math.abs(ha.t - hb.t) <= 30 && (!near || Math.abs(ha.t - hb.t) < Math.abs(near.t - hb.t))) near = ha;
          if (!near) continue;
          checks += 1;
          if (hop(near.zone, hb.zone) > 1) bad += 1;
        }
        if (checks < 2 || bad > 0.2 * checks) continue;
        this.absorb(a, b);
        out.events.push({ t, type: 'stitched', trackId: a.id, from: b.id, zone: a.zone, how: 'interleaved' });
      }
    }
  }

  absorb(old, nw) {
    for (const k of Object.keys(nw.votes)) for (const [v, w] of Object.entries(nw.votes[k])) vote(old.votes[k], v, w);
    for (const [v, w] of Object.entries(nw.plateVotes)) vote(old.plateVotes, v, w);
    old.plate = top(old.plateVotes) || old.plate;
    old.sightings += nw.sightings;
    old.confSum += nw.confSum;
    old.history = [...old.history, ...nw.history].sort((x, y) => x.t - y.t).slice(-400);
    for (const f of nw.frames) old.frames.add(f);
    // Entries: if the older track was inside and never left, the fragment's "entries" are spurious.
    // Otherwise keep one per arrival (two entries less than 5 minutes apart are the same arrival).
    const keepNew = old.inside === true && !old.exits.some((e) => e.t > old.lastSeen - 1) ? [] : nw.entries;
    const all = [...old.entries, ...keepNew].sort((x, y) => x.t - y.t);
    old.entries = all.filter((e, i) => i === 0 || e.t - all[i - 1].t > 300);
    old.exits = [...old.exits, ...nw.exits].sort((x, y) => x.t - y.t);
    old.passes = [...old.passes, ...nw.passes].sort((x, y) => x.t - y.t);
    // Keep the older track's inside/outside state unless the fragment actually established one.
    // (The first version copied an unset state, so the next sighting counted as a fresh entry.)
    if (nw.lastSeen > old.lastSeen) { old.lastSeen = nw.lastSeen; old.zone = nw.zone; old.lastAction = nw.lastAction; old.inside = nw.inside ?? old.inside; old.zoneSince = Math.min(old.zoneSince, nw.zoneSince); }
    old.pending = null;
    old.absent = 0;
    old.merged.push(nw.id, ...nw.merged);
    nw.state = 'merged';
    nw.mergedInto = old.id;
  }

  vehicleState(tr, h, out) {
    const { t, zone, action } = h;
    const ref = { frameId: h.frameId, idx: h.idx };
    const isInside = INSIDE_ZONES.has(zone);
    // A pass is time spent outside along the road or stopped at the gate, not leaving after a visit.
    if ((zone === 'perimeter_road' || (zone === 'main_gate' && action !== 'entering' && action !== 'exiting')) && tr.inside !== true && !tr.exits.some((e) => t - e.t < 120)) {
      const lastPass = tr.passes[tr.passes.length - 1];
      if (!lastPass || t - lastPass.lastT > 180) tr.passes.push({ t, lastT: t, stopped: action === 'stopped', ...ref });
      else { lastPass.lastT = t; if (action === 'stopped' || action === 'parked') lastPass.stopped = true; }
    }
    if (zone === 'main_gate' && action === 'entering') tr.gateEnterAt = { t, ...ref };

    // Entries need two sightings inside within two minutes, so one invented "car at the garage" cannot
    // create an arrival. A sighting outside before confirmation cancels the pending entry.
    if (tr.pending) {
      if (isInside && t - tr.pending.t <= 120 && h.frameId !== tr.pending.frameId) {
        const p = tr.pending; tr.pending = null; tr.inside = true;
        if (p.kind === 'entry') this.addEntry(tr, p.t, p.zone, p, out, p.gate);
        else if (p.kind === 'inferred') this.addEntry(tr, p.t, p.zone, p, out, null);
        return;
      }
      if (!isInside || t - tr.pending.t > 120) tr.pending = null;
    }
    if (tr.inside === null) {
      if (isInside) {
        if (tr.gateEnterAt) tr.pending = { kind: 'entry', t, zone, ...ref, gate: tr.gateEnterAt };
        else if (t - this.startT <= 60) { tr.inside = true; tr.preexisting = true; }
        else if (this.couldArriveUnseen(zone, t)) tr.pending = { kind: 'inferred', t, zone, ...ref };
        else { tr.inside = true; tr.origin = 'unexplained: that zone was in view and the gate was watched, so this is not a new arrival'; }
      } else if (zone === 'perimeter_road' || zone === 'main_gate') tr.inside = false;
      return;
    }
    if (!tr.inside && isInside) {
      tr.pending = { kind: 'entry', t, zone, ...ref, gate: tr.gateEnterAt && t - tr.gateEnterAt.t <= 180 ? tr.gateEnterAt : null };
    } else if (tr.inside && (zone === 'perimeter_road' || (zone === 'main_gate' && action === 'exiting'))) {
      // Exits need two outside sightings within two minutes too; one noisy "on the road" is not a departure.
      if (tr.pendingExit && t - tr.pendingExit.t <= 120 && h.frameId !== tr.pendingExit.frameId) {
        tr.inside = false;
        tr.exits.push({ t: tr.pendingExit.t, frameId: tr.pendingExit.frameId, idx: tr.pendingExit.idx });
        out.events.push({ t: tr.pendingExit.t, type: 'exit', trackId: tr.id, zone });
        tr.pendingExit = null;
      } else if (!tr.pendingExit || t - tr.pendingExit.t > 120) tr.pendingExit = { t, ...ref };
    } else if (tr.inside && isInside && tr.pendingExit) {
      tr.pendingExit = null;
    } else if (tr.inside && zone === 'main_gate' && action === 'entering' && h.gap > 300 && this.gateUnwatched(t - h.gap, t) >= 10) {
      tr.exits.push({ t: t - 1, inferred: true, ...ref });
      tr.inside = false;
      tr.gateEnterAt = { t, ...ref };
    }
  }

  addEntry(tr, t, zone, ref, out, gate) {
    const g = gate !== undefined ? gate : (tr.gateEnterAt && t - tr.gateEnterAt.t <= 180 ? tr.gateEnterAt : null);
    const e = { t: g ? g.t : t, inferred: !g, frameId: g ? g.frameId : ref.frameId, idx: g ? g.idx : ref.idx };
    tr.entries.push(e);
    tr.gateEnterAt = null;
    out.events.push({ t: e.t, type: 'entry', trackId: tr.id, inferred: e.inferred, zone });
  }

  // Withdraw sightings that came from frames later found to be bad (for example a frozen feed).
  // A confirmed track left with fewer than two sightings goes back to tentative.
  retract(frameIds) {
    const bad = new Set(frameIds);
    const changed = [];
    for (const tr of this.tracks) {
      const before = tr.history.length;
      const keep = tr.history.filter((h) => !bad.has(h.frameId));
      if (keep.length === before) continue;
      const removed = tr.history.filter((h) => bad.has(h.frameId));
      tr.history = keep;
      tr.sightings = Math.max(0, tr.sightings - removed.length);
      tr.confSum = Math.max(0, tr.confSum - removed.reduce((a, h) => a + h.conf, 0));
      for (const f of bad) tr.frames.delete(f);
      if (keep.length) { const l = keep[keep.length - 1]; tr.lastSeen = l.t; tr.zone = l.zone || tr.zone; tr.zoneLastSeen = l.t; if (tr.zoneSince > l.t) tr.zoneSince = l.t; }
      if (tr.state === 'active' && tr.sightings < 2) tr.state = keep.length ? 'tentative' : 'dismissed';
      changed.push({ id: tr.id, removed: removed.length, state: tr.state });
    }
    return changed;
  }

  // Match tracks to the owner's register. A known ID can belong to only one track at a time; a second
  // track that fits the description becomes a "look-alike" when the real one is accounted for.
  resolveKnown() {
    const vehicles = this.tracks.filter((tr) => tr.cls === 'vehicle' && tr.state === 'active');
    for (const k of KNOWN_VEHICLES) {
      const cands = [];
      for (const tr of vehicles) {
        const a = this.attrs(tr);
        const ps = plateSim(a.plate, k.plate);
        let s = 0;
        const basis = [];
        if (ps !== null) { if (ps >= 0.75) { s += 3; basis.push('plate'); } else if (ps < 0.5) s -= 5; }
        if (a.make) { if (a.make === k.make) { s += 1.2; basis.push('make'); } else s -= 2; }
        const ss = subtypeSim(a.subtype, k.subtype);
        const cs = colorSim(a.color, k.color);
        s += (ss <= 0.1 ? -2.5 : (ss - 0.5) * 2) + (cs - 0.5) * 2;
        const strength = basis.includes('plate') ? 'plate' : basis.includes('make') ? 'make' : 'description';
        // A track whose arrival cannot be explained gets no identity from its description alone.
        if (s >= 1 && !(strength === 'description' && tr.origin)) cands.push({ tr, s, strength });
      }
      cands.sort((x, y) => y.s - x.s || x.tr.firstSeen - y.tr.firstSeen);
      const holder = vehicles.find((tr) => tr.known?.id === k.id);
      let winner = cands[0];
      if (holder) {
        const hc = cands.find((c) => c.tr === holder);
        if (hc && !(winner.strength === 'plate' && hc.strength !== 'plate')) winner = hc;
      }
      for (const c of cands) {
        if (winner && c.tr === winner.tr) {
          c.tr.known = { id: k.id, label: k.label, strength: c.strength, score: Math.round(c.s * 10) / 10 };
          c.tr.lookalikeOf = null;
        } else if (!c.tr.known || c.tr.known.id === k.id) {
          c.tr.known = null;
          // Claim a look-alike only with evidence of two real vehicles: seen in the same frame, or the holder
          // seen within 30 s in a zone the newcomer could not have come from. Otherwise it may be a duplicate.
          const w = winner?.tr;
          let two = false;
          if (w) {
            for (const f of c.tr.frames) if (w.frames.has(f)) { two = true; break; }
            if (!two && Math.abs(w.lastSeen - c.tr.lastSeen) <= 30 && hop(w.zone, c.tr.zone) >= 2) two = true;
          }
          c.tr.lookalikeOf = two ? { id: k.id, label: k.label, holder: w.id, holderZone: w.zone, holderSeen: w.lastSeen, holderInside: w.inside } : null;
        }
      }
    }
  }

  label(tr) {
    if (tr.known) return tr.known.label;
    const a = this.attrs(tr);
    if (tr.cls === 'vehicle') {
      const c = a.color && a.color !== 'light' ? a.color : '';
      const sub = { pickup: 'pickup', sedan: 'sedan', suv: 'SUV', van: 'van', hatchback: 'hatchback' }[a.subtype] || 'vehicle';
      const mk = a.make ? a.make.replace(/\b\w/g, (m) => m.toUpperCase()) + ' ' : '';
      const s = `${c ? c + ' ' : ''}${mk}${sub}`;
      return s[0].toUpperCase() + s.slice(1);
    }
    if (tr.cls === 'person') return a.role === 'staff' ? `Staff member${a.attire ? ` in ${a.attire}` : ''}` : `Person${a.attire ? ` in ${a.attire}` : ''}`;
    if (tr.cls === 'animal') return (a.subtype && a.subtype !== 'animal' ? a.subtype[0].toUpperCase() + a.subtype.slice(1) : 'Animal');
    if (tr.cls === 'hazard') return tr.level === 'flames' ? 'Fire' : 'Smoke';
    return 'Object';
  }

  dwell(tr) { return tr.zoneLastSeen - tr.zoneSince; }
  confidence(tr) { return tr.sightings ? Math.min(1, (tr.confSum / tr.sightings) * Math.min(1, 0.6 + tr.sightings * 0.1)) : 0; }
}
