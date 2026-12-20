// Dashboard for the Drone Security Analyst agent. Runs the real engine in the browser: the simulator, the
// agent, the SQLite index (sql.js) and the question answering. Nothing here is pre-recorded except the
// experiment and benchmark results shown in the Robustness lab and Scale views (data/*.json).
{
const ENGINE = './engine/';
const [{ createSimulation, actorStateAt }, { ImprovedAgent, DEFAULT_FEATURES }, { evaluate, runAgent }, { SCENARIOS, SUITE },
  { ZONES, ZONE_IDS, DOCK, CAMERA }, { Store, indexRun }, { makeQA, EXAMPLE_QUESTIONS }, { fmtTime, fmtHM, parseClock }] = await Promise.all([
  import(ENGINE + 'simulator.js'), import(ENGINE + 'agent.js'), import(ENGINE + 'evaluate.js'), import(ENGINE + 'scenarios.js'),
  import(ENGINE + 'site.js'), import(ENGINE + 'store.js'), import(ENGINE + 'qa.js'), import(ENGINE + 'util.js')]);

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (x) => (x === null || x === undefined ? '–' : `${(x * 100).toFixed(1)}%`);
const PCOL = { P1: '#ff4d5e', P2: '#ff9a3c', P3: '#f2cc4d', P4: '#64748b' };
const MODECOL = { OVERWATCH: '#4c8dff', TRANSIT: '#4c8dff', PATROL: '#2ad4c0', VERIFY: '#a78bfa', SEARCH: '#a78bfa', RTL: '#475569', DOCKED: '#334155' };
const hms = (t) => fmtTime(t).slice(-8);
const tick = () => new Promise((r) => setTimeout(r, 0));

const S = { run: null, store: null, qa: null, idx: 0, playing: false, speed: 300, sel: null, truth: false, base: null, wiBase: null };

// ---------- mission running ----------
async function runMission(scn, seed, sigma, onProgress) {
  const sim = createSimulation(scn, { seed, sigma });
  let agent = null; const frames = []; const telemetry = []; let cmds = []; let out; let n = 0;
  const total = Math.round((sim.t1 - sim.t0) / sim.dt) + 1;
  while ((out = sim.step(cmds))) {
    if (!agent) agent = new ImprovedAgent({ startT: out.frame.t });
    cmds = agent.process({ frameId: out.frame.frameId, t: out.frame.t, droneId: out.frame.droneId, caption: out.frame.caption }, out.telemetry) || [];
    frames.push(out.frame); telemetry.push(out.telemetry);
    if (++n % 700 === 0) { onProgress?.(n, total); await tick(); }
  }
  const run = { sim, frames, telemetry };
  return { agent, ...run, metrics: evaluate(agent, run), scn, seed, sigma };
}

async function load(scnKey, seed, sigma, scnObj) {
  $('run').disabled = true;
  S.playing = false; $('play').textContent = '▶ Play';
  $('summary').textContent = 'Running the mission…';
  try {
    const r = await runMission(scnObj || scnKey, seed, sigma, (n, tot) => { $('summary').textContent = `Running the mission: ${n.toLocaleString()} of ${tot.toLocaleString()} frames…`; });
    r.key = scnKey;
    $('summary').textContent = 'Indexing frames…';
    await tick();
    const store = await Store.open();
    indexRun(store, r.agent);
    S.run = r; S.store = store; S.qa = makeQA(store, { t0: r.sim.t0, t1: r.sim.t1 });
    prepare();
    const first = r.agent.alerts.find((a) => a.priority === 'P1') || r.agent.alerts[0];
    S.idx = first ? Math.min(r.frames.length - 1, frameIndexAt(first.t) + 1) : 0;
    renderAll();
  } catch (e) {
    console.error(e);
    $('summary').textContent = `Something went wrong running the mission: ${e.message}`;
  }
  $('run').disabled = false;
}

// ---------- derived data for playback ----------
function prepare() {
  const { agent, frames } = S.run;
  const tk = agent.tracker;
  S.times = frames.map((f) => f.t);
  S.frameById = new Map(agent.frames.map((f) => [f.frameId, f]));
  S.detsByFrame = new Map();
  S.sightings = new Map();
  for (const d of agent.detections) {
    const id = d.trackId ? tk.get(d.trackId)?.id || d.trackId : null;
    if (!S.detsByFrame.has(d.frameId)) S.detsByFrame.set(d.frameId, []);
    S.detsByFrame.get(d.frameId).push({ ...d, trackId: id });
    if (id && !d.stale) { if (!S.sightings.has(id)) S.sightings.set(id, []); S.sightings.get(id).push({ t: d.t, zone: d.zone, action: d.action }); }
  }
  S.tracks = tk.tracks.filter((t) => ['active', 'archived'].includes(t.state));
  S.logs = [...agent.logs].sort((a, b) => a.t - b.t);
  S.subjects = new Set(agent.incidents.filter((i) => i.trackId && ['P1', 'P2', 'P3'].includes(i.peak)).map((i) => tk.get(i.trackId)?.id));
}
function frameIndexAt(t) {
  const a = S.times; let lo = 0; let hi = a.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (a[m] <= t) lo = m; else hi = m - 1; }
  return lo;
}
function upto(list, t) { let n = 0; for (const x of list) { if (x.t <= t) n++; else break; } return list.slice(0, n); }

// ---------- map ----------
const BASE_MAP = `
<rect x="0" y="0" width="220" height="156" fill="#0a111c"/>
<rect x="4" y="5" width="212" height="125" rx="2" fill="#0f1a24" stroke="#33445f" stroke-width=".8"/>
<rect x="56" y="14" width="86" height="30" rx="3" fill="#10241d" stroke="#1c3a2f" stroke-width=".5"/>
<rect x="0" y="134" width="220" height="16" fill="#05080e"/><line x1="0" y1="142" x2="220" y2="142" stroke="#334155" stroke-width=".5" stroke-dasharray="4 3"/>
<line x1="4" y1="5" x2="216" y2="5" stroke="#5b6f92" stroke-width="1.6"/>
<rect x="102" y="80" width="16" height="50" fill="#141f30"/>
<rect x="99" y="128" width="22" height="4" fill="#0a111c"/><rect x="97" y="126" width="3" height="7" fill="#5b6f92"/><rect x="120" y="126" width="3" height="7" fill="#5b6f92"/>
<rect x="38" y="80" width="44" height="22" rx="2" fill="#1a2436" stroke="#2c3b55" stroke-width=".6"/>
<rect x="140" y="84" width="44" height="28" rx="2" fill="#121c2c" stroke="#2c3b55" stroke-width=".6"/>
${[0, 1, 2, 3, 4, 5].map((i) => `<line x1="${146 + i * 6.5}" y1="86" x2="${146 + i * 6.5}" y2="94" stroke="#2c3b55" stroke-width=".4"/>`).join('')}
<rect x="94" y="48" width="42" height="16" rx="2" fill="#1a2436" stroke="#2c3b55" stroke-width=".6"/>
<rect x="158" y="26" width="48" height="20" rx="2" fill="#1a2436" stroke="#2c3b55" stroke-width=".6"/>
<polygon points="118,69 121,70.7 121,74.2 118,76 115,74.2 115,70.7" fill="#0b2a52" stroke="#4c8dff" stroke-width=".6"/>
${ZONE_IDS.map((z) => `<text x="${ZONES[z].x}" y="${ZONES[z].y + (z === 'north_fence' ? 6 : z === 'perimeter_road' ? 5 : -5.5)}" text-anchor="middle" font-size="4" fill="#8191ad" font-family="Manrope, system-ui, sans-serif">${ZONES[z].name}</text>`).join('')}
<text x="182" y="35" font-size="3.4" fill="#62708a" text-anchor="middle" font-family="Manrope, system-ui, sans-serif">Warehouse</text>
<text x="124" y="79" font-size="3" fill="#4c8dff" font-family="Manrope, system-ui, sans-serif">Dock</text>
<g id="dyn"></g>`;

