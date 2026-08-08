import {
  initialize,
  Chain,
  ClipSlot,
  DrumRack,
  GridQuantization,
  MidiClip,
  RackDevice,
  Simpler,
  Track,
  type ActivationContext,
  type Device,
  type Handle,
  type NoteDescription,
  type Song,
} from "@ableton-extensions/sdk";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import interfaceHtml from "./interface.html";
import { generate, NOTE_NAMES, SCALES, type EngineParams, type GeneratedNote } from "./engine.js";
import { attractorGenerate, ATTRACTORS, type AttractorParams } from "./attractors.js";
import {
  chooseVoices, defaultVoice, generateDrums, GM_DRUM_VOICES, MAX_DRUM_VOICES,
  type DrumNote, type DrumParams, type DrumVoice,
} from "./drums.js";

// Prevent </script> injection when embedding JSON in HTML
function safeJson(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003C")
    .replace(/>/g, "\\u003E");
}

interface DialogNote {
  pitch?: unknown;
  startTime?: unknown;
  duration?: unknown;
  velocity?: unknown;
  probability?: unknown;
}

interface DialogResult {
  version?: unknown;
  notes?: unknown;
  params?: unknown;
}

function asFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function validateNotes(raw: unknown, offsetBeats: number): NoteDescription[] | null {
  if (!Array.isArray(raw)) return null;
  const notes: NoteDescription[] = [];
  for (const item of raw as DialogNote[]) {
    const pitch = asFinite(item?.pitch);
    const startTime = asFinite(item?.startTime);
    const duration = asFinite(item?.duration);
    if (pitch === null || startTime === null || duration === null || duration <= 0) {
      continue;
    }
    const velocity = asFinite(item?.velocity) ?? 96;
    // The drum generator can hand a gate to Live instead of baking it, so a
    // valid probability rides along; anything else is left to Live's default.
    const probability = asFinite(item?.probability);
    if (probability !== null && probability >= 0 && probability < 1) {
      notes.push({
        pitch: Math.min(127, Math.max(0, Math.round(pitch))),
        startTime: Math.max(0, startTime) + offsetBeats,
        duration,
        velocity: Math.min(127, Math.max(1, Math.round(velocity))),
        probability,
      });
      continue;
    }
    notes.push({
      pitch: Math.min(127, Math.max(0, Math.round(pitch))),
      startTime: Math.max(0, startTime) + offsetBeats,
      duration,
      velocity: Math.min(127, Math.max(1, Math.round(velocity))),
    });
  }
  return notes;
}

// ---- Drum Rack discovery -------------------------------------------------------
// A clip is what we write to, but the pads live on its track's Drum Rack, so we
// walk clip -> (ClipSlot) -> Track -> devices. Anything not on a Drum Rack track
// (an external drum plug-in, Battery, a plain sampler) falls back to General
// MIDI rather than refusing to run.

function isDrumRack(device: Device<"1.0.0">): device is DrumRack<"1.0.0"> {
  if (device instanceof DrumRack) return true;
  // className is a static, so it is reached through the constructor. This is a
  // belt-and-braces check in case the SDK ever hands back a plain Device.
  return (device.constructor as { className?: string }).className === "DrumRackDevice";
}

function findDrumRack(clip: MidiClip<"1.0.0">): DrumRack<"1.0.0"> | null {
  let node = clip.parent;
  while (node && !(node instanceof Track)) node = node.parent;
  if (!node) return null;

  const scan = (devices: Device<"1.0.0">[], depth: number): DrumRack<"1.0.0"> | null => {
    for (const device of devices) {
      if (isDrumRack(device)) return device;
      // A Drum Rack nested one level inside an Instrument Rack is common enough
      // to be worth following; deeper nesting is not.
      if (depth > 0 && device instanceof RackDevice) {
        for (const chain of device.chains as Chain<"1.0.0">[]) {
          const found = scan(chain.devices, depth - 1);
          if (found) return found;
        }
      }
    }
    return null;
  };
  return scan(node.devices, 1);
}

