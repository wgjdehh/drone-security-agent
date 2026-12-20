// Small shared helpers: seeded randomness and clock formatting.
// Every simulation run is reproducible from its seed, so experiments can be re-run exactly.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick(rand, arr) {
  return arr[Math.floor(rand() * arr.length) % arr.length];
}

// Seconds since midnight of day 0 -> "HH:MM:SS" (days beyond 0 shown as "D+1 HH:MM:SS").
export function fmtTime(t) {
  const day = Math.floor(t / 86400);
  const s = ((t % 86400) + 86400) % 86400;
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(Math.floor(s % 60)).padStart(2, '0');
  return (day > 0 ? `D+${day} ` : '') + `${hh}:${mm}:${ss}`;
}

export function fmtHM(t) {
  return fmtTime(t).slice(-8, -3);
}

// "HH:MM" or "HH:MM:SS" -> seconds since midnight.
export function parseClock(str) {
  const parts = String(str).trim().split(':').map(Number);
  const [h, m = 0, s = 0] = parts;
  return h * 3600 + m * 60 + s;
}

export function secondOfDay(t) {
  return ((t % 86400) + 86400) % 86400;
}

export function clamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

export function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function round(x, d = 2) {
  const k = 10 ** d;
  return Math.round(x * k) / k;
}
