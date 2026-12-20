// Scores an agent's run against the scenario's ground truth.
//
// Alert matching: an alert (P1 to P3) matches a ground-truth incident if its type is compatible and it was
// raised between 30 s before the incident started and 120 s after it ended. Compatible types allow for
// reasonable naming differences (an intrusion alert during a loitering incident still counts).
// Precision is per alert (how many of the operator's alerts were real), recall is per incident.
// Entry counts are attributed to real vehicles through the hidden truth label of the detection that
// triggered each entry, using the same rule for both agents.

import { runScenario } from './simulator.js';
import { ImprovedAgent, BaselineAgent } from './agent.js';

const COMPAT = {
  loitering: ['loitering', 'intrusion'], intrusion: ['intrusion', 'loitering'],
  suspicious_vehicle: ['suspicious_vehicle', 'tailgating'], tailgating: ['tailgating', 'suspicious_vehicle'],
  fire: ['fire'], drone_safety: ['drone_safety'], sensor_integrity: ['sensor_integrity'],
};
const RANK = { P1: 1, P2: 2, P3: 3, P4: 4 };

export function evaluate(agent, run) {
  const { sim, frames } = run;
  const truth = sim.truth;
  const byId = new Map(frames.map((f) => [f.frameId, f]));
  const truthActor = (frameId, idx) => byId.get(frameId)?.truth?.[idx]?.actor ?? null;
  const hours = (sim.t1 - sim.t0) / 3600;
  const alerts = agent.alerts.filter((a) => RANK[a.priority] <= 3);

  const matchedAlert = new Set();
  const incidents = truth.incidents.map((g) => {
    const m = alerts.filter((a) => COMPAT[g.type].includes(a.type) && a.t >= g.start - 30 && a.t <= g.end + 120);
    m.forEach((a) => matchedAlert.add(a));
    // Observability: share of the incident's frames in which the real actor appears in a (non-frozen) caption.
    let seen = 0; let total = 0;
    if (g.actor) {
      for (const f of frames) {
        if (f.t < g.start || f.t > g.end) continue;
        total += 1;
        if (!f.truthFrozen && f.truth.some((x) => x.actor === g.actor)) seen += 1;
      }
    }
    // A feed that froze on an empty frame cannot be told apart from a quiet scene by any caption-level check.
    let observable = g.actor ? seen > 0 : true;
    if (g.note === 'frozen feed') { const f = frames.find((x) => x.truthFrozen); observable = !!(f && f.truth.length); }
    // Wind or a weak link only matters while flying: a drone charging in its dock is not at risk.
    if (g.type === 'drone_safety') observable = run.telemetry.some((x) => x.t >= g.start && x.t <= g.end && x.mode !== 'DOCKED');
    const best = m.length ? Math.min(...m.map((a) => RANK[a.priority])) : null;
    return {
      id: g.id, type: g.type, start: g.start, end: g.end, detected: m.length > 0, alerts: m.length,
      firstAlert: m.length ? Math.min(...m.map((a) => a.t)) : null,
      latency: m.length ? Math.max(0, Math.min(...m.map((a) => a.t)) - g.start) : null,
      priorityOk: best !== null ? best <= RANK[g.minPriority] : null, bestPriority: best ? `P${best}` : null,
      observable, seenShare: g.actor ? (total ? seen / total : 0) : 1, note: g.note || null,
    };
  });
  const fpAlerts = alerts.filter((a) => !matchedAlert.has(a));
  const tp = incidents.filter((i) => i.detected).length;
  const precision = alerts.length ? (alerts.length - fpAlerts.length) / alerts.length : (truth.incidents.length ? 0 : 1);
  const recall = truth.incidents.length ? tp / truth.incidents.length : 1;
  const obs = incidents.filter((i) => i.observable);
  const recallObservable = obs.length ? obs.filter((i) => i.detected).length / obs.length : 1;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;

  const counts = truth.counts.map((c) => {
    const got = agent.entries.filter((e) => truthActor(e.frameId, e.idx) === c.actor).length;
    return { actor: c.actor, label: c.label, truth: c.entries, got, error: Math.abs(got - c.entries) };
  });

  // Track fragmentation (improved agent only): how many confirmed tracks each real actor was split into.
  let fragmentation = null;
  if (agent.tracker) {
    const per = {};
    for (const tr of agent.tracker.tracks) {
      if (tr.state === 'dismissed' || tr.state === 'tentative') continue;
      const votes = {};
      for (const h of tr.history) { const a = truthActor(h.frameId, h.idx); if (a) votes[a] = (votes[a] || 0) + 1; }
      const maj = Object.entries(votes).sort((a, b) => b[1] - a[1])[0];
      if (maj) per[maj[0]] = (per[maj[0]] || 0) + 1;
    }
    const vals = Object.values(per);
    fragmentation = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  }

  const lat = incidents.filter((i) => i.latency !== null).map((i) => i.latency);
  const det = incidents.filter((i) => i.detected);
  return {
    alerts: alerts.length, falseAlerts: fpAlerts.length, falseAlertsPerHour: fpAlerts.length / hours,
    precision, recall, recallObservable, f1, incidents, counts,
    countAbsError: counts.reduce((s, c) => s + c.error, 0), countsExact: counts.filter((c) => c.error === 0).length, countsTotal: counts.length,
    meanLatency: lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : null,
    alertsPerIncident: det.length ? det.reduce((s, i) => s + i.alerts, 0) / det.length : null,
    priorityOk: det.length ? det.filter((i) => i.priorityOk).length / det.length : null,
    fragmentation, hours, fpByType: fpAlerts.reduce((o, a) => ((o[a.type] = (o[a.type] || 0) + 1), o), {}), fpExamples: fpAlerts.slice(0, 8).map((a) => ({ t: a.t, type: a.type, message: a.message })),
  };
}

export function runAgent(kind, scenario, { seed = 1, sigma = 0.35, features, thresholds } = {}) {
  let agent;
  const make = (startT) => (kind === 'baseline' ? new BaselineAgent({ startT }) : new ImprovedAgent({ startT, features, thresholds }));
  // The agent needs the start time only to tell "already parked when we started" from "got in unseen".
  const proxy = { process: (f, t) => { if (!agent) agent = make(f.t); return agent.process(f, t); } };
  const run = runScenario(proxy, scenario, { seed, sigma });
  return { agent, run, metrics: evaluate(agent, run) };
}