function padLabel(chain: { devices: Device<"1.0.0">[] }, note: number): string {
  const device = chain.devices[0];
  if (!device) return `Pad ${note}`;
  // DrumChain has no name of its own, so the useful label is the loaded
  // sample's filename; fall back to the device name.
  if (device instanceof Simpler) {
    const filePath = device.sample?.filePath;
    if (filePath) {
      const base = filePath.split(/[\\/]/).pop() ?? "";
      const stripped = base.replace(/\.[^.]+$/, "");
      if (stripped) return stripped;
    }
  }
  return device.name || `Pad ${note}`;
}

function drumVoicesForClip(clip: MidiClip<"1.0.0">): { voices: DrumVoice[]; fromRack: boolean } {
  try {
    const rack = findDrumRack(clip);
    if (rack) {
      const pads = rack.chains
        .map((chain) => ({ note: chain.receivingNote, label: padLabel(chain, chain.receivingNote) }))
        .filter((p) => Number.isFinite(p.note));
      if (pads.length) {
        return { voices: chooseVoices(pads).map(defaultVoice), fromRack: true };
      }
    }
  } catch (e) {
    console.error("Melody Generator: could not read the Drum Rack", e);
  }
  return { voices: GM_DRUM_VOICES.map(defaultVoice), fromRack: false };
}

// ---- Per-clip settings store -------------------------------------------------
// The SDK has no persistent clip identity, so generations are keyed by a
// fingerprint of the exact notes written. Editing the notes invalidates the
// key, which is correct: the clip no longer contains a pure Markov generation.

// Legacy entries (written before the attractor generator existed) have no
// `generator` field and are treated as Markov.
type StoredMarkovParams = Omit<EngineParams, "lengthBeats"> & {
  generator?: "markov";
  preset?: string;
  nameClip?: boolean;
};
type StoredAttractorParams = Omit<AttractorParams, "lengthBeats"> & {
  generator: "attractor";
  nameClip?: boolean;
};
type StoredDrumParams = Omit<DrumParams, "lengthBeats"> & {
  generator: "drums";
  nameClip?: boolean;
};
type StoredParams = StoredMarkovParams | StoredAttractorParams | StoredDrumParams;

interface StoreEntry {
  params: StoredParams;
  savedAt: number;
}

interface Store {
  entries: Record<string, StoreEntry>;
}

const MAX_STORE_ENTRIES = 300;

function fingerprint(notes: NoteDescription[]): string {
  const canon = notes
    .map((n) =>
      [n.startTime, n.pitch, n.duration, n.velocity ?? 100]
        .map((v) => Math.round(v * 10000) / 10000)
        .join(","),
    )
    .sort()
    .join(";");
  let h = 5381;
  for (let i = 0; i < canon.length; i++) {
    h = ((h * 33) ^ canon.charCodeAt(i)) >>> 0;
  }
  return `${h.toString(16)}-${notes.length}`;
}

function getStorePath(storageDirectory: string | undefined): string {
  const dir = storageDirectory ?? path.join(os.homedir(), ".markov-generator");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "generations.json");
}

function loadStore(file: string): Store {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Store;
    if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") {
      return parsed;
    }
  } catch {
    // Missing or corrupt store: start fresh
  }
  return { entries: {} };
}

function saveStore(file: string, store: Store): void {
  const entries = Object.entries(store.entries)
    .sort((a, b) => b[1].savedAt - a[1].savedAt)
    .slice(0, MAX_STORE_ENTRIES);
  fs.writeFileSync(file, JSON.stringify({ entries: Object.fromEntries(entries) }));
}

function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((v) => typeof v === "number" && Number.isFinite(v));
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Clamped number, or undefined so the engine's own default applies. */
function asOptionalRange(value: unknown, lo: number, hi: number): number | undefined {
  const n = asFinite(value);
  return n === null ? undefined : Math.min(hi, Math.max(lo, n));
}

