#!/usr/bin/env python3
"""Build Phone.glb — the bridge-adapter's symbol on the desk: a smartphone lying flat, screen lit.

Runs without Blender or deps: writes a small two-material glTF 2.0 binary (body + glowing screen).
The phone rests on the desk top (y = 0.75 in room coordinates); Module.json places the module so
its origin is under the phone (pos [0.40, 0.0, 2.68], desk is at [0,0,2.84]).

Usage: python3 tools/build_phone.py assets/room/Phone.glb
"""
from __future__ import annotations

import json
import struct
import sys
from pathlib import Path

# phone footprint on the desk (metres): 75 x 155 mm, 9 mm thick, screen on top
X0, X1 = -0.0375, 0.0375
Z0, Z1 = -0.0775, 0.0775
Y_BASE = 0.75
Y_TOP = Y_BASE + 0.009
SCR_M = 0.0045  # screen inset from the body edge


def box(x0, x1, y0, y1, z0, z1):
    """Return (positions, normals, indices) for an axis-aligned box (24 verts, 36 indices)."""
    faces = [
        ((0, 0, 1), [(x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)]),    # +z
        ((0, 0, -1), [(x1, y0, z0), (x0, y0, z0), (x0, y1, z0), (x1, y1, z0)]),  # -z
        ((0, 1, 0), [(x0, y1, z1), (x1, y1, z1), (x1, y1, z0), (x0, y1, z0)]),   # +y
        ((0, -1, 0), [(x0, y0, z0), (x1, y0, z0), (x1, y0, z1), (x0, y0, z1)]),  # -y
        ((1, 0, 0), [(x1, y0, z1), (x1, y0, z0), (x1, y1, z0), (x1, y1, z1)]),   # +x
        ((-1, 0, 0), [(x0, y0, z0), (x0, y0, z1), (x0, y1, z1), (x0, y1, z0)]),  # -x
    ]
    positions, normals, indices = [], [], []
    for normal, quad in faces:
        base = len(positions)
        for v in quad:
            positions.append(v)
            normals.append(normal)
        indices += [base, base + 1, base + 2, base, base + 2, base + 3]
    return positions, normals, indices


def main(out: Path) -> None:
    parts = [
        # (material index, geometry) — body then screen (screen floats 0.2 mm above the top)
        (0, box(X0, X1, Y_BASE, Y_TOP, Z0, Z1)),
        (1, box(X0 + SCR_M, X1 - SCR_M, Y_TOP + 0.0002, Y_TOP + 0.0006, Z0 + SCR_M, Z1 - SCR_M)),
    ]

    blob = bytearray()
    views, accessors, primitives = [], [], []

    def add_view(data: bytes, target: int) -> int:
        while len(blob) % 4:
            blob.append(0)
        views.append({"buffer": 0, "byteOffset": len(blob), "byteLength": len(data), "target": target})
        blob.extend(data)
        return len(views) - 1

    for material, (positions, normals, indices) in parts:
        pos_bytes = b"".join(struct.pack("<3f", *p) for p in positions)
        nrm_bytes = b"".join(struct.pack("<3f", *n) for n in normals)
        idx_bytes = b"".join(struct.pack("<H", i) for i in indices)
        pv = add_view(pos_bytes, 34962)
        nv = add_view(nrm_bytes, 34962)
        iv = add_view(idx_bytes, 34963)
        xs = [p[0] for p in positions]
        ys = [p[1] for p in positions]
        zs = [p[2] for p in positions]
        accessors.append({"bufferView": pv, "componentType": 5126, "count": len(positions), "type": "VEC3",
                          "min": [min(xs), min(ys), min(zs)], "max": [max(xs), max(ys), max(zs)]})
        pos_acc = len(accessors) - 1
        accessors.append({"bufferView": nv, "componentType": 5126, "count": len(normals), "type": "VEC3"})
        nrm_acc = len(accessors) - 1
        accessors.append({"bufferView": iv, "componentType": 5123, "count": len(indices), "type": "SCALAR"})
        idx_acc = len(accessors) - 1
        primitives.append({"attributes": {"POSITION": pos_acc, "NORMAL": nrm_acc}, "indices": idx_acc, "material": material})

    doc = {
        "asset": {"version": "2.0", "generator": "hermes-nook tools/build_phone.py"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "Phone", "mesh": 0}],
        "meshes": [{"name": "Phone", "primitives": primitives}],
        "materials": [
            {"name": "PhoneBody", "pbrMetallicRoughness": {"baseColorFactor": [0.05, 0.06, 0.08, 1.0],
                                                           "metallicFactor": 0.45, "roughnessFactor": 0.45}},
            {"name": "PhoneScreen", "pbrMetallicRoughness": {"baseColorFactor": [0.01, 0.03, 0.08, 1.0],
                                                             "metallicFactor": 0.0, "roughnessFactor": 0.3},
             "emissiveFactor": [0.10, 0.32, 0.95]},
        ],
        "accessors": accessors,
        "bufferViews": views,
        "buffers": [{"byteLength": len(blob)}],
    }
    while len(blob) % 4:
        blob.append(0)
    json_bytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    while len(json_bytes) % 4:
        json_bytes += b" "
    total = 12 + 8 + len(json_bytes) + 8 + len(blob)
    with open(out, "wb") as fh:
        fh.write(struct.pack("<4sII", b"glTF", 2, total))
        fh.write(struct.pack("<I4s", len(json_bytes), b"JSON"))
        fh.write(json_bytes)
        fh.write(struct.pack("<I4s", len(blob), b"BIN\x00"))
        fh.write(blob)
    print(f"wrote {out} ({total} bytes)")


if __name__ == "__main__":
    target = Path(sys.argv[1] if len(sys.argv) > 1 else "assets/room/Phone.glb")
    main(target)
