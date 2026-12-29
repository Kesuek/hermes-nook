"""Build the shared fallback animation sets from the new avatar GLBs.

Usage: python3 tools/build_shared_anims.py

- Animations-no-tail.glb  <- Hermobot.glb (has every clip incl. Dock*)
- Animations-with-tail.glb <- Felix.glb (tail/ears) + Dock* clips from Hermobot.glb

Outputs are animation-only GLBs (skeleton node tree without meshes/skins) so
GLTFLoader exposes AnimationClips whose track names bind by bone name.
"""
from __future__ import annotations

import json
import pathlib
import struct

ROOT = pathlib.Path(__file__).resolve().parent.parent
ROOM = ROOT / "assets" / "room"
LOCAL_AVATARS = pathlib.Path.home() / ".hermes" / "plugin-data" / "hermes-nook" / "avatars"

STRIP_NODE_KEYS = ("mesh", "skin", "camera", "weights", "extensions", "extras")


def read_glb(path: pathlib.Path):
    raw = path.read_bytes()
    off = 12
    doc = None
    bin_data = b""
    while off + 8 <= len(raw):
        length, kind = struct.unpack_from("<II", raw, off)
        chunk = raw[off + 8 : off + 8 + length]
        off += 8 + length
        if kind == 0x4E4F534A:
            doc = json.loads(chunk)
        elif kind == 0x004E4942:
            bin_data = chunk
    if doc is None:
        raise ValueError(f"{path}: not a GLB")
    return doc, bin_data


class AnimPacker:
    def __init__(self, nodes: list[dict]):
        self.nodes = []
        for n in nodes:
            clean = {k: v for k, v in n.items() if k not in STRIP_NODE_KEYS}
            self.nodes.append(clean)
        self.node_index = {}
        for i, n in enumerate(self.nodes):
            if n.get("name") and n["name"] not in self.node_index:
                self.node_index[n["name"]] = i
        self.bin = bytearray()
        self.buffer_views: list[dict] = []
        self.accessors: list[dict] = []
        self.animations: list[dict] = []
        self._view_cache: dict[tuple[int, int], int] = {}

    def _align4(self):
        while len(self.bin) % 4:
            self.bin.append(0)

    def _copy_view(self, src_tag: int, doc: dict, binc: bytes, view_idx: int) -> int:
        key = (src_tag, view_idx)
        if key in self._view_cache:
            return self._view_cache[key]
        bv = doc["bufferViews"][view_idx]
        start = bv.get("byteOffset", 0)
        end = start + bv["byteLength"]
        self._align4()
        new_off = len(self.bin)
        self.bin.extend(binc[start:end])
        new_bv = dict(bv)
        new_bv["byteOffset"] = new_off
        new_bv["buffer"] = 0
        self.buffer_views.append(new_bv)
        idx = len(self.buffer_views) - 1
        self._view_cache[key] = idx
        return idx

    def _copy_accessor(self, src_tag: int, doc: dict, binc: bytes, acc_idx: int) -> int:
        acc = dict(doc["accessors"][acc_idx])
        acc["bufferView"] = self._copy_view(src_tag, doc, binc, acc["bufferView"])
        self.accessors.append(acc)
        return len(self.accessors) - 1

    def add_clip(self, src_tag: int, doc: dict, binc: bytes, anim: dict, name: str | None = None):
        clips = doc.get("animations") or []
        channels_out = []
        samplers_out = []
        sampler_map = {}
        for ch in anim.get("channels", []):
            target = dict(ch.get("target", {}))
            tn = target.get("node")
            node_name = None
            if tn is not None and 0 <= tn < len(doc.get("nodes", [])):
                node_name = doc["nodes"][tn].get("name")
            if node_name is None or node_name not in self.node_index:
                continue
            target["node"] = self.node_index[node_name]
            sidx = ch["sampler"]
            if sidx not in sampler_map:
                s = anim["samplers"][sidx]
                s2 = {}
                for k, v in s.items():
                    if k in ("input", "output"):
                        s2[k] = self._copy_accessor(src_tag, doc, binc, v)
                    else:
                        s2[k] = v
                samplers_out.append(s2)
                sampler_map[sidx] = len(samplers_out) - 1
            channels_out.append({"sampler": sampler_map[sidx], "target": target})
        if not channels_out:
            return
        self.animations.append({"name": name or anim.get("name", "Clip"), "channels": channels_out, "samplers": samplers_out})

    def write(self, path: pathlib.Path, scene_roots: list[int]):
        self._align4()
        doc = {
            "asset": {"version": "2.0", "generator": "hermes-nook build_shared_anims.py"},
            "scene": 0,
            "scenes": [{"nodes": scene_roots}],
            "nodes": self.nodes,
            "animations": self.animations,
            "accessors": self.accessors,
            "bufferViews": self.buffer_views,
            "buffers": [{"byteLength": len(self.bin)}],
        }
        js = json.dumps(doc, separators=(",", ":")).encode("utf-8")
        js += b" " * ((4 - len(js) % 4) % 4)
        bin_out = bytes(self.bin)
        total = 12 + 8 + len(js) + 8 + len(bin_out)
        out = bytearray()
        out += struct.pack("<III", 0x46546C67, 2, total)
        out += struct.pack("<II", len(js), 0x4E4F534A)
        out += js
        out += struct.pack("<II", len(bin_out), 0x004E4942)
        out += bin_out
        path.write_bytes(bytes(out))
        print(f"{path.name}: {len(self.animations)} clips, {len(self.nodes)} nodes, {len(out) / 1e6:.2f} MB")


def root_nodes(doc: dict) -> list[int]:
    """Scene root that contains the skeleton (descendant named 'Becken')."""
    nodes = doc.get("nodes", [])

    def has_becken(idx: int, seen=None) -> bool:
        seen = seen or set()
        if idx in seen:
            return False
        seen.add(idx)
        n = nodes[idx]
        if n.get("name") == "Becken":
            return True
        return any(has_becken(c, seen) for c in n.get("children", []))

    sc = doc.get("scenes", [{}])[0]
    listed = list(sc.get("nodes", range(len(nodes))))
    for i in listed:
        if has_becken(i):
            return [i]
    children = set()
    for n in nodes:
        children.update(n.get("children", []))
    roots = [i for i in listed if i not in children]
    return roots or listed


def build_no_tail():
    doc, binc = read_glb(ROOM / "Hermobot.glb")
    pack = AnimPacker(doc["nodes"])
    for anim in doc.get("animations", []):
        pack.add_clip(0, doc, binc, anim)
    pack.write(ROOM / "Animations-no-tail.glb", root_nodes(doc))


def build_with_tail():
    felix_path = LOCAL_AVATARS / "Felix.glb"
    if not felix_path.is_file():
        felix_path = pathlib.Path("/home/felix/.hermes/cache/scratch/wohnstudio2/Felix.glb")
    fdoc, fbin = read_glb(felix_path)
    pack = AnimPacker(fdoc["nodes"])
    have = set()
    for anim in fdoc.get("animations", []):
        pack.add_clip(0, fdoc, fbin, anim)
        have.add(anim.get("name"))
    # Dock clips only exist in Hermobot/Riva; graft the missing ones by bone name.
    rdoc, rbin = read_glb(ROOM / "Hermobot.glb")
    for anim in rdoc.get("animations", []):
        if anim.get("name") not in have:
            pack.add_clip(1, rdoc, rbin, anim)
            have.add(anim.get("name"))
    pack.write(ROOM / "Animations-with-tail.glb", root_nodes(fdoc))


if __name__ == "__main__":
    build_no_tail()
    build_with_tail()
