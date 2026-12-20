// Drone-aware integrity and safety checks: compare what the video says with what the telemetry says.
//
//  - GPS jump: implied speed between two telemetry records above what the airframe can fly (25 m/s).
//    While it lasts, the last good position is used to work out what the camera can see.
//  - Frozen feed: the caption stays word-for-word identical while the drone has moved more than 15 m
//    or turned to a different view. "The camera moved but the picture didn't." Frames in a frozen run are
//    marked stale and their detections are ignored, so a stale image cannot become a loitering alert.
//    (A hovering drone over a still scene is allowed to produce identical captions; that is not a fault.)
//  - Landmark mismatch: the caption names a zone that is neither in nor next to the camera footprint.
//  - Flight safety: battery, wind and radio link against limits, with the planned-return behaviour in mind.

import { cameraZones, ADJACENT } from './site.js';

const MAX_SPEED = 25;

export class CrossChecker {
  constructor() {
    this.prevTel = null;
    this.goodTel = null;
    this.prevCaption = null;
    this.streak = 0;
    this.streakStartPos = null;
    this.streakView = null;
    this.frozen = false;
    this.mismatches = [];
    this.streakFrames = [];
  }

  check(frame, tel, parsed) {
    const flags = [];
    const signals = [];
    let telOk = tel;

    // GPS jump. The speed limit depends on what the drone is doing: a docked or hovering drone cannot move
    // tens of metres between frames. (A fixed 25 m/s limit missed a 126 m jump at 10 s frame spacing.)
    if (this.prevTel) {
      const dt = Math.max(1, tel.t - this.prevTel.t);
      const still = ['DOCKED', 'OVERWATCH'].includes(this.prevTel.mode) && this.prevTel.mode === tel.mode;
      const limit = still ? 3 : MAX_SPEED;
      const v = Math.hypot(tel.x - this.prevTel.x, tel.y - this.prevTel.y) / dt;
      const ref = this.goodTel || this.prevTel;
      const vRef = Math.hypot(tel.x - ref.x, tel.y - ref.y) / Math.max(1, tel.t - ref.t);
      if (v > limit + 5 / dt || (this.gpsBad && vRef > limit + 5 / dt)) {
        this.gpsBad = true;
        flags.push('gps_jump');
        telOk = { ...tel, x: ref.x, y: ref.y };
        signals.push({ type: 'sensor_integrity', sub: 'gps_jump', detail: `Reported position moved ${Math.round(v * dt)} m in ${dt} s (${Math.round(v)} m/s; limit ${limit} m/s while ${still ? 'holding position' : 'flying'}). Using last good fix.` });
      } else { this.gpsBad = false; this.goodTel = tel; }
    } else this.goodTel = tel;
    this.prevTel = tel;

    const footprint = cameraZones(telOk);

    // Frozen feed.
    const cap = String(frame.caption).trim().toLowerCase();
    // Only frames that show something can reveal a freeze: an empty view legitimately repeats.
    if (this.prevCaption !== null && cap === this.prevCaption && !parsed.empty) {
      this.streak += 1;
      const moved = Math.hypot(telOk.x - this.streakStartPos.x, telOk.y - this.streakStartPos.y);
      const viewChanged = footprint.join() !== this.streakView;
      this.streakFrames.push(frame.frameId);
      if (this.streak >= 2 && (moved > 15 || viewChanged)) {
        if (!this.frozen) { this.frozenSince = this.streakStartT; this.newlyFrozen = this.streakFrames.slice(1); }
        this.frozen = true;
      }
    } else {
      this.streak = 0;
      this.streakStartPos = { x: telOk.x, y: telOk.y };
      this.streakStartT = frame.t;
      this.streakView = footprint.join();
      this.streakFrames = [frame.frameId];
      this.frozen = false;
    }
    this.prevCaption = cap;
    if (this.frozen) {
      flags.push('frozen');
      signals.push({ type: 'sensor_integrity', sub: 'frozen_feed', detail: `Caption unchanged for ${this.streak + 1} frames while the drone moved or turned. Detections from these frames are ignored.` });
    }

    // Landmark mismatch.
    let mism = 0;
    for (const d of parsed.detections) {
      if (d.zoneSource !== 'caption' || !d.zone || !footprint.length) continue;
      const near = footprint.includes(d.zone) || footprint.some((z) => ADJACENT[z]?.includes(d.zone));
      if (!near) { mism += 1; d.zoneMismatch = true; d.conf = Math.round(d.conf * 0.7 * 100) / 100; d.zoneCandidates = footprint; }
    }
    if (mism) this.mismatches.push(frame.t);
    this.mismatches = this.mismatches.filter((x) => frame.t - x <= 60);
    if (this.mismatches.length >= 3 && !flags.includes('gps_jump')) {
      flags.push('zone_mismatch');
      signals.push({ type: 'sensor_integrity', sub: 'zone_mismatch', detail: `${this.mismatches.length} captions in the last minute named places the camera cannot see. Check gimbal pointing and geo-registration.` });
    }

    // Flight safety.
    const airborne = tel.mode !== 'DOCKED';
    if (airborne && tel.mode !== 'RTL' && tel.battery < 18) signals.push({ type: 'drone_safety', sub: 'battery_critical', detail: `Battery ${tel.battery}% and still on task.`, battery: tel.battery });
    else if (airborne && tel.mode !== 'RTL' && tel.battery < 25) signals.push({ type: 'drone_safety', sub: 'battery_low', detail: `Battery ${tel.battery}% while on task; the mission's own return threshold has not fired.`, battery: tel.battery });
    if (airborne && tel.wind > 12) signals.push({ type: 'drone_safety', sub: 'high_wind', detail: `Wind ${tel.wind} m/s above the 12 m/s operating limit.` });
    if (airborne && tel.link < 30) signals.push({ type: 'drone_safety', sub: 'weak_link', detail: `Radio link quality ${tel.link}% (limit 30%). Video and commands may drop.` });

    const retract = this.newlyFrozen || null;
    this.newlyFrozen = null;
    return { flags, signals, footprint, tel: telOk, stale: this.frozen, retract };
  }
}
