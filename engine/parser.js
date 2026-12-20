// Caption -> structured detections. Shared by the baseline and the improved agent, so any difference
// between them comes from reasoning, not from perception.
//
// Each clause (split on ";") describes one object. The subject class is the class word mentioned first,
// so "a man getting out of a car" is a person and "a car parked at the gate" is a vehicle.
// Confidence starts at 0.9 and drops for hedged wording, darkness, altitude and unknown subjects.

import { ZONES, ZONE_IDS, cameraZones, effectiveAlt, isDark } from './site.js';

const ALIASES = ZONE_IDS.flatMap((z) => ZONES[z].aliases.map((a) => ({ z, a })))
  .sort((x, y) => y.a.length - x.a.length);

const CLASS_WORDS = [
  ['hazard', /\b(smoke|flames?|fire)\b/],
  ['person', /\b(person|individual|man|woman|figure|someone|people|guard|worker|intruder)\b/],
  ['vehicle', /\b(pickup|pick-up|truck|f-?150|car|sedan|saloon|suv|4x4|sport utility vehicle|van|hatchback|vehicle)\b/],
  ['animal', /\b(dog|fox|deer|cat|animal)\b/],
  ['object', /\b(bag|package|parcel|suitcase)\b/],
  ['unknown', /\b(shadowy shape|shape|shadow)\b/],
];

const SUBTYPES = [
  ['pickup', /\b(pickup truck|pickup|pick-up|truck|f-?150)\b/],
  ['suv', /\b(suv|4x4|sport utility vehicle)\b/],
  ['van', /\b(delivery van|panel van|van)\b/],
  ['hatchback', /\b(hatchback|small car)\b/],
  ['sedan', /\b(sedan|saloon car|car)\b/],
];

const COLORS = [
  ['dark', /\bdark-coloured\b/], ['light', /\blight-coloured\b/],
  ['blue', /\b(navy|dark blue|teal|blue)\b/], ['grey', /\b(dark grey|light grey|silver|grey|gray)\b/],
  ['white', /\b(white|cream)\b/], ['black', /\bblack\b/], ['red', /\b(red|maroon|orange)\b/],
];

const MAKES = [
  ['ford f-150', /\b(ford f-150|f-150|f150|ford)\b/], ['toyota', /\btoyota\b/], ['fastfreight', /\bfastfreight\b/],
  ['secureco', /\bsecureco\b/], ['hyundai', /\bhyundai\b/], ['maruti', /\bmaruti\b/],
];

const ACTIONS = [
  ['smoking', /smoking a cigarette|smoking break/], ['exiting_vehicle', /getting out of|stepping out of/],
  ['entering', /entering|driving in|pulling in/], ['exiting', /leaving through|driving out/],
  ['driving_slowly', /driving slowly|crawling past/], ['parked', /parked|stationary/], ['stopped', /stopped|idling/],
  ['climbing', /climbing|scaling/], ['crouching', /crouch/], ['trying_door', /trying the door|pulling at a door/],
  ['trying_gate', /gate handle|trying to open/], ['pacing', /pacing/], ['loitering', /lingering|loitering/],
  ['running', /running/], ['unloading', /unloading|carrying boxes/], ['standing', /standing/],
  ['driving', /driving|moving down/], ['walking', /walking|trotting|moving along|sniffing/],
];

const HEDGE = /^(possibly|what appears to be|likely|partially visible:|what may be)\b|\bor mist\b/;
const EMPTY = /no people or vehicles|no activity|area clear|nothing of note|no movement/;
const ATTIRE = /\bin (?:an? )?([a-z][a-z\- ]*?) (?=walking|standing|pacing|lingering|climbing|scaling|crouch|running|trying|tugging|pulling|unloading|carrying|smoking|taking|getting|stepping)/;

function first(text, table) {
  for (const [k, re] of table) if (re.test(text)) return k;
  return null;
}

function earliestClass(text) {
  let best = null;
  let pos = Infinity;
  for (const [k, re] of CLASS_WORDS) {
    const m = re.exec(text);
    if (m && m.index < pos) { pos = m.index; best = k; }
  }
  return best;
}

