---
name: avatar-builder
description: Build a custom avatar or furniture piece for Meet Your Agent (rig, clips, morphs, validation).
---

# Building custom avatars and furniture (Meet Your Agent)

Shipped in `assets/rig/`:
- `Rig-no-tail.blend` (40 bones), `Rig-with-tail.blend` (48 = 40 + `Schweif.00..07`)
- `Rig-no-tail.glb` / `Rig-with-tail.glb` (preview meshes), `Rig-*.json` (bone list with head/tail in metres, Blender space: +Z up, facing −Y)
- `Avatar-Templates.txt` (original notes, German), `validate_avatar.py` (stdlib-only checker)

## Avatar requirements

1. **Skeleton** = one of the templates (same bone names, hierarchy, bind/T-pose, 1:1 scale — 3 m of walking stays 3 m).
2. **Clips do NOT have to be in the avatar GLB.** The scene loads the shared set automatically: `Animations-no-tail.glb` (rig without `Schweif.*`) or `Animations-with-tail.glb`. Both hold the 26 standard clips plus the 5 dock clips. An avatar GLB only needs mesh + skeleton + morph targets. Own poses/clips are optional: if the GLB contains clips, the scene prefers them, and then all 26 names below must be present.
   Standard clips: `Sit, StandUp, StartTyping, Type, LeanBack, Relax, Lie, Sleep, GetUp, TakeSpoon, Cook, ReleaseSpoon, Rummage, TubeUse, LookOut, Ponder, Wave, Walk, WaveArm, CouchSit, CouchIdle, CouchUp, DiningSit, DiningIdle, DiningUp, DiningEat`.
   Dock clips: `DockEnter, DockIn, ChargeIdle, DockOut, DockExit`.
3. **Morph targets** on the face mesh (19 names, exactly): `Blinzeln.L, Blinzeln.R, Zwinkern.L, Zwinkern.R, Augen_weit, Lachen, Gaehnen, Braue hoch.L, Braue hoch.R, Braue_runter, Wütend, Traurig, Lächeln, Mund_A, Mund_E, Mund_I, Mund_O, Mund_U, Mund_zu`. Optional: `Sprechen` (lip sync), `Aus`, `Standby` (charging monitor).
4. Export as **glTF 2.0 Binary (.glb)** with skinning + morph targets; `Walk` must be in place (no root motion — the scene moves the avatar at 1.15 m/s).
5. Under ~25 MB, feet on y=0 (glTF is Y-up), height about 1.6–1.9 m.

## Avatar workflow

1. Open a copy of the matching `.blend` template (`Avatar` = armature; remove the `Vorschau` mesh).
2. Model your mesh in rest/T-pose (Blender +Z up, facing −Y), feet on the floor, keep the rig scale untouched.
3. Make the rig active last: Ctrl+P → With Automatic Weights. Fix shoulders/hips/fingers/knees in weight paint; rigid parts get weight 1 on a single bone; a tail gets soft weights across the 8 tail bones.
4. Add shape keys with the morph names listed above.
5. Export as `<Name>.glb` — no animations needed (clips come from the shared set).
6. Check: `python3 assets/rig/validate_avatar.py <Name>.glb` must print `OK`.
7. Install: copy `<Name>.glb` into `assets/room/`, then set the Avatar setting to `Name` (no `.glb`, `[A-Za-z0-9_-]+`). The scene loads `assets/room/<Name>.glb`.
8. Test in the room (`/meet`): Sit/Typing/LookOut, lips while `speaking`, blinking.

## Building furniture / adding activities

Furniture is data-driven: one GLB plus one entry in `assets/room/Module.json` — no scene code needed for existing activities.

**Furniture GLB** — carry a clip whose name matches the avatar animation the furniture belongs to:
- `Rummage` → drawer/cabinet opens while the avatar rummages
- `Cook` / `TakeSpoon` / `ReleaseSpoon` → kitchen unit, pot, spoon
- `TubeUse` → hatch/flap (pneumatic tube)
- `LookOut` → window
- `Lie`, `Sleep`, `GetUp` → bed
- `Sit`, `StandUp`, `StartTyping`, `Type`, `LeanBack`, `Relax` → desk chair (desk station)
- `CouchSit`, `CouchIdle`, `CouchUp` → couch
- `DiningSit`, `DiningIdle`, `DiningUp`, `DiningEat` → dining chair/table
- `DockEnter`, `DockIn`, `ChargeIdle`, `DockOut`, `DockExit` → charging dock

The scene runs `syncModuleClips(avatarClipName)`: when the avatar plays a clip, every placed module plays its own clip of the same name in its own mixer. That is the whole contract — the same furniture clip works with every avatar, because avatars share one skeleton and one clip set.

**Module.json entry** (metres, degrees):
```json
"Kaffeeecke": {
  "file": "Kaffeeecke.glb",
  "pos": [2.0, 0.0, -2.0],
  "yaw": 0,
  "boxes": [[0, 0.9, 0, 1.2, 1.8, 0.6]],
  "anchors": {"A11": [0, 0, 0.75, 180]},
  "clips": ["Rummage"]
}
```
`boxes` are collision boxes `[cx, cy, cz, sx, sy, sz]`; `anchors` are `[x, y, z, yaw_deg]` in the module's local space (`[0,0,0]` = module origin); `clips` lists the animation names in the GLB.
Add the module to `assets/room/Layout.json` (or pick it via "Modul hinzufügen" in the room editor) — floor plan editor and scene pick it up automatically.

**A new activity that has no avatar clip yet** needs more than furniture:
1. Add the avatar clip to both shared sets (`Animations-with-tail.glb`, `Animations-no-tail.glb`).
2. Give the furniture its clip with the same name.
3. Add a station in `assets/scene.html` (`STATIONS`: `{anchor: 'A11', loop: 'NeueAktion'}` — anchor name matches the module anchor).
4. Optionally add the station to `LIVING_PLACES` in `desktop/plugin.js` so living mode visits it.

**One clip per seat:** a dining group carries one clip set per seat (`DiningSit_L1`/`DiningUp_L1`/`DiningEat_L1` … `R2`) plus seat anchors `L1/L2/R1/R2` (+ `*_Start`). The `dining` station picks a seat (`state.diningSeat`); while the avatar plays `DiningSit`/`DiningEat`/`DiningUp`, the module plays the same name with the seat suffix (`syncModuleClips` tries `<clip>_<seat>` first, then `<clip>`). Multiple avatars seated at different seats at once is mechanically possible but not driven by the scene yet.

## Typical mistakes

- **Shifted T-pose / changed scale** → contacts at chair, seat surfaces and handles no longer line up.
- **Root motion in `Walk`** → avatar slides or snaps; keep it in place.
- **Morph names differ** (`MundA` instead of `Mund_A`, `Blinken` instead of `Blinzeln`) → face stays stiff.
- **No skin/joints** → enable "Skinning" on export.
- **Partial baked clips** (if you do embed clips) → the validator lists missing ones; the scene only uses baked clips when the GLB has any.
- **Missing `Module.json` entry** → the GLB sits in the folder but the room editor and scene ignore it.
