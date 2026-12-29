# Hermes Nook

A 3D room for your agent inside the Hermes Desktop app: `/meet` opens a meeting with a webcam-like view into a furnished room, live chat transcript, STT/TTS through Hermes' configured speech stack, and an avatar that works at the desk, rummages in the cabinet, cooks, rests — and lives its own room when nobody is talking to it.

No extra service runs on the client: the desktop plugin half renders a Three.js scene in a tab, the Python half runs as a Hermes dashboard backend.

## Screenshots

| | |
|---|---|
| ![Hermine in the room](docs/screenshots/hermine.png) | ![Hermobot in the room](docs/screenshots/hermobot.png) |
| Hermine | Hermobot |
| ![Herman at the filing cabinet](docs/screenshots/herman-aktenschrank.png) | |
| Herman at the filing cabinet (`Rummage`) | |

## Features

- **Meeting** (`/meet` or ⌘K "Hermes Nook: Meeting"): mic/speaker pickers, start dialog, live transcript, speech input and spoken replies (sentence-pipelined TTS), typed replies while you are away are dimmed. The meeting is bound to the session that was active when it started; **Stop** ends it and closes the room tab (closing the tab also ends it safely: mic capture stops, speech stops, state is cleared)
- **3D room**: modular furniture placed from a layout; the same layout is editable in the plugin's floor-plan editor (drag, rotate, add/remove, collision check)
- **Saved rooms & templates**: the floor-plan editor keeps named rooms (save, save as, delete, switch) and offers templates (`Layout.json`, `Herman-Room.json`, desk-only) as starting points — layouts live in `plugin-data/<id>/settings.json` (`rooms` + active `room`)
- **Avatars**: whatever avatar GLBs exist — builtin Herman/Hermine/Hermobot, skinned GLBs in `assets/room/`, and user-local `plugin-data/<id>/avatars/*.glb`; the settings dropdown is filled from disk
- **Shared animation sets**: avatars carry only mesh + skeleton + morph targets; clips come from `Animations-no-tail.glb` / `Animations-with-tail.glb`
- **Furniture clips**: each furniture GLB carries its own animation; a clip named like the avatar clip plays in sync (e.g. `Rummage` opens the cabinet drawer while the avatar rummages)
- **Scene fully offline, SDK-sandboxed**: Three.js 0.170 + GLTFLoader, room/furniture/avatar GLBs and animation sets ship bundled in the package. The backend inlines Three.js into the packaged `scene.html`; the desktop half mounts that complete document as a `data:` URL in the SDK's `<SandboxedFrame>` (opaque origin, `allow-scripts`, no `srcdoc`/script assembly in plugin.js). The scene talks to the plugin only via data-only `postMessage` (asset requests, commands, state) and makes no CDN or network request at runtime — only the speech routes talk to the configured speech providers
- **Media**: the picture frame and the television play playlists of images and videos (images advance every configured number of seconds, videos play to the end and the next item follows). The television is off by default even when media exists. Playlists and the wall/ceiling finish are edited in the floor-plan editor when the furniture is selected; settings are validated and stored as `media/<Module>.json`
- **Room finish**: per-wall and ceiling colours with seven procedural wallpaper patterns, a pattern per wall (`paperBack/paperFront/paperLeft/paperRight`), pattern colour and repeat size
- **Living mode**: after 25 s without session activity the avatar wanders (stations + random floor points), cooks longer, eats at the dining table, sleeps in bed or charges at the dock for hours; any session event brings it back to the desk
- **Speech**: STT/TTS via the Hermes SDK (`services.media`) — the TTS voice and providers come from the Hermes config; avatar + room are configurable in the settings panel (the meeting follows the currently active session)

## Package layout

