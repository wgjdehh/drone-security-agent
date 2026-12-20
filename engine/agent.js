// The two agents compared in every experiment. Both read the same captions through the same parser.
//
// BaselineAgent: what a careful literal reading of the brief produces. Stateless per-frame rules with
//   one frame of look-back, a 60 s duplicate filter, an exact-plate whitelist, and fixed priorities.
//
// ImprovedAgent: entity memory (tracker), drone-aware cross-checks, the explainable risk engine,
//   incident grouping with escalation, recommendations, and active verification (it re-tasks the drone
//   to look again when unsure). Every capability can be switched off for ablation experiments.

import { parseCaption } from './parser.js';
import { Tracker } from './tracker.js';
import { CrossChecker } from './crosscheck.js';
import { scoreSignal, PRANK, TYPE_NAME } from './risk.js';
import { recommend } from './recommend.js';
import { ZONES, ADJACENT, INSIDE_ZONES, KNOWN_VEHICLES, WAYPOINTS, PATROL_ROUTE, cameraZones, isAuthorised, timeBand, isNight } from './site.js';
import { fmtHM, fmtTime } from './util.js';

export const DEFAULT_FEATURES = { hysteresis: true, stitching: true, crossChecks: true, familiarity: true, verification: true, costAware: true, context: true };
export const DEFAULT_THRESHOLDS = { loiterNight: 90, loiterOffHours: 180, loiterDay: 600, circlingPasses: 3, tailgateGap: 20, quiet: 180 };

const CC_TITLE = {
  gps_jump: () => 'GPS position jump', frozen_feed: () => 'Video feed frozen', zone_mismatch: () => 'Captions name places the camera cannot see',
  battery_critical: (s, tel) => `Drone battery critical (${tel.battery}%)`, battery_low: (s, tel) => `Drone battery low (${tel.battery}%)`,
  high_wind: (s, tel) => `High wind (${tel.wind} m/s)`, weak_link: (s, tel) => `Weak radio link (${tel.link}%)`,
};
const zn = (z) => (z && ZONES[z] ? ZONES[z].name.toLowerCase() : 'unknown zone');

