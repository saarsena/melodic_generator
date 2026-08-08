// Smoke test for the shared engines (src/engine.ts, src/attractors.ts,
// src/chain.ts, src/harmony.ts).
// Run with: npx tsx test-engine.mjs
import {
  generate, generateDetailed, SCALES, PRESETS, DUR_STATES, mapLiveScale,
  attractorGenerate, ATTRACTORS, orbitXY,
  buildModel, drawFrom, parseProgression, parseRomanToken, segmentAtBeat,
  generateDrums, generateDrumsDetailed, GM_DRUM_VOICES, MAX_DRUM_VOICES,
  chooseVoices, defaultVoice,
  GRID_OPTIONS, DEFAULT_GRID_BEATS, nearestGrid, gridLabel, isMultipleOf,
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
  mapLiveScale("Bhairav") === "Ionian" &&
  // Harmonic/Melodic Minor and Blues are real scales now, so they map to
  // themselves rather than being flattened onto Aeolian.
  mapLiveScale("Harmonic Minor") === "Harmonic Minor" &&
  mapLiveScale("Melodic Minor") === "Melodic Minor");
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

// 9. Constrained chain core (src/chain.ts)
{
  const rng = () => 0.5;
  const uniform = () => 1;

  // Wrap matrix: MT[0] is the cyclic re-entry row. The Max prototype divides by
  // the row sum without guarding it, so a predecessor with no weight into any
  // entry state fills its row with NaN and drawFrom then silently returns the
  // same index forever. Every row must be a real distribution or all-zero.
  const gated = buildModel(4, 6, (p) => (p === 0 ? [0, 1] : [0, 1, 2, 3]),
    // Index 3 can reach nothing at the wrap, which is what triggers the bug.
    (a, b) => (a === 3 && (b === 0 || b === 1) ? 0 : 1));
  check("chain: unsatisfiable-free model builds", gated !== null);
  let nan = false, badRow = false;
  for (const v of gated.P0) if (!Number.isFinite(v)) nan = true;
  for (const rows of gated.MT) {
    for (const row of rows) {
      let sum = 0;
      for (const v of row) {
        if (!Number.isFinite(v)) nan = true;
        sum += v;
      }
      if (Math.abs(sum) > 1e-9 && Math.abs(sum - 1) > 1e-9) badRow = true;
    }
  }
  check("chain: no NaN anywhere in P0 or MT", !nan);
  check("chain: every row sums to 1 or is all-zero", !badRow);

  check("chain: returns null when nothing is allowed anywhere",
    buildModel(3, 4, () => [0, 1, 2], () => 0) === null);
  check("chain: drawFrom reports an empty row", drawFrom(new Float64Array(4), rng) === -1);
  check("chain: drawFrom stays inside the row",
    [0, 1, 2].includes(drawFrom([1, 1, 1], rng)));

  // A constraint at the last position must reshape the earlier ones: that is
  // the whole point of the right-to-left renormalization.
  const pinned = buildModel(3, 3, (p) => (p === 2 ? [2] : [0, 1, 2]), uniform);
  check("chain: a late constraint is reachable from every entry state",
    pinned !== null && pinned.MT[2].every((row) => row[2] === 1));
}