function validateMarkovParams(p: Record<string, unknown>): StoredMarkovParams | null {
  const root = asFinite(p["root"]);
  const inertia = asFinite(p["inertia"]);
  const restPct = asFinite(p["restPct"]);
  const velHum = asFinite(p["velHum"]);
  const octLow = asFinite(p["octLow"]);
  const octHigh = asFinite(p["octHigh"]);
  const seed = asFinite(p["seed"]);
  const scale = typeof p["scale"] === "string" && SCALES[p["scale"]] ? p["scale"] : null;
  const matrix = Array.isArray(p["matrix"]) && p["matrix"].every(isNumberArray)
    ? (p["matrix"] as number[][])
    : null;
  const durWeights = isNumberArray(p["durWeights"]) ? p["durWeights"] : null;
  if (
    root === null || inertia === null || restPct === null || velHum === null ||
    octLow === null || octHigh === null || seed === null ||
    scale === null || matrix === null || durWeights === null
  ) {
    return null;
  }
  const preset = typeof p["preset"] === "string" ? p["preset"] : undefined;

  // Everything below arrived with 0.3.0. Each is optional and omitted entirely
  // when absent, so an entry written by 0.1.x/0.2.0 still validates and falls
  // back to the engine defaults, which reproduce the old behaviour.
  const progression = asString(p["progression"]);
  const anchors = asString(p["anchors"]);
  const chordWeight = asOptionalRange(p["chordWeight"], 0, 10);
  const voiceLeading = asOptionalRange(p["voiceLeading"], 0, 100);
  const dejaVuChance = asOptionalRange(p["dejaVuChance"], 0, 100);
  const dejaVuLookback = asOptionalRange(p["dejaVuLookback"], 1, 16);
  const scaleIntervals = isNumberArray(p["scaleIntervals"]) && p["scaleIntervals"].length > 0
    ? p["scaleIntervals"]
    : undefined;

  // 0.5.0, same rule: absent means the engine default, which is the old
  // behaviour — gate 90% and no duration floor.
  const gatePct = asOptionalRange(p["gatePct"], 10, 150);
  const minDurBeats = asOptionalRange(p["minDurBeats"], 0, 4);

  return {
    generator: "markov",
    ...(preset ? { preset } : {}),
    nameClip: p["nameClip"] !== false,
    root, scale, matrix, durWeights, inertia, restPct, velHum, octLow, octHigh, seed,
    ...(progression ? { progression } : {}),
    ...(anchors ? { anchors } : {}),
    ...(chordWeight !== undefined ? { chordWeight } : {}),
    ...(voiceLeading !== undefined ? { voiceLeading } : {}),
    ...(dejaVuChance !== undefined ? { dejaVuChance } : {}),
    ...(dejaVuLookback !== undefined ? { dejaVuLookback } : {}),
    ...(scaleIntervals ? { scaleIntervals } : {}),
    ...(gatePct !== undefined ? { gatePct } : {}),
    ...(minDurBeats !== undefined ? { minDurBeats } : {}),
    ...(p["chordTonesOnly"] === true ? { chordTonesOnly: true as const } : {}),
    ...(p["sevenths"] === true ? { sevenths: true as const } : {}),
  };
}

function validateAttractorParams(p: Record<string, unknown>): StoredAttractorParams | null {
  const beatsPerStep = asFinite(p["beatsPerStep"]);
  const density = asFinite(p["density"]);
  const root = asFinite(p["root"]);
  const octLow = asFinite(p["octLow"]);
  const octHigh = asFinite(p["octHigh"]);
  const seed = asFinite(p["seed"]);
  const attractor = typeof p["attractor"] === "string" && ATTRACTORS[p["attractor"]]
    ? p["attractor"]
    : null;
  const scale = typeof p["scale"] === "string" && SCALES[p["scale"]] ? p["scale"] : null;
  if (
    beatsPerStep === null || beatsPerStep <= 0 || density === null || root === null ||
    octLow === null || octHigh === null || seed === null ||
    attractor === null || scale === null
  ) {
    return null;
  }
  const gatePct = asOptionalRange(p["gatePct"], 10, 150);
  return {
    generator: "attractor",
    nameClip: p["nameClip"] !== false,
    attractor, beatsPerStep, density,
    snapToScale: p["snapToScale"] === true,
    root, scale, octLow, octHigh, seed,
    ...(gatePct !== undefined ? { gatePct } : {}),
  };
}

function validateParams(raw: unknown): StoredParams | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (p["generator"] === "drums") return validateDrumParams(p);
  return p["generator"] === "attractor" ? validateAttractorParams(p) : validateMarkovParams(p);
}

