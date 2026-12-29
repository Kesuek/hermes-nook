# Changelog

All notable changes to Hermes Nook. Versions follow the plugin manifest (`plugin.yaml`).

## 0.4.8 — in development (after 0.4.7)

### Added
- TV is off by default, even when a video file is present (`tv on/off` command, `nook_scene tv on|off`)
- Media slideshows for the picture frame and the television: playlists mixing images and videos, images advance every configured number of seconds, videos play to the end and the next item follows; `/media` and `/media/{module}` backend routes (legacy `photo.json` / `video.json` seed the playlists)
- Furniture configuration in the floor-plan editor: select a module and edit its media playlist (add/remove/reorder files, image duration); `Module.json` carries `config.media`
- Wall, ceiling and wallpaper config moved into the floor-plan editor; per-wall wallpaper patterns (`paperBack/paperFront/paperLeft/paperRight`), pattern color and repeat size
- Multiple instances per module: two filing cabinets are both usable; the files station picks a different free cabinet per visit
- Cabinet drawers: each clip plays once open-rummage-close, next repetition picks a different drawer
- Hermobot charging face (Standby morph + battery LEDs) via tiny morph placeholder meshes in the shared animation sets
- `nook_scene` light action (on/off/brighter/darker/wider/narrower/multi/hex, key:value tokens) and `tv` action
- Wall/ceiling finish pack (wall + ceiling colors, 7 procedural wallpaper patterns, repeat size, world-space UVs)
- Studio lighting from the Wohnstudio pack (emissive strips + wall spill shader), room-wide brightness, light panel color cycling
- Howlmes wolf avatar (Fenris rig, shared with-tail animations)
- Externalized animations: avatars carry mesh/skeleton/morphs only; shared sets `Animations-no-tail/with-tail` (42 clips each) with a track filter to the bones an avatar has
- Free-standing roam mode with gesture scheduler; emotes are one-shot reactions (Ponder stays the idle gesture); body emotes while seated (upper-body additive layer)
- Procedural relaxed sitting at the desk and procedural free-standing idle
- Clean station exits (desk StandUp trimmed to 2.9 s, CouchUp, dining roots) with exit lock + queued `go`
- Meeting new-chat: session created immediately at meeting start; submit via gateway RPC with `surface: 'voice-live'`
- Meeting chat text buffered and types out once TTS audio actually starts
- Dock root fix (no double offset), `files:<1-4>` drawer choice, fridge/panel stations, clock dials
- Speech: `cleanForSpeech` strips technical tokens inside sentences; the whole cleaned reply is spoken (no 3-sentence cut)

### Fixed
- One-frame T-pose between chained once-clips (old action retired after the next one starts instead of `stop()` in the finished handler)
- Rummage top-drawer clip: hand/finger tracks held at the start pose
- Ponder T-pose (played additively over the stand pose)
- Duplicate meeting reply chat message after the reveal finished
- Ceiling bright hotspot (overhead point lights lowered, ceiling roughness 1)
- Lamp-less corner light source removed
- Leaving the cabinet: the walker holds the last pose and rotation for one frame while the Walk clip is evaluated by the mixer before the root starts turning (no brief T-pose at the end of the cabinet visit)

## 0.4.7 and earlier

See the git history for the 0.4.x series (Wohnstudio pack, wall modules, dining group, TV video, setting panel, room editor, meeting transcript, shared animation sets, avatar picker).
