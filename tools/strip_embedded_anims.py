"""Strip embedded animations from avatar GLBs (animations live in the shared
Animations-no-tail.glb / Animations-with-tail.glb sets instead).

Usage: python3 tools/strip_embedded_anims.py <avatar.glb> [more.glb ...]
"""
from __future__ import annotations

import copy
import json
import pathlib
import struct
import sys


def read_glb(path: pathlib.Path):
    raw = path.read_bytes()
    off = 12
    doc = None
    binc = b""
    while off + 8 <= len(raw):
        length, kind = struct.unpack_from("<II", raw, off)
        chunk = raw[off + 8 : off + 8 + length]
        off += 8 + length
        if kind == 0x4E4F534A:
            doc = json.loads(chunk)
        elif kind == 0x004E4942:
            binc = chunk
    if doc is None:
        raise ValueError(f"{path}: not a GLB")
    return doc, binc


def write_glb(path: pathlib.Path, doc: dict, binc: bytes):
    js = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    js += b" " * ((4 - len(js) % 4) % 4)
    binc = binc + b"\0" * ((4 - len(binc) % 4) % 4)
    total = 12 + 8 + len(js) + 8 + len(binc)
    out = bytearray()
    out += struct.pack("<III", 0x46546C67, 2, total)
    out += struct.pack("<II", len(js), 0x4E4F534A)
    out += js
    out += struct.pack("<II", len(binc), 0x004E4942)
    out += binc
    path.write_bytes(bytes(out))


def used_accessors(doc: dict) -> set[int]:
    used: set[int] = set()
    for mesh in doc.get("meshes", []):
        for prim in mesh.get("primitives", []):
            for a in prim.get("attributes", {}).values():
                used.add(a)
            if "indices" in prim:
                used.add(prim["indices"])
            for tgt in prim.get("targets", []):
                used.update(tgt.values())
    for skin in doc.get("skins", []):
        if "inverseBindMatrices" in skin:
            used.add(skin["inverseBindMatrices"])
    return used


def used_buffer_views(doc: dict, used_acc: set[int]) -> set[int]:
    views: set[int] = set()
    for i in used_acc:
        if i < len(doc.get("accessors", [])):
            a = doc["accessors"][i]
            if "bufferView" in a:
                views.add(a["bufferView"])
            sp = a.get("sparse")
            if sp:
                if "indices" in sp and "bufferView" in sp["indices"]:
                    views.add(sp["indices"]["bufferView"])
                if "values" in sp and "bufferView" in sp["values"]:
                    views.add(sp["values"]["bufferView"])
    for img in doc.get("images", []):
        if "bufferView" in img:
            views.add(img["bufferView"])
    return views


def strip(path: pathlib.Path):
    doc, binc = read_glb(path)
    if not doc.get("animations"):
        print(f"{path.name}: no animations")
        return
    had = len(doc["animations"])
    doc.pop("animations", None)
    acc_keep = sorted(used_accessors(doc))
    acc_map = {old: new for new, old in enumerate(acc_keep)}
    view_keep = sorted(used_buffer_views(doc, set(acc_keep)))
    view_map = {old: new for new, old in enumerate(view_keep)}
    # rebuild binary + bufferViews
    new_bin = bytearray()
    new_views = []
    for old in view_keep:
        bv = copy.deepcopy(doc["bufferViews"][old])
        start = bv.get("byteOffset", 0)
        end = start + bv["byteLength"]
        while len(new_bin) % 4:
            new_bin.append(0)
        bv["byteOffset"] = len(new_bin)
        bv["buffer"] = 0
        new_bin.extend(binc[start:end])
        new_views.append(bv)
    new_acc = []
    for old in acc_keep:
        acc = copy.deepcopy(doc["accessors"][old])
        if "bufferView" in acc:
            acc["bufferView"] = view_map[acc["bufferView"]]
        sp = acc.get("sparse")
        if sp:
            if "indices" in sp and "bufferView" in sp["indices"]:
                sp["indices"]["bufferView"] = view_map[sp["indices"]["bufferView"]]
            if "values" in sp and "bufferView" in sp["values"]:
                sp["values"]["bufferView"] = view_map[sp["values"]["bufferView"]]
        new_acc.append(acc)
    for mesh in doc.get("meshes", []):
        for prim in mesh.get("primitives", []):
            prim["attributes"] = {k: acc_map[v] for k, v in prim.get("attributes", {}).items()}
            if "indices" in prim:
                prim["indices"] = acc_map[prim["indices"]]
            if "targets" in prim:
                prim["targets"] = [{k: acc_map[v] for k, v in tgt.items()} for tgt in prim["targets"]]
    for skin in doc.get("skins", []):
        if "inverseBindMatrices" in skin:
            skin["inverseBindMatrices"] = acc_map[skin["inverseBindMatrices"]]
    doc["accessors"] = new_acc
    doc["bufferViews"] = new_views
    doc["buffers"] = [{"byteLength": len(new_bin)}]
    for img in doc.get("images", []):
        if "bufferView" in img:
            img["bufferView"] = view_map[img["bufferView"]]
    assert not doc.get("animations")
    write_glb(path, doc, bytes(new_bin))
    print(f"{path.name}: stripped {had} clips ({len(new_bin) / 1e6:.2f} MB left)")


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        strip(pathlib.Path(arg))