function hashOff(id) { let h = 0; for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0; const a = (h % 360) * Math.PI / 180; const r = 3 + (h % 4); return [Math.cos(a) * r, Math.sin(a) * r * 0.7]; }

function drawMap() {
  const svg = $('map');
  if (!svg.dataset.base) { svg.innerHTML = BASE_MAP; svg.dataset.base = '1'; }
  const dyn = svg.querySelector('#dyn');
  if (!S.run) return;
  const i = S.idx; const tel = S.run.telemetry[i]; const t = S.times[i];
  const parts = [];
  // Drone trail and camera view.
  const trail = S.run.telemetry.slice(Math.max(0, i - 40), i + 1).map((x) => `${x.x},${x.y}`).join(' ');
  parts.push(`<polyline points="${trail}" fill="none" stroke="#4c8dff" stroke-opacity=".35" stroke-width=".7"/>`);
  if (tel.mode === 'DOCKED' || tel.alt < 5) {
    parts.push(`<path d="M${DOCK.x},${DOCK.y} L96,132 L126,132 Z" fill="#4c8dff" fill-opacity=".12" stroke="#4c8dff" stroke-opacity=".4" stroke-width=".4"/>`);
  } else {
    const r = Math.max(18, tel.alt * Math.tan((42 * Math.PI) / 180));
    parts.push(`<circle cx="${tel.x}" cy="${tel.y}" r="${r.toFixed(1)}" fill="#4c8dff" fill-opacity=".1" stroke="#4c8dff" stroke-opacity=".5" stroke-width=".4"/>`);
  }
  // Ground truth (hidden from the agent).
  if (S.truth) {
    for (const a of S.run.sim.truth.actors) {
      const st = actorStateAt(a, t); if (!st) continue;
      const z = ZONES[st.zone]; const [dx, dy] = hashOff('truth' + a.id);
      parts.push(`<circle cx="${z.x + dx}" cy="${z.y + dy}" r="3.2" fill="none" stroke="#f2cc4d" stroke-width=".6" stroke-dasharray="1.2 .8"/>`);
    }
  }
  // What the agent believes is where, right now.
  for (const tr of S.tracks) {
    const s = S.sightings.get(tr.id); if (!s) continue;
    let lo = -1; for (let k = s.length - 1; k >= 0; k--) if (s[k].t <= t) { lo = k; break; }
    if (lo < 0) continue;
    const last = s[lo];
    const parked = last.action === 'parked' || last.action === 'stopped';
    if (t - last.t > (tr.cls === 'vehicle' && parked ? 900 : tr.cls === 'hazard' ? 600 : 75)) continue;
    let zone = last.zone; for (let k = lo; k >= 0 && !zone; k--) zone = s[k].zone;
    if (tr.cls === 'vehicle') { const c = {}; for (let k = Math.max(0, lo - 7); k <= lo; k++) if (s[k].zone && last.t - s[k].t <= 180) c[s[k].zone] = (c[s[k].zone] || 0) + 1; const best = Object.entries(c).sort((a, b) => b[1] - a[1])[0]; if (best) zone = best[0]; }
    if (!zone) continue;
    const z = ZONES[zone]; const [dx, dy] = hashOff(tr.id); const x = z.x + dx; const y = z.y + dy;
    const hot = S.subjects.has(tr.id);
    const stale = t - last.t > 20 ? ' opacity=".55"' : '';
    if (tr.cls === 'vehicle') parts.push(`<g${stale}><rect x="${x - 3.6}" y="${y - 2.2}" width="7.2" height="4.4" rx="1" fill="#cbd5e1" stroke="${hot ? '#ff4d5e' : tr.known ? '#36d399' : '#0b1220'}" stroke-width="${hot || tr.known ? 0.9 : 0.4}"/>`);
    else if (tr.cls === 'person') parts.push(`<g${stale}><circle cx="${x}" cy="${y}" r="2.2" fill="#2ad4c0" stroke="${hot ? '#ff4d5e' : '#0b1220'}" stroke-width="${hot ? 0.9 : 0.4}"/>`);
    else if (tr.cls === 'hazard') parts.push(`<g${stale}><circle cx="${x}" cy="${y}" r="5" fill="#ff9a3c" fill-opacity=".35"/><circle cx="${x}" cy="${y}" r="2.4" fill="#ff9a3c"/>`);
    else parts.push(`<g${stale}><path d="M${x},${y - 2.2} L${x + 2.2},${y + 1.8} L${x - 2.2},${y + 1.8} Z" fill="#94a3b8"/>`);
    parts.push(`<text x="${x}" y="${y + 6.2}" font-size="3.1" text-anchor="middle" fill="#e9eef7" font-family="JetBrains Mono, monospace">${esc(tr.id)}</text></g>`);
  }
  // Drone.
  parts.push(`<g transform="translate(${tel.x},${tel.y})"><circle r="3.4" fill="#0b2a52" stroke="#4c8dff" stroke-width=".8"/>${[[-1.6, -1.6], [1.6, -1.6], [-1.6, 1.6], [1.6, 1.6]].map(([a, b]) => `<circle cx="${a}" cy="${b}" r=".9" fill="#4c8dff"/>`).join('')}</g>`);
  if (S.run.frames[i].truthFrozen && S.truth) parts.push(`<text x="110" y="153.5" font-size="3.6" text-anchor="middle" fill="#ff9a3c" font-family="Manrope, system-ui, sans-serif">Ground truth: video frozen</text>`);
  dyn.innerHTML = parts.join('');
}

// ---------- timeline ----------
function drawTimeline() {
  const svg = $('tl'); const W = svg.clientWidth || 800; const H = 84;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  if (!S.run) return;
  const { t0, t1 } = S.run.sim; const X = (t) => 6 + ((t - t0) / (t1 - t0)) * (W - 12);
  const p = [];
  const tel = S.run.telemetry; let segStart = 0;
  for (let k = 1; k <= tel.length; k++) {
    if (k === tel.length || tel[k].mode !== tel[segStart].mode) { p.push(`<rect x="${X(tel[segStart].t)}" y="6" width="${Math.max(0.5, X(tel[k - 1].t) - X(tel[segStart].t))}" height="12" fill="${MODECOL[tel[segStart].mode] || '#334155'}"/>`); segStart = k; }
  }
  for (const g of S.run.sim.truth.incidents) p.push(`<rect x="${X(g.start)}" y="56" width="${Math.max(2, X(g.end) - X(g.start))}" height="4" rx="2" fill="#f2cc4d" fill-opacity=".6"><title>Scripted: ${esc(g.type.replace('_', ' '))} ${hms(g.start)}</title></rect>`);
  for (const a of S.run.agent.alerts) { const x = X(a.t); const h = { P1: 30, P2: 24, P3: 18 }[a.priority] || 14; p.push(`<path d="M${x},${50 - h} l4,${h} l-8,0 z" fill="${PCOL[a.priority]}"><title>${esc(a.message)}</title></path>`); }
  const span = t1 - t0; const step = span > 6 * 3600 ? 7200 : span > 3600 ? 600 : 300;
  for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) p.push(`<line x1="${X(t)}" y1="62" x2="${X(t)}" y2="66" stroke="#62708a"/><text x="${X(t)}" y="78" font-size="11" fill="#93a1ba" text-anchor="middle" font-family="JetBrains Mono, monospace">${fmtHM(t)}</text>`);
  const cx = X(S.times[S.idx]);
  p.push(`<line x1="${cx}" y1="2" x2="${cx}" y2="68" stroke="#e9eef7" stroke-width="1.5"/>`);
  svg.innerHTML = p.join('');
}
function seekFromEvent(e) {
  if (!S.run) return;
  const r = $('tl').getBoundingClientRect(); const { t0, t1 } = S.run.sim;
  const f = Math.min(1, Math.max(0, (e.clientX - r.left - 6) / (r.width - 12)));
  S.idx = frameIndexAt(t0 + f * (t1 - t0)); renderLive();
}