// 10. Roman numerals and progressions (src/harmony.ts)
{
  const ionian = SCALES["Ionian"];
  const chord = (tok, sevenths = false) => {
    const r = parseRomanToken(tok, ionian, 0, sevenths);
    return "error" in r ? "ERR" : r.intervals.map((iv) => (r.rootPc + iv) % 12).sort((a, b) => a - b).join(",");
  };
  check("harmony: I is C major", chord("I") === "0,4,7");
  check("harmony: ii7 is D minor 7", chord("ii7") === "0,2,5,9");
  check("harmony: V7 is G dominant 7", chord("V7") === "2,5,7,11");
  check("harmony: bare vii is diatonically diminished", chord("vii") === "2,5,11");
  check("harmony: bVII takes the flattened root", chord("bVII") === "2,5,10");
  check("harmony: sevenths flag thickens bare numerals", chord("I", true) === "0,4,7,11");
  check("harmony: bad token is reported, not thrown", chord("Vqqq") === "ERR");

  const even = parseProgression("ii7 V7 Imaj7 vi", ionian, 0, 16, {});
  check("harmony: unweighted chords split the clip evenly",
    even.segments.length === 4 && even.segments.every((s, i) =>
      Math.abs(s.startBeat - i * 4) < 1e-9 && Math.abs(s.endBeat - (i + 1) * 4) < 1e-9));
  const weighted = parseProgression("Imaj7:2 V7:1 vi:1", ionian, 0, 16, {});
  check("harmony: bar counts weight the split",
    Math.abs(weighted.segments[0].endBeat - 8) < 1e-9 &&
    Math.abs(weighted.segments[2].endBeat - 16) < 1e-9);
  check("harmony: segments always fill the clip exactly",
    parseProgression("I V vi", ionian, 0, 16, {}).segments.at(-1).endBeat === 16);
  check("harmony: bad bar count is reported",
    "error" in parseProgression("I:zero V", ionian, 0, 16, {}));
}

// 11. Progression, anchors and déjà vu through the engine
{
  const harmonic = (o) => baseParams({ scale: "Ionian", root: 0, matrix: PRESETS.Stepwise(7), ...o });
  const prog = "ii7 V7 Imaj7 vi";
  const segs = parseProgression(prog, SCALES["Ionian"], 0, 16, {}).segments;

  // Chord conformance: with chordTonesOnly every note belongs to the chord
  // sounding at its own start time, which is the position-dependent alphabet.
  let offChord = 0, produced = 0;
  for (let s = 0; s < 20; s++) {
    const r = generateDetailed(harmonic({ seed: 700 + s, progression: prog, chordTonesOnly: true }));
    produced += r.notes.length;
    for (const n of r.notes) {
      if (!segmentAtBeat(segs, n.startTime).chordPcs.has(n.pitch % 12)) offChord++;
    }
  }
  check("engine: chordTonesOnly keeps every note in its own chord", produced > 0 && offChord === 0);

  // Anchors: the note nearest each pinned beat must carry the pinned class.
  let anchored = 0, anchorTotal = 0;
  for (let s = 0; s < 20; s++) {
    const notes = generateDetailed(harmonic({ seed: 800 + s, anchors: "1:C 3:G" })).notes;
    for (const [beat, pc] of [[0, 0], [8, 7]]) {
      let best = null, bestD = Infinity;
      for (const n of notes) {
        const d = Math.abs(n.startTime - beat);
        if (d < bestD) { bestD = d; best = n; }
      }
      if (best) { anchorTotal++; if (best.pitch % 12 === pc) anchored++; }
    }
  }
  check("engine: anchored notes carry the pinned pitch class",
    anchorTotal > 0 && anchored === anchorTotal);

  // Rhythm and pitch run off separate PRNG streams, so harmony controls must
  // not disturb the groove at all.
  const groove = (o) => generate(harmonic(o)).map((n) => `${n.startTime}:${n.duration}:${n.velocity}`).join("|");
  check("engine: harmony changes leave the rhythm untouched",
    groove({}) === groove({ progression: prog, chordWeight: 9, voiceLeading: 0, dejaVuChance: 40 }));
  check("engine: matrix changes leave the rhythm untouched",
    groove({}) === groove({ matrix: PRESETS.Jumpy(7) }));

  // Déjà vu recurrence, averaged: a single seed is too noisy to assert on.
  const distinct = (o) => {
    let total = 0;
    for (let s = 0; s < 20; s++) {
      total += new Set(generate(harmonic({ seed: 900 + s, ...o })).map((n) => n.pitch)).size;
    }
    return total / 20;
  };
  check("engine: déjà vu narrows the pitch vocabulary",
    distinct({ dejaVuChance: 70, dejaVuLookback: 3 }) < distinct({ dejaVuChance: 0 }));

  // Determinism must survive every new control being active at once.
  const loaded = {
    progression: prog, anchors: "1:C 3:G", chordWeight: 7, voiceLeading: 70,
    dejaVuChance: 40, dejaVuLookback: 5, sevenths: true,
  };
  check("engine: determinism holds with all controls active",
    JSON.stringify(generate(harmonic(loaded))) === JSON.stringify(generate(harmonic(loaded))));
  check("engine: a different seed still changes the melody",
    JSON.stringify(generate(harmonic(loaded))) !==
    JSON.stringify(generate(harmonic({ ...loaded, seed: 4242 }))));

  // Unsatisfiable constraints are reported and relaxed, never silently obeyed
  // and never left as an empty clip.
  const impossible = generateDetailed(harmonic({
    progression: "I", chordTonesOnly: true, anchors: "1:D",
  }));
  check("engine: impossible constraints are explained", typeof impossible.warning === "string");
  check("engine: impossible constraints still yield a melody", impossible.notes.length > 0);
  check("engine: a bad chord token is reported to the user",
    (generateDetailed(harmonic({ progression: "ii7 Vqqq" })).warning || "").includes("Vqqq"));
  check("engine: a clean setup reports no warning",
    generateDetailed(harmonic({ progression: prog })).warning === null);
}