class IncidentManager {
  constructor(quiet) { this.quiet = quiet; this.list = []; this.alerts = []; this.n = 0; this.a = 0; }
  open(t) { return this.list.filter((i) => i.status === 'open'); }
  ingest(sig, scored, t, frameId, meta) {
    // One incident per subject: the same person or vehicle escalates one incident instead of opening a
    // second one under a different alert type.
    const key = sig.trackId ? `subject:${sig.trackId}` : `${sig.type}:${sig.key}`;
    let inc = this.list.find((i) => i.key === key && i.status === 'open');
    const emit = (escalation, from) => {
      this.a += 1;
      const alert = {
        alertId: `AL-${String(this.a).padStart(3, '0')}`, incidentId: inc.id, t, frameId, type: sig.type, sub: sig.sub,
        priority: scored.priority, score: scored.score, zone: sig.zone, trackId: sig.trackId || null, label: meta.label,
        title: meta.title, message: `${meta.title}${sig.zone ? ` at ${zn(sig.zone)}` : ''}, ${fmtHM(t)}.`,
        escalation, escalatedFrom: from || null, factors: scored.factors, counterfactual: scored.counterfactual,
        recommendation: meta.recommendation, evidence: inc.evidence.slice(-6), detail: sig.detail || null,
      };
      this.alerts.push(alert);
      inc.alerts.push(alert.alertId);
      return alert;
    };
    if (!inc) {
      this.n += 1;
      inc = {
        id: `INC-${String(this.n).padStart(3, '0')}`, key, type: sig.type, sub: sig.sub, zone: sig.zone, trackId: sig.trackId || null,
        label: meta.label, title: meta.title, opened: t, last: t, status: 'open', priority: scored.priority, peak: scored.priority,
        score: scored.score, factors: scored.factors, counterfactual: scored.counterfactual, evidence: [frameId], alerts: [],
        recommendation: meta.recommendation, detail: sig.detail || null, notes: [],
      };
      this.list.push(inc);
      return PRANK[scored.priority] <= 3 ? emit(false) : null;
    }
    inc.last = t;
    // Closure is judged where the subject is now (lastZone), not where it was first seen. (The first version
    // kept the first, noisy zone: a fire first labelled at the parking lot was closed when the parking lot was
    // seen empty, and re-opened as a second fire.) The incident's own zone stays where its title happened
    // ("trying doors at the office entrance"), except for a fire: fires do not move, so a new zone is a
    // correction, which is noted for the operator, and the recommendation moves with it.
    if (sig.zone) {
      if (sig.type === 'fire' && inc.type === 'fire' && inc.zone && sig.zone !== inc.zone) {
        inc.notes.push(`${fmtHM(t)}: location corrected from ${zn(inc.zone)} to ${zn(sig.zone)}`);
        inc.zone = sig.zone;
        inc.recommendation = meta.recommendation;
      }
      inc.lastZone = sig.zone;
    }
    // Evidence is only frames in which the subject was actually seen (or the check actually fired).
    if (meta.observed !== false && inc.evidence[inc.evidence.length - 1] !== frameId) inc.evidence.push(frameId);
    if (inc.evidence.length > 60) inc.evidence.splice(1, 1);
    inc.title = meta.title;
    inc.detail = sig.detail || inc.detail;
    if (PRANK[scored.priority] < PRANK[inc.priority]) {
      const from = inc.priority;
      if (sig.type !== inc.type) inc.notes.push(`${fmtHM(t)}: reclassified from ${TYPE_NAME[inc.type]} to ${TYPE_NAME[sig.type]}`);
      Object.assign(inc, { type: sig.type, sub: sig.sub, zone: sig.zone, priority: scored.priority, peak: scored.priority, score: scored.score, factors: scored.factors, counterfactual: scored.counterfactual, recommendation: meta.recommendation });
      return emit(PRANK[from] <= 3, from);
    }
    if (scored.score > inc.score) Object.assign(inc, { score: scored.score, factors: scored.factors, counterfactual: scored.counterfactual });
    return null;
  }
  // Close an incident only on evidence of absence: its zone has been in view, without the subject, for
  // 60 s since the last sighting. Not seeing a zone at all is not evidence that the problem has gone.
  // (The first version closed on silence alone, so a fire re-alerted at every patrol.)
  // A vehicle that entered and has not been seen leaving is still on site, wherever it went out of view: its
  // incident stays open (up to 3 h) instead of closing because the driveway is empty. (Found on the 24-hour demo:
  // the look-alike pickup parked out of view, its incident closed, and its drive out re-alerted as a new entry.)
  tick(t, seen, onSite = () => false) {
    for (const i of this.list) {
      if (i.status !== 'open') continue;
      if (i.trackId && onSite(i.trackId) && t - i.last <= 3 * 3600) { i.lastTick = t; continue; }
      const z = i.lastZone || i.zone;
      if (z && seen.includes(z) && t > i.last) { i.emptySeen = (i.emptySeen || 0) + (t - (i.lastTick || t)); } else if (z && !seen.includes(z)) i.emptySeen = i.emptySeen || 0;
      i.lastTick = t;
      if (t - i.last <= this.quiet) { if (t === i.last) i.emptySeen = 0; continue; }
      const zoneless = !i.zone || i.type === 'drone_safety' || i.type === 'sensor_integrity';
      if (zoneless || (i.emptySeen || 0) >= 60 || t - i.last > 3 * 3600) { i.status = 'resolved'; i.resolved = t; }
    }
  }
}

