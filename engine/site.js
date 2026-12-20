// The monitored property: zones on a 220 m x 150 m map, how sensitive each zone is,
// which zones connect, the owner's register of known vehicles, and the operating hours.
// This is the "site context" a real deployment would get from the property owner at setup.

import { parseClock, secondOfDay } from './util.js';

export const ZONES = {
  perimeter_road: { name: 'Perimeter road', x: 110, y: 142, sensitivity: 0.2, kind: 'public',
    aliases: ['perimeter road', 'road outside', 'public road', 'street', 'road'] },
  main_gate: { name: 'Main gate', x: 110, y: 120, sensitivity: 0.8, kind: 'entry',
    aliases: ['main gate', 'front gate', 'gate', 'entrance gate'] },
  driveway: { name: 'Driveway', x: 110, y: 95, sensitivity: 0.5, kind: 'interior',
    aliases: ['driveway', 'drive'] },
  garage: { name: 'Garage', x: 60, y: 92, sensitivity: 0.6, kind: 'interior',
    aliases: ['garage', 'garage door'] },
  parking_lot: { name: 'Parking lot', x: 160, y: 98, sensitivity: 0.4, kind: 'interior',
    aliases: ['parking lot', 'parking area', 'car park', 'parking'] },
  office_entrance: { name: 'Office entrance', x: 112, y: 66, sensitivity: 0.6, kind: 'interior',
    aliases: ['office entrance', 'office door', 'front door', 'office'] },
  loading_dock: { name: 'Loading dock', x: 180, y: 50, sensitivity: 0.7, kind: 'interior',
    aliases: ['loading dock', 'warehouse', 'loading bay', 'dock area'] },
  back_yard: { name: 'Back yard', x: 95, y: 30, sensitivity: 0.8, kind: 'restricted',
    aliases: ['back yard', 'backyard', 'rear yard', 'yard'] },
  north_fence: { name: 'North fence', x: 100, y: 8, sensitivity: 0.9, kind: 'boundary',
    aliases: ['north fence', 'rear fence', 'perimeter fence', 'fence line', 'fence'] },
};

export const ZONE_IDS = Object.keys(ZONES);

// Physical connections: which zones an entity can move between directly.
export const ADJACENT = {
  perimeter_road: ['main_gate'],
  main_gate: ['perimeter_road', 'driveway'],
  driveway: ['main_gate', 'garage', 'parking_lot', 'office_entrance'],
  garage: ['driveway', 'back_yard'],
  parking_lot: ['driveway', 'loading_dock'],
  office_entrance: ['driveway', 'back_yard'],
  loading_dock: ['parking_lot', 'back_yard'],
  back_yard: ['garage', 'office_entrance', 'loading_dock', 'north_fence'],
  north_fence: ['back_yard'],
};

export const INSIDE_ZONES = new Set(['driveway', 'garage', 'parking_lot', 'office_entrance', 'loading_dock', 'back_yard']);

// Drone dock sits on the office roof.
export const DOCK = { x: 118, y: 72 };

// Points the drone can fly to. Overwatch at 60 m sees the road, gate, driveway, garage, parking lot and
// office entrance, but from that height plates and makes are unreadable (see CAMERA limits below).
export const WAYPOINTS = {
  dock: { x: DOCK.x, y: DOCK.y, alt: 0 },
  overwatch: { x: 110, y: 100, alt: 60 },
  main_gate: { x: 110, y: 120, alt: 25 },
  garage: { x: 62, y: 90, alt: 30 },
  parking_lot: { x: 160, y: 98, alt: 30 },
  loading_dock: { x: 178, y: 52, alt: 30 },
  back_yard: { x: 95, y: 32, alt: 30 },
  north_fence: { x: 100, y: 12, alt: 30 },
  office_entrance: { x: 112, y: 66, alt: 30 },
  driveway: { x: 110, y: 95, alt: 30 },
  perimeter_road: { x: 110, y: 136, alt: 25 },
};

// The scheduled perimeter patrol (every 10 minutes) visits these in order, then returns to overwatch.
export const PATROL_ROUTE = ['loading_dock', 'back_yard', 'north_fence'];

// Owner's register. Persons cannot be identified by face in this prototype (a deliberate privacy choice);
// staff are recognised only by role cues such as a uniform or hi-vis vest.
export const KNOWN_VEHICLES = [
  { id: 'K1', label: "Owner's blue Ford F-150", subtype: 'pickup', color: 'blue', make: 'ford f-150',
    plate: 'KA05MX4821', access: 'always' },
  { id: 'K2', label: 'Staff white Toyota sedan', subtype: 'sedan', color: 'white', make: 'toyota',
    plate: 'KA01AB1234', access: 'business_hours' },
  { id: 'K3', label: 'FastFreight delivery van', subtype: 'van', color: 'white', make: 'fastfreight',
    plate: 'KA02FF0909', access: 'window', window: ['09:00', '17:00'] },
  { id: 'K4', label: 'SecureCo night patrol SUV', subtype: 'suv', color: 'black', make: 'secureco',
    plate: 'KA03SC7777', access: 'night_patrol' },
];

export const HOURS = {
  businessStart: parseClock('08:00'),
  businessEnd: parseClock('19:00'),
  nightStart: parseClock('22:00'),
  nightEnd: parseClock('05:30'),
};

export function isNight(t) {
  const s = secondOfDay(t);
  return s >= HOURS.nightStart || s < HOURS.nightEnd;
}

export function isBusinessHours(t) {
  const s = secondOfDay(t);
  return s >= HOURS.businessStart && s < HOURS.businessEnd;
}

// Daylight for camera quality: dark between 18:45 and 06:15.
export function isDark(t) {
  const s = secondOfDay(t);
  return s >= parseClock('18:45') || s < parseClock('06:15');
}

export function timeBand(t) {
  if (isNight(t)) return 'night';
  if (isBusinessHours(t)) return 'business';
  return 'off-hours';
}

// Is a known vehicle authorised to be on site at time t?
export function isAuthorised(known, t) {
  if (!known) return false;
  const s = secondOfDay(t);
  switch (known.access) {
    case 'always': return true;
    case 'business_hours': return isBusinessHours(t);
    case 'window': return s >= parseClock(known.window[0]) && s < parseClock(known.window[1]);
    case 'night_patrol': return isNight(t) || !isBusinessHours(t);
    default: return false;
  }
}

// What the camera can resolve at a given altitude (metres). Dock mast camera counts as 20 m.
export const CAMERA = { plateMaxAlt: 35, makeMaxAlt: 50, colorMaxAlt: 70 };

export function effectiveAlt(tel) {
  return tel.mode === 'DOCKED' || tel.alt < 5 ? 20 : tel.alt;
}

export function zonesWithin(pos, radius) {
  return ZONE_IDS.filter((z) => Math.hypot(ZONES[z].x - pos.x, ZONES[z].y - pos.y) <= radius);
}

// Ground footprint radius of the camera: 84 degree field of view -> r = alt * tan(42 deg).
// When docked, the dock's mast camera covers only the gate and driveway.
export function cameraZones(tel) {
  if (tel.mode === 'DOCKED' || tel.alt < 5) return ['main_gate', 'driveway'];
  const r = Math.max(18, tel.alt * Math.tan((42 * Math.PI) / 180));
  return zonesWithin(tel, r);
}
