// Step-by-step simulation of one docked drone watching the property.
// Each step advances the clock by the scenario's frame interval and returns one video frame (a caption)
// and one telemetry record. The agent may send commands back (verify a zone, search, return to dock),
// and the drone obeys them on the next step, so the agent can actively change what it sees.
//
// Hidden from the agent: frame.truth (which real actor each caption clause came from) and sim.truth.

import { mulberry32, parseClock, clamp } from './util.js';
import { ZONES, WAYPOINTS, DOCK, PATROL_ROUTE, cameraZones, effectiveAlt, isDark, ADJACENT } from './site.js';
import { SCENARIOS } from './scenarios.js';
import { describeActor, hallucinate, emptyCaption } from './noise.js';

const H_SPEED = 10; // m/s
const V_SPEED = 4; // m/s

export function resolveScenario(keyOrObj) {
  const scn = typeof keyOrObj === 'string' ? SCENARIOS[keyOrObj] : keyOrObj;
  if (!scn) throw new Error(`Unknown scenario ${keyOrObj}`);
  const t0 = parseClock(scn.start);
  let t1 = parseClock(scn.end);
  if (t1 <= t0) t1 += 86400;
  const at = (clock) => { const c = parseClock(clock); return c < t0 ? c + 86400 : c; };
  const actors = scn.actors.map((a) => ({
    ...a, timeline: a.path.map(([c, zone, action]) => ({ t: at(c), zone, action })).sort((x, y) => x.t - y.t),
  }));
  const incidents = scn.incidents.map((i) => ({ ...i, start: at(i.start), end: Math.min(at(i.end), t1) }));
  const mission = scn.mission || {};
  const windows = (list) => (list || []).map(([a, b, v]) => ({ start: at(a), end: at(b), value: v }));
  return {
    scn, t0, t1, dt: scn.frameEvery || 5, actors, incidents, counts: scn.counts,
    mission: {
      battery: mission.battery ?? 92, drainPerMin: mission.drainPerMin ?? 1.2, rtlAt: mission.rtlAt ?? (mission.battery ? 12 : 30),
      patrolEvery: mission.patrolEvery ?? 600, patrolOffset: mission.patrolOffset ?? 300,
      gusts: windows(mission.gusts), linkDrops: windows(mission.linkDrops),
      faults: (mission.faults || []).map((f) => ({ ...f, start: at(f.start), end: at(f.end) })),
    },
  };
}

export function actorStateAt(actor, t) {
  let cur = null;
  for (const e of actor.timeline) { if (e.t <= t) cur = e; else break; }
  return cur && cur.zone ? cur : null;
}