export class ImprovedAgent {
  constructor({ startT = 0, features = {}, thresholds = {} } = {}) {
    this.name = 'improved';
    this.features = { ...DEFAULT_FEATURES, ...features };
    this.th = { ...DEFAULT_THRESHOLDS, ...thresholds };
    this.tracker = new Tracker({ hysteresis: this.features.hysteresis, stitching: this.features.stitching, startT });
    this.cc = new CrossChecker();
    this.im = new IncidentManager(this.th.quiet);
    this.frames = []; this.detections = []; this.logs = []; this.telemetry = []; this.commands = []; this.decisions = [];
    this.entries = [];
    this.verifyCooldown = {};
    this.searched = new Set();
    this.rtlSent = false;
    this.lastTel = null;
  }

  get alerts() { return this.im.alerts; }
  get incidents() { return this.im.list; }

  log(t, frameId, trackId, kind, text) { this.logs.push({ t, frameId, trackId, kind, text }); }
  decide(t, frameId, text, command) { this.decisions.push({ t, frameId, text, command: command || null }); }

  process(frame, tel) {
    const t = frame.t;
    this.lastTel = tel;
    this.telemetry.push(tel);
    const parsed = parseCaption(frame.caption, tel);
    const cc = this.features.crossChecks ? this.cc.check(frame, tel, parsed) : { flags: [], signals: [], footprint: cameraZones(tel), tel, stale: false };
    if (cc.retract?.length) {
      // The feed was already frozen on earlier frames: take back what memory learned from them.
      const changed = this.tracker.retract(cc.retract);
      for (const d of this.detections) if (cc.retract.includes(d.frameId)) d.stale = true;
      for (const f of this.frames) if (cc.retract.includes(f.frameId)) f.stale = true;
      if (changed.length) this.decide(t, frame.frameId, `Feed found frozen since frame ${cc.retract[0]}: withdrew ${changed.reduce((a, c) => a + c.removed, 0)} sighting(s) from ${changed.map((c) => c.id).join(', ')}.`);
      for (const inc of this.im.open(t)) {
        const tr = inc.trackId && this.tracker.get(inc.trackId);
        if (tr && tr.state !== 'active') { inc.status = 'retracted'; inc.resolved = t; inc.notes.push(`${fmtHM(t)}: retracted, evidence came from frozen frames`); this.decide(t, frame.frameId, `Retracted ${inc.id}: its evidence came from frozen frames.`); }
      }
    }
    const up = this.tracker.update(parsed.detections, t, frame.frameId, cc.footprint, cc.stale);
    if (this.features.familiarity) this.tracker.resolveKnown();
    for (const ev of up.events) {
      if (ev.type !== 'stitched') continue;
      for (const d of this.detections) if (d.trackId === ev.from) d.trackId = ev.trackId;
      for (const l of this.logs) if (l.trackId === ev.from) l.trackId = ev.trackId;
      this.decide(t, frame.frameId, `Merged ${ev.from} into ${ev.trackId}: never seen in the same frame, attributes agree (same vehicle seen before and after a gap).`);
    }

    const trackOf = new Map(up.matched.map((m) => [m.det, this.tracker.get(m.track.id)?.id || m.track.id]));
    parsed.detections.forEach((d) => this.detections.push({
      frameId: frame.frameId, t, idx: d.idx, cls: d.cls, subtype: d.subtype, color: d.color, make: d.make, plate: d.plate,
      action: d.action, zone: d.zone, conf: d.conf, hedged: d.hedged, trackId: trackOf.get(d) || null, stale: cc.stale, text: d.text,
    }));
    this.frames.push({ frameId: frame.frameId, t, caption: frame.caption, stale: cc.stale, flags: cc.flags, view: cc.footprint,
      x: tel.x, y: tel.y, alt: tel.alt, battery: tel.battery, mode: tel.mode, nDet: parsed.detections.length });

    // Observation logs from tracker events.
    for (const ev of up.events) {
      const tr = this.tracker.get(ev.trackId);
      if (!tr) continue;
      const label = this.tracker.label(tr);
      if ((ev.type === 'confirmed' || ev.type === 'stitched') && tr.origin && tr.cls === 'vehicle') this.decide(t, frame.frameId, `${tr.id} first seen inside without an observed or possible unseen entry (${tr.origin}).`);
      if (ev.type === 'confirmed' && tr.cls !== 'animal') this.log(t, frame.frameId, tr.id, 'sighting', `${label} spotted at ${zn(ev.zone)}, ${fmtHM(t)}.`);
      if (ev.type === 'confirmed' && tr.cls === 'animal') this.log(t, frame.frameId, tr.id, 'sighting', `${label} seen at ${zn(ev.zone)}, ${fmtHM(t)} (no action needed).`);
      if (ev.type === 'entry') {
        // The entry may have been withdrawn by a merge in the same frame; record only entries that survive.
        const e = tr.entries.find((x) => x.t === ev.t);
        if (!e) continue;
        this.entries.push({ t: e.t, trackId: tr.id, frameId: e.frameId, idx: e.idx, inferred: e.inferred });
        this.log(e.t, frame.frameId, tr.id, 'entry', `${label} entered${e.inferred ? ' (entry not seen directly: first seen inside)' : ' via main gate'}, ${fmtHM(e.t)}.`);
      }
      if (ev.type === 'exit') this.log(t, frame.frameId, tr.id, 'exit', `${label} left via main gate, ${fmtHM(t)}.`);
      if (ev.type === 'dismissed') {
        const h = tr.history[0];
        this.log(t, frame.frameId, tr.id, 'dismissed', `Unconfirmed ${tr.cls} at ${zn(tr.zone)} (${fmtHM(tr.firstSeen)}) not seen again; treated as a likely false detection.`);
        if (h) this.decide(t, frame.frameId, `Dismissed ${tr.id}: one sighting ("${h.text}"), never confirmed.`);
      }
    }

    // Build signals from memory and cross-checks, score them, and feed the incident manager.
    const band = timeBand(t);
    const integrityIssue = cc.flags.length > 0;
    const openSec = this.im.open(t).filter((i) => !['drone_safety', 'sensor_integrity', 'fire'].includes(i.type) && t - i.opened <= 600);
    const signals = [...cc.signals.map((s) => ({ ...s, key: s.sub, title: CC_TITLE[s.sub](s, tel) }))];
    if (!cc.stale) signals.push(...this.securitySignals(t, band));
    for (const sig of signals) {
      const others = openSec.filter((i) => i.key !== (sig.trackId ? `subject:${sig.trackId}` : `${sig.type}:${sig.key}`)).length;
      if (sig.type === 'drone_safety' && sig.sub === 'battery_low') sig.cooccur = others;
      else if (!['drone_safety', 'sensor_integrity'].includes(sig.type)) sig.cooccur = others;
      sig.integrityIssue = integrityIssue;
      const scored = scoreSignal(sig, { context: this.features.context });
      const inc0 = { type: sig.type, sub: sig.sub, zone: sig.zone };
      const subj = sig.trackId ? this.tracker.get(sig.trackId) : null;
      const meta = { label: sig.label || TYPE_NAME[sig.type], title: sig.title, recommendation: recommend(inc0, tel), observed: !subj || subj.lastSeen === t };
      const alert = this.im.ingest(sig, scored, t, frame.frameId, meta);
      if (alert) this.decide(t, frame.frameId, `${alert.escalation ? 'Escalated' : 'Raised'} ${alert.priority} ${alert.alertId}: ${alert.message} Score ${alert.score} from ${alert.factors.length} factors.`);
    }
    this.im.tick(t, cc.stale ? [] : cc.footprint, (id) => { const tr = this.tracker.get(id); return !!tr && tr.cls === 'vehicle' && tr.inside === true; });
    return this.policy(t, frame.frameId, tel, up);
  }