// ---------- live panel and feeds ----------
function renderNow() {
  const i = S.idx; const f = S.run.frames[i]; const tel = S.run.telemetry[i]; const af = S.frameById.get(f.frameId);
  $('clock').textContent = hms(f.t);
  $('frameno').textContent = `Frame ${f.frameId.toLocaleString()} of ${S.run.frames.length.toLocaleString()} · ${S.run.scn === S.run.key ? SCENARIOS[S.run.key].title : 'What-if run'}`;
  const bat = Math.max(0, Math.min(100, tel.battery));
  $('tele').innerHTML = `
    <div><small>Mode</small><b>${esc(tel.mode)}</b></div>
    <div><small>Altitude</small><b>${tel.alt} m</b></div>
    <div><small>Battery</small><b>${bat.toFixed(0)}%</b><div class="bar"><i style="width:${bat}%;background:${bat < 25 ? 'var(--p1)' : bat < 40 ? 'var(--p2)' : 'var(--ok)'}"></i></div></div>
    <div><small>Wind</small><b style="color:${tel.wind > 12 ? 'var(--p2)' : 'inherit'}">${tel.wind} m/s</b></div>
    <div><small>Radio link</small><b style="color:${tel.link < 30 ? 'var(--p2)' : 'inherit'}">${tel.link}%</b></div>
    <div><small>Task</small><b style="font-size:13px">${esc(tel.task || '–')}</b></div>`;
  $('cap').textContent = `"${f.caption}"`;
  const dets = S.detsByFrame.get(f.frameId) || [];
  const chips = dets.map((d) => `<span class="chip">${esc([d.color, d.subtype && d.subtype !== 'vehicle' ? d.subtype : d.cls].filter(Boolean).join(' '))}${d.zone ? ` · ${esc(ZONES[d.zone].name.toLowerCase())}` : ''} · ${d.conf.toFixed(2)}${d.trackId ? ` → <b>${esc(d.trackId)}</b>` : ''}</span>`);
  if (af?.stale) chips.unshift('<span class="chip flag">frozen frame: ignored</span>');
  for (const fl of af?.flags || []) if (fl !== 'frozen') chips.unshift(`<span class="chip flag">${esc(fl.replace('_', ' '))}</span>`);
  $('dets').innerHTML = chips.join('') || '<span class="muted" style="font-size:12.5px">No objects in this frame.</span>';
  const dec = S.run.agent.decisions.filter((d) => d.frameId === f.frameId);
  $('dec').innerHTML = dec.map((d) => `<div class="decision">${esc(d.text)}</div>`).join('');
}

function renderFeeds() {
  const t = S.times[S.idx];
  const al = upto(S.run.agent.alerts, t).reverse();
  $('nalerts').textContent = `${al.length} so far`;
  $('falerts').innerHTML = al.slice(0, 80).map((a) => `<li><button data-inc="${esc(a.incidentId)}"><time>${fmtHM(a.t)}</time><span class="pill ${a.priority}">${a.priority}</span><span>${esc(a.message)}${a.escalation ? ' <span class="muted">(escalated)</span>' : ''}</span></button></li>`).join('') || '<li class="muted">No alerts yet.</li>';
  const logs = upto(S.logs, t).filter((l) => l.kind !== 'dismissed').reverse();
  $('nlogs').textContent = `${logs.length}`;
  $('flogs').innerHTML = logs.slice(0, 120).map((l) => `<li><time>${fmtHM(l.t)}</time><span>${esc(l.text)}</span></li>`).join('') || '<li class="muted">Nothing logged yet.</li>';
  const all = upto(S.run.agent.decisions, t);
  const dec = all.filter((d) => !d.text.startsWith('Dismissed')).reverse();
  $('ndec').textContent = `${dec.length} · ${all.length - dec.length} single sightings dismissed`;
  $('fdec').innerHTML = dec.slice(0, 80).map((d) => `<li><time>${fmtHM(d.t)}</time><span>${esc(d.text)}</span></li>`).join('') || '<li class="muted">No decisions yet.</li>';
}

function renderStatus() {
  const m = S.run.metrics; const a = S.run.agent;
  $('summary').textContent = S.qa.summary().answer;
  const real = a.alerts.length - m.falseAlerts;
  $('score').innerHTML = `<span><b>${S.run.frames.length.toLocaleString()}</b> frames</span><span><b>${S.tracks.length}</b> entities</span><span><b>${a.alerts.length}</b> alerts</span>
    <span title="The simulator knows what really happened, so this run can be scored">Scored against the script: <b>${real}</b> of ${a.alerts.length} alerts real · <b>${m.incidents.filter((x) => x.detected).length}</b> of ${m.incidents.length} incidents caught${m.incidents.some((x) => !x.observable) ? ` (${m.incidents.filter((x) => !x.observable).length} never in view)` : ''} · entries exact <b>${m.countsExact}</b>/${m.countsTotal}</span>
    ${S.run.key === 'full_day' && S.run.seed === 35 ? '<span class="sample">Seed 35 is the default because it catches the most incidents that were ever in view (11 of 12); the 40-seed average for this mission is 92% precision, 78% recall. The 15:10 loading-dock fire starts during a charging break, so in every run it is first seen about 25 minutes later: the case for a second drone or staggered charging.</span>' : ''}`;
}

function renderLive() { if (!S.run) return; drawMap(); drawTimeline(); renderNow(); renderFeeds(); }

// ---------- incidents ----------
function renderIncidents() {
  if (!S.run) return;
  const list = S.run.agent.incidents.filter((i) => ['P1', 'P2', 'P3'].includes(i.peak)).sort((a, b) => a.opened - b.opened);
  const watch = S.run.agent.incidents.length - list.length;
  if (!S.sel || !list.find((i) => i.id === S.sel)) S.sel = list.find((i) => i.peak === 'P1')?.id || list[0]?.id;
  $('inclist').innerHTML = list.map((i) => `<button aria-pressed="${i.id === S.sel}" data-sel="${esc(i.id)}"><span class="pill ${i.peak}">${i.peak}</span><span class="t">${esc(i.title)}</span><span class="mono muted">${fmtHM(i.opened)}</span><span class="m">${esc(i.id)} · ${esc(i.type.replace('_', ' '))}${i.zone ? ` · ${esc(ZONES[i.zone].name)}` : ''} · ${i.alerts.length} alert${i.alerts.length === 1 ? '' : 's'} · ${esc(i.status)}</span></button>`).join('')
    + `<p class="sample" style="padding:8px 10px">${watch} lower-risk observation${watch === 1 ? '' : 's'} (P4) were logged without alerting.</p>`;
  const inc = list.find((i) => i.id === S.sel);
  if (!inc) { $('incd').innerHTML = '<p class="muted">No incidents in this mission.</p>'; return; }
  const max = Math.max(60, ...inc.factors.map((f) => Math.abs(f.points)));
  const rows = inc.factors.map((f) => {
    const w = (Math.abs(f.points) / max) * 50;
    const left = f.points >= 0 ? 50 : 50 - w;
    return `<div class="frow"><span>${esc(f.label)}</span><div class="fbar"><i style="left:${left}%;width:${w}%;background:${f.points >= 0 ? '#ff7a59' : '#36d399'}"></i><i style="left:50%;width:1px;background:#62708a"></i></div><b>${f.points > 0 ? '+' : ''}${f.points}</b></div>`;
  }).join('');
  const evIds = inc.evidence.length > 8 ? [...inc.evidence.slice(0, 3), ...inc.evidence.slice(-5)] : inc.evidence;
  const ev = evIds.map((fid) => { const f = S.frameById.get(fid); return f ? `<li><button data-jump="${f.t}">Replay</button><span class="mono muted">${hms(f.t)}</span><span>${esc(f.caption)}</span></li>` : ''; }).join('');
  const alerts = S.run.agent.alerts.filter((a) => a.incidentId === inc.id);
  const tr = inc.trackId ? S.run.agent.tracker.get(inc.trackId) : null;
  $('incd').innerHTML = `
    <span class="pill ${inc.peak}">${inc.peak}</span> <span class="muted mono">${esc(inc.id)} · opened ${hms(inc.opened)} · last evidence ${hms(inc.last)} · ${esc(inc.status)}</span>
    <h2>${esc(inc.title)}${inc.zone ? ` at the ${esc(ZONES[inc.zone].name.toLowerCase())}` : ''}</h2>
    ${inc.detail ? `<p class="muted" style="margin:4px 0">${esc(inc.detail)}</p>` : ''}
    ${tr ? `<p class="muted" style="margin:4px 0">Subject: <b style="color:var(--ink)">${esc(S.run.agent.tracker.label(tr))}</b> (${esc(tr.id)}), ${tr.sightings} sightings${tr.known ? `, matched to the owner's register by ${esc(tr.known.strength)}` : ''}${tr.merged.length ? `, merged from ${esc(tr.merged.join(', '))}` : ''}.</p>` : ''}
    <h3 style="font-size:15px;margin-top:16px">Why it scored ${Math.round(inc.score)}</h3>
    <div class="factors">${rows}<div class="total"><b style="font-size:22px">${Math.round(inc.score)}</b><span class="muted">= ${inc.factors.map((f) => (f.points >= 0 ? '+' : '') + f.points).join(' ')} · P1 at 75, P2 at 55, P3 at 35</span></div></div>
    ${inc.counterfactual ? `<div class="cf">${esc(inc.counterfactual.text)}</div>` : ''}
    <div class="rec"><div><small>Drone</small>${esc(inc.recommendation?.drone)}</div><div><small>People</small>${esc(inc.recommendation?.human)}</div></div>
    <h3 style="font-size:15px">Alerts sent</h3><ul class="ev">${alerts.map((a) => `<li><span class="pill ${a.priority}">${a.priority}</span><span class="mono muted">${hms(a.t)}</span><span>${esc(a.message)}${a.escalation ? ` (escalated from ${esc(a.escalatedFrom)})` : ''}</span></li>`).join('')}</ul>
    ${inc.notes.length ? `<p class="muted">${inc.notes.map(esc).join('<br>')}</p>` : ''}
    <h3 style="font-size:15px;margin-top:14px">Evidence frames</h3><ul class="ev">${ev}</ul>`;
}

