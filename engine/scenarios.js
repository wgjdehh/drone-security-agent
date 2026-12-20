// Labelled test scenarios. Each one scripts what really happens on the property (ground truth),
// what the agent *should* raise, and how many entries each vehicle really made.
// The agent never sees any of this: it only sees noisy captions and telemetry produced by the simulator.
//
// Path entries: [clock, zone, action]. A zone of null means the actor has left the site / view for good.
// Clocks earlier than the scenario's start clock are treated as the next day.

import { parseClock } from './util.js';

const V = (id, attrs, path, extra = {}) => ({ id, kind: 'vehicle', attrs, path, ...extra });
const P = (id, attrs, path, extra = {}) => ({ id, kind: 'person', attrs, path, ...extra });
const A = (id, attrs, path) => ({ id, kind: 'animal', attrs, path });
const H = (id, attrs, path) => ({ id, kind: 'hazard', attrs, path });

const OWNER_F150 = { color: 'blue', subtype: 'pickup', make: 'ford f-150', plate: 'KA05MX4821' };
const STAFF_SEDAN = { color: 'white', subtype: 'sedan', make: 'toyota', plate: 'KA01AB1234' };
const FREIGHT_VAN = { color: 'white', subtype: 'van', make: 'fastfreight', plate: 'KA02FF0909' };
const PATROL_SUV = { color: 'black', subtype: 'suv', make: 'secureco', plate: 'KA03SC7777' };

// Reusable movement scripts.
const enter = (t0, park = 'garage') => {
  const s = parseClock(t0);
  const c = (d) => clk(s + d);
  return [[c(-20), 'perimeter_road', 'driving'], [c(0), 'main_gate', 'entering'], [c(20), 'driveway', 'driving'], [c(50), park, 'parked']];
};
const leave = (t0, from = 'garage') => {
  const s = parseClock(t0);
  const c = (d) => clk(s + d);
  return [[c(0), from, 'driving'], [c(25), 'driveway', 'driving'], [c(45), 'main_gate', 'exiting'], [c(65), 'perimeter_road', 'driving'], [c(90), null]];
};
function clk(s) {
  s = ((s % 86400) + 86400) % 86400;
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const x = String(s % 60).padStart(2, '0');
  return `${h}:${m}:${x}`;
}