  securitySignals(t, band) {
    const out = [];
    const tk = this.tracker;
    const th = this.th;
    const fam = this.features.familiarity;
    for (const tr of tk.tracks) {
      if (tr.state !== 'active' || t - tr.lastSeen > 30 || (tr.reacq && this.features.hysteresis)) continue;
      const label = tk.label(tr);
      const conf = Math.round(tk.confidence(tr) * 100) / 100;
      // Vehicles and fires stay put, so their zone is the most frequent one over recent sightings, not the last
      // (possibly wrong) landmark. People move, so theirs is the latest.
      const z = tr.cls === 'vehicle' || tr.cls === 'hazard' ? tk.stableZone(tr) : tr.zone;
      const base = { trackId: tr.id, key: tr.id, zone: z, band, conf, label };
      if (tr.cls === 'person') {
        if (!z || z === 'perimeter_road') continue;
        const recent = tr.history.slice(-8).map((h) => h.action);
        const climbing = recent.includes('climbing');
        const tamper = recent.find((a) => a === 'trying_door' || a === 'trying_gate');
        const staff = fam && tr.role === 'staff';
        const dwell = tk.dwell(tr, t);
        const thr = band === 'night' ? th.loiterNight : band === 'business' ? th.loiterDay : th.loiterOffHours;
        const tampering = climbing ? 'Climbing the fence' : tamper === 'trying_door' ? 'Tried a door' : tamper === 'trying_gate' ? 'Tried the gate handle' : null;
        if ((band !== 'business' && (z === 'north_fence' || z === 'back_yard')) || climbing) {
          out.push({ ...base, type: 'intrusion', sub: 'perimeter', tampering, staff, title: `${label} at the perimeter` });
        } else if (band !== 'business' && tamper && z !== 'main_gate') {
          out.push({ ...base, type: 'intrusion', sub: 'tampering', tampering, staff, title: `${label} trying doors` });
        } else if (dwell >= thr) {
          out.push({ ...base, type: 'loitering', sub: 'dwell', dwell, threshold: thr, tampering, staff, title: `${label.replace(/^Person/, 'Person')} loitering` });
        } else if (band === 'night' && INSIDE_ZONES.has(z) && !staff && tr.sightings >= 3) {
          out.push({ ...base, type: 'intrusion', sub: 'night_presence', staff, title: `${label} on site at night` });
        }
      } else if (tr.cls === 'vehicle') {
        const known = fam ? tr.known : null;
        const kreg = known ? KNOWN_VEHICLES.find((k) => k.id === known.id) : null;
        const authorisedAny = !!(kreg && isAuthorised(kreg, t));
        const authorised = authorisedAny && known.strength !== 'description';
        const lastEntry = tr.entries[tr.entries.length - 1];
        const recentEntry = lastEntry && t - lastEntry.t <= 900;
        const recentPasses = tr.passes.filter((p) => t - p.t <= 3600);
        const passes = recentPasses.length;
        // Casing: three passes in an hour, or (added after run 2) two passes at night with a stop at the gate.
        const casing = passes >= th.circlingPasses || (band === 'night' && passes >= 2 && recentPasses.some((p) => p.stopped));
        const look = fam && tr.lookalikeOf ? `Matches ${tr.lookalikeOf.label} by description, but that vehicle is ${tr.lookalikeOf.holder ? `${tk.get(tr.lookalikeOf.holder)?.inside ? 'parked inside' : 'tracked'} at ${zn(tr.lookalikeOf.holderZone)} (${tr.lookalikeOf.holder}, seen ${fmtTime(tr.lookalikeOf.holderSeen).slice(-8)})` : 'accounted for'}` : null;
        if (!authorised && casing && !tr.entries.length && tr.inside !== true) {
          const stop = recentPasses.some((p) => p.stopped);
          out.push({ ...base, type: 'suspicious_vehicle', sub: 'circling', passes, stoppedAtGate: stop,
            tampering: stop ? 'Stopped at the gate on a later pass' : null,
            title: `${label} circling the property (${passes} passes${stop ? ', stopped at the gate' : ''})` });
        }
        if (recentEntry && tr.inside) {
          // Tailgating: another vehicle entered just before this one.
          // Only claim tailgating when both gate crossings were actually seen.
          const leader = !lastEntry.inferred && tk.tracks.find((o) => o !== tr && o.cls === 'vehicle' && o.state === 'active' && o.entries.some((e) => !e.inferred && lastEntry.t - e.t >= 0 && lastEntry.t - e.t <= th.tailgateGap));
          if (leader && !authorised) out.push({ ...base, type: 'tailgating', sub: 'follow', title: `${label} tailgated ${tk.label(leader)} through the gate` });
          else if (!authorised) {
            const probable = authorisedAny && known.strength === 'description';
            // Verify before alerting: hold a medium-risk "probably the registered vehicle" alert for up to 90 s
            // while the drone reads the plate. P1/P2 alerts are never held.
            if (probable && this.features.verification && t - lastEntry.t < 90 && !tr.plateFailed) continue;
            out.push({ ...base, type: 'suspicious_vehicle', sub: look ? 'lookalike' : probable ? 'unverified_known' : kreg ? 'out_of_window' : 'unknown_entry', lookalike: look,
              authorised: probable, knownStrength: known?.strength, outOfWindow: !!kreg && !authorisedAny, knownLabel: kreg?.label,
              title: look ? `Look-alike of ${tr.lookalikeOf.label} entered` : probable ? `${label} entered (identity not yet confirmed)` : kreg ? `${label} outside its access window` : `Unknown ${tk.attrs(tr).color && label.toLowerCase().startsWith(tk.attrs(tr).color) ? label[0].toLowerCase() + label.slice(1) : label} entered` });
          }
        }
      } else if (tr.cls === 'hazard') {
        out.push({ ...base, key: `fire:${z}`, type: 'fire', sub: tr.level || 'smoke', level: tr.level, title: tr.level === 'flames' ? 'Fire' : 'Smoke' });
      }
    }
    return out;
  }