// ---------- frame index ----------
function clockToMission(v) {
  if (!v) return null;
  const s = parseClock(v); const t0 = S.run.sim.t0; const s0 = t0 % 86400;
  return t0 - s0 + s + (s < s0 ? 86400 : 0);
}
function runQuery() {
  if (!S.run) return;
  const obj = $('qobj').value; const col = $('qcol').value; const zone = $('qzone').value; const txt = $('qtext').value.trim();
  const from = clockToMission($('qfrom').value); const to = clockToMission($('qto').value);
  const c = ['d.site_id = ?', 'd.stale = 0']; const p = ['SITE-01'];
  if (obj) { if (['vehicle', 'person', 'animal', 'hazard'].includes(obj)) { c.push('t.cls = ?'); } else c.push('t.subtype = ?'); p.push(obj); }
  if (col) { c.push('t.color = ?'); p.push(col); }
  if (zone) { c.push('d.zone = ?'); p.push(zone); }
  if (from !== null) { c.push('d.ts >= ?'); p.push(from); }
  if (to !== null) { c.push('d.ts <= ?'); p.push(to); }
  if (txt) { c.push(S.store.fts ? 'd.frame_id IN (SELECT docid FROM captions_fts WHERE caption MATCH ?)' : 'd.text LIKE ?'); p.push(S.store.fts ? txt.replace(/[^\w\s-]/g, ' ') : `%${txt}%`); }
  const sql = `SELECT d.ts, d.frame_id, d.zone, d.text, t.track_id, t.label
FROM detections d JOIN tracks t ON t.site_id = d.site_id AND t.track_id = d.track_id
WHERE ${c.join('\n  AND ')} AND t.state IN ('active','archived')
ORDER BY d.ts LIMIT 200`;
  let r;
  try { r = S.store.query(sql, p); } catch (e) { $('qsql').textContent = `Query error: ${e.message}`; return; }
  $('qtitle').textContent = `Detections: ${r.rows.length}${r.rows.length === 200 ? '+' : ''} rows in ${r.ms} ms`;
  $('qsql').textContent = sql + `\n-- params: ${JSON.stringify(p)}`;
  $('qres').innerHTML = `<thead><tr><th>Time</th><th>Frame</th><th>Entity</th><th>Zone</th><th>Caption clause</th></tr></thead><tbody>` +
    r.rows.map((x) => `<tr class="click" data-jump="${x.ts}"><td class="mono">${hms(x.ts)}</td><td class="mono">${x.frame_id}</td><td><b>${esc(x.track_id)}</b> ${esc(x.label)}</td><td>${x.zone ? esc(ZONES[x.zone].name) : '<span class="dim">?</span>'}</td><td>${esc(x.text)}</td></tr>`).join('') + '</tbody>';
}
function renderEntities() {
  const rows = S.store.all("SELECT track_id, label, cls, first_ts, last_ts, sightings, entries, known_id, known_strength, origin FROM tracks WHERE site_id = 'SITE-01' AND state IN ('active','archived') ORDER BY first_ts");
  $('ents').innerHTML = `<thead><tr><th>ID</th><th>Entity</th><th>Seen</th><th>Sightings</th><th>Entries</th><th>Identity</th></tr></thead><tbody>` +
    rows.map((x) => `<tr class="click" data-ent="${esc(x.track_id)}"><td class="mono"><b>${esc(x.track_id)}</b></td><td>${esc(x.label)}${x.origin ? ' <span class="dim" title="' + esc(x.origin) + '">(origin unexplained)</span>' : ''}</td><td class="mono">${fmtHM(x.first_ts)}–${fmtHM(x.last_ts)}</td><td>${x.sightings}</td><td>${x.entries || ''}</td><td>${x.known_id ? `${esc(x.known_id)} by ${esc(x.known_strength)}` : ''}</td></tr>`).join('') + '</tbody>';
}
function showEntity(id) {
  const r = S.qa.track(id);
  $('qtitle').textContent = r.answer;
  $('qsql').textContent = r.sql + `\n-- params: ${JSON.stringify(r.params)}`;
  $('qres').innerHTML = `<thead><tr><th>Time</th><th>Frame</th><th>Zone</th><th>Action</th><th>Caption clause</th></tr></thead><tbody>` +
    r.rows.map((x) => `<tr class="click" data-jump="${x.ts}"><td class="mono">${hms(x.ts)}</td><td class="mono">${x.frame_id}</td><td>${x.zone ? esc(ZONES[x.zone].name) : '?'}</td><td>${esc(x.action || '')}</td><td>${esc(x.text)}</td></tr>`).join('') + '</tbody>';
}

