// "The camera lies": turns what is really in view into the kind of caption a vision-language model
// would write, including the mistakes such models make. sigma (0..1) scales every error rate.
//
// Camera physics (independent of sigma): plates readable only below 35 m in daylight, makes below 50 m,
// colours below 70 m; at night dark colours often come out as "dark-coloured".
// Model errors (scaled by sigma): missed objects, invented objects, colour drift, vehicle-type confusion,
// person/animal confusion at night, wrong action, wrong or missing landmark, garbled plates.
// Errors are hedged ("possibly", "what appears to be") more often than correct phrases, but not always,
// mirroring the weak link between a real model's wording and its accuracy.

import { pick, clamp } from './util.js';
import { ZONES, ADJACENT, CAMERA } from './site.js';

const COLOR_WORDS = {
  blue: ['blue'], white: ['white'], black: ['black'], grey: ['grey', 'silver'], red: ['red'],
};
const COLOR_DRIFT = {
  blue: ['navy', 'dark blue', 'teal', 'grey'], white: ['silver', 'light grey', 'cream'],
  black: ['dark grey', 'navy', 'dark'], grey: ['silver', 'white', 'dark grey'], red: ['maroon', 'orange'],
};
const SUBTYPE_WORDS = {
  pickup: ['pickup truck', 'pickup', 'truck', 'pick-up'], sedan: ['sedan', 'car', 'saloon car'],
  suv: ['SUV', '4x4', 'sport utility vehicle'], van: ['van', 'delivery van', 'panel van'],
  hatchback: ['hatchback', 'small car'],
};
const SUBTYPE_CONFUSE = { pickup: ['suv', 'van'], suv: ['pickup', 'van'], van: ['suv', 'pickup'], sedan: ['hatchback'], hatchback: ['sedan'] };
const MAKE_WORDS = {
  'ford f-150': ['Ford F-150', 'F-150', 'Ford'], toyota: ['Toyota'], fastfreight: ['FastFreight-branded'],
  secureco: ['SecureCo-liveried'], hyundai: ['Hyundai'], maruti: ['Maruti'],
};
const PERSON_WORDS = ['a person', 'an individual', 'a man', 'a figure', 'someone'];
const ACTION_SWAP = {
  standing: 'walking', walking: 'standing', pacing: 'standing', entering: 'driving', exiting: 'driving',
  driving_slowly: 'driving', stopped: 'parked', parked: 'stopped', trying_gate: 'standing', crouching: 'standing',
};
const HEDGES = ['possibly', 'what appears to be', 'likely', 'partially visible:'];

function zonePhrase(zone, rand) {
  return 'the ' + pick(rand, ZONES[zone].aliases.filter((a) => a.split(' ').length > 1).concat(ZONES[zone].aliases[0]));
}

function vehicleAction(action, z, rand) {
  const opts = {
    entering: [`entering through ${z}`, `driving in through ${z}`, `pulling in at ${z}`],
    exiting: [`leaving through ${z}`, `driving out through ${z}`],
    driving: [`driving along ${z}`, `moving down ${z}`, `driving across ${z}`],
    driving_slowly: [`driving slowly along ${z}`, `crawling past on ${z}`],
    parked: [`parked at ${z}`, `stationary at ${z}`],
    stopped: [`stopped near ${z}`, `idling at ${z}`],
  }[action] || [`at ${z}`];
  return pick(rand, opts);
}

function personAction(action, z, rand) {
  const opts = {
    walking: [`walking along ${z}`, `walking near ${z}`, `walking towards ${z}`],
    standing: [`standing at ${z}`, `standing near ${z}`],
    pacing: [`pacing back and forth at ${z}`, `pacing near ${z}`],
    loitering: [`lingering at ${z}`],
    climbing: [`climbing over ${z}`, `scaling ${z}`],
    crouching: [`crouching by ${z}`, `crouched low near ${z}`],
    running: [`running across ${z}`, `running through ${z}`],
    trying_door: [`trying the door at ${z}`, `pulling at a door by ${z}`],
    trying_gate: [`tugging at the gate handle at ${z}`, `trying to open ${z}`],
    unloading: [`unloading boxes at ${z}`, `carrying boxes at ${z}`],
    smoking: [`smoking a cigarette near ${z}`, `taking a smoking break at ${z}`],
    exiting_vehicle: [`getting out of a car at ${z}`, `stepping out of a parked car at ${z}`],
  }[action] || [`at ${z}`];
  return pick(rand, opts);
}

function garblePlate(plate, rand, sigma) {
  let out = '';
  for (const ch of plate) {
    const r = rand();
    if (r < 0.15 * sigma) out += '?';
    else if (r < 0.22 * sigma) out += pick(rand, '0123456789ABCDEFGHJKMNPRSTUVWXYZ'.split(''));
    else out += ch;
  }
  return out;
}