// 12. Live's own scale intervals override the named scale
{
  const hirajoshi = [0, 2, 3, 7, 8];
  const used = new Set();
  for (let s = 0; s < 20; s++) {
    for (const n of generate(baseParams({
      seed: 600 + s, root: 2, scale: "Ionian", scaleIntervals: hirajoshi,
      matrix: PRESETS.Stepwise(7), octLow: 2, octHigh: 4,
    }))) used.add(n.pitch % 12);
  }
  const expected = new Set(hirajoshi.map((iv) => (2 + iv) % 12));
  check("engine: scaleIntervals overrides the named scale",
    used.size > 0 && [...used].every((pc) => expected.has(pc)));
  check("engine: scaleIntervals reaches the whole scale",
    [...expected].every((pc) => used.has(pc)));
}

// 13. Drum engine (src/drums.ts)
{
  const kit = () => [
    { note: 36, label: "Kick", density: 62, probability: 100 },
    { note: 38, label: "Snare", density: 40, probability: 100 },
    { note: 42, label: "Closed Hat", density: 78, probability: 100 },
    { note: 46, label: "Open Hat", density: 14, probability: 100 },
  ];
  const drumParams = (o = {}) => ({
    voices: kit(), beatsPerStep: 0.25, patternBeats: 4, lengthBeats: 16,
    accents: [], cohesion: 25, fillPct: 0, metricalPull: 70,
    dejaVuChance: 0, dejaVuLookback: 4, velHum: 6, seed: 7,
    exactRepeat: false, bakeProbability: true, ...o,
  });
  const stepOf = (n) => Math.round(n.startTime / 0.25);
  const hitsOf = (notes, note) => new Set(notes.filter((n) => n.pitch === note).map(stepOf));

  const plain = generateDrumsDetailed(drumParams());
  check("drums: produces notes", plain.notes.length > 0);
  check("drums: a clean setup reports no warning", plain.warning === null);
  check("drums: every note is one of the voice notes",
    plain.notes.every((n) => kit().some((v) => v.note === n.pitch)));
  check("drums: notes stay inside the clip",
    plain.notes.every((n) => n.startTime >= 0 && n.startTime + n.duration <= 16 + 1e-9));
  check("drums: velocities in range",
    plain.notes.every((n) => n.velocity >= 1 && n.velocity <= 127));

  // Accents are the point of using a constrained chain here at all.
  const accents = ["x.......x.......", "....x.......x...", "o..............."];
  let accentsHeld = true;
  for (let s = 0; s < 20; s++) {
    const notes = generateDrums(drumParams({ seed: s, accents }));
    const kick = hitsOf(notes, 36), snare = hitsOf(notes, 38), hat = hitsOf(notes, 42);
    for (let bar = 0; bar < 4; bar++) {
      const o = bar * 16;
      if (!kick.has(o) || !kick.has(o + 8)) accentsHeld = false;
      if (!snare.has(o + 4) || !snare.has(o + 12)) accentsHeld = false;
      if (hat.has(o)) accentsHeld = false;
    }
  }
  check("drums: forced-on accents always fire, forced-off never do", accentsHeld);

  // A short accent row is cycled, so "x..." fills a bar from one beat.
  const cycled = generateDrums(drumParams({ accents: ["x..."] }));
  check("drums: short accent rows cycle across the pattern",
    [0, 4, 8, 12].every((p) => hitsOf(cycled, 36).has(p)));

  // Density shapes the pattern; it must move only its own voice.
  const kickCount = (d) => {
    let total = 0;
    for (let s = 0; s < 20; s++) {
      const voices = kit();
      voices[0].density = d;
      total += generateDrums(drumParams({ seed: s, voices })).filter((n) => n.pitch === 36).length;
    }
    return total / 20;
  };
  check("drums: density is monotonic", kickCount(15) < kickCount(50) && kickCount(50) < kickCount(90));

  // The prior factorizes over voices, so one voice's density must leave the
  // others alone — otherwise the sliders fight each other.
  const otherVoiceCounts = (kickDensity) => {
    const totals = { 38: 0, 42: 0, 46: 0 };
    for (let s = 0; s < 60; s++) {
      const voices = kit();
      voices[0].density = kickDensity;
      for (const n of generateDrums(drumParams({ seed: s, voices }))) {
        if (n.pitch in totals) totals[n.pitch] += 1;
      }
    }
    return totals;
  };
  const quiet = otherVoiceCounts(15), loud = otherVoiceCounts(90);
  check("drums: one voice's density leaves the others alone",
    [38, 42, 46].every((p) => Math.abs(loud[p] - quiet[p]) < quiet[p] * 0.08));

  // Cohesion controls how much consecutive steps resemble each other.
  const changeRate = (cohesion) => {
    let changes = 0, total = 0;
    for (let s = 0; s < 20; s++) {
      const notes = generateDrums(drumParams({ seed: s, cohesion }));
      const states = new Array(64).fill(0);
      for (const n of notes) {
        const i = kit().findIndex((v) => v.note === n.pitch);
        states[stepOf(n)] |= 1 << i;
      }
      for (let i = 1; i < states.length; i++) { total++; if (states[i] !== states[i - 1]) changes++; }
    }
    return changes / total;
  };
  check("drums: cohesion is monotonic", changeRate(0) > changeRate(50) && changeRate(50) > changeRate(100));

  // Metrical pull is what puts hits on beats rather than spreading them evenly.
  const beatBias = (metricalPull) => {
    let onBeat = 0, onBeatTotal = 0, offBeat = 0, offBeatTotal = 0;
    for (let s = 0; s < 60; s++) {
      const kick = hitsOf(generateDrums(drumParams({ seed: s, metricalPull })), 36);
      for (let p = 0; p < 64; p++) {
        if (p % 4 === 0) { onBeatTotal++; if (kick.has(p)) onBeat++; }
        else if (p % 2 === 1) { offBeatTotal++; if (kick.has(p)) offBeat++; }
      }
    }
    return (onBeat / onBeatTotal) - (offBeat / offBeatTotal);
  };
  check("drums: metrical pull biases hits onto beats", beatBias(100) > beatBias(0) + 0.15);
  check("drums: metrical pull 0 is metrically flat", Math.abs(beatBias(0)) < 0.06);

  // The cyclic walk: a pattern shorter than the clip repeats, and that repeat
  // is the only path in the project that goes through MT[0].
  const barsOf = (notes) => [0, 1, 2, 3].map((b) =>
    notes.filter((n) => n.startTime >= b * 4 && n.startTime < (b + 1) * 4)
      .map((n) => `${(n.startTime - b * 4).toFixed(3)}:${n.pitch}`).sort().join(","));
  check("drums: a short pattern varies across repeats by default",
    new Set(barsOf(generateDrums(drumParams({ patternBeats: 4 })))).size > 1);
  check("drums: exactRepeat tiles one cycle verbatim",
    new Set(barsOf(generateDrums(drumParams({ patternBeats: 4, exactRepeat: true })))).size === 1);

  // The two probability layers must stay independent: gating output must not
  // disturb the walk, so a gated pattern is always a subset of the ungated one.
  const key = (notes) => notes.map((n) => `${n.startTime}:${n.pitch}`);
  const ungated = key(generateDrums(drumParams()));
  const gatedVoices = kit().map((v) => ({ ...v, probability: 40 }));
  const gated = key(generateDrums(drumParams({ voices: gatedVoices })));
  check("drums: gating thins the pattern without reshaping it",
    gated.length < ungated.length && gated.every((k) => ungated.includes(k)));

  const native = generateDrums(drumParams({ voices: gatedVoices, bakeProbability: false }));
  check("drums: native probability keeps every hit", key(native).length === ungated.length);
  check("drums: native probability is written to the notes",
    native.every((n) => Math.abs(n.probability - 0.4) < 1e-9));
  check("drums: baked probability writes no probability field",
    generateDrums(drumParams({ voices: gatedVoices })).every((n) => n.probability === undefined));

  // Determinism, with everything on at once.
  const loaded = {
    accents, cohesion: 70, fillPct: 60, metricalPull: 85,
    dejaVuChance: 40, dejaVuLookback: 8, patternBeats: 8,
  };
  check("drums: determinism holds with all controls active",
    JSON.stringify(generateDrums(drumParams(loaded))) ===
    JSON.stringify(generateDrums(drumParams(loaded))));
  check("drums: a different seed changes the pattern",
    JSON.stringify(generateDrums(drumParams(loaded))) !==
    JSON.stringify(generateDrums(drumParams({ ...loaded, seed: 4242 }))));

  // Fill thickens the tail without saturating it into a solid block.
  const fillHits = (fillPct) => {
    let first = 0, last = 0;
    for (let s = 0; s < 30; s++) {
      const notes = generateDrums(drumParams({ seed: s, patternBeats: 8, fillPct }));
      first += notes.filter((n) => n.startTime < 4).length;
      last += notes.filter((n) => n.startTime >= 4 && n.startTime < 8).length;
    }
    return { first: first / 30, last: last / 30 };
  };
  const noFill = fillHits(0), withFill = fillHits(80);
  check("drums: fill thickens the tail", withFill.last > noFill.last * 1.2);
  check("drums: fill does not saturate every step", withFill.last < 16 * 4 * 0.95);
  check("drums: fill leaves the earlier bars alone",
    Math.abs(withFill.first - noFill.first) < noFill.first * 0.05);

  // Guards.
  check("drums: voice cap is reported",
    (generateDrumsDetailed(drumParams({
      voices: [...kit(), ...kit()].map((v, i) => ({ ...v, note: 36 + i })),
    })).warning || "").includes(String(MAX_DRUM_VOICES)));
  check("drums: no voices is refused with a message",
    generateDrumsDetailed(drumParams({ voices: [] })).warning !== null);
  check("drums: the GM fallback kit is usable",
    generateDrums(drumParams({
      voices: GM_DRUM_VOICES.map((v) => ({ ...v, density: 50, probability: 100 })),
    })).length > 0);

  // Pad selection: a real rack has far more pads than the model can take, so
  // picking the right six by name is what decides whether the defaults are
  // usable. Keyword matching breaks quietly, so pin it down.
  {
    const rack = [
      { note: 36, label: "BD 909" }, { note: 37, label: "Rim" },
      { note: 38, label: "SD Snappy" }, { note: 39, label: "Clap 808" },
      { note: 40, label: "Snare Rim" }, { note: 42, label: "CHH Tight" },
      { note: 44, label: "Pedal Hat" }, { note: 46, label: "OHH Long" },
      { note: 49, label: "Crash" }, { note: 51, label: "Ride Bell" },
      { note: 56, label: "Cowbell" }, { note: 60, label: "Bongo Hi" },
    ];
    const picked = chooseVoices(rack);
    const notes = picked.map((p) => p.note);
    check("drums: pad selection respects the voice cap", picked.length === MAX_DRUM_VOICES);
    check("drums: pad selection is sorted by note",
      notes.every((n, i) => i === 0 || n > notes[i - 1]));
    check("drums: pad selection finds the core kit roles",
      [36, 38, 39, 42, 46].every((n) => notes.includes(n)));

    const small = chooseVoices([{ note: 36, label: "Kick" }, { note: 38, label: "Snare" }]);
    check("drums: pad selection handles a rack smaller than the cap", small.length === 2);
    check("drums: pad selection tolerates unrecognisable names",
      chooseVoices([...Array(9)].map((_, i) => ({ note: 40 + i, label: `Pad ${i}` }))).length
        === MAX_DRUM_VOICES);

    check("drums: kick and hat get different default densities",
      defaultVoice({ note: 36, label: "BD 909" }).density >
      defaultVoice({ note: 46, label: "OHH Long" }).density);
    check("drums: a generic hat still reads as a hat",
      defaultVoice({ note: 42, label: "HiHat" }).density ===
      defaultVoice({ note: 42, label: "CHH Tight" }).density);
    check("drums: every default voice is a usable voice",
      chooseVoices(rack).map(defaultVoice).every((v) =>
        v.density >= 0 && v.density <= 100 && v.probability === 100 && Number.isFinite(v.note)));

    // A crash marks a phrase boundary and a ride keeps time; grouping them gave
    // the crash a timekeeper's density and it fired all over the bar.
    check("drums: a crash is far sparser than a ride",
      defaultVoice({ note: 49, label: "Crash" }).density * 4 <
      defaultVoice({ note: 51, label: "Ride" }).density);

    // The real 909 Core Kit layout, which is what this is tuned against.
    const kit909 = [
      [36, "Bass Drum"], [37, "Rim Shot"], [38, "Snare Drum"], [39, "Hand Clap"],
      [40, "Bass Drum"], [41, "Snare Drum"], [42, "Closed Hi Hat"], [43, "Snare Drum"],
      [44, "Low Tom"], [45, "Mid Tom"], [46, "Open Hi Hat"], [47, "Hi Tom"],
      [48, "Crash"], [49, "Crash"], [50, "Ride"], [51, "Ride"],
    ].map(([note, label]) => ({ note, label }));
    const picked909 = chooseVoices(kit909);
    check("drums: the 909 kit picks kick, snare, clap, both hats and a crash",
      JSON.stringify(picked909.map((p) => p.note)) === JSON.stringify([36, 38, 39, 42, 46, 48]));

    // Voices start with no accents at all; a backbone is something you pin by
    // hand. Check that pinning one on this kit does what it should, since the
    // rack is the one this is tuned against.
    const voices909 = picked909.map(defaultVoice);
    const backbone = ["x.......x.......", "o...x...o...x..."];
    let kickOnOne = 0, snareOnDownbeat = 0;
    for (let s = 0; s < 40; s++) {
      const notes = generateDrums(drumParams({
        seed: s, voices: voices909, accents: backbone, patternBeats: 4, lengthBeats: 4,
      }));
      const at = (pitch, t) => notes.some((n) => n.pitch === pitch && Math.abs(n.startTime - t) < 1e-9);
      if (at(36, 0)) kickOnOne++;
      if (at(38, 0) || at(38, 2)) snareOnDownbeat++;
    }
    check("drums: a pinned kick lands on every downbeat", kickOnOne === 40);
    check("drums: a forced-off snare never lands on 1 or 3", snareOnDownbeat === 0);
  }
}

