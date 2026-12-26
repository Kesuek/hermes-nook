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

- **Meeting** (`/meet` or ⌘K "Hermes Nook: Meeting"): mic/speaker pickers, start dialog, live transcript, speech input and spoken replies (sentence-pipelined TTS), typed replies while you are away are dimmed
- **3D room**: modular furniture placed from a layout; the same layout is editable in the plugin's floor-plan editor (drag, rotate, add/remove, collision check)
- **Saved rooms & templates**: the floor-plan editor keeps named rooms (save, save as, delete, switch) and offers templates (`Layout.json`, `Herman-Room.json`, desk-only) as starting points — layouts live in `plugin-data/<id>/settings.json` (`rooms` + active `room`)
- **Avatars**: whatever avatar GLBs exist — builtin Herman/Hermine/Hermobot, skinned GLBs in `assets/room/`, and user-local `plugin-data/<id>/avatars/*.glb`; the settings dropdown is filled from disk
- **Shared animation sets**: avatars carry only mesh + skeleton + morph targets; clips come from `Animations-no-tail.glb` / `Animations-with-tail.glb`
- **Furniture clips**: each furniture GLB carries its own animation; a clip named like the avatar clip plays in sync (e.g. `Rummage` opens the cabinet drawer while the avatar rummages)
- **Fully offline**: Three.js 0.170 + GLTFLoader ship bundled in `assets/vendor/` (injected inline into the scene iframe), no CDN request at runtime
- **Living mode**: after 25 s without session activity the avatar wanders (stations + random floor points), cooks longer, eats at the dining table, sleeps in bed or charges at the dock for hours; any session event brings it back to the desk
- **Speech**: STT/TTS via the Hermes SDK (`services.media`) — the TTS voice comes from the Hermes Desktop config; session + avatar + room are configurable in the settings panel

## Package layout

```
hermes-nook/
├── plugin.yaml            manifest (kind: desktop)
├── __init__.py            SDK plugin: /meet command -> plugin.hermes-nook.meet.open
├── dashboard/
│   ├── manifest.json      dashboard backend declaration
│   └── plugin_api.py      FastAPI routes under /api/plugins/hermes-nook
│                          (settings, bootstrap, asset, voices, stt, tts, tts-stream)
├── desktop/plugin.js      desktop half: workspace tab, dialog, audio, living mode, room editor
├── assets/
│   ├── scene.html         Three.js 0.170 scene (room, furniture, avatars, navigation, mimic)
│   ├── vendor/            bundled three.iife.min.js (Three.js 0.170 + GLTFLoader, no CDN/network)
│   ├── room/              room + furniture GLBs, avatars, shared animation sets,
│   │                      Module.json (modules, boxes, anchors, clips), Layout.json, Actions.json
│   ├── rig/               rig templates (Blender + glTF), bone lists, validate_avatar.py
│   └── demo/clips.html    clip browser
├── skills/avatar-builder/ SKILL.md — how to build custom avatars and furniture
└── tools/                 dev helpers (animation extraction, room editor, smoke test)
```

## Development

```bash
# JS syntax + plugin smoke
~/.hermes/hermes-agent/ui-tui/node_modules/.bin/esbuild desktop/plugin.js --loader:.js=jsx --jsx=automatic --outfile=/dev/null
node tools/smoke.mjs

# manifest + SDK validation
hermes plugins manifest . --check
hermes plugins validate . --require-sdk

# validate an avatar GLB against the avatar contract
python3 assets/rig/validate_avatar.py assets/room/Herman.glb
```

Deploy: install the plugin folder from the Hermes plugins page (Desktop target) or copy it into `~/.hermes/plugins/hermes-nook/`.

## Assets & licensing

- Room, furniture, Herman, Hermine, Hermobot and the rig templates were produced for this plugin (MIT for the plugin code).
- The shared animation sets contain generic skeleton clips for the shipped rigs.

## Layout data

`assets/room/Module.json` describes every module: `file`, `pos`, `yaw`, `boxes` (collision), `anchors` (stand/sit/approach points), `clips`, optional `parts` and `clearances`. See `skills/avatar-builder/SKILL.md` for the furniture contract.