  // Active perception: decide whether to re-task the drone.
  policy(t, frameId, tel, up) {
    const cmds = [];
    const airborne = tel.mode !== 'DOCKED';
    const busy = ['VERIFY', 'SEARCH', 'RTL'].includes(tel.mode);
    const crit = this.im.open(t).find((i) => i.type === 'drone_safety' && i.sub === 'battery_critical');
    if (crit && airborne && tel.mode !== 'RTL' && !this.rtlSent) {
      this.rtlSent = true;
      cmds.push({ type: 'rtl' });
      this.decide(t, frameId, `Battery ${tel.battery}% while on task: commanding return to dock (automatic safety action).`, 'rtl');
    }
    if (!this.features.verification || busy || cmds.length) return this.record(t, cmds);
    const canTask = tel.battery >= 35 && tel.wind <= 12 && (airborne || tel.battery >= 50);
    if (!canTask) return this.record(t, cmds);
    const band = timeBand(t);
    // Cost-aware: only fly to places the overwatch camera does not already cover. A doubtful sighting in
    // view of overwatch is resolved by simply watching the next frames, at no cost to patrol coverage.
    const covered = new Set(cameraZones(WAYPOINTS.overwatch));
    // 1) Verify an unconfirmed person or smoke in a sensitive zone.
    for (const tr of this.tracker.tracks) {
      if (tr.state !== 'tentative' || t - tr.lastSeen > 10 || !tr.zone) continue;
      const sens = ZONES[tr.zone].sensitivity;
      const wants = (tr.cls === 'hazard') || (tr.cls === 'person' && band !== 'business' && sens >= 0.7 && tr.zone !== 'perimeter_road')
        || (tr.cls === 'vehicle' && band !== 'business' && INSIDE_ZONES.has(tr.zone) && sens >= 0.6);
      if (!wants || (this.verifyCooldown[tr.zone] && t - this.verifyCooldown[tr.zone] < 240)) continue;
      // Never fly to a zone the camera will keep looking at anyway: the drone is holding position (overwatch, or
      // docked with the dock camera) and the zone is in view, so the next frames settle it for free.
      // (Version 1 only checked the overwatch position, so a docked drone was launched to look at the gate its own
      // dock camera was watching. Version 2 skipped any zone in view, including on a patrol leg that was about to
      // fly on, and the fire at the loading dock went unconfirmed.)
      const holding = tel.mode === 'OVERWATCH' || tel.mode === 'DOCKED';
      if (this.features.costAware && holding && (cameraZones(tel).includes(tr.zone) || covered.has(tr.zone))) continue;
      if (this.features.costAware && tel.mode === 'PATROL' && PATROL_ROUTE.includes(tr.zone)) continue; // the patrol will look anyway
      this.verifyCooldown[tr.zone] = t;
      const c = { type: 'verify', zone: tr.zone, alt: 25, dwell: 30, reason: tr.id };
      cmds.push(c);
      this.decide(t, frameId, `Unconfirmed ${tr.cls} ${tr.id} at ${zn(tr.zone)} (1 sighting, conf ${tr.confSum.toFixed(2)}): re-tasking drone to look again at 25 m for 30 s.`, 'verify');
      return this.record(t, cmds);
    }
    // 2) Read the plate of an unknown or look-alike vehicle after hours (spotlight at low altitude).
    for (const tr of this.tracker.tracks) {
      if (tr.cls !== 'vehicle' || tr.state !== 'active' || t - tr.lastSeen > 15 || tr.plateTasked || !tr.inside) continue;
      if (band === 'business' || (tr.plate && !tr.plate.includes('?'))) continue;
      const kreg = tr.known ? KNOWN_VEHICLES.find((k) => k.id === tr.known.id) : null;
      if (kreg && tr.known.strength !== 'description' && isAuthorised(kreg, t)) continue;
      if (kreg && tr.known.strength === 'description' && !tr.lookalikeOf && t - tr.firstSeen < 30) continue;
      tr.plateTasked = true;
      const where = this.tracker.stableZone(tr);
      const c = { type: 'verify', zone: where, alt: 25, dwell: 25, reason: tr.id };
      cmds.push(c);
      this.decide(t, frameId, `${this.tracker.label(tr)} (${tr.id}) identified only by description after hours: re-tasking drone to ${zn(where)} at 25 m with spotlight to read the plate.`, 'verify');
      return this.record(t, cmds);
    }
    // 3) Search for a lost subject of a serious incident.
    for (const inc of this.im.open(t)) {
      if (!['intrusion', 'loitering'].includes(inc.type) || PRANK[inc.priority] > 2 || this.searched.has(inc.id) || !inc.trackId) continue;
      const tr = this.tracker.get(inc.trackId);
      if (!tr || t - tr.lastSeen < 20 || t - tr.lastSeen > 180) continue;
      this.searched.add(inc.id);
      const zones = [tr.zone, ...(ADJACENT[tr.zone] || []).filter((z) => z !== 'perimeter_road')].slice(0, 4);
      cmds.push({ type: 'search', zones, reason: inc.id });
      this.decide(t, frameId, `Lost ${tr.id} (${inc.id}) ${Math.round(t - tr.lastSeen)} s ago at ${zn(tr.zone)}: searching ${zones.map(zn).join(', ')}.`, 'search');
      return this.record(t, cmds);
    }
    return this.record(t, cmds);
  }

