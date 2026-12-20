// Explainable, context-aware risk scoring.
//
// Every alert is a sum of named factors, so an operator can see exactly why it fired:
//   base for the event type + zone sensitivity + time of day + familiarity + how long + what they did
//   + repetition + related incidents - low evidence confidence - active sensor problems.
// Priority: P1 >= 75, P2 >= 55, P3 >= 35, otherwise P4 (logged, not alerted).
// A counterfactual is computed by removing the biggest contextual factor and re-scoring, e.g.
// "During business hours this would be P4 (logged only)".

import { ZONES } from './site.js';

export const BASE = {
  intrusion: 62, loitering: 45, suspicious_vehicle: 38, tailgating: 52, fire: 80,
  drone_safety: 40, sensor_integrity: 38,
};
const SAFETY_BASE = { battery_critical: 74, battery_low: 47, high_wind: 40, weak_link: 38, frozen_feed: 44, gps_jump: 38, zone_mismatch: 36 };

export const TYPE_NAME = {
  intrusion: 'Intrusion', loitering: 'Loitering', suspicious_vehicle: 'Suspicious vehicle', tailgating: 'Tailgating',
  fire: 'Fire or smoke', drone_safety: 'Drone safety', sensor_integrity: 'Sensor integrity',
};

export function priorityOf(score) {
  return score >= 75 ? 'P1' : score >= 55 ? 'P2' : score >= 35 ? 'P3' : 'P4';
}
export const PRANK = { P1: 1, P2: 2, P3: 3, P4: 4 };

// sig: { type, sub, zone, band ('night'|'off-hours'|'business'), conf, authorised, knownLabel, outOfWindow,
//        staff, lookalike, dwell, threshold, tampering, passes, level, cooccur, integrityIssue }
export function scoreSignal(sig, opts = {}) {
  const useContext = opts.context !== false;
  const f = [];
  const add = (label, points, key) => { if (points) f.push({ label, points: Math.round(points), key }); };
  const security = !['fire', 'drone_safety', 'sensor_integrity'].includes(sig.type);

  if (sig.type === 'drone_safety' || sig.type === 'sensor_integrity') {
    add(`${TYPE_NAME[sig.type]}: ${sig.sub.replace(/_/g, ' ')}`, SAFETY_BASE[sig.sub] ?? BASE[sig.type], 'base');
    if (sig.sub === 'battery_low' && sig.cooccur) add('A security incident is open: losing the drone now loses coverage', 10, 'cooccur');
  } else {
    const base = sig.type === 'intrusion' && sig.sub === 'night_presence' ? 50 : BASE[sig.type];
    add(`${TYPE_NAME[sig.type]}${sig.sub === 'night_presence' ? ' (presence only)' : ''} (base)`, base, 'base');
    if (useContext) {
      if (sig.zone && ZONES[sig.zone]) add(`${ZONES[sig.zone].name} sensitivity ${ZONES[sig.zone].sensitivity}`, 24 * (ZONES[sig.zone].sensitivity - 0.5), 'zone');
      if (security) {
        if (sig.band === 'night') add('Night (22:00 to 05:30)', 15, 'time');
        else if (sig.band === 'off-hours') add('Outside business hours', 6, 'time');
        else add('Business hours', -15, 'time');
      }
      // Asymmetric trust: standing down needs stronger evidence than raising an alert.
      if (sig.authorised && sig.knownStrength === 'description') add(`Probably ${sig.knownLabel} (matched by description only, plate unread)`, -20, 'familiar');
      else if (sig.authorised) add(`Registered and authorised now: ${sig.knownLabel} (matched by ${sig.knownStrength || 'plate'})`, -45, 'familiar');
      else if (sig.outOfWindow) add(`Registered (${sig.knownLabel}) but outside its access window`, -12, 'familiar');
      if (sig.staff) add('Wearing staff clothing (hi-vis or uniform)', -25, 'familiar');
      if (sig.lookalike) add(sig.lookalike, 18, 'lookalike');
      if (sig.dwell && sig.threshold) add(`Stayed ${Math.round(sig.dwell)} s (threshold ${sig.threshold} s)`, Math.min(20, Math.max(0, Math.floor((sig.dwell - sig.threshold) / 30) * 4)), 'dwell');
      if (sig.tampering) add(sig.tampering, 15, 'tampering');
      if (sig.passes && sig.passes > 2) add(`${sig.passes} passes along the perimeter within the hour`, Math.min(18, (sig.passes - 2) * 6), 'repeat');
      if (sig.level === 'thick') add('Thick smoke', 8, 'level');
      if (sig.level === 'flames') add('Open flames visible', 20, 'level');
      if (sig.cooccur) add(`${sig.cooccur} other security incident(s) open in the last 10 min`, 10, 'cooccur');
    }
  }
  if (sig.conf !== undefined && sig.conf < 1) add(`Evidence confidence ${sig.conf.toFixed(2)}`, -20 * (1 - sig.conf), 'conf');
  if (sig.integrityIssue && security) add('Sensor integrity issue active: treat as unverified', -10, 'integrity');

  const score = Math.max(0, Math.min(100, f.reduce((s, x) => s + x.points, 0)));
  const priority = priorityOf(score);
  return { score, priority, factors: f, counterfactual: counterfactual(sig, f, score, priority) };
}

function counterfactual(sig, factors, score, priority) {
  const flippable = factors.filter((x) => ['time', 'familiar', 'lookalike', 'dwell', 'tampering', 'repeat', 'zone', 'cooccur', 'level'].includes(x.key));
  if (!flippable.length) return null;
  const big = flippable.reduce((a, b) => (Math.abs(b.points) > Math.abs(a.points) ? b : a));
  let alt = score - big.points;
  let text;
  if (big.key === 'time' && sig.band !== 'business') {
    alt = score - big.points - 15;
    text = 'During business hours';
  } else if (big.key === 'time') {
    alt = score - big.points + 15;
    text = 'At night';
  } else if (big.key === 'familiar') text = 'If this were not a registered, authorised vehicle or a staff member';
  else text = `Without "${big.label}"`;
  alt = Math.max(0, Math.min(100, Math.round(alt)));
  const p = priorityOf(alt);
  return { text: `${text} this would score ${alt} (${p}${p === 'P4' ? ', logged only' : ''}) instead of ${score} (${priority}).`, score: alt, priority: p, factor: big.label };
}