// ---------- ask ----------
let sample = null;
function addMsg(html, cls) { const d = document.createElement('div'); d.className = cls; d.innerHTML = html; $('msgs').appendChild(d); d.scrollIntoView({ block: 'nearest' }); return d; }
async function ask(q) {
  if (!S.qa || !q.trim()) return;
  addMsg(esc(q), 'q');
  const r = S.qa.ask(q);
  const rows = (r.rows || []).slice(0, 8);
  const cols = rows.length ? Object.keys(rows[0]).slice(0, 5) : [];
  const fmt = (k, v) => (/ts$|_ts$/.test(k) && typeof v === 'number' ? hms(v) : typeof v === 'string' && v.length > 90 ? v.slice(0, 90) + '…' : v);
  addMsg(`<span class="tag">${esc(r.intent.replace('_', ' '))}</span><div>${esc(r.answer)}</div>
    <details><summary>How I got this (${(r.rows || []).length} rows${r.ms !== undefined ? `, ${r.ms} ms` : ''})</summary><pre class="sql">${esc(r.sql || '')}</pre>
    ${rows.length ? `<div class="scroll"><table class="t"><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((x) => `<tr>${cols.map((c) => `<td>${esc(fmt(c, x[c]))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : ''}</details>`, 'a');
  if (sample && $('llm').checked) {
    const box = addMsg('<span class="tag">Claude, from the same rows</span><div>Thinking…</div>', 'a');
    const ctx = { question: q, agentAnswer: r.answer, rows: (r.rows || []).slice(0, 40), missionSummary: S.qa.summary().answer,
      incidents: S.run.agent.incidents.filter((i) => ['P1', 'P2', 'P3'].includes(i.peak)).map((i) => ({ id: i.id, title: i.title, priority: i.peak, opened: hms(i.opened), zone: i.zone })) };
    try {
      const res = await sample(`You are the analyst for a drone security agent. Answer the operator's question in two or three plain sentences using ONLY the JSON below. If the data does not contain the answer, say so. Times are HH:MM:SS.\n\n${JSON.stringify(ctx)}`, { modelTier: 'default', cache: false, onText: ({ text }) => { box.querySelector('div').textContent = text; } });
      box.querySelector('div').textContent = res.text;
    } catch (e) { box.querySelector('div').textContent = e.code === 'not_granted' ? 'Claude is not available for this viewer.' : `Claude could not answer (${e.message || e.code}).`; if (e.code === 'not_granted') { $('llmrow').style.display = 'none'; sample = null; } }
  }
}
function renderAsk() {
  if (!S.qa) return;
  $('asksum').textContent = S.qa.summary().answer;
  if (!$('ex').childElementCount) $('ex').innerHTML = EXAMPLE_QUESTIONS.map((q) => `<button type="button" data-q="${esc(q)}">${esc(q)}</button>`).join('');
  if (!$('msgs').childElementCount) ask('What objects were in the video?');
}

