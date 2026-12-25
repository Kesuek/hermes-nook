#!/usr/bin/env python3
"""Avatare ohne Clips + gemeinsame Animations-Sets.

- extrahiert die Clips aus Avatar-GLBs in eigenstaendige Animations-GLBs
  (nur Skelett-Knoten + Animationen + deren Accessoren)
- entfernt danach die Animationen aus den Avatar-GLBs (Mesh/Skelett/Morphs
  bleiben) und kompaktiert die Buffer (ungenutzte Accessoren/BufferViews weg)

Aufruf:  python3 tools/extract_anims.py
"""
from __future__ import annotations

import json
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
W = ROOT / "assets" / "room"


def read_glb(path: Path):
    data = path.read_bytes()
    if data[:4] != b"glTF":
        raise ValueError(f"{path}: kein GLB")
    off, j, binc = 12, None, b""
    while off + 8 <= len(data):
        clen, ctype = struct.unpack_from("<II", data, off)
        chunk = data[off + 8 : off + 8 + clen]
        if ctype == 0x4E4F534A:
            j = json.loads(chunk)
        elif ctype == 0x004E4942:
            binc = chunk
        off += 8 + clen
    if j is None:
        raise ValueError(f"{path}: kein JSON-Chunk")
    return j, binc


def write_glb(path: Path, j: dict, binc: bytes) -> None:
    js = json.dumps(j, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    js += b" " * ((4 - len(js) % 4) % 4)
    binc = bytes(binc) + b"\0" * ((4 - len(binc) % 4) % 4)
    total = 12 + 8 + len(js) + (8 + len(binc) if binc else 0)
    out = bytearray()
    out += b"glTF" + struct.pack("<II", 2, total)
    out += struct.pack("<II", len(js), 0x4E4F534A) + js
    if binc:
        out += struct.pack("<II", len(binc), 0x004E4942) + binc
    path.write_bytes(bytes(out))


def compact(j: dict, binc: bytes, keep_accs) -> tuple[dict, bytes]:
    """Rebuild accessors/bufferViews/buffer keeping only keep_accs; remap all refs."""
    keep = sorted(set(keep_accs))
    acc_map: dict[int, int] = {}
    bv_map: dict[int, int] = {}
    new_acc, new_bv = [], []
    new_bin = bytearray()
    def map_bv(oldbv: int) -> int:
        if oldbv not in bv_map:
            bv = j["bufferViews"][oldbv]
            start = bv.get("byteOffset", 0)
            ln = bv["byteLength"]
            off = len(new_bin)
            new_bin.extend(binc[start : start + ln])
            pad = (4 - len(new_bin) % 4) % 4
            new_bin.extend(b"\0" * pad)
            nbv = {k: v for k, v in bv.items() if k not in ("buffer", "byteOffset")}
            nbv["buffer"] = 0
            nbv["byteOffset"] = off
            bv_map[oldbv] = len(new_bv)
            new_bv.append(nbv)
        return bv_map[oldbv]

    for old in keep:
        a = json.loads(json.dumps(j["accessors"][old]))
        if "bufferView" in a:
            a["bufferView"] = map_bv(a["bufferView"])
        # sparse accessors (morph-target deltas) reference extra bufferViews
        sp = a.get("sparse")
        if isinstance(sp, dict):
            if isinstance(sp.get("indices"), dict) and "bufferView" in sp["indices"]:
                sp["indices"]["bufferView"] = map_bv(sp["indices"]["bufferView"])
            if isinstance(sp.get("values"), dict) and "bufferView" in sp["values"]:
                sp["values"]["bufferView"] = map_bv(sp["values"]["bufferView"])
        acc_map[old] = len(new_acc)
        new_acc.append(a)

    j = json.loads(json.dumps(j))  # deep copy
    j["accessors"] = new_acc
    j["bufferViews"] = new_bv
    j["buffers"] = [{"byteLength": len(new_bin)}] if new_bin else []

    for m in j.get("meshes", []):
        for p in m.get("primitives", []):
            p["attributes"] = {k: acc_map[v] for k, v in p.get("attributes", {}).items()}
            if "indices" in p:
                p["indices"] = acc_map[p["indices"]]
            if "targets" in p:
                p["targets"] = [{k: acc_map[v] for k, v in t.items()} for t in p["targets"]]
    for s in j.get("skins", []):
        if "inverseBindMatrices" in s:
            s["inverseBindMatrices"] = acc_map[s["inverseBindMatrices"]]
    for an in j.get("animations", []):
        for smp in an.get("samplers", []):
            smp["input"] = acc_map[smp["input"]]
            smp["output"] = acc_map[smp["output"]]
    return j, bytes(new_bin)


def used_accs_without_anim(j: dict, binc: bytes) -> set[int]:
    keep: set[int] = set()
    for m in j.get("meshes", []):
        for p in m.get("primitives", []):
            keep.update(p.get("attributes", {}).values())
            if "indices" in p:
                keep.add(p["indices"])
            for t in p.get("targets", []):
                keep.update(t.values())
    for s in j.get("skins", []):
        if "inverseBindMatrices" in s:
            keep.add(s["inverseBindMatrices"])
    return keep


def anim_accs(j: dict) -> set[int]:
    keep: set[int] = set()
    for an in j.get("animations", []):
        for smp in an.get("samplers", []):
            keep.add(smp["input"])
            keep.add(smp["output"])
    return keep


def compact_only_anim_refs(j: dict, keep_accs: set[int]) -> dict:
    """Copy of j with ONLY animations kept (no meshes/skins), nodes reduced to anim targets."""
    out = {
        "asset": {"version": "2.0", "generator": "meet-your-agent extract_anims.py"},
        "nodes": [],
        "animations": [],
        "accessors": [],
        "bufferViews": [],
        "buffers": [],
    }
    acc_list, bv_list, new_acc, new_bv = [], [], [], []
    new_bin = bytearray()
    # sorted accessors
    acc_map, bv_map = {}, {}
    for old in sorted(keep_accs):
        a = dict(j["accessors"][old])
        if "bufferView" in a:
            oldbv = a["bufferView"]
            if oldbv not in bv_map:
                bv = j["bufferViews"][oldbv]
                start = bv.get("byteOffset", 0)
                ln = bv["byteLength"]
                off = len(new_bin)
                # need source binary: handled outside
                bv_map[oldbv] = (bv, start, ln, off)
                new_bin += b"\0" * ln  # placeholder, filled by caller
            nbv = {k: v for k, v in bv.items() if k not in ("buffer", "byteOffset")}
            nbv["buffer"] = 0
            nbv["byteOffset"] = bv_map[oldbv][3]
            bv_map.setdefault(("_idx", oldbv), len(new_bv))
            # only append once
            if len(new_bv) == bv_map[("_idx", oldbv)]:
                new_bv.append(nbv)
            a["bufferView"] = bv_map[("_idx", oldbv)]
        acc_map[old] = len(new_acc)
        new_acc.append(a)
    return out, acc_map, bv_map, new_acc, new_bv, new_bin


def main() -> int:
    src_ohne = W / "Herman.glb"
    src_mit = W / "Felix.glb"
    src_dock = W / "Hermobot.glb"
    out_ohne = W / "Animations-no-tail.glb"
    out_mit = W / "Animations-with-tail.glb"

    def build_set(paths: list[Path]) -> tuple[dict, bytes]:
        nodes: list[dict] = []
        node_idx: dict[str, int] = {}
        animations = []
        accessors, bufferViews = [], []
        binary = bytearray()
        seen_names: set[str] = set()
        for p in paths:
            j, binc = read_glb(p)
            keep = anim_accs(j)
            acc_map, bv_local, new_bin_local = {}, {}, bytearray()
            new_accs, new_bvs = [], []
            base_bin = len(binary)
            base_acc = len(accessors)
            base_bv = len(bufferViews)
            for old in sorted(keep):
                a = dict(j["accessors"][old])
                if "bufferView" in a:
                    oldbv = a["bufferView"]
                    if oldbv not in bv_local:
                        bv = j["bufferViews"][oldbv]
                        start = bv.get("byteOffset", 0)
                        ln = bv["byteLength"]
                        off = len(new_bin_local)
                        new_bin_local += binc[start : start + ln]
                        pad = (4 - len(new_bin_local) % 4) % 4
                        new_bin_local += b"\0" * pad
                        nbv = {k: v for k, v in bv.items() if k not in ("buffer", "byteOffset")}
                        nbv["buffer"] = 0
                        nbv["byteOffset"] = off
                        bv_local[oldbv] = len(new_bvs)
                        new_bvs.append(nbv)
                    a["bufferView"] = bv_local[oldbv] + base_bv
                acc_map[old] = len(new_accs)
                new_accs.append(a)
            binary += new_bin_local
            accessors += new_accs
            for nbv in new_bvs:
                nbv["byteOffset"] += base_bin
                bufferViews.append(nbv)
            for an in j.get("animations", []):
                if an.get("name") in seen_names:
                    continue
                seen_names.add(an.get("name"))
                chans = []
                for ch in an.get("channels", []):
                    tgt = ch["target"]
                    old_node = tgt["node"]
                    nname = j["nodes"][old_node].get("name") or f"node{old_node}"
                    if nname not in node_idx:
                        node_idx[nname] = len(nodes)
                        nodes.append({"name": nname})
                    chans.append({"sampler": ch["sampler"], "target": {"node": node_idx[nname], "path": tgt["path"]}})
                samps = []
                for smp in an.get("samplers", []):
                    ns = {k: v for k, v in smp.items() if k in ("interpolation",)}
                    ns["input"] = acc_map[smp["input"]] + base_acc
                    ns["output"] = acc_map[smp["output"]] + base_acc
                    samps.append(ns)
                animations.append({"name": an.get("name"), "channels": chans, "samplers": samps})
        out = {
            "asset": {"version": "2.0", "generator": "meet-your-agent extract_anims.py"},
            "nodes": nodes,
            "animations": animations,
            "accessors": accessors,
            "bufferViews": bufferViews,
            "buffers": [{"byteLength": len(binary)}],
        }
        return out, bytes(binary)

    for out, srcs in ((out_ohne, [src_ohne, src_dock]), (out_mit, [src_mit, src_dock])):
        j, binc = build_set(srcs)
        write_glb(out, j, binc)
        print(f"geschrieben: {out.name}: {len(j['animations'])} Clips, {len(j['nodes'])} Knoten, {out.stat().st_size/1e3:.0f} kB")

    # Avatare von Animationen befreien (Buffer kompaktieren)
    for name in ("Felix", "Nous-Girl", "Herman", "Hermine", "Hermobot"):
        p = W / f"{name}.glb"
        j, binc = read_glb(p)
        if "animations" not in j:
            print(f"{name}.glb: schon ohne Clips")
            continue
        n = len(j["animations"])
        del j["animations"]
        keep = used_accs_without_anim(j, binc)
        j2, b2 = compact(j, binc, keep)
        write_glb(p, j2, b2)
        print(f"{name}.glb: {n} Clips entfernt, {len(binc)/1e6:.2f} MB -> {len(b2)/1e6:.2f} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