function validateDrumVoices(raw: unknown): DrumVoice[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const voices: DrumVoice[] = [];
  for (const item of raw.slice(0, MAX_DRUM_VOICES)) {
    if (!item || typeof item !== "object") return null;
    const v = item as Record<string, unknown>;
    const note = asFinite(v["note"]);
    if (note === null) return null;
    voices.push({
      note: Math.min(127, Math.max(0, Math.round(note))),
      label: typeof v["label"] === "string" ? v["label"] : `Pad ${Math.round(note)}`,
      density: asOptionalRange(v["density"], 0, 100) ?? 50,
      probability: asOptionalRange(v["probability"], 0, 100) ?? 100,
    });
  }
  return voices.length ? voices : null;
}

function validateDrumParams(p: Record<string, unknown>): StoredDrumParams | null {
  const voices = validateDrumVoices(p["voices"]);
  const beatsPerStep = asFinite(p["beatsPerStep"]);
  const patternBeats = asFinite(p["patternBeats"]);
  const seed = asFinite(p["seed"]);
  if (voices === null || seed === null) return null;
  if (beatsPerStep === null || beatsPerStep <= 0) return null;
  if (patternBeats === null || patternBeats <= 0) return null;

  const accents = Array.isArray(p["accents"]) && p["accents"].every((a) => typeof a === "string")
    ? (p["accents"] as string[])
    : [];

  return {
    generator: "drums",
    nameClip: p["nameClip"] !== false,
    voices, beatsPerStep, patternBeats, accents, seed,
    cohesion: asOptionalRange(p["cohesion"], 0, 100) ?? 25,
    fillPct: asOptionalRange(p["fillPct"], 0, 100) ?? 0,
    metricalPull: asOptionalRange(p["metricalPull"], 0, 100) ?? 70,
    dejaVuChance: asOptionalRange(p["dejaVuChance"], 0, 100) ?? 0,
    dejaVuLookback: asOptionalRange(p["dejaVuLookback"], 1, 64) ?? 4,
    velHum: asOptionalRange(p["velHum"], 0, 30) ?? 6,
    // 50 is what 0.4.0 wrote, so an entry saved then regenerates byte-identical
    // durations. The dialog sends 95 for anything generated from now on.
    gatePct: asOptionalRange(p["gatePct"], 10, 150) ?? 50,
    exactRepeat: p["exactRepeat"] === true,
    bakeProbability: p["bakeProbability"] !== false,
  };
}

function runGenerator(
  params: StoredParams,
  seed: number,
  lengthBeats: number,
): GeneratedNote[] | DrumNote[] {
  if (params.generator === "drums") {
    return generateDrums({ ...params, seed, lengthBeats });
  }
  if (params.generator === "attractor") {
    return attractorGenerate({ ...params, seed, lengthBeats });
  }
  return generate({ ...params, seed, lengthBeats });
}

function shortAttractorName(name: string): string {
  const label = ATTRACTORS[name]?.label ?? name;
  return label.split(/\s|—/)[0] || name;
}

function clipNameForParams(params: StoredParams): string {
  if (params.generator === "drums") {
    const bars = params.patternBeats > 0 ? params.patternBeats / 4 : 1;
    const barText = Number.isInteger(bars) ? `${bars}bar` : `${params.patternBeats}bt`;
    return `MG Drums ${barText} s${params.seed}`;
  }
  const root = NOTE_NAMES[((params.root % 12) + 12) % 12] ?? "C";
  const scale = params.scale === "Ionian" ? "Major" : params.scale === "Aeolian" ? "Minor" : params.scale;
  const engine = params.generator === "attractor"
    ? shortAttractorName(params.attractor)
    : params.preset ?? "Markov";
  const progression = params.generator === "attractor"
    ? ""
    : (params.progression ?? "").trim().split(/\s+/).filter(Boolean).join("-");
  return `MG ${engine} ${root} ${scale}${progression ? ` ${progression}` : ""} s${params.seed}`;
}

function maybeNameClip(clip: MidiClip<"1.0.0">, params: StoredParams): void {
  if (params.nameClip === false) return;
  clip.name = clipNameForParams(params).slice(0, 63);
}