export function createSimulation(keyOrObj, { seed = 1, sigma = 0.35, droneId = 'DRN-01' } = {}) {
  const R = resolveScenario(keyOrObj);
  const rand = mulberry32(seed);
  const m = R.mission;
  // Scenario-specific patrol phase so that patrol legs line up with the scripted events in a known way.
  const patrolOffset = R.scn === SCENARIOS.sensor_glitch ? 620 : m.patrolOffset;

  const drone = {
    x: WAYPOINTS.overwatch.x, y: WAYPOINTS.overwatch.y, alt: WAYPOINTS.overwatch.alt, heading: 0,
    battery: m.battery, mode: 'OVERWATCH', queue: [], target: null, dwellLeft: 0, task: null,
  };
  let t = R.t0 - R.dt;
  let frameId = 0;
  let nextPatrol = R.t0 + patrolOffset;
  let patrolDue = false;
  let frozenCaption = null;
  let lastCaption = { caption: 'empty scene, no activity', truth: [] };
  const log = { commands: [] };

  function setTarget(wp, mode, dwell = 20) {
    drone.target = { ...wp };
    drone.mode = mode;
    drone.dwellLeft = dwell;
  }

  function startPatrol() {
    drone.queue = PATROL_ROUTE.map((z) => ({ wp: WAYPOINTS[z], dwell: 20, mode: 'PATROL' }));
    drone.queue.push({ wp: WAYPOINTS.overwatch, dwell: 0, mode: 'TRANSIT' });
    const n = drone.queue.shift();
    setTarget(n.wp, n.mode, n.dwell);
  }

  function applyCommand(c) {
    log.commands.push({ t, ...c });
    if (c.type === 'rtl') { drone.queue = []; setTarget(WAYPOINTS.dock, 'RTL', 0); drone.task = 'rtl'; return; }
    if (drone.mode === 'RTL' || drone.mode === 'DOCKED') {
      if (drone.battery < 50) return; // not enough charge to launch for a task
    }
    const targets = c.type === 'verify' ? [c.zone] : c.type === 'search' ? c.zones : [];
    if (targets.some((z) => !WAYPOINTS[z])) { log.commands[log.commands.length - 1].rejected = 'unknown waypoint'; return; }
    // A task interrupts a patrol and the patrol resumes afterwards (the first version dropped the rest of it).
    const resume = drone.mode === 'PATROL' && drone.target
      ? [{ wp: drone.target, dwell: drone.dwellLeft, mode: 'PATROL' }, ...drone.queue]
      : [{ wp: WAYPOINTS.overwatch, dwell: 0, mode: 'TRANSIT' }];
    if (c.type === 'verify') {
      const wp = { ...WAYPOINTS[c.zone], alt: c.alt ?? 25 };
      drone.queue = resume;
      setTarget(wp, 'VERIFY', c.dwell ?? 30);
      drone.task = `verify ${c.zone}`;
    } else if (c.type === 'search') {
      const zones = c.zones.slice(0, 4);
      drone.queue = [...zones.slice(1).map((z) => ({ wp: { ...WAYPOINTS[z], alt: 30 }, dwell: 15, mode: 'SEARCH' })), ...resume];
      setTarget({ ...WAYPOINTS[zones[0]], alt: 30 }, 'SEARCH', 15);
      drone.task = `search ${zones.join(', ')}`;
    }
  }

  function windowValue(list, tt) {
    const w = list.find((x) => tt >= x.start && tt < x.end);
    return w ? w.value : null;
  }

  function advanceDrone(dt) {
    const gust = windowValue(m.gusts, t);
    const airborne = drone.mode !== 'DOCKED';
    if (airborne) drone.battery -= (m.drainPerMin * (gust ? 1.3 : 1) * dt) / 60;
    else drone.battery = Math.min(100, drone.battery + (3 * dt) / 60);

    // Planned return to dock when the battery reaches the mission's RTL threshold.
    if (airborne && drone.mode !== 'RTL' && drone.battery <= m.rtlAt) { drone.queue = []; setTarget(WAYPOINTS.dock, 'RTL', 0); drone.task = 'planned rtl'; }
    // Relaunch when charged.
    if (drone.mode === 'DOCKED' && drone.battery >= 90) { setTarget(WAYPOINTS.overwatch, 'TRANSIT', 0); drone.task = null; }
    // Scheduled perimeter patrol. If the drone is busy (verifying, searching) when a patrol is due, the
    // patrol is deferred until it is back on overwatch, not dropped. (The first version dropped it, which
    // let a verification flight silently cancel the only look at the back of the property.)
    if (t >= nextPatrol) { patrolDue = true; nextPatrol += m.patrolEvery; }
    if (patrolDue && drone.mode === 'OVERWATCH' && drone.battery > m.rtlAt + 12) { startPatrol(); patrolDue = false; }
    if (patrolDue && (drone.mode === 'DOCKED' || drone.mode === 'RTL')) patrolDue = false;

    if (drone.target && drone.mode !== 'DOCKED') {
      const dx = drone.target.x - drone.x;
      const dy = drone.target.y - drone.y;
      const d = Math.hypot(dx, dy);
      const step = H_SPEED * dt;
      if (d > 0.5) drone.heading = (Math.atan2(dx, -dy) * 180) / Math.PI;
      if (d <= step) { drone.x = drone.target.x; drone.y = drone.target.y; } else { drone.x += (dx / d) * step; drone.y += (dy / d) * step; }
      const da = drone.target.alt - drone.alt;
      drone.alt += clamp(da, -V_SPEED * dt, V_SPEED * dt);
      const arrived = Math.hypot(drone.target.x - drone.x, drone.target.y - drone.y) < 0.5 && Math.abs(drone.target.alt - drone.alt) < 0.5;
      if (arrived) {
        if (drone.mode === 'RTL') { drone.mode = 'DOCKED'; drone.alt = 0; drone.target = null; drone.task = drone.task === 'rtl' ? 'charging (agent rtl)' : 'charging'; }
        else if (drone.mode === 'OVERWATCH' || drone.mode === 'TRANSIT') { drone.mode = 'OVERWATCH'; drone.target = null; drone.task = null; }
        else if (drone.dwellLeft > 0) drone.dwellLeft -= dt;
        else if (drone.queue.length) { const n = drone.queue.shift(); setTarget(n.wp, n.mode, n.dwell); }
        else { setTarget(WAYPOINTS.overwatch, 'TRANSIT', 0); }
      }
    }
  }

  function telemetryRecord() {
    const gust = windowValue(m.gusts, t);
    const linkDrop = windowValue(m.linkDrops, t);
    const fault = m.faults.find((f) => f.type === 'gps_jump' && t >= f.start && t < f.end);
    const rep = { x: drone.x + (fault ? fault.dx : 0), y: drone.y + (fault ? fault.dy : 0) };
    return {
      t, droneId, x: Math.round(rep.x * 10) / 10, y: Math.round(rep.y * 10) / 10, alt: Math.round(drone.alt),
      heading: Math.round(drone.heading), battery: Math.round(drone.battery * 10) / 10, mode: drone.mode, task: drone.task,
      link: linkDrop ?? Math.round(86 + rand() * 10), wind: gust ?? Math.round((3 + rand() * 4) * 10) / 10,
    };
  }

  function step(commands = []) {
    t += R.dt;
    if (t > R.t1) return null;
    for (const c of commands) applyCommand(c);
    if (frameId > 0) advanceDrone(R.dt);
    frameId += 1;

    const truePos = { x: drone.x, y: drone.y, alt: drone.alt, mode: drone.mode };
    const view = cameraZones(truePos);
    // Spotlight: during a low verification pass at night the camera sees as well as by day.
    const spotlight = drone.mode === 'VERIFY' && drone.alt <= 30;
    const ctx = { sigma, dark: isDark(t) && !spotlight, effAlt: effectiveAlt(truePos), view };
    const clauses = [];
    for (const a of R.actors) {
      const st = actorStateAt(a, t);
      if (!st || !view.includes(st.zone)) continue;
      if (rand() < 0.03) continue; // occlusion
      const d = describeActor(a, st, ctx, rand);
      if (d) clauses.push(d);
    }
    const h = hallucinate(ctx, rand);
    if (h) clauses.splice(Math.floor(rand() * (clauses.length + 1)), 0, h);

    let caption = clauses.length ? clauses.map((c) => c.text).join('; ') : emptyCaption(rand);
    let truth = clauses.map((c) => c.truth);
    const freeze = m.faults.find((f) => f.type === 'freeze' && t >= f.start && t < f.end);
    if (freeze) {
      if (frozenCaption === null) frozenCaption = { caption: lastCaption.caption, truth: lastCaption.truth };
      caption = frozenCaption.caption;
      truth = frozenCaption.truth.map((x) => ({ ...x, stale: true }));
    } else frozenCaption = null;
    lastCaption = { caption, truth };

    const frame = { frameId, t, droneId, caption, truth, truthView: view, truthFrozen: !!freeze };
    return { frame, telemetry: telemetryRecord() };
  }

  return {
    t0: R.t0, t1: R.t1, dt: R.dt, scenario: R.scn, resolved: R,
    truth: { incidents: R.incidents, counts: R.counts, actors: R.actors },
    step, log, drone,
  };
}

// Drive any agent through a scenario. agent.process(frame, telemetry) may return drone commands.
export function runScenario(agent, keyOrObj, opts = {}) {
  const sim = createSimulation(keyOrObj, opts);
  const frames = [];
  const telemetry = [];
  let cmds = [];
  let out;
  while ((out = sim.step(cmds))) {
    const visible = { frameId: out.frame.frameId, t: out.frame.t, droneId: out.frame.droneId, caption: out.frame.caption };
    cmds = agent.process(visible, out.telemetry) || [];
    frames.push(out.frame);
    telemetry.push(out.telemetry);
  }
  return { sim, frames, telemetry };
}

export { ADJACENT, DOCK };