// ---------- lab ----------
const FAILS = [
  ['Frozen-feed alarms everywhere', 'Empty-scene captions legitimately repeat while the drone moves. A freeze can only be detected on frames that show something.'],
  ['One truck tracked as three vehicles', 'Greedy matching splits one object between two similar tracks. Added stitching and consolidation of tracks that never share a frame.'],
  ['A real bug: vehicles split at night', 'The colour-similarity table had three keys in the wrong order, so "dark-coloured" vs "black" scored 0. Tables are now keyed order-independently.'],
  ['Verification made recall worse', 'Checking an invented "smoke or mist" pulled the drone away and cancelled the patrol that would have seen the intruder. Patrols now resume, and verification only flies where overwatch cannot see.'],
  ['Memory hid a threat', 'A phantom track labelled as the patrol SUV by description absorbed the look-alike pickup. Phantoms can no longer absorb tracks, and identity by description alone earns only partial trust.'],
  ['A fire re-alerted every 10 minutes', 'The incident closed whenever its zone was out of view. Incidents now close only after the zone is seen empty: absence of evidence is not evidence of absence.'],
  ['Owner\'s truck "became" the look-alike', 'During a charging break the parked truck went unseen for 10 minutes. Rule now: a parked vehicle cannot be the one entering unless the gate was out of view long enough for it to leave.'],
  ['A "smarter" verification rule did not pay off', 'Skipping flights to zones already in view: three versions tied within seed-to-seed noise on the 24-hour mission (F1 76.5% to 78.0%). Kept the logically correct one, which flies 35% less.'],
  ['The fire seen 25 minutes late', 'The loading-dock fire starts while the drone is charging; the first look after the break catches it, in every run, about 25 minutes late. (My first analysis said it was never seen: the evaluation window had been copied from the short scenario and ended too early.)'],
  ['One fire, two incidents', 'Found by reading this mission\'s alerts one by one, not by a metric (both halves matched the real fire). The first caption put the smoke at the parking lot; the incident closed when the parking lot was seen empty, and the loading-dock fire opened a second one. Incidents now judge closure where the subject is, and a fire records its corrected location.'],
  ['A parked intruder "re-entered"', 'The look-alike pickup parked out of view; its incident closed because the driveway was empty, and its drive out was alerted as a new entry. A vehicle that has not been seen leaving now keeps its incident open. On the held-out 24-hour runs precision rose from 88.0% to 89.4%.'],
  ['Two workers ran slower than one', 'One agent process already uses about 1.6 of the 2 cores (V8 background threads). With one core per agent, 2 shards ran 1.3 to 1.5 times faster across two runs.'],
];
async function renderLab() {
  if (S.labDone) return; S.labDone = true;
  let X;
  try { X = await (await fetch('data/experiments.json')).json(); } catch { $('labp').textContent = 'Experiment results could not be loaded.'; return; }
  const b = X.main.overall.baseline; const m = X.main.overall.improved;
  $('labp').textContent = `Nine labelled scenarios × 20 test seeds that were never used for tuning (${X.testSeeds[0]}–${X.testSeeds[X.testSeeds.length - 1]}), camera noise ${X.sigma}: ${Math.round(b.falseAlerts / b.falseAlertsPerHour)} simulated hours per agent. The baseline is a careful literal reading of the brief (stateless per-frame rules, a 60 s duplicate filter, an exact-plate whitelist) using the same caption parser.`;
  const kp = [
    ['F1 (balance of precision and recall)', pct(m.f1), `baseline ${pct(b.f1)}`],
    ['False alarms per hour', m.falseAlertsPerHour.toFixed(2), `baseline ${b.falseAlertsPerHour.toFixed(1)} (${b.falseAlerts.toLocaleString()} → ${m.falseAlerts} in total)`],
    ['Vehicle entries counted exactly', pct(m.countExactRate), `baseline ${pct(b.countExactRate)}`],
    ['Alerts per real incident', m.alertsPerIncident.toFixed(1), `baseline ${b.alertsPerIncident.toFixed(1)}; median time to alert ${m.latencyMedian} s vs ${b.latencyMedian} s`],
  ];
  $('kpis').innerHTML = kp.map(([k, v, s]) => `<div class="card kpi"><small>${k}</small><div class="v">${v}</div><div class="b">${esc(s)}</div></div>`).join('');
  // Noise chart.
  const svg = $('noisechart'); const W = svg.clientWidth || 520; const H = 240; svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const L = 40; const R = W - 118; const T = 14; const B = H - 34;
  const x = (s) => L + (s / 1) * (R - L); const y = (v) => B - v * (B - T);
  const line = (arr, col) => `<polyline points="${arr.map((p) => `${x(p.sigma)},${y(p.f1)}`).join(' ')}" fill="none" stroke="${col}" stroke-width="2.5"/>` + arr.map((p) => `<circle cx="${x(p.sigma)}" cy="${y(p.f1)}" r="3.5" fill="${col}"><title>noise ${p.sigma}: F1 ${pct(p.f1)}</title></circle>`).join('');
  const nb = X.noise.baseline; const ni = X.noise.improved;
  svg.innerHTML = [0, 0.25, 0.5, 0.75, 1].map((v) => `<line x1="${L}" x2="${R}" y1="${y(v)}" y2="${y(v)}" stroke="#223150"/><text x="${L - 6}" y="${y(v) + 4}" font-size="11" fill="#93a1ba" text-anchor="end">${v * 100}%</text>`).join('') +
    X.noise.levels.map((s) => `<text x="${x(s)}" y="${B + 16}" font-size="11" fill="#93a1ba" text-anchor="middle">${s}</text>`).join('') +
    `<text x="${(L + R) / 2}" y="${H - 2}" font-size="11" fill="#93a1ba" text-anchor="middle">camera noise (0 = perfect, 1 = very noisy)</text>` +
    line(nb, '#64748b') + line(ni, '#4c8dff') +
    `<text x="${R + 6}" y="${y(ni[ni.length - 1].f1) + 4}" font-size="12" fill="#4c8dff" font-weight="700">Agent ${pct(ni[ni.length - 1].f1)}</text><text x="${R + 6}" y="${y(nb[nb.length - 1].f1) + 4}" font-size="12" fill="#93a1ba" font-weight="700">Baseline ${pct(nb[nb.length - 1].f1)}</text>`;
  // Ablations.
  $('abl').innerHTML = X.ablations.map((a, k) => `<div class="${k ? '' : 'full'}"><span>${esc(a.name)}</span><i style="width:${(a.f1 * 100).toFixed(1)}%"></i><b>${pct(a.f1)}</b><span class="muted">${a.falseAlerts} FA</span></div>`).join('');
  // Per scenario.
  $('perscn').innerHTML = `<thead><tr><th>Scenario</th><th>F1</th><th>False alarms</th><th>Recall</th><th>Entries exact</th></tr></thead><tbody>` + SUITE.map((k) => {
    const s = X.main.perScenario[k]; const noInc = !s.improved.incidents;
    return `<tr><td>${esc(s.title)}</td><td>${noInc ? '<span class="dim">no incidents</span>' : `${pct(s.baseline.f1)} → <b>${pct(s.improved.f1)}</b>`}</td><td>${s.baseline.falseAlerts} → <b>${s.improved.falseAlerts}</b></td><td>${noInc ? '' : `${pct(s.baseline.recall)} → <b>${pct(s.improved.recall)}</b>`}</td><td>${s.improved.countExactRate === null ? '' : `${pct(s.baseline.countExactRate)} → <b>${pct(s.improved.countExactRate)}</b>`}</td></tr>`;
  }).join('') + '</tbody>';
  $('thr').innerHTML = `<thead><tr><th>Threshold</th><th>Loiterers caught</th><th>Median time to alert</th><th>False person alerts</th></tr></thead><tbody>` + X.threshold.map((r) => `<tr${r.loiterNight === 90 ? ' style="background:var(--panel2)"' : ''}><td>${r.loiterNight} s${r.loiterNight === 90 ? ' (default)' : ''}</td><td>${pct(r.loiterRecall)}</td><td>${r.loiterLatencyMedian} s</td><td>${r.falsePersonAlerts}</td></tr>`).join('') + '</tbody>';
  const lb = X.longHorizon.baseline; const li = X.longHorizon.improved;
  $('lh').innerHTML = `<p style="font-size:14px;margin:0">On the continuous 24-hour mission (10 test seeds) the agent's F1 is <b>${pct(li.f1)}</b> against ${pct(lb.f1)} for the baseline, with ${li.falseAlertsPerHour.toFixed(2)} false alarms per hour against ${lb.falseAlertsPerHour.toFixed(1)}. Recall is the weak spot: <b>${pct(li.recall)}</b> (${pct(li.recallObservable)} of incidents that were ever in view), because incidents during charging breaks are never seen and identity drift builds up over a day. Entries exact: ${pct(li.countExactRate)}.</p>`;
  $('fails').innerHTML = FAILS.map(([a, b2]) => `<li><b>${esc(a)}</b>${esc(b2)}</li>`).join('');
  $('lscn').innerHTML = [...SUITE, 'full_day'].map((k) => `<option value="${k}">${esc(SCENARIOS[k].title)}</option>`).join('');
  $('ltoggles').innerHTML = Object.keys(DEFAULT_FEATURES).map((k) => `<label class="tg"><input type="checkbox" data-feat="${k}" checked> ${esc({ hysteresis: 'Confirmation', stitching: 'Stitching', crossChecks: 'Cross-checks', familiarity: 'Owner register', verification: 'Active verification', costAware: 'Cost-aware verification', context: 'Context in risk' }[k] || k)}</label>`).join('');
}
async function runLab() {
  const key = $('lscn').value; const n = Math.max(1, Math.min(30, +$('lseeds').value || 5)); const s0 = +$('lseed0').value || 1001; const sigma = +$('lsig').value;
  const features = {}; document.querySelectorAll('[data-feat]').forEach((c) => { features[c.dataset.feat] = c.checked; });
  const thresholds = { loiterNight: +$('lloiter').value || 90 };
  $('lrun').disabled = true;
  const agg = { baseline: [], improved: [] };
  for (let i = 0; i < n; i++) {
    $('lout').innerHTML = `<p class="muted">Running seed ${s0 + i} (${i + 1} of ${n})…</p>`; await tick();
    agg.baseline.push(runAgent('baseline', key, { seed: s0 + i, sigma }).metrics);
    agg.improved.push(runAgent('improved', key, { seed: s0 + i, sigma, features, thresholds }).metrics);
  }
  const sum = (ms) => {
    let al = 0, fa = 0, inc = 0, det = 0, ce = 0, ct = 0, h = 0;
    for (const m of ms) { al += m.alerts; fa += m.falseAlerts; inc += m.incidents.length; det += m.incidents.filter((x) => x.detected).length; ce += m.countsExact; ct += m.countsTotal; h += m.hours; }
    const P = al ? (al - fa) / al : 1; const R = inc ? det / inc : 1;
    return { P, R, F: P + R ? (2 * P * R) / (P + R) : 0, fa, fah: fa / h, cnt: ct ? ce / ct : null, inc, det, al };
  };
  const B = sum(agg.baseline); const I = sum(agg.improved);
  $('lout').innerHTML = `<div class="scroll"><table class="t"><thead><tr><th></th><th>Alerts</th><th>False</th><th>Precision</th><th>Recall</th><th>F1</th><th>Entries exact</th></tr></thead><tbody>
    <tr><td>Baseline</td><td>${B.al}</td><td>${B.fa}</td><td>${pct(B.P)}</td><td>${pct(B.R)}</td><td>${pct(B.F)}</td><td>${pct(B.cnt)}</td></tr>
    <tr><td><b>Agent</b></td><td>${I.al}</td><td>${I.fa}</td><td>${pct(I.P)}</td><td>${pct(I.R)}</td><td><b>${pct(I.F)}</b></td><td>${pct(I.cnt)}</td></tr></tbody></table></div>
    <p class="sample">${n} seed${n === 1 ? '' : 's'} from ${s0}, ${B.inc} scripted incidents, noise ${sigma}. Seeds you pick here were not used for tuning unless they are 1, 2–12, 101–120 or 201–220.</p>`;
  $('lrun').disabled = false;
}

