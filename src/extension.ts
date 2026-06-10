import {
  initialize,
  ClipSlot,
  MidiClip,
  type ActivationContext,
  type Handle,
  type NoteDescription,
} from "@ableton-extensions/sdk";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import interfaceHtml from "./interface.html";
import { generate, NOTE_NAMES, SCALES, type EngineParams, type GeneratedNote } from "./engine.js";
import { attractorGenerate, ATTRACTORS, type AttractorParams } from "./attractors.js";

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
    notes.push({
      pitch: Math.min(127, Math.max(0, Math.round(pitch))),
      startTime: Math.max(0, startTime) + offsetBeats,
      duration,
      velocity: Math.min(127, Math.max(1, Math.round(velocity))),
    });
  }
  return notes;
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
type StoredParams = StoredMarkovParams | StoredAttractorParams;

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
  return {
    generator: "markov",
    ...(preset ? { preset } : {}),
    nameClip: p["nameClip"] !== false,
    root, scale, matrix, durWeights, inertia, restPct, velHum, octLow, octHigh, seed,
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
  return {
    generator: "attractor",
    nameClip: p["nameClip"] !== false,
    attractor, beatsPerStep, density,
    snapToScale: p["snapToScale"] === true,
    root, scale, octLow, octHigh, seed,
  };
}

function validateParams(raw: unknown): StoredParams | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  return p["generator"] === "attractor" ? validateAttractorParams(p) : validateMarkovParams(p);
}

function runGenerator(params: StoredParams, seed: number, lengthBeats: number): GeneratedNote[] {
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
  const root = NOTE_NAMES[((params.root % 12) + 12) % 12] ?? "C";
  const scale = params.scale === "Ionian" ? "Major" : params.scale === "Aeolian" ? "Minor" : params.scale;
  const engine = params.generator === "attractor"
    ? shortAttractorName(params.attractor)
    : params.preset ?? "Markov";
  return `MG ${engine} ${root} ${scale} s${params.seed}`;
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

export function activate(activation: ActivationContext) {
  const context = initialize(activation, "1.0.0");

  context.commands.registerCommand("markov.generate", (arg: unknown) =>
    void (async (handle: Handle) => {
      const clip = await midiClipFromHandle(context, handle);
      if (!clip) {
        await showMessage(context, "Choose this command from a MIDI clip or a Session View slot containing a MIDI clip.");
        return;
      }
      const song = context.application.song;
      const { lengthBeats, offsetBeats } = clipBounds(clip);

      const init = {
        rootNote: song?.rootNote ?? 0,
        scaleName: song?.scaleName ?? "Major",
        tempo: song?.tempo ?? 120,
        lengthBeats,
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
    })(arg as Handle).catch((e) => console.error(e)),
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
          "This clip doesn't contain a generated melody (or its notes were edited since)." +
            "<br>Use “Melody Generator…” to create one first.",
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

  context.ui.registerContextMenuAction("MidiClip", "Melody Generator…", "markov.generate");
  context.ui.registerContextMenuAction("MidiClip", "Regenerate Melody", "markov.regenerate");
  context.ui.registerContextMenuAction("ClipSlot", "Melody Generator…", "markov.generate");
  context.ui.registerContextMenuAction("ClipSlot", "Regenerate Melody", "markov.regenerate");
}