export const SCENARIOS = {
  normal_day: {
    title: 'Normal working day',
    blurb: 'Owner, staff and a scheduled delivery come and go. Nothing should raise a security alert.',
    start: '07:30', end: '15:00', frameEvery: 10,
    actors: [
      V('owner_f150', OWNER_F150, [...enter('07:45:00'), ...leave('12:08:00'), ...enter('14:30:00')], { known: 'K1' }),
      V('staff_sedan', STAFF_SEDAN, enter('08:50:00', 'parking_lot'), { known: 'K2' }),
      P('staff_walker', { attire: 'a hi-vis vest', role: 'staff' }, [['08:51:20', 'parking_lot', 'walking'], ['08:52:30', 'driveway', 'walking'], ['08:53:30', 'office_entrance', 'walking'], ['08:54:30', null]]),
      V('freight_van', FREIGHT_VAN, [...enter('10:15:00', 'loading_dock'), ...leave('10:35:00', 'loading_dock')], { known: 'K3' }),
      P('freight_worker', { attire: 'a hi-vis vest', role: 'staff' }, [['10:17:00', 'loading_dock', 'unloading'], ['10:33:00', null]]),
      P('visitor', { attire: 'a grey suit' }, [['10:59:00', 'perimeter_road', 'walking'], ['11:00:00', 'main_gate', 'standing'], ['11:04:00', 'driveway', 'walking'], ['11:05:00', 'office_entrance', 'walking'], ['11:06:00', null]]),
      P('dog_walker', { attire: 'a red jacket' }, [['13:00:00', 'perimeter_road', 'walking'], ['13:03:00', null]]),
      A('stray_dog', { animal: 'dog' }, [['13:00:00', 'perimeter_road', 'walking'], ['13:03:00', null]]),
    ],
    incidents: [],
    counts: [
      { actor: 'owner_f150', label: "Owner's blue Ford F-150", entries: 2 },
      { actor: 'staff_sedan', label: 'Staff white Toyota sedan', entries: 1 },
      { actor: 'freight_van', label: 'FastFreight delivery van', entries: 1 },
    ],
  },

  night_loiter: {
    title: 'Midnight loiterer at the gate',
    blurb: 'A person loiters at the main gate just after midnight. The authorised night-patrol SUV also passes through.',
    start: '23:50', end: '00:25', frameEvery: 5,
    actors: [
      V('patrol_suv', PATROL_SUV, [...enter('23:55:00', 'parking_lot'), ...leave('00:12:00', 'parking_lot')], { known: 'K4' }),
      P('loiterer', { attire: 'a dark hoodie' }, [
        ['00:00:30', 'perimeter_road', 'walking'], ['00:01:00', 'main_gate', 'standing'], ['00:03:00', 'main_gate', 'pacing'],
        ['00:06:30', 'main_gate', 'trying_gate'], ['00:07:10', 'main_gate', 'standing'], ['00:08:00', 'perimeter_road', 'walking'], ['00:08:40', null]]),
    ],
    incidents: [{ id: 'I1', type: 'loitering', start: '00:01:00', end: '00:08:00', zone: 'main_gate', actor: 'loiterer', minPriority: 'P2' }],
    counts: [{ actor: 'patrol_suv', label: 'SecureCo night patrol SUV', entries: 1 }],
  },

  fence_intrusion: {
    title: 'Intruder over the north fence',
    blurb: 'A fox triggers nothing. Later a person climbs the north fence, tries the loading-dock door and escapes.',
    start: '02:15', end: '02:50', frameEvery: 5,
    actors: [
      A('fox', { animal: 'fox' }, [['02:18:00', 'north_fence', 'walking'], ['02:20:30', null]]),
      P('intruder', { attire: 'dark clothing' }, [
        ['02:30:00', 'north_fence', 'crouching'], ['02:31:00', 'north_fence', 'climbing'], ['02:31:40', 'back_yard', 'running'],
        ['02:32:40', 'loading_dock', 'trying_door'], ['02:35:40', 'back_yard', 'running'], ['02:36:40', 'north_fence', 'climbing'], ['02:37:40', null]]),
    ],
    incidents: [{ id: 'I1', type: 'intrusion', start: '02:31:00', end: '02:37:40', zone: 'north_fence', actor: 'intruder', minPriority: 'P1' }],
    counts: [],
  },

  casing_vehicle: {
    title: 'Casing vehicle and a look-alike pickup',
    blurb: 'A grey sedan circles the property three times. Later a blue pickup that looks like the owner\'s enters while the owner\'s truck is parked in the garage.',
    start: '01:00', end: '02:00', frameEvery: 5,
    actors: [
      V('owner_f150', OWNER_F150, [['01:00:00', 'garage', 'parked']], { known: 'K1' }),
      V('casing_sedan', { color: 'grey', subtype: 'sedan', make: 'hyundai', plate: 'MH12QX5531' }, [
        ['01:05:00', 'perimeter_road', 'driving_slowly'], ['01:05:40', null],
        ['01:22:00', 'perimeter_road', 'driving_slowly'], ['01:22:40', null],
        ['01:41:00', 'perimeter_road', 'driving_slowly'], ['01:41:20', 'main_gate', 'stopped'], ['01:42:20', 'perimeter_road', 'driving'], ['01:42:50', null]]),
      V('lookalike', { color: 'blue', subtype: 'pickup', make: 'ford f-150', plate: 'TN09ZZ3141' }, [
        ...enter('01:50:00', 'parking_lot').slice(0, 3), ['01:51:00', 'parking_lot', 'stopped'], ...leave('01:55:00', 'parking_lot')]),
    ],
    incidents: [
      { id: 'I1', type: 'suspicious_vehicle', start: '01:41:00', end: '01:42:50', zone: 'perimeter_road', actor: 'casing_sedan', minPriority: 'P3' },
      { id: 'I2', type: 'suspicious_vehicle', start: '01:50:00', end: '01:56:30', zone: 'main_gate', actor: 'lookalike', minPriority: 'P2' },
    ],
    counts: [
      { actor: 'lookalike', label: 'Unknown blue pickup (look-alike)', entries: 1 },
      { actor: 'owner_f150', label: "Owner's blue Ford F-150", entries: 0 },
    ],
  },

  tailgate: {
    title: 'Tailgating after hours',
    blurb: 'An unknown hatchback follows the owner\'s truck through the gate eight seconds behind it.',
    start: '20:40', end: '21:00', frameEvery: 5,
    actors: [
      V('owner_f150', OWNER_F150, enter('20:45:00'), { known: 'K1' }),
      V('tailgater', { color: 'black', subtype: 'hatchback', make: 'maruti', plate: 'KA51TT2020' }, [
        ['20:44:48', 'perimeter_road', 'driving'], ['20:45:08', 'main_gate', 'entering'], ['20:45:28', 'driveway', 'driving'],
        ['20:46:00', 'parking_lot', 'parked'], ...leave('20:54:00', 'parking_lot')]),
      P('tailgate_driver', { attire: 'a black jacket' }, [['20:46:30', 'parking_lot', 'exiting_vehicle'], ['20:47:00', 'driveway', 'walking'],
        ['20:48:00', 'office_entrance', 'trying_door'], ['20:52:00', 'driveway', 'walking'], ['20:53:00', 'parking_lot', 'walking'], ['20:53:40', null]]),
    ],
    incidents: [
      { id: 'I1', type: 'tailgating', start: '20:45:08', end: '20:47:00', zone: 'main_gate', actor: 'tailgater', minPriority: 'P2' },
      { id: 'I2', type: 'intrusion', start: '20:48:00', end: '20:52:00', zone: 'office_entrance', actor: 'tailgate_driver', minPriority: 'P3', note: 'driver tries the office door after hours' },
    ],
    counts: [
      { actor: 'owner_f150', label: "Owner's blue Ford F-150", entries: 1 },
      { actor: 'tailgater', label: 'Unknown black hatchback', entries: 1 },
    ],
  },

  fire: {
    title: 'Fire at the loading dock',
    blurb: 'Smoke starts at the loading dock and grows into flames. A worker smoking a cigarette nearby must not be mistaken for a fire.',
    start: '15:00', end: '15:30', frameEvery: 5,
    actors: [
      V('staff_sedan', STAFF_SEDAN, [['15:00:00', 'parking_lot', 'parked']], { known: 'K2' }),
      P('smoker', { attire: 'a hi-vis vest', role: 'staff' }, [['15:02:00', 'driveway', 'smoking'], ['15:08:00', null]]),
      H('dock_fire', { hazard: 'fire' }, [['15:10:00', 'loading_dock', 'thin'], ['15:13:00', 'loading_dock', 'thick'], ['15:16:00', 'loading_dock', 'flames'], ['15:45:00', 'loading_dock', 'thin'], ['15:55:00', null]]),
    ],
    incidents: [{ id: 'I1', type: 'fire', start: '15:10:00', end: '15:30:00', zone: 'loading_dock', actor: 'dock_fire', minPriority: 'P1' }],
    counts: [],
  },

  drone_safety: {
    title: 'Drone in trouble during a loitering event',
    blurb: 'Strong gusts, a weak radio link and a fast-draining battery in the cold, while someone loiters at the gate.',
    start: '03:00', end: '03:40', frameEvery: 5,
    mission: { battery: 52, drainPerMin: 1.6, gusts: [['03:10:00', '03:14:00', 14]], linkDrops: [['03:15:00', '03:19:00', 24]] },
    actors: [
      P('loiterer2', { attire: 'a dark jacket and cap' }, [['03:25:00', 'main_gate', 'standing'], ['03:27:00', 'main_gate', 'pacing'], ['03:31:00', 'perimeter_road', 'walking'], ['03:31:40', null]]),
    ],
    incidents: [
      { id: 'I1', type: 'drone_safety', start: '03:10:00', end: '03:14:00', zone: null, actor: null, minPriority: 'P3', note: 'gusts above limit' },
      { id: 'I2', type: 'drone_safety', start: '03:15:00', end: '03:19:00', zone: null, actor: null, minPriority: 'P3', note: 'weak link' },
      { id: 'I3', type: 'drone_safety', start: '03:16:00', end: '03:40:00', zone: null, actor: null, minPriority: 'P2', note: 'low battery' },
      { id: 'I4', type: 'loitering', start: '03:25:00', end: '03:31:00', zone: 'main_gate', actor: 'loiterer2', minPriority: 'P2' },
    ],
    counts: [],
  },

  sensor_glitch: {
    title: 'Frozen video and a GPS jump',
    blurb: 'A neighbour walks past the gate, then the video freezes on that frame for three minutes. Later the GPS position jumps 120 m.',
    start: '22:30', end: '23:00', frameEvery: 5,
    mission: { faults: [{ type: 'freeze', start: '22:40:00', end: '22:43:00' }, { type: 'gps_jump', start: '22:50:00', end: '22:50:15', dx: 120, dy: -40 }] },
    actors: [
      P('neighbour', { attire: 'a light jacket' }, [['22:39:40', 'perimeter_road', 'walking'], ['22:39:50', 'main_gate', 'standing'], ['22:40:05', 'perimeter_road', 'walking'], ['22:40:20', null]]),
    ],
    incidents: [
      { id: 'I1', type: 'sensor_integrity', start: '22:40:00', end: '22:43:00', zone: null, actor: null, minPriority: 'P3', note: 'frozen feed' },
      { id: 'I2', type: 'sensor_integrity', start: '22:50:00', end: '22:50:30', zone: null, actor: null, minPriority: 'P3', note: 'gps jump' },
    ],
    counts: [],
  },
  night_traffic: {
    title: 'Ordinary night traffic (negative control)',
    blurb: 'A neighbour drives past twice at normal speed and a taxi stops at the gate once to drop someone on the road. Nothing here should raise an alert.',
    start: '23:00', end: '23:45', frameEvery: 5,
    actors: [
      V('neighbour_car', { color: 'red', subtype: 'hatchback', make: 'maruti', plate: 'KA04NB1188' }, [
        ['23:07:00', 'perimeter_road', 'driving'], ['23:07:30', null], ['23:31:00', 'perimeter_road', 'driving'], ['23:31:30', null]]),
      V('taxi', { color: 'white', subtype: 'sedan', make: 'toyota', plate: 'KA01TX4040' }, [
        ['23:18:00', 'perimeter_road', 'driving'], ['23:18:20', 'main_gate', 'stopped'], ['23:19:00', 'perimeter_road', 'driving'], ['23:19:30', null]]),
      P('passenger', { attire: 'a long coat' }, [['23:18:30', 'perimeter_road', 'walking'], ['23:19:30', null]]),
    ],
    incidents: [],
    counts: [{ actor: 'taxi', label: 'Taxi (stopped at gate, did not enter)', entries: 0 }],
  },
};