// ---------- scale ----------
async function renderScale() {
  if (S.scaleDone) return; S.scaleDone = true;
  let B;
  try { B = await (await fetch('data/bench.json')).json(); } catch { return; }
  const best = Math.min(...B.queries.map((q) => q.withIndexMs));
  $('skpis').innerHTML = [
    ['Frames indexed per second', B.index.framesPerSecond.toLocaleString(), `${(B.index.frames / 1e6).toFixed(0)} M frames from ${B.index.sites * B.index.dronesPerSite} drones on ${B.index.sites} sites in ${B.index.ingestSeconds} s`],
    ['Typical query at 1 M frames', `${best} ms`, `with composite indexes; up to ${Math.max(...B.queries.map((q) => q.speedup))}× faster than without`],
    ['Agent frames per second', B.agent.framesPerSecond.toLocaleString(), `one core; a 24-hour mission in ${B.agent.seconds} s`],
    ['Memory for a 24-hour mission', `${B.agent.heapMegabytes} MB`, `${B.agent.tracksCreated} tracks created, ${B.agent.tracksLiveAtEnd} live at the end`],
  ].map(([k, v, s]) => `<div class="card kpi"><small>${k}</small><div class="v">${v}</div><div class="b">${esc(s)}</div></div>`).join('');
  const mx = Math.log10(Math.max(B.textSearch.countAll.likeMs, ...B.queries.map((q) => q.withoutIndexMs)) * 2.5); const mn = Math.log10(0.01);
  const w = (ms) => `${((Math.log10(Math.max(0.01, ms)) - mn) / (mx - mn)) * 100}%`;
  $('qbars').innerHTML = B.queries.map((q) => `<div><b>${esc(q.name)}</b> <span class="muted">${q.rows} rows</span>
    <div class="r"><span>without</span><i style="width:${w(q.withoutIndexMs)};background:#64748b"></i><span>${q.withoutIndexMs} ms</span></div>
    <div class="r"><span>with</span><i style="width:${w(q.withIndexMs)};background:#4c8dff"></i><span>${q.withIndexMs} ms</span></div></div>`).join('') +
    `<div><b>Count frames mentioning "hoodie" (${B.textSearch.countAll.matches.toLocaleString()} matches)</b>
    <div class="r"><span>LIKE scan</span><i style="width:${w(B.textSearch.countAll.likeMs)};background:#64748b"></i><span>${B.textSearch.countAll.likeMs} ms</span></div>
    <div class="r"><span>full-text</span><i style="width:${w(B.textSearch.countAll.ftsMs)};background:#2ad4c0"></i><span>${B.textSearch.countAll.ftsMs} ms</span></div></div>
    <p class="sample">Bar length on a log scale. Database on disk: ${B.index.dbMegabytes} MB; indexes built in ${B.index.buildIndexesSeconds} s.</p>`;
  $('shs').textContent = `${B.sharding.oneCorePerAgent.speedup}×`;
  $('agentperf').innerHTML = `<p style="margin:0 0 8px">The agent (with the simulator) processed ${B.agent.frames.toLocaleString()} frames of a 24-hour mission in ${B.agent.seconds} s on one core, about ${B.agent.realTimeFactor.toLocaleString()}× faster than real time at one frame every 10 s. Of ${B.agent.tracksCreated} tracks created, ${B.agent.tracksMergedOrDismissed} were merged or dismissed and ${B.agent.tracksLiveAtEnd} were live at the end.</p>
    <p style="margin:0">Sharding, measured honestly: with default settings two worker processes were <b>slower</b> (${B.sharding.defaultV8.speedup}×), because one agent already keeps about 1.6 of the 2 cores busy with V8's background compilation and garbage collection. Pinned to one core per agent, 2 shards ran <b>${B.sharding.oneCorePerAgent.speedup}×</b> faster.</p>`;
  $('arch').innerHTML = archSvg();
}
function box(x, y, w, h, title, sub, col = '#4c8dff') { return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="#16213a" stroke="${col}" stroke-width="1.2"/><text x="${x + w / 2}" y="${y + h / 2 - (sub ? 3 : -4)}" text-anchor="middle" font-size="12" font-weight="700" fill="#e9eef7" font-family="Manrope, system-ui, sans-serif">${title}</text>${sub ? `<text x="${x + w / 2}" y="${y + h / 2 + 12}" text-anchor="middle" font-size="10" fill="#93a1ba" font-family="Manrope, system-ui, sans-serif">${sub}</text>` : ''}`; }
function arrow(x1, y1, x2, y2) { return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#62708a" stroke-width="1.3" marker-end="url(#ah)"/>`; }
function archSvg() {
  return `<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#62708a"/></marker></defs>
  ${box(8, 20, 112, 46, 'Docks + drones', 'site 1 … site N')}${box(8, 120, 112, 46, 'Edge perception', 'VLM captions at dock', '#2ad4c0')}${box(8, 220, 112, 46, 'Telemetry', 'position, battery, link')}
  ${arrow(64, 66, 64, 118)}${arrow(120, 143, 166, 143)}${arrow(120, 243, 166, 160)}
  ${box(168, 118, 120, 52, 'Stream, keyed by', 'site / drone', '#a78bfa')}
  ${arrow(288, 134, 332, 70)}${arrow(288, 144, 332, 144)}${arrow(288, 154, 332, 222)}
  ${box(334, 44, 178, 50, 'Agent per drone', 'memory, checks, risk (sharded)')}${box(334, 118, 178, 50, 'Index per site and day', 'SQLite now; partitioned DB later', '#2ad4c0')}${box(334, 196, 178, 50, 'Incidents and alerts', 'push, SMS, operator console', '#ff9a3c')}
  ${arrow(423, 94, 423, 116)}${arrow(423, 168, 423, 194)}
  <text x="260" y="292" text-anchor="middle" font-size="10.5" fill="#93a1ba" font-family="Manrope, system-ui, sans-serif">Only text and telemetry leave the site (about 100 bytes per frame); video stays at the edge.</text>`;
}

// ---------- method ----------
function renderMethod() {
  const steps = [['Drone + dock', 'telemetry'], ['Camera', 'captions'], ['Parser', 'detections'], ['Cross-checks', 'frozen, GPS, battery'], ['Entity memory', 'tracks, entries'], ['Risk engine', 'factors, priority'], ['Incidents', 'one per subject'], ['Index + Q&A', 'SQLite, FTS']];
  const w = 108; const gap = 14;
  $('pipe').innerHTML = `<defs><marker id="ah2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#62708a"/></marker></defs>` + steps.map(([a, b], i) => {
    const x = 6 + i * (w + gap);
    return `<rect x="${x}" y="40" width="${w}" height="64" rx="10" fill="#16213a" stroke="${i === 4 || i === 5 ? '#2ad4c0' : '#4c8dff'}" stroke-width="1.3"/><text x="${x + w / 2}" y="68" text-anchor="middle" font-size="14" font-weight="700" fill="#e9eef7" font-family="Manrope, system-ui, sans-serif">${a}</text><text x="${x + w / 2}" y="88" text-anchor="middle" font-size="11.5" fill="#93a1ba" font-family="Manrope, system-ui, sans-serif">${b}</text>${i < steps.length - 1 ? `<line x1="${x + w}" y1="72" x2="${x + w + gap - 1}" y2="72" stroke="#62708a" stroke-width="1.5" marker-end="url(#ah2)"/>` : ''}`;
  }).join('') + `<path d="M${6 + 5 * (w + gap) + w / 2},104 C ${6 + 5 * (w + gap) + w / 2},170 ${6 + w / 2},170 ${6 + w / 2},106" fill="none" stroke="#a78bfa" stroke-width="1.5" stroke-dasharray="5 4" marker-end="url(#ah2)"/><text x="${6 + 2.5 * (w + gap) + w / 2}" y="186" text-anchor="middle" font-size="13" fill="#c4b5fd" font-family="Manrope, system-ui, sans-serif">Active verification: the agent re-tasks the drone (look again, read a plate, search, return to dock)</text>`;
}

