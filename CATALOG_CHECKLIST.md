# Catalog Checklist

Use this before publishing to GitHub or submitting the `.ablx` to a catalog.

## Required decisions

- Choose a license before making the repository public. Do not publish without one unless you intentionally want all rights reserved.
- Confirm the public dependency story for the Ableton Extensions SDK beta. This project currently points at local SDK tarballs under `../extensions-sdk-1.0.0-beta.0/`, so outside contributors need SDK access or updated install instructions.
- Decide whether the public name should stay `Markov Generator` or become something broader like `Melody Generator`, since the extension now includes attractor systems too.

## Package QA

- Run `npm run check`.
- Run `npm run package`.
- Install the generated `.ablx` into Ableton Live from Preferences > Extensions.
- Turn Developer Mode off when testing the installed `.ablx`, then restart Live.
- Verify the right-click path on an Arrangement MIDI clip: Extensions > Melody Generator.
- Verify the right-click path on a Session MIDI clip slot: Extensions > Melody Generator.
- Verify Apply, Cancel/Escape, Preview playback, variations A-D, Shuffle All, clip naming, and Undo.
- Verify Regenerate Melody on a generated clip after restarting Live.
- Verify Regenerate Melody refuses a hand-edited or non-generated clip with a clear message.

## GitHub release

- Do not commit `node_modules/`, `dist/`, `.env`, `.ablx` builds, or the historical `strange-attractors/` prototype.
- Attach the packaged `.ablx` to a GitHub Release instead of committing it to source.
- Include screenshots or a short GIF showing the context menu, generator dialog, attractor preview, and generated clip.
- Mention that preview audio is local WebAudio and not Ableton's instrument playback.
- Mention that this is an independent extension for Ableton Live, not an official Ableton product.

