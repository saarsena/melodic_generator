// Smoke test for the shared engines (src/engine.ts, src/attractors.ts).
// Run with: npx tsx test-engine.mjs
import {
  generate, SCALES, PRESETS, DUR_STATES, mapLiveScale,
  attractorGenerate, ATTRACTORS, orbitXY,
} from "./src/engines.js";

let failures = 0;
function check(name, cond) {
  if (!cond) { failures++; console.error("FAIL:", name); }
  else console.log("ok:", name);
}

function baseParams(overrides = {}) {
  return {
    root: 2,
    scale: "Dorian",
    matrix: PRESETS.Stepwise(SCALES["Dorian"].length),
    durWeights: DUR_STATES.map((d) => d.defaultWeight),
    inertia: 30,
    restPct: 10,
    velHum: 8,
    octLow: 2,
    octHigh: 4,
    seed: 12345,
    lengthBeats: 16,
    ...overrides,
  };
}

// 1. Determinism
const a = generate(baseParams());
const b = generate(baseParams());
check("same seed -> identical output", JSON.stringify(a) === JSON.stringify(b));
check("produces notes", a.length > 0);

// 2. Different seed -> different output
const c = generate(baseParams({ seed: 99999 }));
check("different seed -> different output", JSON.stringify(a) !== JSON.stringify(c));

// 3. All notes in scale (D Dorian), within register and clip bounds
const p = baseParams();
const allowedPcs = new Set(SCALES["Dorian"].map((iv) => (p.root + iv) % 12));
const lowBound = 12 * (p.octLow + 2);
const highBound = 12 * (p.octHigh + 2) + 11;
check("Live scale name mapping", mapLiveScale("Major") === "Ionian" &&
  mapLiveScale("Minor") === "Aeolian" && mapLiveScale("Dorian") === "Dorian" &&
  mapLiveScale("Bhairav") === "Ionian" && mapLiveScale("Harmonic Minor") === "Aeolian");
check("all pitches in scale", c.every((n) => allowedPcs.has(n.pitch % 12)));
check("all pitches in register", c.every((n) => n.pitch >= lowBound && n.pitch <= highBound));
check("notes within clip length", c.every((n) => n.startTime >= 0 && n.startTime + n.duration <= p.lengthBeats + 1e-9));
check("velocities in range", c.every((n) => n.velocity >= 1 && n.velocity <= 127));

// 4. Rest probability thins notes out
const dense = generate(baseParams({ restPct: 0 }));
const sparse = generate(baseParams({ restPct: 50 }));
check("rest=50% yields fewer notes than rest=0%", sparse.length < dense.length);

// 5. Each preset works at N=5 and N=7
for (const name of Object.keys(PRESETS)) {
  for (const scale of ["Major Pentatonic", "Ionian"]) {
    const out = generate(baseParams({ scale, matrix: PRESETS[name](SCALES[scale].length) }));
    check(`preset ${name} on ${scale} generates`, out.length > 0);
  }
}

// 6. Drone preset repeats notes more than Jumpy
const drone = generate(baseParams({ scale: "Ionian", matrix: PRESETS.Drone(7) }));
const jumpy = generate(baseParams({ scale: "Ionian", matrix: PRESETS.Jumpy(7) }));
const repeats = (ns) => ns.filter((n, i) => i > 0 && n.pitch === ns[i - 1].pitch).length / ns.length;
check("Drone repeats pitches more than Jumpy", repeats(drone) > repeats(jumpy));

// 7. Fingerprint round-trip: same notes (any order) -> same key; changed notes -> different key
function fingerprint(notes) {
  const canon = notes
    .map((n) => [n.startTime, n.pitch, n.duration, n.velocity ?? 100]
      .map((v) => Math.round(v * 10000) / 10000).join(","))
    .sort()
    .join(";");
  let h = 5381;
  for (let i = 0; i < canon.length; i++) h = ((h * 33) ^ canon.charCodeAt(i)) >>> 0;
  return `${h.toString(16)}-${notes.length}`;
}
const shuffled = [...a].reverse();
check("fingerprint is order-independent", fingerprint(a) === fingerprint(shuffled));
const edited = a.map((n, i) => (i === 0 ? { ...n, pitch: n.pitch + 1 } : n));
check("fingerprint detects edits", fingerprint(a) !== fingerprint(edited));

// 8. Strange attractor engine
function attrParams(overrides = {}) {
  return {
    attractor: "lorenz",
    beatsPerStep: 0.25,
    density: 80,
    snapToScale: false,
    root: 2,
    scale: "Dorian",
    octLow: 2,
    octHigh: 4,
    seed: 12345,
    lengthBeats: 16,
    ...overrides,
  };
}

const at1 = attractorGenerate(attrParams());
const at2 = attractorGenerate(attrParams());
const at3 = attractorGenerate(attrParams({ seed: 99999 }));
check("attractor: same seed -> identical output", JSON.stringify(at1) === JSON.stringify(at2));
check("attractor: produces notes", at1.length > 0);
check("attractor: different seed -> different output", JSON.stringify(at1) !== JSON.stringify(at3));
check("attractor: pitches in register (snap off)",
  at1.every((n) => n.pitch >= lowBound && n.pitch <= highBound));
check("attractor: notes within clip length",
  at1.every((n) => n.startTime >= 0 && n.startTime + n.duration <= 16 + 1e-9));
check("attractor: velocities in range", at1.every((n) => n.velocity >= 1 && n.velocity <= 127));

const snapped = attractorGenerate(attrParams({ snapToScale: true }));
check("attractor: snap-to-scale yields in-scale pitches",
  snapped.every((n) => allowedPcs.has(n.pitch % 12)));

const full = attractorGenerate(attrParams({ density: 100 }));
const thin = attractorGenerate(attrParams({ density: 10 }));
check("attractor: density 100 fills every step", full.length === 16 / 0.25);
check("attractor: density 10 thins notes out", thin.length < full.length);

for (const name of Object.keys(ATTRACTORS)) {
  const out = attractorGenerate(attrParams({ attractor: name }));
  check(`attractor: ${name} generates`, out.length > 0);
  const { pts, isMap } = orbitXY(name, 12345, 500);
  check(`attractor: ${name} orbit preview has finite points`,
    pts.length === 500 && pts.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])) &&
    isMap === ATTRACTORS[name].isMap);
}

process.exit(failures ? 1 : 0);