```
hermes-nook/
├── plugin.yaml            manifest (kind: desktop)
├── CHANGELOG.md           version history (see it for the 0.4.x series)
├── __init__.py            SDK plugin: /meet command -> plugin.hermes-nook.meet.open
├── dashboard/
│   ├── manifest.json      dashboard backend declaration
│   └── plugin_api.py      FastAPI routes under /api/plugins/hermes-nook
│                          (settings, rooms, bootstrap, scene doc, asset, media, photo, video,
│                           stt, tts, tts-stream)
├── desktop/plugin.js      desktop half: workspace tab, dialog, audio, living mode, room editor
├── assets/
│   ├── scene.html         Three.js 0.170 scene (room, furniture, avatars, navigation, mimic)
│   ├── vendor/            bundled three.iife.min.js (Three.js 0.170 + GLTFLoader, no CDN/network),
│   │                      PROVENANCE.md (pinned versions, flags, sha256, MIT notice)
│   ├── room/              room + furniture GLBs, avatars, shared animation sets,
│   │                      Module.json (modules, boxes, anchors, clips), Layout.json, Actions.json
│   ├── rig/               rig templates (Blender + glTF), bone lists, validate_avatar.py
│   └── demo/clips.html    clip browser
├── skills/avatar-builder/ SKILL.md — how to build custom avatars and furniture
└── tools/                 dev helpers (animation extraction, room editor, smoke test,
                           build_vendor.sh — reproducible Three.js bundle)
```

## Development

```bash
# JS syntax + plugin smoke (meeting lifetime, mute, session binding)
~/.hermes/hermes-agent/ui-tui/node_modules/.bin/esbuild desktop/plugin.js --loader:.js=jsx --jsx=automatic --outfile=/dev/null
node tools/smoke.mjs

# backend checks (profile lookup fails closed, legacy settings dropped)
python3 tools/test_backend.py

# manifest + SDK validation
hermes plugins manifest . --check
hermes plugins validate . --require-sdk

# validate an avatar GLB against the avatar contract
python3 assets/rig/validate_avatar.py assets/room/Herman.glb
```

Install: `hermes plugins install hermes-nook` (catalog) and update with `hermes plugins update hermes-nook`. Dev deploy: install the plugin folder from the Hermes plugins page (Desktop target) or copy it into `~/.hermes/plugins/hermes-nook/`.

## Speech providers — data & cost

Hermes Nook has no speech service of its own and makes no outbound network call
for speech. It forwards **audio** (STT) and **reply text** (TTS) to whatever
speech stack the user configured in Hermes (`stt.*` / `tts.*` in `config.yaml`,
via the SDK's `services.media` — the same providers the native media tools use):

- **Speech-to-text**: the recorded utterance (16-bit mono WAV, max ~20 s, capped
  at 30 MB by the route) is sent to the configured STT provider; the returned
  transcript is the only thing kept (in the session chat). The temporary WAV is
  deleted right after transcription; no audio is stored by the plugin.
- **Text-to-speech**: the spoken reply text (cleaned, max ~300 characters / 3
  sentences) is sent to the configured TTS provider. The SDK provider writes the
  result to temporary files; the route reads them into memory and deletes
  **all** generated files right away (main file and parts). Playback uses
  in-memory blob/object URLs, which are revoked when the clip ends or is
  cancelled — the plugin keeps no audio on disk.
- **Costs**: usage is billed by the configured provider under the user's own
  account/credentials; the plugin adds no fee and no crediting of its own.
  Local providers (e.g. a local VoxCPM/edge server) cost nothing per request.
  Typically one STT request per spoken utterance and up to three TTS requests
  (one per sentence) per reply; the provider may chunk or batch internally.
- **Data handling**: provider retention/logging policies apply as with any other
  Hermes speech usage; the configured providers may use network transports and
  their own internal chunking. No audio, transcripts or text are sent anywhere
  else by the plugin; nothing is kept on disk beyond the deleted temp files.

## Bundled Three.js — provenance

`assets/vendor/three.iife.min.js` is a reproducible build: `three@0.170.0` +
`GLTFLoader` bundled with `esbuild@0.28.2` (`--bundle --minify --format=iife
--global-name=__THREE --legal-comments=eof`), sha256
`7541c66b8eee78dde5077c7ba7668a9432cd3b566de12af6f482768849abca62`, 730,319
bytes, MIT notice preserved in the bundle footer. `tools/build_vendor.sh`
rebuilds it from the pinned packages and verifies the hash; details in
`assets/vendor/PROVENANCE.md`.

## Assets & licensing

- Room, furniture, Herman, Hermine, Hermobot and the rig templates were produced for this plugin (MIT for the plugin code).
- The shared animation sets contain generic skeleton clips for the shipped rigs.

## Layout data

`assets/room/Module.json` describes every module: `file`, `pos`, `yaw`, `boxes` (collision), `anchors` (stand/sit/approach points), `clips`, optional `parts` and `clearances`. See `skills/avatar-builder/SKILL.md` for the furniture contract.