// ---- Dialog helpers ------------------------------------------------------------
function messageHtml(text: string): string {
  return `<!DOCTYPE html><html><head><style>
    html { background: hsl(0,0%,21%); color: hsl(0,0%,71%);
      font-family: "AbletonSansSmall", sans-serif; font-size: 11.5px; }
    body { display: flex; flex-direction: column; gap: 1em; align-items: center;
      justify-content: center; height: 90vh; margin: 0; padding: 1em; text-align: center; }
    button { font: inherit; background: hsl(0,0%,16%); color: hsl(0,0%,71%);
      border: 1px solid hsl(0,0%,7%); height: 22px; padding: 0 1.5em;
      border-radius: 1em; cursor: pointer; }
  </style></head><body><div>${text}</div>
  <button onclick="close_()">OK</button>
  <script>
    function close_() {
      const m = { method: "close_and_send", params: [JSON.stringify(null)] };
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.live) {
        window.webkit.messageHandlers.live.postMessage(m);
      } else if (window.chrome && window.chrome.webview) {
        window.chrome.webview.postMessage(m);
      }
    }
    document.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === "Escape") close_();
    });
  <\/script></body></html>`;
}

function clipBounds(clip: MidiClip<"1.0.0">): { lengthBeats: number; offsetBeats: number } {
  return clip.looping
    ? { lengthBeats: clip.loopEnd - clip.loopStart, offsetBeats: clip.loopStart }
    : { lengthBeats: clip.endMarker - clip.startMarker, offsetBeats: clip.startMarker };
}

/** Beats per step for each grid setting, before the triplet factor. */
const GRID_QUANTIZATION_BEATS: Partial<Record<GridQuantization, number>> = {
  [GridQuantization.EightBars]: 32,
  [GridQuantization.FourBars]: 16,
  [GridQuantization.TwoBars]: 8,
  [GridQuantization.Bar]: 4,
  [GridQuantization.Half]: 2,
  [GridQuantization.Quarter]: 1,
  [GridQuantization.Eighth]: 0.5,
  [GridQuantization.Sixteenth]: 0.25,
  [GridQuantization.ThirtySecond]: 0.125,
};

/**
 * Live's current grid, in beats per step, or null when it has none.
 *
 * This is the *Arrangement* grid — the only one the SDK exposes. There is no
 * MIDI-editor or per-clip grid property, so this can disagree with the ruler
 * above the piano roll. It seeds the dialog's grid chooser rather than driving
 * it, and the dialog says where the value came from.
 */
function liveGridBeats(song: Song<"1.0.0"> | undefined): number | null {
  try {
    if (!song) return null;
    const beats = GRID_QUANTIZATION_BEATS[song.gridQuantization];
    if (beats === undefined) return null; // NoGrid, or a value we don't know
    return song.gridIsTriplet ? beats * (2 / 3) : beats;
  } catch {
    // These getters are newer than the rest of what we touch; a throw here
    // would take the whole dialog down over a nicety.
    return null;
  }
}

async function showMessage(context: ReturnType<typeof initialize>, text: string): Promise<void> {
  await context.ui.showModalDialog(
    `data:text/html,${encodeURIComponent(messageHtml(text))}`,
    380,
    150,
  );
}

async function midiClipFromHandle(
  context: ReturnType<typeof initialize>,
  handle: Handle,
): Promise<MidiClip<"1.0.0"> | null> {
  try {
    return context.getObjectFromHandle(handle, MidiClip);
  } catch {
    // Session View often sends a ClipSlot handle rather than the contained clip.
  }

  try {
    const slot = context.getObjectFromHandle(handle, ClipSlot);
    const clip = slot.clip;
    return clip instanceof MidiClip ? clip : null;
  } catch {
    return null;
  }
}

/**
 * Opens the generator dialog and writes the result. Both the melody and the
 * drum commands come through here — they differ only in which generator the
 * dialog opens on and whether it needs the track's drum pads.
 */