// ---- 14. The step grid and note length --------------------------------------
{
  // The grid table itself.
  check("grid: every option has a whole number of steps per beat",
    GRID_OPTIONS.every((g) => Math.abs(1 / g.beats - Math.round(1 / g.beats)) < 1e-9));
  check("grid: exact values map to themselves",
    GRID_OPTIONS.every((g) => nearestGrid(g.beats).beats === g.beats));
  check("grid: a quarter-note triplet snaps to a neighbour we offer",
    GRID_OPTIONS.some((g) => g.beats === nearestGrid(2 / 3).beats));
  check("grid: coarser than we offer clamps to 1/4", nearestGrid(8).beats === 1);
  check("grid: finer than we offer clamps to 1/32", nearestGrid(1 / 64).beats === 1 / 8);
  check("grid: nonsense falls back to the default", nearestGrid(0).beats === DEFAULT_GRID_BEATS);
  check("grid: labels round-trip", gridLabel(1 / 3) === "1/8T" && gridLabel(0.25) === "1/16");
  check("grid: isMultipleOf survives a bar of thirds",
    isMultipleOf(3 * (1 / 3), 1) && !isMultipleOf(2 * (1 / 3), 0.25));

  const kit = () => [
    { note: 36, label: "Kick", density: 70, probability: 100 },
    { note: 42, label: "Hat", density: 70, probability: 100 },
  ];
  const dp = (o = {}) => ({
    voices: kit(), beatsPerStep: 0.25, patternBeats: 4, lengthBeats: 16,
    accents: [], cohesion: 25, fillPct: 0, metricalPull: 70,
    dejaVuChance: 0, dejaVuLookback: 4, velHum: 6, seed: 7,
    exactRepeat: false, bakeProbability: true, ...o,
  });

  // Gate. This is the reported bug: a 1/16 step was writing a 1/32 note.
  for (const [gatePct, want] of [[50, 0.125], [95, 0.2375], [150, 0.375]]) {
    const notes = generateDrums(dp({ gatePct }));
    // A gate over 100% overhangs the step, so the last one in the clip is
    // legitimately shortened to fit; everything else is the full length.
    check(`drums: gate ${gatePct}% gives a ${want}-beat note`,
      notes.length > 0 && notes.every((n) =>
        Math.abs(n.duration - want) < 1e-9 || Math.abs(n.startTime + n.duration - 16) < 1e-9));
  }
  check("drums: an omitted gate still writes half a step, as 0.4.0 did",
    generateDrums(dp()).every((n) => Math.abs(n.duration - 0.125) < 1e-9));
  check("drums: the gate is clamped rather than trusted",
    generateDrums(dp({ gatePct: 9999 })).every((n) => n.duration <= 0.25 * 1.5 + 1e-9));

  // A long gate must still not run past the end of the clip.
  const tail = generateDrums(dp({ gatePct: 150, lengthBeats: 4, patternBeats: 4 }));
  check("drums: a long gate is still clipped at the clip end",
    tail.every((n) => n.startTime + n.duration <= 4 + 1e-9));

  // Gate changes lengths and nothing else — it must not touch the walk.
  const gA = generateDrums(dp({ gatePct: 50 }));
  const gB = generateDrums(dp({ gatePct: 120 }));
  check("drums: the gate leaves the pattern itself alone",
    gA.length === gB.length &&
    gA.every((n, i) => n.pitch === gB[i].pitch && n.startTime === gB[i].startTime &&
      n.velocity === gB[i].velocity));

  // Triplet grid. The old step-index metrical tiers went flat here.
  const third = 1 / 3;
  const trip = generateDrums(dp({ beatsPerStep: third, patternBeats: 4, lengthBeats: 4, gatePct: 95 }));
  check("drums: a triplet grid produces notes", trip.length > 0);
  check("drums: every triplet step lands on a third of a beat",
    trip.every((n) => isMultipleOf(n.startTime, third)));
  check("drums: no triplet note starts at or past the clip end",
    trip.every((n) => n.startTime < 4 - 1e-9));
  check("drums: a triplet bar uses no more than 12 distinct steps",
    new Set(trip.map((n) => Math.round(n.startTime / third))).size <= 12);

  // Metrical pull still has to bite on a triplet grid: the beats are steps
  // 0, 3, 6, 9 and they should be hit far more often than the rest.
  let onBeat = 0, offBeat = 0;
  for (let s = 0; s < 40; s++) {
    for (const n of generateDrums(dp({
      seed: s, beatsPerStep: third, patternBeats: 4, lengthBeats: 4, metricalPull: 100,
    }))) {
      if (isMultipleOf(n.startTime, 1)) onBeat++; else offBeat++;
    }
  }
  check("drums: metrical pull still finds the beat on a triplet grid",
    onBeat / 4 > (offBeat / 8) * 1.5);
}