  record(t, cmds) { for (const c of cmds) this.commands.push({ t, ...c }); return cmds; }

  summary() {
    return { alerts: this.alerts, incidents: this.incidents, logs: this.logs, entries: this.entries };
  }
}

// ---------------------------------------------------------------------------------------------
export class BaselineAgent {
  constructor({ startT = 0 } = {}) {
    this.name = 'baseline';
    this.alerts = []; this.logs = []; this.entries = []; this.detections = []; this.frames = []; this.telemetry = [];
    this.prev = [];
    this.recentGateEntries = [];
    this.lastAlert = {};
    this.a = 0;
  }
  alert(t, frameId, type, zone, priority, title, ref, key) {
    const k = key || `${type}:${zone}`;
    if (this.lastAlert[k] !== undefined && t - this.lastAlert[k] < 60) return;
    this.lastAlert[k] = t;
    this.a += 1;
    this.alerts.push({ alertId: `B-${String(this.a).padStart(3, '0')}`, t, frameId, type, zone, priority, title,
      message: `${title}${zone ? ` at ${zn(zone)}` : ''}, ${fmtHM(t)}.`, ref });
  }
  process(frame, tel) {
    const t = frame.t;
    this.telemetry.push(tel);
    const parsed = parseCaption(frame.caption, tel);
    const night = isNight(t);
    const afterHours = timeBand(t) !== 'business';
    const whitelist = new Set(KNOWN_VEHICLES.map((k) => k.plate));
    const cur = [];
    for (const d of parsed.detections) {
      const ref = { frameId: frame.frameId, idx: d.idx };
      this.detections.push({ frameId: frame.frameId, t, ...d });
      cur.push(d);
      if (d.cls !== 'unknown') this.logs.push({ t, frameId: frame.frameId, kind: 'sighting', text: `${d.cls[0].toUpperCase() + d.cls.slice(1)} spotted at ${zn(d.zone)}, ${fmtHM(t)}.` });
      if (d.cls === 'hazard') this.alert(t, frame.frameId, 'fire', d.zone, 'P1', 'Smoke or fire detected', ref);
      if (d.cls === 'person' && d.zone !== 'perimeter_road') {
        if (d.action === 'climbing') this.alert(t, frame.frameId, 'intrusion', d.zone, 'P1', 'Person climbing', ref);
        else if (night) this.alert(t, frame.frameId, 'intrusion', d.zone, 'P2', 'Person detected at night', ref);
        if (this.prev.some((p) => p.cls === 'person' && p.zone === d.zone)) this.alert(t, frame.frameId, 'loitering', d.zone, 'P3', 'Person loitering', ref);
      }
      if (d.cls === 'vehicle') {
        const fresh = d.zone === 'main_gate' && d.action === 'entering' && !this.prev.some((p) => p.cls === 'vehicle' && p.zone === 'main_gate');
        if (fresh) {
          this.entries.push({ t, frameId: frame.frameId, idx: d.idx });
          this.logs.push({ t, frameId: frame.frameId, kind: 'entry', text: `Vehicle entered at main gate, ${fmtHM(t)}.` });
          const lead = this.recentGateEntries.find((e) => t - e.t > 0 && t - e.t <= 20 && (e.color !== d.color || e.subtype !== d.subtype));
          if (lead && !(d.plate && whitelist.has(d.plate))) this.alert(t, frame.frameId, 'tailgating', 'main_gate', 'P2', 'Possible tailgating', ref);
          this.recentGateEntries.push({ t, color: d.color, subtype: d.subtype });
        }
        if (afterHours && d.zone !== 'perimeter_road' && !(d.plate && whitelist.has(d.plate)) && (night || d.action === 'entering')) {
          this.alert(t, frame.frameId, 'suspicious_vehicle', d.zone, 'P3', 'Vehicle on site after hours', ref);
        }
      }
    }
    if (tel.mode !== 'DOCKED' && tel.battery < 25) this.alert(t, frame.frameId, 'drone_safety', null, 'P3', `Drone battery low (${tel.battery}%)`);
    if (tel.mode !== 'DOCKED' && tel.wind > 12) this.alert(t, frame.frameId, 'drone_safety', null, 'P3', `High wind ${tel.wind} m/s`, null, 'wind');
    if (tel.mode !== 'DOCKED' && tel.link < 30) this.alert(t, frame.frameId, 'drone_safety', null, 'P3', `Weak radio link ${tel.link}%`, null, 'link');
    this.prev = cur;
    this.frames.push({ frameId: frame.frameId, t, caption: frame.caption });
    return [];
  }
}