// ---------- what-if ----------
async function whatIf(kind) {
  if (!S.run) return;
  const base = typeof S.run.scn === 'string' ? SCENARIOS[S.run.scn] : S.run.scn;
  const t = S.times[S.idx]; const c = (d) => fmtTime(t + d).slice(-8);
  const A = (path, kindX, attrs, id) => ({ id, kind: kindX, attrs, path });
  let actor = null; let inc = null; let fault = null;
  if (kind === 'intruder') { actor = A([[c(0), 'north_fence', 'crouching'], [c(30), 'north_fence', 'climbing'], [c(60), 'back_yard', 'running'], [c(150), 'loading_dock', 'trying_door'], [c(300), 'back_yard', 'running'], [c(360), 'north_fence', 'climbing'], [c(400), null]], 'person', { attire: 'dark clothing' }, 'whatif:intruder'); inc = { type: 'intrusion', start: c(30), end: c(400), minPriority: 'P1' }; }
  if (kind === 'loiter') { actor = A([[c(0), 'main_gate', 'standing'], [c(120), 'main_gate', 'pacing'], [c(300), 'perimeter_road', 'walking'], [c(330), null]], 'person', { attire: 'a grey hoodie' }, 'whatif:loiterer'); inc = { type: 'loitering', start: c(0), end: c(300), minPriority: 'P3' }; }
  if (kind === 'smoke') { actor = A([[c(0), 'loading_dock', 'thin'], [c(180), 'loading_dock', 'thick'], [c(360), 'loading_dock', 'flames'], [c(900), null]], 'hazard', { hazard: 'fire' }, 'whatif:fire'); inc = { type: 'fire', start: c(0), end: c(900), minPriority: 'P1' }; }
  if (kind === 'tailgate') { actor = A([[c(-20), 'perimeter_road', 'driving'], [c(0), 'main_gate', 'entering'], [c(20), 'driveway', 'driving'], [c(50), 'parking_lot', 'parked'], [c(600), 'driveway', 'driving'], [c(620), 'main_gate', 'exiting'], [c(640), 'perimeter_road', 'driving'], [c(660), null]], 'vehicle', { color: 'red', subtype: 'sedan', make: 'hyundai', plate: 'DL8CAF0001' }, 'whatif:car'); inc = { type: 'suspicious_vehicle', start: c(0), end: c(600), minPriority: 'P3' }; }
  if (kind === 'freeze') { fault = { type: 'freeze', start: c(0), end: c(180) }; inc = { type: 'sensor_integrity', start: c(0), end: c(180), minPriority: 'P3', note: 'frozen feed' }; }
  const scn = { ...base, actors: actor ? [...base.actors, actor] : base.actors, incidents: [...base.incidents, { id: 'WHATIF', zone: null, actor: actor?.id || null, ...inc }],
    mission: { ...(base.mission || {}), faults: [...(base.mission?.faults || []), ...(fault ? [fault] : [])] } };
  const before = new Set(S.run.agent.alerts.map((a) => a.message));
  const keepT = t;
  $('wiout').textContent = 'Re-running the mission with the new event…';
  await load(S.run.key, S.run.seed, S.run.sigma, scn);
  S.run.scn = scn;
  const gi = S.run.metrics.incidents.find((x) => x.id === 'WHATIF');
  const fresh = S.run.agent.alerts.filter((a) => !before.has(a.message) && a.t >= keepT - 30);
  S.idx = frameIndexAt(keepT); renderLive();
  $('wiout').innerHTML = gi?.detected
    ? `Detected. First alert ${Math.round(gi.latency)} s after the event started (best priority ${esc(gi.bestPriority)}). New alerts: ${fresh.slice(0, 4).map((a) => `<span class="pill ${a.priority}">${a.priority}</span> ${esc(a.message)}`).join(' ')}`
    : `Not alerted. ${gi && gi.seenShare === 0 && actor ? 'The event was never in the camera\'s view (the drone was elsewhere or charging), which is exactly the coverage gap a second drone or staggered charging would close.' : kind === 'loiter' ? 'During business hours the loitering threshold is 10 minutes, so a 5-minute visit is not alarming.' : kind === 'tailgate' ? 'In business hours an unknown car entering scores below the alert line and is logged only.' : 'See the reasoning feed for what the agent did.'}`;
}

// ---------- routing, controls, boot ----------
function route() {
  const h = (location.hash || '#live').slice(1);
  const id = ['live', 'incidents', 'index', 'ask', 'lab', 'scale', 'method'].includes(h) ? h : 'live';
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('on', v.id === `v-${id}`));
  document.querySelectorAll('.tabs a').forEach((a) => a.toggleAttribute('aria-current', a.getAttribute('href') === `#${id}`));
  document.querySelectorAll('.tabs a[aria-current]').forEach((a) => a.setAttribute('aria-current', 'page'));
  if (id === 'live') renderLive();
  if (id === 'incidents') renderIncidents();
  if (id === 'index' && S.run) { renderEntities(); if (!$('qres').childElementCount) runQuery(); }
  if (id === 'ask') renderAsk();
  if (id === 'lab') renderLab();
  if (id === 'scale') renderScale();
  if (id === 'method') renderMethod();
}
function renderAll() { renderStatus(); route(); }

function loop(ts) {
  if (S.playing && S.run) {
    const dt = S.lastTs ? (ts - S.lastTs) / 1000 : 0;
    const t = S.times[S.idx] + dt * S.speed;
    const ni = frameIndexAt(t);
    if (ni >= S.times.length - 1) { S.playing = false; $('play').textContent = '▶ Play'; }
    if (ni !== S.idx) { S.idx = ni; if (location.hash === '' || location.hash === '#live') renderLive(); } else S.carry = t;
  }
  S.lastTs = ts;
  requestAnimationFrame(loop);
}

function boot(saved) {
  $('scn').innerHTML = ['full_day', ...SUITE].map((k) => `<option value="${k}">${esc(SCENARIOS[k].title)}</option>`).join('');
  $('qzone').innerHTML = '<option value="">Any</option>' + ZONE_IDS.map((z) => `<option value="${z}">${esc(ZONES[z].name)}</option>`).join('');
  if (saved.scn) $('scn').value = saved.scn; if (saved.seed) $('seed').value = saved.seed; if (saved.sigma !== undefined) $('sigma').value = String(saved.sigma);
  $('run').onclick = () => { $('wiout').textContent = ''; load($('scn').value, +$('seed').value || 1, +$('sigma').value); };
  $('play').onclick = () => { S.playing = !S.playing; $('play').textContent = S.playing ? '⏸ Pause' : '▶ Play'; S.lastTs = 0; };
  $('speed').onchange = (e) => { S.speed = +e.target.value; };
  const jump = (dir) => { if (!S.run) return; const t = S.times[S.idx]; const al = S.run.agent.alerts; const a = dir > 0 ? al.find((x) => x.t > t + 1) : [...al].reverse().find((x) => x.t < t - 1); if (a) { S.idx = frameIndexAt(a.t); renderLive(); } };
  $('prev').onclick = () => jump(-1); $('next').onclick = () => jump(1);
  $('truth').onchange = (e) => { S.truth = e.target.checked; drawMap(); };
  let drag = false;
  $('tl').addEventListener('pointerdown', (e) => { drag = true; $('tl').setPointerCapture(e.pointerId); seekFromEvent(e); });
  $('tl').addEventListener('pointermove', (e) => { if (drag) seekFromEvent(e); });
  $('tl').addEventListener('pointerup', () => { drag = false; });
  addEventListener('keydown', (e) => { if (e.target.matches('input,select,textarea') || !S.run) return; if (e.key === 'ArrowRight') { S.idx = Math.min(S.times.length - 1, S.idx + 1); renderLive(); } if (e.key === 'ArrowLeft') { S.idx = Math.max(0, S.idx - 1); renderLive(); } });
  document.addEventListener('click', (e) => {
    const inc = e.target.closest('[data-inc]'); if (inc) { S.sel = inc.dataset.inc; location.hash = '#incidents'; return; }
    const sel = e.target.closest('[data-sel]'); if (sel) { S.sel = sel.dataset.sel; renderIncidents(); return; }
    const jp = e.target.closest('[data-jump]'); if (jp) { S.idx = frameIndexAt(+jp.dataset.jump); location.hash = '#live'; renderLive(); return; }
    const en = e.target.closest('[data-ent]'); if (en) { showEntity(en.dataset.ent); return; }
    const q = e.target.closest('[data-q]'); if (q) { ask(q.dataset.q); return; }
    const wi = e.target.closest('[data-wi]'); if (wi) { whatIf(wi.dataset.wi); }
  });
  $('qrun').onclick = runQuery;
  $('askf').addEventListener('submit', (e) => { e.preventDefault(); const v = $('askq').value; $('askq').value = ''; ask(v); });
  $('lrun').onclick = runLab;
  addEventListener('hashchange', route);
  new ResizeObserver(() => { if (S.run) drawTimeline(); }).observe($('tl'));
  window.claude?.hot?.snapshot?.(() => ({ scn: $('scn').value, seed: +$('seed').value, sigma: +$('sigma').value }));
  requestAnimationFrame(loop);
  route();
  load($('scn').value, +$('seed').value || 35, +$('sigma').value);
  (async () => { try { const s = await window.claude?.use?.('sample'); if (s) { sample = s; $('llmrow').style.display = 'flex'; } } catch { /* not available */ } })();
}
if (window.claude?.hot?.ready) window.claude.hot.ready(boot); else boot(window.claude?.hot?.data ?? {});
}