export function parseCaption(caption, tel) {
  const text = String(caption || '').toLowerCase();
  const footprint = tel ? cameraZones(tel) : [];
  const dark = tel ? isDark(tel.t) : false;
  const alt = tel ? effectiveAlt(tel) : 30;
  if (!text.trim() || EMPTY.test(text)) return { empty: true, detections: [], footprint };

  const detections = text.split(';').map((raw, idx) => {
    const clause = raw.trim();
    const cls = earliestClass(clause) || 'unknown';
    const hedged = HEDGE.test(clause);
    const det = { idx, text: clause, cls, hedged, subtype: null, color: null, make: null, plate: null, attire: null, role: null, level: null };
    const zm = ALIASES.find(({ a }) => clause.includes(a));
    det.zone = zm ? zm.z : null;
    det.zoneSource = zm ? 'caption' : 'footprint';
    det.zoneCandidates = zm ? [zm.z] : footprint.slice();
    if (!zm && footprint.length === 1) det.zone = footprint[0];
    det.action = first(clause, ACTIONS) || (cls === 'vehicle' ? 'parked' : cls === 'person' ? 'standing' : null);

    if (cls === 'vehicle') {
      det.subtype = first(clause, SUBTYPES) || 'vehicle';
      det.color = first(clause, COLORS);
      det.make = first(clause, MAKES);
      const pm = /plate ([a-z0-9?]{6,12})/.exec(clause);
      det.plate = pm ? pm[1].toUpperCase() : null;
    } else if (cls === 'person') {
      const am = ATTIRE.exec(clause);
      det.attire = am ? am[1].trim() : null;
      det.role = /hi-vis|uniform|security guard/.test(clause) ? 'staff' : null;
    } else if (cls === 'hazard') {
      det.level = /flames|fire/.test(clause) ? 'flames' : /thick|dense|billowing|pouring|heavy/.test(clause) ? 'thick' : 'thin';
    } else if (cls === 'animal') {
      det.subtype = first(clause, [['fox', /fox/], ['dog', /dog/], ['deer', /deer/], ['cat', /\bcat\b/]]) || 'animal';
    }

    let conf = cls === 'unknown' ? 0.3 : 0.9;
    if (hedged) conf *= 0.6;
    if (dark && (cls === 'person' || cls === 'animal')) conf *= 0.85;
    if (alt > 50) conf *= 0.9;
    det.conf = Math.round(conf * 100) / 100;
    return det;
  });
  return { empty: false, detections, footprint };
}

// Similarity helpers used for re-identification.
// Pair tables are keyed order-independently (the first version had hand-sorted keys, three of them wrong,
// which silently scored "dark-coloured" vs "black" as 0 and split vehicles into duplicate tracks at night).
const pairKey = (a, b) => [a, b].sort().join('|');
const pairTable = (rows) => Object.fromEntries(rows.map(([a, b, v]) => [pairKey(a, b), v]));
const COLOR_SIM = pairTable([
  ['dark', 'black', 0.7], ['dark', 'blue', 0.7], ['dark', 'grey', 0.7], ['light', 'white', 0.7], ['light', 'grey', 0.6],
  ['grey', 'white', 0.45], ['black', 'grey', 0.5], ['black', 'blue', 0.4], ['blue', 'grey', 0.35], ['dark', 'light', 0.1],
]);
export function colorSim(a, b) {
  if (!a || !b) return 0.5;
  if (a === b) return 1;
  return COLOR_SIM[pairKey(a, b)] ?? 0;
}

const SUB_SIM = pairTable([['hatchback', 'sedan', 0.6], ['pickup', 'suv', 0.45], ['suv', 'van', 0.4], ['pickup', 'van', 0.3]]);
export function subtypeSim(a, b) {
  if (!a || !b || a === 'vehicle' || b === 'vehicle') return 0.5;
  if (a === b) return 1;
  return SUB_SIM[pairKey(a, b)] ?? 0.1;
}

export function plateSim(a, b) {
  if (!a || !b) return null;
  const n = Math.min(a.length, b.length);
  let same = 0;
  let known = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] === '?' || b[i] === '?') continue;
    known += 1;
    if (a[i] === b[i]) same += 1;
  }
  return known >= 4 ? same / known : null;
}

export function attireSim(a, b) {
  if (!a || !b) return 0.5;
  const wa = new Set(a.split(/\s+/).filter((w) => w.length > 2));
  const wb = new Set(b.split(/\s+/).filter((w) => w.length > 2));
  const inter = [...wa].filter((w) => wb.has(w)).length;
  const uni = new Set([...wa, ...wb]).size;
  return uni ? inter / uni : 0.5;
}