async function openGeneratorDialog(
  context: ReturnType<typeof initialize>,
  handle: Handle,
  generator: "markov" | "drums",
): Promise<void> {
  const clip = await midiClipFromHandle(context, handle);
  if (!clip) {
    await showMessage(context, "Choose this command from a MIDI clip or a Session View slot containing a MIDI clip.");
    return;
  }
  const song = context.application.song;
  const { lengthBeats, offsetBeats } = clipBounds(clip);

  // scaleIntervals is Live's actual scale, which matters for the scales the
  // dialog has no entry for: mapLiveScale can only guess from the name and
  // flattens Bhairav, Hirajoshi and friends onto Ionian.
  const scaleIntervals = song?.scaleIntervals;
  const drums = generator === "drums" ? drumVoicesForClip(clip) : null;

  const init = {
    generator,
    rootNote: song?.rootNote ?? 0,
    scaleName: song?.scaleName ?? "Major",
    scaleIntervals: Array.isArray(scaleIntervals) && scaleIntervals.length > 0
      ? scaleIntervals
      : null,
    scaleMode: song?.scaleMode ?? false,
    tempo: song?.tempo ?? 120,
    gridBeats: liveGridBeats(song),
    lengthBeats,
    drumVoices: drums?.voices ?? null,
    drumsFromRack: drums?.fromRack ?? false,
  };

  const html = interfaceHtml.replace(
    "</head>",
    `<script>window._INIT=${safeJson(init)};</` + `script></head>`,
  );

  const rawResult = await context.ui.showModalDialog(
    `data:text/html,${encodeURIComponent(html)}`,
    900,
    720,
  );

  let result: DialogResult | null;
  try {
    result = JSON.parse(rawResult) as DialogResult | null;
  } catch {
    return;
  }
  if (!result) return;

  const notes = validateNotes(result.notes, offsetBeats);
  if (!notes) return;

  const params = validateParams(result.params);
  if (params) maybeNameClip(clip, params);

  clip.notes = notes;
  console.log(`Melody Generator: wrote ${notes.length} notes to "${clip.name}"`);

  if (params) {
    const file = getStorePath(context.environment.storageDirectory);
    const store = loadStore(file);
    store.entries[fingerprint(notes)] = { params, savedAt: Date.now() };
    saveStore(file, store);
  }
}

export function activate(activation: ActivationContext) {
  const context = initialize(activation, "1.0.0");

  context.commands.registerCommand("markov.generate", (arg: unknown) =>
    void openGeneratorDialog(context, arg as Handle, "markov").catch((e) => console.error(e)),
  );

  context.commands.registerCommand("markov.generateDrums", (arg: unknown) =>
    void openGeneratorDialog(context, arg as Handle, "drums").catch((e) => console.error(e)),
  );

  context.commands.registerCommand("markov.regenerate", (arg: unknown) =>
    void (async (handle: Handle) => {
      const clip = await midiClipFromHandle(context, handle);
      if (!clip) {
        await showMessage(context, "Choose this command from a MIDI clip or a Session View slot containing a MIDI clip.");
        return;
      }
      const file = getStorePath(context.environment.storageDirectory);
      const store = loadStore(file);
      const entry = store.entries[fingerprint(clip.notes)];

      if (!entry) {
        await showMessage(
          context,
          "This clip doesn't contain a generated pattern (or its notes were edited since)." +
            "<br>Use “Melody Generator…” or “Drum Generator…” to create one first.",
        );
        return;
      }

      const params = validateParams(entry.params);
      if (!params) return;

      const { lengthBeats, offsetBeats } = clipBounds(clip);
      const seed = Math.floor(Math.random() * 0x7fffffff);
      const generated = runGenerator(params, seed, lengthBeats);
      const notes: NoteDescription[] = generated.map((n) => ({
        ...n,
        startTime: n.startTime + offsetBeats,
      }));

      const nextParams = { ...params, seed };
      maybeNameClip(clip, nextParams);
      clip.notes = notes;
      store.entries[fingerprint(notes)] = {
        params: nextParams,
        savedAt: Date.now(),
      };
      saveStore(file, store);
      console.log(
        `Melody Generator: regenerated ${notes.length} notes in "${clip.name}" ` +
        `(${params.generator ?? "markov"}, seed ${seed})`,
      );
    })(arg as Handle).catch((e) => console.error(e)),
  );

  // Regenerate dispatches on the stored generator, so one entry serves both.
  for (const scope of ["MidiClip", "ClipSlot"] as const) {
    context.ui.registerContextMenuAction(scope, "Melody Generator…", "markov.generate");
    context.ui.registerContextMenuAction(scope, "Drum Generator…", "markov.generateDrums");
    context.ui.registerContextMenuAction(scope, "Regenerate", "markov.regenerate");
  }
}
