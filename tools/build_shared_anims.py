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
    def __init__(self, nodes: list[dict], src_doc: dict | None = None, src_bin: bytes = b""):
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
        self.meshes: list[dict] = []
        self._view_cache: dict[tuple[int, int], int] = {}
        if src_doc:
            self._add_morph_placeholders(src_doc)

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

    def _add_raw(self, payload: bytes, acc_type: str, count: int, minmax=None) -> int:
        while len(self.bin) % 4:
            self.bin.append(0)
        off = len(self.bin)
        self.bin.extend(payload)
        self.buffer_views.append({"buffer": 0, "byteOffset": off, "byteLength": len(payload)})
        acc = {"bufferView": len(self.buffer_views) - 1, "componentType": 5126, "count": count, "type": acc_type}
        if minmax:
            acc["min"], acc["max"] = minmax
        self.accessors.append(acc)
        return len(self.accessors) - 1

    def _add_morph_placeholders(self, src_doc: dict):
        """Shared animation-only GLBs still need nodes with morphTargetInfluences
        so GLTFLoader can build the weights tracks (Hermobot charging face,
        battery LEDs). Add tiny placeholder meshes for source morph meshes."""
        pos = self._add_raw(struct.pack("<9f", 0, 0, 0, 0.001, 0, 0, 0, 0.001, 0),
                            "VEC3", 3, ([0, 0, 0], [0.001, 0.001, 0]))
        zero = self._add_raw(struct.pack("<9f", 0, 0, 0, 0, 0, 0, 0, 0, 0),
                             "VEC3", 3, ([0, 0, 0], [0, 0, 0]))
        weight_nodes = set()
        for anim in src_doc.get("animations", []):
            for ch in anim.get("channels", []):
                if ch.get("target", {}).get("path") == "weights" and ch["target"].get("node") is not None:
                    weight_nodes.add(ch["target"]["node"])
        for i, node in enumerate(src_doc.get("nodes", [])):
            if i >= len(self.nodes) or "mesh" not in node or i not in weight_nodes:
                continue
            mesh_def = src_doc["meshes"][node["mesh"]]
            prims = mesh_def.get("primitives", [])
            target_count = len(prims[0].get("targets", [])) if prims else 0
            if not target_count:
                continue
            prim = {"attributes": {"POSITION": pos}, "targets": [{"POSITION": zero} for _ in range(target_count)]}
            mesh = {"name": node.get("name", ""), "primitives": [prim]}
            if isinstance(mesh_def.get("extras"), dict):
                mesh["extras"] = mesh_def["extras"]
            self.meshes.append(mesh)
            self.nodes[i]["mesh"] = len(self.meshes) - 1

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
            "meshes": self.meshes,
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


ANIM_SOURCE_DIRS = [
    pathlib.Path.home() / ".hermes" / "cache" / "scratch" / "wohnstudio2",
    pathlib.Path.home() / ".hermes" / "cache" / "scratch" / "avatar_backup_embedded",
]


def read_with_anims(primary: pathlib.Path, fallback_names: list[str]):
    candidates = [primary] + [d / name for d in ANIM_SOURCE_DIRS for name in fallback_names]
    for path in candidates:
        if not path.is_file():
            continue
        doc, binc = read_glb(path)
        if doc.get("animations"):
            return doc, binc
    raise SystemExit(f"no animated source found for {primary.name} (looked for {fallback_names}); pass an avatar with embedded clips")


def build_no_tail():
    doc, binc = read_with_anims(ROOM / "Hermobot.glb", ["Riva.glb", "Hermobot.glb"])
    pack = AnimPacker(doc["nodes"], doc, binc)
    for anim in doc.get("animations", []):
        pack.add_clip(0, doc, binc, anim)
    pack.write(ROOM / "Animations-no-tail.glb", root_nodes(doc))


def build_with_tail():
    felix_path = LOCAL_AVATARS / "Felix.glb"
    if not felix_path.is_file():
        felix_path = pathlib.Path.home() / ".hermes" / "cache" / "scratch" / "wohnstudio2" / "Felix.glb"
    fdoc, fbin = read_with_anims(felix_path, ["Felix.glb"])
    pack = AnimPacker(fdoc["nodes"], fdoc, fbin)
    have = set()
    for anim in fdoc.get("animations", []):
        pack.add_clip(0, fdoc, fbin, anim)
        have.add(anim.get("name"))
    # Dock clips only exist in Hermobot/Riva; graft the missing ones by bone name.
    rdoc, rbin = read_with_anims(ROOM / "Hermobot.glb", ["Riva.glb", "Hermobot.glb"])
    for anim in rdoc.get("animations", []):
        if anim.get("name") not in have:
            pack.add_clip(1, rdoc, rbin, anim)
            have.add(anim.get("name"))
    pack.write(ROOM / "Animations-with-tail.glb", root_nodes(fdoc))


if __name__ == "__main__":
    build_no_tail()
    build_with_tail()