// ---- 15. The melodic duration floor -----------------------------------------
{
  const floored = generate(baseParams({ minDurBeats: 0.5, gatePct: 100 }));
  check("melody: a 1/8 floor emits nothing shorter than 1/8",
    floored.length > 0 && floored.every((n) => n.duration >= 0.5 - 1e-9 || n.startTime + n.duration >= 16 - 1e-9));

  const free = generate(baseParams({ gatePct: 100 }));
  check("melody: without a floor 1/16s do appear",
    free.some((n) => Math.abs(n.duration - 0.25) < 1e-9));

  // A floor above everything the user weighted must still produce a clip.
  const starved = generate(baseParams({
    minDurBeats: 1, durWeights: DUR_STATES.map((d) => (d.beats < 1 ? 5 : 0)),
  }));
  check("melody: a floor that outruns the weights still returns notes", starved.length > 0);
  check("melody: and those notes are all finite",
    starved.every((n) => Number.isFinite(n.duration) && n.duration > 0));

  // Gate.
  const g90 = generate(baseParams());
  const g100 = generate(baseParams({ gatePct: 100 }));
  check("melody: the default gate is still 90%",
    g90.length === g100.length &&
    g90.every((n, i) => Math.abs(n.duration - g100[i].duration * 0.9) < 1e-9));
  check("melody: the gate does not move any onset",
    g90.every((n, i) => n.startTime === g100[i].startTime && n.pitch === g100[i].pitch));

  // The separate-streams invariant, with the new controls active.
  const withGrid = (o) => baseParams({ minDurBeats: 0.5, gatePct: 110, ...o });
  const h1 = generate(withGrid({ voiceLeading: 10 }));
  const h2 = generate(withGrid({ voiceLeading: 90 }));
  check("melody: gate and floor keep the rhythm stream independent of harmony",
    h1.length === h2.length &&
    h1.every((n, i) => n.startTime === h2[i].startTime && n.duration === h2[i].duration));
}

// ---- 16. The attractor gate --------------------------------------------------
{
  const ap = (o = {}) => ({
    attractor: "lorenz", beatsPerStep: 0.25, density: 80, snapToScale: true,
    root: 0, scale: "Ionian", octLow: 2, octHigh: 4, seed: 5, lengthBeats: 16, ...o,
  });
  const base = attractorGenerate(ap());
  const half = attractorGenerate(ap({ gatePct: 50 }));
  check("attractor: an omitted gate is unchanged from before",
    JSON.stringify(base) === JSON.stringify(attractorGenerate(ap({ gatePct: 100 }))));
  check("attractor: the gate scales note lengths and nothing else",
    base.length === half.length &&
    half.every((n, i) => n.startTime === base[i].startTime && n.pitch === base[i].pitch));
  check("attractor: halving the gate halves the lengths",
    half.every((n, i) => Math.abs(n.duration - base[i].duration * 0.5) < 1e-9 ||
      n.startTime + base[i].duration > 16));
}

process.exit(failures ? 1 : 0);
