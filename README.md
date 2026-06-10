# Melody Generator

Ableton Live 12 extension with two melody generators behind one dialog:

- **Markov chain** — degree-to-degree transition matrix in the key/scale
  already set in Live (major/minor pentatonic and the seven diatonic modes).
- **Strange attractor** — orbits of chaotic dynamical systems (Lorenz, Thomas,
  Rössler, Hénon, De Jong) mapped to notes: x → pitch, y → velocity,
  z (or jump distance for the 2D maps) → rests and note length.

## Usage

Right-click a MIDI clip → **Extensions → Melody Generator…**

The dialog opens pre-set to Live's global root note and scale. The
**Generator** dropdown switches between the two engines and their config
panels; root, scale, register, seed, preview, and Apply are shared.

### Shared controls

- **Register** — octave range (Ableton convention, C3 = MIDI 60).
- **Seed** — identical seed + settings always reproduce the same output; 🎲
  rerolls (for attractors this jitters the orbit's initial conditions —
  sensitive dependence makes every reroll a genuinely new melody).
- **Variations A-D** — four seed slots for the same settings. Click a letter
  to audition that variation, use 🎲 to reroll the active slot, or **Shuffle
  All** to refresh the whole bank.
- **Name clip** — enabled by default; applied clips are renamed with compact
  metadata such as `MG Lorenz C Dorian s12345` so the generator, key, scale,
  and seed stay visible in Live.
- **Preview** — piano-roll strip plus WebAudio playback (▶ Play / Space).
  Preview audio is a simple triangle-wave synth; Live itself has no audition
  API for extensions.
- **Apply** — replaces the clip's notes (length = the clip's loop length).
  Live's undo restores the previous notes. Cancel/Escape leaves the clip
  untouched.

### Markov chain panel

- **Pitch transition matrix** — row = current scale degree, column = next
  degree, weights 0–10. Fill it from a style preset (Stepwise, Arpeggiated,
  Jumpy, Drone) or edit cells directly (flips to "Custom").
- **Rhythm** — a second Markov chain over note durations (1/16 … 1/2) driven
  by per-duration weights plus an inertia slider (tendency to repeat the same
  duration) and a rest-probability slider, plus velocity humanization.

### Strange attractor panel

- **System** — Lorenz, Thomas, Rössler (continuous flows), Hénon, De Jong
  (discrete maps), with a live drawing of the actual orbit.
- **Step grid** — 1/4 to 1/32 notes; the orbit is sampled once per step.
- **Density** — gate threshold on the z-channel; rests cluster where the
  dynamics are quiet.
- **Snap to scale** — snaps pitches to the root/scale selected in the toolbar.

### Regenerate

Right-click a previously generated clip → **Extensions → Regenerate Melody**
rerolls the melody instantly (new seed, same settings and generator type)
without opening the dialog. Settings are stored per generation in the
extension's storage directory, keyed by a fingerprint of the clip's exact
notes — so it survives Live restarts and works on duplicated clips, but a
clip whose notes were hand-edited (or never generated) is refused with a
message. Each regeneration re-stores its settings, so you can keep rerolling,
and the clip's current loop length is used each time.

## Development

```
npm install
npm run build     # type-check + bundle to dist/extension.js
npm test          # smoke-test both generation engines
npm run check     # build + test
npm run package   # build + create a distributable .ablx
npm start         # build + load into a running Live (Developer Mode required)
```

- Enable **Developer Mode** in Live: Preferences → Extensions.
- `.env` must point `EXTENSION_HOST_PATH` at the Live install you're running
  (currently `Live 12 Beta`); for Suite use
  `C:\ProgramData\Ableton\Live 12 Suite\Program\ExtensionHost\ExtensionHostNodeModule.node`
  or pass `extensions-cli run --live <path>`.
- For an installed `.ablx`, turn **Developer Mode** off and restart Live.
  Developer Mode is for `npm start`; installed packages are loaded by Live's
  managed extension host.
- `CATALOG_CHECKLIST.md` has the release QA pass for GitHub/catalog builds.

## Layout

- `src/engine.ts` — the Markov engine (scales, presets, seeded PRNG,
  generation).
- `src/attractors.ts` — the strange-attractor engine (systems, orbit
  sampling, orbit→notes mapping, seeded initial conditions).
- `src/engines.ts` — re-exports both; shared by both sides: imported normally
  by the host, and bundled by `build.ts` into the dialog HTML as the
  `MelodyEngine` global.
- `src/extension.ts` — thin host: context-menu registration, reads
  root/scale/tempo/clip length, injects `window._INIT` into the dialog HTML,
  validates the returned notes, writes `clip.notes`. Also the Regenerate
  command (dispatches on the stored generator type) and the
  fingerprint-keyed settings store (`generations.json` in
  `context.environment.storageDirectory`).
- `src/interface.html` — the dialog: generator dropdown, matrix UI, orbit
  preview, canvas piano roll, WebAudio preview (vanilla JS; the SDK webview
  has no framework support). Returns notes *and* the generation settings on
  Apply.