// ctx: { dark, effAlt, view (zones truly in view), sigma }
export function describeActor(actor, state, ctx, rand) {
  const { sigma, dark, effAlt } = ctx;
  const corr = [];
  let missP = 0.02 + 0.3 * sigma;
  if (dark) missP *= 1.4;
  if (effAlt > 50) missP *= 1.3;
  if (actor.kind === 'hazard') missP *= 0.3;
  if (actor.kind === 'vehicle' && state.action === 'parked') missP *= 0.6;
  if (rand() < clamp(missP, 0, 0.9)) return null;

  // Landmark: right, wrong-but-adjacent, or left out.
  let zone = state.zone;
  let zoneText;
  const zr = rand();
  if (zr < 0.15 * sigma && ADJACENT[zone]?.length) { zone = pick(rand, ADJACENT[zone]); corr.push('wrong_zone'); }
  if (rand() < 0.12 + 0.1 * sigma) { zoneText = 'the edge of the frame'; if (!corr.includes('wrong_zone')) corr.push('no_zone'); }
  else zoneText = zonePhrase(zone, rand);

  let action = state.action;
  if (ACTION_SWAP[action] && rand() < 0.15 * sigma) { action = ACTION_SWAP[action]; corr.push('action'); }

  let text;
  if (actor.kind === 'vehicle') {
    const a = actor.attrs;
    let color = a.color;
    let colorText;
    if (dark && ['black', 'blue', 'grey'].includes(color) && rand() < 0.5) colorText = 'dark-coloured';
    else if (dark && color === 'white' && rand() < 0.3) colorText = 'light-coloured';
    else if (effAlt > CAMERA.colorMaxAlt) colorText = '';
    else if (rand() < 0.25 * sigma * (dark ? 2 : 1)) { colorText = pick(rand, COLOR_DRIFT[color]); corr.push('color'); }
    else colorText = pick(rand, COLOR_WORDS[color] || [color]);
    let subtype = a.subtype;
    if (rand() < 0.15 * sigma && SUBTYPE_CONFUSE[subtype]) { subtype = pick(rand, SUBTYPE_CONFUSE[subtype]); corr.push('subtype'); }
    const makeText = effAlt <= CAMERA.makeMaxAlt && !dark && MAKE_WORDS[a.make] && rand() < 0.8 ? pick(rand, MAKE_WORDS[a.make]) + ' ' : '';
    const noun = pick(rand, SUBTYPE_WORDS[subtype]);
    const plateText = effAlt <= CAMERA.plateMaxAlt && !dark && a.plate && rand() < 0.75
      ? ` (plate ${garblePlate(a.plate, rand, sigma)})` : '';
    const desc = [colorText, makeText + noun].filter(Boolean).join(' ');
    text = `${/^[aeiou]/i.test(desc) ? 'an' : 'a'} ${desc} ${vehicleAction(action, zoneText, rand)}${plateText}`;
  } else if (actor.kind === 'person') {
    if (dark && rand() < 0.1 * sigma * 2) {
      corr.push('person_as_animal');
      text = `${pick(rand, ['an animal', 'a dog', 'a shadowy shape'])} near ${zoneText}`;
    } else {
      const attire = actor.attrs.attire && !(dark && rand() < 0.5) ? ` in ${actor.attrs.attire}` : '';
      text = `${pick(rand, PERSON_WORDS)}${attire} ${personAction(action, zoneText, rand)}`;
    }
  } else if (actor.kind === 'animal') {
    if (dark && rand() < 0.1 * sigma * 2) {
      corr.push('animal_as_person');
      text = `a ${pick(rand, ['crouching figure', 'person'])} ${personAction('crouching', zoneText, rand)}`;
    } else {
      text = `a ${actor.attrs.animal} ${pick(rand, ['moving along', 'sniffing around', 'trotting past'])} ${zoneText}`;
    }
  } else if (actor.kind === 'hazard') {
    text = {
      thin: pick(rand, [`a thin plume of smoke rising near ${zoneText}`, `a light haze of smoke over ${zoneText}`]),
      thick: pick(rand, [`thick grey smoke billowing from ${zoneText}`, `dense smoke pouring out of ${zoneText}`]),
      flames: pick(rand, [`flames visible at ${zoneText} with heavy smoke`, `an active fire with open flames at ${zoneText}`]),
    }[state.action];
  } else {
    text = `an unattended bag left at ${zoneText}`;
  }

  const hedgeP = corr.length ? 0.55 : 0.08 + 0.1 * sigma + (dark ? 0.1 : 0);
  if (rand() < hedgeP) text = `${pick(rand, HEDGES)} ${text}`;
  return { text, truth: { actor: actor.id, kind: actor.kind, zone: state.zone, corruptions: corr } };
}

// An invented object. Most are people or vehicles; a few are "smoke" (mist, dust, a steam vent).
export function hallucinate(ctx, rand) {
  const { sigma, dark, view } = ctx;
  if (!view.length) return null;
  const p = 0.04 * sigma * (dark ? 1.5 : 1);
  if (rand() >= p) return null;
  const zone = pick(rand, view);
  const z = zonePhrase(zone, rand);
  const r = rand();
  let text;
  if (r < 0.55) text = `${pick(rand, PERSON_WORDS)} ${personAction(pick(rand, ['standing', 'walking']), z, rand)}`;
  else if (r < 0.9) text = `a ${pick(rand, ['dark-coloured', 'white', 'grey'])} ${pick(rand, ['car', 'van', 'SUV'])} ${vehicleAction(pick(rand, ['parked', 'driving']), z, rand)}`;
  else text = `what may be smoke or mist near ${z}`;
  if (rand() < 0.5 && !text.startsWith('what')) text = `${pick(rand, HEDGES)} ${text}`;
  return { text, truth: { actor: null, kind: 'hallucination', zone, corruptions: ['hallucination'] } };
}

const EMPTY = [
  'no people or vehicles visible; the scene is quiet', 'empty scene, no activity', 'no movement detected; area clear',
  'nothing of note in view', 'clear view, no people or vehicles', 'quiet, no activity visible',
];
export function emptyCaption(rand) { return pick(rand, EMPTY); }
