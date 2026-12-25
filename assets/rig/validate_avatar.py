#!/usr/bin/env python3
"""Check a custom avatar GLB against the Meet-Your-Agent avatar contract.

Usage:  python3 validate_avatar.py path/to/Avatar.glb [--json]

Stdlib only. Exit code 0 = no errors (warnings allowed), 1 = errors.
"""
from __future__ import annotations

import json
import struct
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent

REQUIRED_CLIPS = [
    "Sit", "StandUp", "StartTyping", "Type", "LeanBack", "Relax",
    "Lie", "Sleep", "GetUp", "TakeSpoon", "Cook", "ReleaseSpoon",
    "Rummage", "TubeUse", "LookOut", "Ponder", "Wave", "Walk", "WaveArm",
    "CouchSit", "CouchIdle", "CouchUp", "DiningSit", "DiningIdle", "DiningUp", "DiningEat",
]
OPTIONAL_CLIPS = ["DockEnter", "DockIn", "ChargeIdle", "DockOut", "DockExit"]
REQUIRED_SHAPES = [
    "Blinzeln.L", "Blinzeln.R", "Zwinkern.L", "Zwinkern.R", "Augen_weit",
    "Lachen", "Gaehnen", "Braue hoch.L", "Braue hoch.R", "Braue_runter",
    "Wütend", "Traurig", "Lächeln",
    "Mund_A", "Mund_E", "Mund_I", "Mund_O", "Mund_U", "Mund_zu",
]
OPTIONAL_SHAPES = ["Sprechen", "Aus", "Standby"]
MAX_MB = 25.0


def glb_json(path: Path) -> dict:
    data = path.read_bytes()
    if data[:4] != b"glTF":
        raise ValueError("not a GLB (missing glTF magic)")
    off, out = 12, None
    while off + 8 <= len(data):
        clen, ctype = struct.unpack_from("<II", data, off)
        if ctype == 0x4E4F534A:  # JSON
            out = json.loads(data[off + 8: off + 8 + clen])
        off += 8 + clen
    if out is None:
        raise ValueError("no JSON chunk")
    return out


def rig_bones(name: str):
    p = HERE / name
    if not p.is_file():
        return None
    return {b["name"] for b in json.loads(p.read_text(encoding="utf-8"))}


def validate(path: Path) -> dict:
    errors, warnings = [], []
    size_mb = path.stat().st_size / 1e6
    if size_mb > MAX_MB:
        warnings.append(f"file {size_mb:.1f} MB > {MAX_MB} MB — check catalog limit")
    j = glb_json(path)
    nodes = [n.get("name", "") for n in j.get("nodes", [])]
    names = set(nodes)
    anims = [(a.get("name") or "") for a in j.get("animations", [])]
    shapes = set()
    for m in j.get("meshes", []):
        tw = (m.get("extras") or {}).get("targetNames") or []
        shapes.update(tw)
    skins = j.get("skins", [])
    joints = len(skins[0].get("joints", [])) if skins else 0
    if not skins:
        errors.append("no skin/skeleton (export a skinned mesh)")

    b40 = rig_bones("Rig-no-tail.json") or set()
    b48 = rig_bones("Rig-with-tail.json") or set()
    if b40:
        # Steuerknochen, die ungenutzt bleiben duerfen (Herman/Hermine/Hermobot haben sie nicht)
        optional_bones = {"Kiefer", "Ohr.L", "Ohr.R"}
        missing = sorted((b40 - names) - optional_bones)
        if missing:
            errors.append("missing bones (rig template): " + ", ".join(missing[:8]) + (" …" if len(missing) > 8 else ""))
        opt_missing = sorted((b40 - names) & optional_bones)
        if opt_missing:
            warnings.append("optional control bones missing: " + ", ".join(opt_missing))
    if anims:
        missing_clips = [c for c in REQUIRED_CLIPS if c not in anims]
        if missing_clips:
            errors.append("missing clips: " + ", ".join(missing_clips))
        extra = [c for c in anims if c not in REQUIRED_CLIPS + OPTIONAL_CLIPS]
        if extra:
            warnings.append("unknown clips (ignored): " + ", ".join(extra))
    else:
        warnings.append(
            "no clips in avatar -> scene uses the shared animation set "
            "(Animations-with-tail.glb / Animations-no-tail.glb)"
        )
    missing_shapes = [s for s in REQUIRED_SHAPES if s not in shapes]
    if missing_shapes:
        errors.append("missing morph targets: " + ", ".join(missing_shapes))
    return {
        "file": str(path),
        "size_mb": round(size_mb, 2),
        "nodes": len(nodes),
        "joints": joints,
        "clips": len(anims),
        "shapes": len(shapes),
        "dock_clips": [c for c in OPTIONAL_CLIPS if c in anims],
        "errors": errors,
        "warnings": warnings,
        "ok": not errors,
    }


def main(argv):
    if len(argv) < 2 or not Path(argv[1]).is_file():
        print(__doc__)
        return 2
    rep = validate(Path(argv[1]))
    if "--json" in argv:
        print(json.dumps(rep, ensure_ascii=False, indent=2))
    else:
        print(f"{rep['file']}  ({rep['size_mb']} MB, {rep['joints']} joints, {rep['clips']} clips, {rep['shapes']} shapes)")
        for e in rep["errors"]:
            print("  ERROR: " + e)
        for w in rep["warnings"]:
            print("  WARNING: " + w)
        print("OK" if rep["ok"] else "FAILED")
    return 0 if rep["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