// A full 24-hour mission (06:00 to 06:00) that stitches the scenarios into one continuous day,
// with the owner's truck following a single consistent story. Used by the live dashboard.
function buildFullDay() {
  const take = (key, skip = []) => SCENARIOS[key].actors.filter((a) => !skip.includes(a.id) && a.known !== 'K1')
    .map((a) => ({ ...a, id: `${key}:${a.id}` }));
  const owner = V('owner_f150', OWNER_F150, [
    ...enter('07:45:00'), ...leave('12:08:00'), ...enter('14:30:00'), ...leave('19:30:00'), ...enter('20:45:00'),
  ], { known: 'K1' });
  // In the full day the fire burns until 15:55 (put out after the short scenario's window), so its labelled
  // incident lasts as long as the fire. (The first version kept the short scenario's 15:30 end, which counted
  // real detections of the still-burning fire as false alarms.)
  const tag = (key) => SCENARIOS[key].incidents.map((i) => ({ ...i, id: `${key}:${i.id}`, actor: i.actor ? `${key}:${i.actor}` : null, ...(key === 'fire' ? { end: '15:55:00' } : {}) }));
  const keys = ['normal_day', 'fire', 'tailgate', 'sensor_glitch', 'night_loiter', 'casing_vehicle', 'fence_intrusion', 'drone_safety'];
  const actors = [owner];
  for (const k of keys) actors.push(...take(k, k === 'fire' ? ['staff_sedan'] : []));
  // Keep the staff sedan parked until the evening instead of forever.
  const sedan = actors.find((a) => a.id === 'normal_day:staff_sedan');
  sedan.path = [...sedan.path, ...leave('18:10:00', 'parking_lot')];
  return {
    title: 'Full 24-hour mission',
    blurb: 'One continuous day and night on the property, 06:00 to 06:00, with every scenario in its place.',
    start: '06:00', end: '06:00', spansDay: true, frameEvery: 10,
    mission: {
      faults: SCENARIOS.sensor_glitch.mission.faults,
      gusts: SCENARIOS.drone_safety.mission.gusts, linkDrops: SCENARIOS.drone_safety.mission.linkDrops,
    },
    actors,
    incidents: keys.flatMap(tag).filter((i) => !(i.type === 'drone_safety' && i.note === 'low battery')),
    counts: [
      { actor: 'owner_f150', label: "Owner's blue Ford F-150", entries: 3 },
      { actor: 'normal_day:staff_sedan', label: 'Staff white Toyota sedan', entries: 1 },
      { actor: 'normal_day:freight_van', label: 'FastFreight delivery van', entries: 1 },
      { actor: 'tailgate:tailgater', label: 'Unknown black hatchback', entries: 1 },
      { actor: 'casing_vehicle:lookalike', label: 'Unknown blue pickup (look-alike)', entries: 1 },
      { actor: 'night_loiter:patrol_suv', label: 'SecureCo night patrol SUV', entries: 1 },
    ],
  };
}

SCENARIOS.full_day = buildFullDay();

export const SUITE = ['normal_day', 'night_loiter', 'fence_intrusion', 'casing_vehicle', 'tailgate', 'fire', 'drone_safety', 'sensor_glitch', 'night_traffic'];
