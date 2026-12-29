"""Backend for the `hermes-nook` desktop plugin — runs inside the Hermes gateway.

Routes (mounted at /api/plugins/hermes-nook):
  GET  /settings      → durable plugin settings ($HERMES_HOME/plugin-data/hermes-nook/settings.json)
  PUT  /settings      → merge + save settings
  GET  /bootstrap     → { scene_html, modules, einrichtung, aktionen, settings } for the pane
  GET  /asset?name=X  → { name, b64 } — Wunschraum asset bytes (base64 JSON; the desktop ctx.rest is JSON-only)

Assets live in the plugin package under `assets/` (next to `dashboard/`).

Mount: exports `dashboard_backend` (SDK `DashboardBackend`: build_router(services));
`/stt` and `/tts` go through `services.media` (configured speech stack) and fall
back to the direct Hermes calls when the host does not provide Services.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import tempfile
from pathlib import Path

import re
from fastapi import APIRouter, Body, HTTPException, Query, Request

_router = APIRouter()

PLUGIN_ID = "hermes-nook"

DEFAULTS: dict = {
    "room": "Living Room",  # name of the active saved room (key into "rooms")
    "rooms": None,  # dict name -> layout items; None = seeded from the legacy "layout"
    "avatar": "herman",
    "stt": {"language": "de", "enabled": True},
    "tts": {"enabled": True, "muted": False},
    "clocks": {"zone": "Europe/Berlin", "format": "24", "date": True, "seconds": False},
    "lights": {
        "on": True, "multi": True, "power": 100, "spread": 48, "tint": "#32cfff",
        "wall": "#fff9ec", "ink": "#319590", "ceiling": "#f5f0e5",
        "wallBack": "#fff9ec", "wallFront": "#fff9ec", "wallLeft": "#fff9ec", "wallRight": "#fff9ec",
        "paper": "strokes", "paperSize": 80,
        "paperBack": "strokes", "paperFront": "strokes", "paperLeft": "strokes", "paperRight": "strokes",
    },
    "layout": None,  # list of {key, x, z, yaw} of the active room; None = DEFAULT_LAYOUT
}

# Default room layout (Wunschraum modules, Metres, yaw in degrees).
DEFAULT_LAYOUT: list = [
    {"key": "Kitchen", "x": 2.08, "z": -3.2, "yaw": 0},
    {"key": "Fridge", "x": 2.08, "z": -1.97, "yaw": 0},
    {"key": "Cabinet", "x": 2.15, "z": -0.9, "yaw": 0},
    {"key": "Bed", "x": -1.92, "z": -3.14, "yaw": 0},
    {"key": "Nightstand", "x": -1.203, "z": -3.92, "yaw": 0},
    {"key": "Rug", "x": 0.34, "z": 1.5, "yaw": 90},
    {"key": "Desk", "x": 0.0, "z": 2.84, "yaw": 0},
    {"key": "DeskChair", "x": 0.0, "z": 1.76, "yaw": 0},
    {"key": "LightPanel", "x": 0.55, "z": -4.2, "yaw": 0},
    {"key": "PictureFrame", "x": -1.42, "z": 3.4, "yaw": 180},
    {"key": "Television", "x": 2.4, "z": 0.65, "yaw": 270},
    {"key": "AnalogClock", "x": -2.4, "z": -2.15, "yaw": 90},
    {"key": "DigitalClock", "x": 2.4, "z": 2.05, "yaw": 270},
]


def _clean_lights(raw, base: dict | None = None) -> dict:
    """Validate studio light settings (power, spread, tint, multicolor, strips on/off)."""
    out = dict(base or DEFAULTS["lights"])
    if not isinstance(raw, dict):
        return out
    for k in ("on", "multi"):
        if k in raw:
            out[k] = bool(raw[k])
    for k, lo, hi in (("power", 0, 300), ("spread", 5, 130)):
        if k in raw:
            try:
                out[k] = max(lo, min(hi, int(round(float(raw[k])))))
            except (TypeError, ValueError):
                pass
    for key in ("wall", "ink", "ceiling", "wallLeft", "wallRight", "wallBack", "wallFront"):
        color = raw.get(key)
        if isinstance(color, str) and re.fullmatch(r"#[a-fA-F0-9]{6}", color):
            out[key] = color.lower()
    valid_paper = ("strokes", "plain", "linen", "stripes", "deco", "leaves", "diamonds")
    if raw.get("paper") in valid_paper:
        out["paper"] = raw["paper"]
    for key in ("paperBack", "paperFront", "paperLeft", "paperRight"):
        if raw.get(key) in valid_paper:
            out[key] = raw[key]
    if type(raw.get("paperSize")) in (int, float) and 20 <= raw.get("paperSize") <= 200:
        out["paperSize"] = raw["paperSize"]
    tint = raw.get("tint")
    if isinstance(tint, str) and len(tint) == 7 and tint.startswith("#") and all(c in "0123456789abcdefABCDEF" for c in tint[1:]):
        out["tint"] = tint.lower()
    return out


def _clean_clocks(raw, base: dict | None = None) -> dict:
    """Validate wall-clock settings (timezone, 12/24 h, date, seconds)."""
    out = dict(base or DEFAULTS["clocks"])
    if not isinstance(raw, dict):
        return out
    zone = raw.get("zone")
    if isinstance(zone, str) and 1 <= len(zone) <= 64 and all(c.isalnum() or c in "/_+-" for c in zone):
        out["zone"] = zone
    if str(raw.get("format")) in ("12", "24"):
        out["format"] = str(raw["format"])
    for k in ("date", "seconds"):
        if k in raw:
            out[k] = bool(raw[k])
    return out


def _clean_layout(raw) -> list | None:
    if not isinstance(raw, list):
        return None
    out = []
    for it in raw:
        if not isinstance(it, dict) or not isinstance(it.get("key"), str):
            continue
        try:
            out.append(
                {
                    "key": it["key"],
                    "x": round(float(it.get("x", 0.0)), 3),
                    "z": round(float(it.get("z", 0.0)), 3),
                    "yaw": int(round(float(it.get("yaw", 0)) / 90.0)) * 90 % 360,
                }
            )
        except (TypeError, ValueError):
            continue
    return out


def _hermes_home() -> Path:
    """Profile home of the running host. Fail closed: a profile lookup error
    must not silently read/write the default profile's data."""
    try:
        from hermes_constants import get_hermes_home
    except Exception as exc:  # noqa: BLE001 — profile resolution unavailable
        raise RuntimeError("profile home lookup failed") from exc
    home = get_hermes_home()
    if not home:
        raise RuntimeError("profile home lookup returned no path")
    return Path(home)


def _settings_path() -> Path:
    return _hermes_home() / "plugin-data" / PLUGIN_ID / "settings.json"


def _pkg_dir() -> Path:
    # dashboard/plugin_api.py → package root
    return Path(__file__).resolve().parent.parent


def _assets_dir() -> Path:
    return _pkg_dir() / "assets"


_LEGACY_ROOM_NAMES = {"", "room-v2"}


def _load() -> dict:
    path = _settings_path()
    data = None
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(parsed, dict):
            data = parsed
    except FileNotFoundError:
        pass
    except Exception:
        data = None
    merged = dict(DEFAULTS)
    if data:
        merged.update(data)
        # migration: old single wallpaper pattern applies to all walls initially
        li = merged.get("lights")
        if isinstance(li, dict) and isinstance(li.get("paper"), str) and not any(k in li for k in ("paperBack", "paperFront", "paperLeft", "paperRight")):
            for key in ("paperBack", "paperFront", "paperLeft", "paperRight"):
                li[key] = li["paper"]
    merged.pop("voice", None)  # legacy: the TTS voice lives in the Hermes Desktop config
    merged.pop("session", None)  # legacy: the meeting always follows the active session
    rooms: dict[str, list] = {}
    raw_rooms = merged.get("rooms")
    if isinstance(raw_rooms, dict):
        for name, items in raw_rooms.items():
            clean = _clean_layout(items)
            if isinstance(name, str) and name.strip() and clean is not None:
                rooms[name.strip()[:40]] = clean
    active = str(merged.get("room") or "").strip()
    if not rooms:
        # seed from the legacy single layout (old settings: room "room-v2" + layout)
        seed_name = active if active not in _LEGACY_ROOM_NAMES else "Living Room"
        layout = _clean_layout(merged.get("layout"))
        rooms = {seed_name: layout if layout is not None else list(DEFAULT_LAYOUT)}
    if active not in rooms:
        active = "Living Room" if "Living Room" in rooms else next(iter(rooms))
    merged["rooms"] = rooms
    merged["room"] = active
    merged["layout"] = rooms[active]
    return merged


def _save(data: dict) -> dict:
    path = _settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    return data


@_router.get("/settings")
async def get_settings() -> dict:
    return {"settings": _load()}


@_router.put("/settings")
async def put_settings(payload: dict = Body(...)) -> dict:
    current = _load()
    body = dict(payload or {})
    if "layout" in body:
        cleaned = _clean_layout(body["layout"])
        if cleaned is None:
            body.pop("layout", None)
        else:
            body["layout"] = cleaned
    body.pop("voice", None)  # the TTS voice belongs to the Hermes Desktop config, not the room
    body.pop("session", None)  # the meeting follows the active session, never a pinned one
    if "clocks" in body:
        body["clocks"] = _clean_clocks(body["clocks"], current.get("clocks"))
    if "lights" in body:
        body["lights"] = _clean_lights(body["lights"], current.get("lights"))
    allowed = ("avatar", "living_idle_seconds", "layout", "stt", "tts", "clocks", "lights")
    body = {k: v for k, v in body.items() if k in allowed}
    current.update(body)
    rooms = dict(current.get("rooms") or {})
    if "layout" in body and current.get("room") in rooms:
        rooms[current["room"]] = body["layout"]  # keep the active saved room in step
        current["rooms"] = rooms
    return {"settings": _save(current)}


# ---------------------------------------------------------------------------
# Saved rooms + templates (floor-plan editor)


def _assert_room_name(name: str) -> str:
    cleaned = (name or "").strip()
    if not cleaned or len(cleaned) > 40 or any(ch in cleaned for ch in "/\\\x00"):
        raise HTTPException(status_code=400, detail="invalid room name (1-40 chars, no / or \\)")
    return cleaned


def _room_templates() -> list[dict]:
    """Vorlagen: the layout files shipped in assets/room plus a minimal desk-only layout."""
    room = _room_dir()
    templates: list[dict] = []
    seen: set[str] = set()

    def add(label: str, items) -> None:
        clean = _clean_layout(items)
        if not clean:
            return
        sig = json.dumps(clean, sort_keys=True)
        if sig in seen:
            return
        seen.add(sig)
        templates.append({"id": f"t{len(templates) + 1}", "label": label, "items": clean})

    for fname, label in (("Layout.json", "Living room"), ("Herman-Room.json", "Living room with dock")):
        try:
            raw = json.loads((room / fname).read_text(encoding="utf-8"))
        except Exception:
            continue
        add(label, raw.get("items") if isinstance(raw, dict) else raw)
    try:
        mods = json.loads((room / "Module.json").read_text(encoding="utf-8"))
    except Exception:
        mods = {}
    minimal = []
    for key in ("Desk", "DeskChair", "Dock"):
        d = mods.get(key) if isinstance(mods, dict) else None
        if isinstance(d, dict) and isinstance(d.get("pos"), list) and len(d["pos"]) >= 3:
            minimal.append({"key": key, "x": d["pos"][0], "z": d["pos"][2], "yaw": int(d.get("yaw") or 0)})
    add("Desk only", minimal)
    add("Standard", list(DEFAULT_LAYOUT))
    return templates


def _rooms_payload(settings: dict | None = None) -> dict:
    s = settings or _load()
    return {"active": s["room"], "rooms": s["rooms"], "templates": _room_templates()}


@_router.get("/rooms")
async def get_rooms() -> dict:
    return _rooms_payload()


@_router.put("/rooms")
async def put_room(payload: dict = Body(...)) -> dict:
    """Save the editor's layout as room ``name`` (create or overwrite); ``activate`` switches to it."""
    name = _assert_room_name(str(payload.get("name") or ""))
    layout = _clean_layout(payload.get("layout"))
    if layout is None:
        raise HTTPException(status_code=400, detail="layout must be a list")
    cur = _load()
    rooms = dict(cur.get("rooms") or {})
    rooms[name] = layout
    cur["rooms"] = rooms
    if payload.get("activate") is True or cur.get("room") == name:
        cur["room"] = name
        cur["layout"] = layout
    saved = _save(cur)
    return {"settings": saved, **_rooms_payload(saved)}


@_router.post("/rooms/activate")
async def activate_room(payload: dict = Body(...)) -> dict:
    name = _assert_room_name(str(payload.get("name") or ""))
    cur = _load()
    rooms = cur.get("rooms") or {}
    if name not in rooms:
        raise HTTPException(status_code=404, detail=f"unknown room {name!r}")
    cur["room"] = name
    cur["layout"] = rooms[name]
    saved = _save(cur)
    return {"settings": saved, **_rooms_payload(saved)}


@_router.delete("/rooms")
async def delete_room(name: str = Query(..., min_length=1)) -> dict:
    target = _assert_room_name(name)
    cur = _load()
    rooms = dict(cur.get("rooms") or {})
    if target not in rooms:
        raise HTTPException(status_code=404, detail=f"unknown room {target!r}")
    if len(rooms) <= 1:
        raise HTTPException(status_code=400, detail="the last room cannot be deleted")
    rooms.pop(target)
    cur["rooms"] = rooms
    if cur.get("room") == target:
        nxt = "Living Room" if "Living Room" in rooms else next(iter(rooms))
        cur["room"] = nxt
        cur["layout"] = rooms[nxt]
    saved = _save(cur)
    return {"settings": saved, **_rooms_payload(saved)}


_VENDOR_PLACEHOLDER = "<!--THREE_VENDOR-->"


def _scene_document() -> str:
    """Packaged scene.html with the bundled Three.js build inlined server-side.

    The desktop half only turns this complete document into a data: URL and
    mounts it in the SDK's <SandboxedFrame> (opaque origin, allow-scripts) —
    no script assembly in plugin.js, no unsandboxed srcdoc.
    """
    base = _assets_dir()
    scene_path = base / "scene.html"
    try:
        html = scene_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"assets/scene.html missing from the plugin package: {exc}") from exc
    vendor_path = base / "vendor" / "three.iife.min.js"
    try:
        vendor_js = vendor_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"assets/vendor/three.iife.min.js missing: {exc}") from exc
    if _VENDOR_PLACEHOLDER in html:
        # a literal "</script" inside the bundle would close the inline tag
        safe = re.sub(r"</script", lambda _m: "<\\/script", vendor_js, flags=re.IGNORECASE)
        html = html.replace(_VENDOR_PLACEHOLDER, "<script>" + safe + "</script>")
    return html


@_router.get("/bootstrap")
async def bootstrap() -> dict:
    """Everything the pane needs to build the scene: HTML, module defs, layout, settings."""
    base = _assets_dir()
    room = base / "room"

    def _json(name: str) -> dict:
        p = room / name
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            return {}

    settings = _load()
    layout = settings.get("layout") or DEFAULT_LAYOUT
    return {
        "scene_html": _scene_document(),
        "modules": _module_catalog(),
        "aktionen": _json("Actions.json"),
        "layout": layout,
        "default_layout": DEFAULT_LAYOUT,
        "settings": settings,
        "room": settings.get("room") or "",
        "avatars": _avatar_choices(),
        "photo": _photo_payload(),
        "media": _media_all(),
    }


def _local_avatars_dir() -> Path:
    """User-local avatars (not part of the repo/package): plugin-data/<id>/avatars/*.glb."""
    return _hermes_home() / "plugin-data" / PLUGIN_ID / "avatars"


def _room_dir() -> Path:
    return _assets_dir() / "room"


def _glb_is_avatar(path: Path) -> bool:
    """A GLB is an avatar when it carries a skin (skeleton) — furniture GLBs have none."""
    try:
        raw = path.read_bytes()[: 1 << 20]
    except OSError:
        return False
    if len(raw) < 20 or raw[:4] != b"glTF":
        return False
    chunk_len = int.from_bytes(raw[12:16], "little")
    try:
        doc = json.loads(raw[20 : 20 + chunk_len].decode("utf-8", "replace"))
    except Exception:
        return False
    return bool(isinstance(doc, dict) and doc.get("skins"))


#: builtin avatar ids keep their historical lowercase value (settings/logic key off 'hermobot')
_BUILTIN_AVATAR_FILES: dict[str, str] = {"herman": "Herman.glb", "hermine": "Hermine.glb", "hermobot": "Hermobot.glb", "howlmes": "Howlmes.glb"}
_ROOM_AUX_GLBS = {"Room.glb", "Light.glb"}
_ROOM_AUX_PREFIXES = ("Animations-", "Rig-", "Rig.")


def _room_module_files() -> set[str]:
    try:
        mods = json.loads((_room_dir() / "Module.json").read_text(encoding="utf-8"))
    except Exception:
        return set()
    if not isinstance(mods, dict):
        return set()
    return {str(v.get("file")) for v in mods.values() if isinstance(v, dict) and v.get("file")}


def _module_catalog() -> dict:
    """Module.json plus a minimal definition for every furniture GLB present in assets/room
    that has none yet — the room editor's add-dropdown offers whatever furniture exists on
    disk. Avatars (skinned GLBs), Room/Light and animation/rig files are not furniture."""
    room = _room_dir()
    try:
        raw = json.loads((room / "Module.json").read_text(encoding="utf-8"))
        mods = dict(raw) if isinstance(raw, dict) else {}
    except Exception:
        mods = {}
    used = {str(v.get("file")) for v in mods.values() if isinstance(v, dict) and v.get("file")}
    try:
        files = sorted(room.glob("*.glb"))
    except OSError:
        files = []
    for f in files:
        name = f.name
        if name in used or name in _ROOM_AUX_GLBS or name.startswith(_ROOM_AUX_PREFIXES):
            continue
        if _glb_is_avatar(f):
            continue
        mods[f.stem] = {"file": name, "pos": [0.0, 0.0, 0.0], "yaw": 0, "boxes": [], "anchors": {}, "clips": []}
    return mods


def _avatar_choices() -> list[dict]:
    """Every avatar GLB that exists: skinned GLBs in assets/room (builtins keep their lowercase
    value) plus plugin-data/<id>/avatars/*.glb. No hardcoded catalog — the dropdown shows what
    is there."""
    out: list[dict] = []
    seen: set[str] = set()
    room = _room_dir()
    # builtins first, in their stable order, when their file is present
    for value, fname in _BUILTIN_AVATAR_FILES.items():
        if (room / fname).is_file():
            out.append({"value": value, "label": value.capitalize(), "file": fname})
            seen.add(value.lower())
    # other avatars shipped in assets/room
    try:
        for f in sorted(room.glob("*.glb")):
            if f.name in _ROOM_AUX_GLBS or f.name.startswith(_ROOM_AUX_PREFIXES) or not _glb_is_avatar(f):
                continue
            stem = f.stem
            value = stem.lower() if stem.lower() in _BUILTIN_AVATAR_FILES else stem
            if value.lower() in seen:
                continue
            seen.add(value.lower())
            out.append({"value": value, "label": value.capitalize() if value in _BUILTIN_AVATAR_FILES else stem, "file": f.name})
    except OSError:
        pass
    # user-local avatars
    try:
        for f in sorted(_local_avatars_dir().glob("*.glb")):
            stem = f.stem
            if not stem or stem.lower() in seen:
                continue
            seen.add(stem.lower())
            out.append({"value": stem, "label": stem, "file": f.name})
    except OSError:
        pass
    return out


@_router.get("/asset")
async def asset(name: str = Query(..., min_length=1, max_length=120)) -> dict:
    """Serve one Wunschraum asset as base64 (JSON door, no traversal).

    Falls back to the user-local avatars dir (plugin-data/<id>/avatars/) for
    avatar GLBs that are not shipped in the plugin package.
    """
    if "/" in name or "\\" in name or ".." in name:
        raise HTTPException(status_code=400, detail="invalid name")
    path = _assets_dir() / "room" / name
    if not path.is_file():
        local = _local_avatars_dir() / name
        if local.is_file():
            path = local
    if not path.is_file():
        raise HTTPException(status_code=404, detail=f"asset not found: {name}")
    raw = path.read_bytes()
    return {"name": name, "size": len(raw), "b64": base64.b64encode(raw).decode("ascii")}


# ---------------------------------------------------------------------------
# Wall media (picture frame photo)
# ---------------------------------------------------------------------------

_MEDIA_TYPES = {"photo": ("photo.json", 8 * 1024 * 1024), "video": ("video.json", 32 * 1024 * 1024)}
_MEDIA_MODULES = {"PictureFrame": {"seconds": 6}, "Television": {"seconds": 5}}
_MAX_IMAGE = 8 * 1024 * 1024
_MAX_VIDEO = 24 * 1024 * 1024
_MAX_PLAYLIST_BYTES = 48 * 1024 * 1024
_MAX_MEDIA_ITEMS = 24


def _media_dir() -> Path:
    return _hermes_home() / "plugin-data" / PLUGIN_ID / "media"


def _media_kind(data_url: str) -> str:
    if data_url.startswith("data:image/"):
        return "image"
    if data_url.startswith("data:video/"):
        return "video"
    return ""


def _clean_media_playlist(raw, module: str) -> dict:
    """Validate a wall media playlist: images + videos with a slide interval in seconds.
    Images advance every ``seconds``; videos play to the end and the next item follows."""
    default_seconds = _MEDIA_MODULES.get(module, {}).get("seconds", 5)
    out = {"seconds": default_seconds, "items": []}
    if not isinstance(raw, dict):
        return out
    try:
        sec = float(raw.get("seconds", default_seconds))
        out["seconds"] = max(1, min(300, int(round(sec)) if sec == int(sec) else round(sec, 1)))
    except (TypeError, ValueError):
        pass
    items = raw.get("items")
    if not isinstance(items, list):
        return out
    total = 0
    for it in items[:_MAX_MEDIA_ITEMS]:
        if not isinstance(it, dict):
            continue
        data = it.get("dataUrl")
        if not isinstance(data, str) or not data:
            continue
        kind = _media_kind(data)
        if not kind:
            continue
        limit = _MAX_IMAGE if kind == "image" else _MAX_VIDEO
        if len(data) > limit:
            raise HTTPException(status_code=413, detail=f"{kind} too large")
        total += len(data)
        if total > _MAX_PLAYLIST_BYTES:
            raise HTTPException(status_code=413, detail="media playlist too large (max 48 MB)")
        name = it.get("name")
        name = name[:120] if isinstance(name, str) and name.strip() else f"{kind} {len(out['items']) + 1}"
        out["items"].append({"kind": kind, "name": name, "dataUrl": data})
    return out


def _media_path(module: str) -> Path:
    return _media_dir() / f"{module}.json"


def _legacy_media_item(name: str, module: str) -> dict | None:
    """Seed playlists from the old single-photo / single-video files."""
    legacy = "photo.json" if module == "PictureFrame" else "video.json" if module == "Television" else ""
    if not legacy:
        return None
    try:
        meta = json.loads((_media_dir() / legacy).read_text(encoding="utf-8"))
    except Exception:
        return None
    data = meta.get("dataUrl") if isinstance(meta, dict) else None
    if isinstance(data, str) and data:
        kind = _media_kind(data)
        if kind:
            return {"kind": kind, "name": "image" if kind == "image" else "video", "dataUrl": data}
    return None


def _media_playlist(module: str) -> dict:
    module = module if module in _MEDIA_MODULES else "PictureFrame"
    default_seconds = _MEDIA_MODULES[module]["seconds"]
    try:
        raw = json.loads(_media_path(module).read_text(encoding="utf-8"))
        return _clean_media_playlist(raw, module)
    except (OSError, ValueError, TypeError):
        pass
    except HTTPException:
        pass
    seed = _legacy_media_item(module, module)
    return {"seconds": default_seconds, "items": [seed] if seed else []}


def _media_all() -> dict:
    return {m: _media_playlist(m) for m in _MEDIA_MODULES}


def _write_media(module: str, playlist: dict) -> None:
    d = _media_dir()
    d.mkdir(parents=True, exist_ok=True)
    _media_path(module).write_text(json.dumps(playlist), encoding="utf-8")


def _photo_payload() -> str:
    """First picture-frame image as a data URL ('' when none was chosen yet) — legacy view."""
    for it in _media_playlist("PictureFrame")["items"]:
        if it.get("kind") == "image":
            return it["dataUrl"]
    return ""


def _video_payload() -> str:
    """First TV video as a data URL ('' when none was chosen yet) — legacy view."""
    for it in _media_playlist("Television")["items"]:
        if it.get("kind") == "video":
            return it["dataUrl"]
    return ""


@_router.get("/photo")
async def get_photo() -> dict:
    return {"photo": _photo_payload()}


@_router.put("/photo")
async def put_photo(payload: dict = Body(...)) -> dict:
    data = payload.get("dataUrl") if isinstance(payload, dict) else None
    if data is None:
        data = ""
    if not isinstance(data, str) or not data.startswith("data:image/"):
        raise HTTPException(status_code=400, detail="dataUrl must be an image data URL")
    if len(data) > _MAX_IMAGE:
        raise HTTPException(status_code=413, detail="image too large (max 6 MB)")
    cur = _media_playlist("PictureFrame")
    items = [it for it in cur["items"] if it.get("kind") != "image"]
    items.insert(0, {"kind": "image", "name": "image", "dataUrl": data}) if data else None
    pl = _clean_media_playlist({"seconds": cur.get("seconds", 6), "items": items}, "PictureFrame")
    _write_media("PictureFrame", pl)
    return {"ok": True, "photo": data}


@_router.get("/video")
async def get_video() -> dict:
    return {"video": _video_payload()}


@_router.put("/video")
async def put_video(payload: dict = Body(...)) -> dict:
    data = payload.get("dataUrl") if isinstance(payload, dict) else None
    if data is None:
        data = ""
    if not isinstance(data, str) or (data and not data.startswith("data:video/")):
        raise HTTPException(status_code=400, detail="dataUrl must be a video data URL")
    if len(data) > _MAX_VIDEO:
        raise HTTPException(status_code=413, detail="video too large (max 24 MB)")
    cur = _media_playlist("Television")
    items = [it for it in cur["items"] if it.get("kind") != "video"]
    if data:
        items.insert(0, {"kind": "video", "name": "video", "dataUrl": data})
    pl = _clean_media_playlist({"seconds": cur.get("seconds", 5), "items": items}, "Television")
    _write_media("Television", pl)
    return {"ok": True, "video": data}


@_router.get("/media")
async def get_media() -> dict:
    return {"media": _media_all()}


@_router.get("/media/{module}")
async def get_media_one(module: str) -> dict:
    if module not in _MEDIA_MODULES:
        raise HTTPException(status_code=404, detail="unknown media module")
    return {"module": module, "playlist": _media_playlist(module)}


@_router.put("/media/{module}")
async def put_media_one(module: str, payload: dict = Body(...)) -> dict:
    if module not in _MEDIA_MODULES:
        raise HTTPException(status_code=404, detail="unknown media module")
    playlist = _clean_media_playlist(payload, module)
    _write_media(module, playlist)
    return {"ok": True, "module": module, "playlist": playlist}


@_router.get("/health")
async def health() -> dict:
    return {"ok": True, "plugin": PLUGIN_ID}


# ---------------------------------------------------------------------------
# SDK dashboard backend: Hermes mounts `build_router(DashboardServices)` and
# hands the route handlers this plugin's `Services` for the requesting profile.
# `services.media` is the supported speech path (same routes/policy as the
# native media tools): media.transcribe(path) / media.synthesize(text).
# The direct imports below stay as a fallback for an older host.
# ---------------------------------------------------------------------------

_dashboard_services = None


class _DashboardBackend:
    def build_router(self, services):  # noqa: ANN001 — hermes_cli.plugin_events.DashboardServices
        global _dashboard_services
        _dashboard_services = services
        return _router


dashboard_backend = _DashboardBackend()


def _sdk_media():
    """MediaService of the active plugin activation, or None outside the host."""
    if _dashboard_services is None:
        return None
    try:
        return _dashboard_services.services.media
    except Exception:  # noqa: BLE001 — no active activation in this profile
        return None


# ---------------------------------------------------------------------------
# Meeting audio: STT + TTS through Hermes' own configured providers
# ---------------------------------------------------------------------------

_AUDIO_EXT = {
    "audio/webm": ".webm",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/wave": ".wav",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/flac": ".flac",
}
_SPEAK_MIME = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".flac": "audio/flac",
}


@_router.post("/stt")
async def stt(request: Request) -> dict:
    """Transcribe one audio recording with Hermes' configured STT chain.

    Accepts JSON {"audio_b64": "...", "mime": "audio/webm"} (the desktop bridge
    refuses multipart uploads against a remote backend) and, for local callers,
    multipart form-data with a single "file" field.
    """
    ctype = (request.headers.get("content-type") or "").lower()
    if "application/json" in ctype:
        try:
            body = await request.json()
        except Exception:
            raise HTTPException(status_code=400, detail="invalid JSON body")
        b64 = str((body or {}).get("audio_b64") or "")
        if not b64:
            raise HTTPException(status_code=400, detail="audio_b64 is missing")
        mime = str((body or {}).get("mime") or "audio/webm").lower()
        suffix = _AUDIO_EXT.get(mime, ".webm")
        try:
            raw = base64.b64decode(b64, validate=True)
        except Exception:
            raise HTTPException(status_code=400, detail="audio_b64 is not valid base64")
    else:
        try:
            form = await request.form()
        except Exception:
            raise HTTPException(status_code=400, detail="multipart form body expected")
        up = form.get("file")
        if up is None or not hasattr(up, "read"):
            raise HTTPException(status_code=400, detail="file is missing")
        raw = await up.read()
        mime = str(getattr(up, "content_type", "") or "").split(";")[0].lower()
        suffix = _AUDIO_EXT.get(mime, ".webm")
    if not raw:
        raise HTTPException(status_code=400, detail="audio is empty")
    if len(raw) > 30 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="audio is too large")
    media = _sdk_media()
    if media is None:
        return {"ok": False, "error": "STT unavailable: media service missing"}
    fd, path = tempfile.mkstemp(prefix="mya-stt-", suffix=suffix)
    os.close(fd)
    try:
        Path(path).write_bytes(raw)
        tr = await asyncio.to_thread(media.transcribe, path)
    except Exception as exc:  # noqa: BLE001
        err = str(exc)
        if "empty transcript" in err.lower() or "no speech" in err.lower():
            return {"ok": True, "transcript": ""}
        return {"ok": False, "error": f"STT unavailable: {err}"}
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    return {
        "ok": True,
        "transcript": str(getattr(tr, "text", "") or "").strip(),
        "provider": getattr(tr, "provider", None),
        "via": "sdk-media",
    }


@_router.post("/tts")
async def tts(payload: dict = Body(...)) -> dict:
    """Synthesize one reply through the SDK media service (Hermes' configured TTS)."""
    text = str((payload or {}).get("text") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is missing")
    if len(text) > 4000:
        text = text[:4000]
    media = _sdk_media()
    if media is None:
        return {"ok": False, "error": "TTS unavailable: media service missing"}
    try:
        audio = await asyncio.to_thread(media.synthesize, text)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"TTS unavailable: {exc}"}
    paths = [str(x) for x in (getattr(audio, "paths", ()) or ()) if x]
    if not paths:
        return {"ok": False, "error": "TTS audio file missing"}
    fp = paths[0]
    try:
        data = Path(fp).read_bytes()
    except OSError as exc:
        return {"ok": False, "error": f"TTS audio file unreadable: {exc}"}
    finally:
        # every file the SDK provider wrote (main + parts) is temp only
        for produced in paths:
            try:
                Path(produced).unlink()
            except OSError:
                pass
    ext = os.path.splitext(fp)[1].lower()
    return {
        "ok": True,
        "mime": _SPEAK_MIME.get(ext, "audio/wav"),
        "b64": base64.b64encode(data).decode("ascii"),
        "provider": getattr(audio, "provider", None),
        "chars": len(text),
        "via": "sdk-media",
        "parts": len(paths),
    }


# ---------------------------------------------------------------------------
# Streaming TTS: raw PCM16 mono through SDK media.stream_pcm
# ---------------------------------------------------------------------------

@_router.post("/tts-stream")
async def tts_stream(payload: dict = Body(...)):
    """Synthesize text as raw PCM16 mono (`application/octet-stream`, `X-Sample-Rate`).

    Uses ``media.stream_pcm`` (SDK) — audio flows chunk by chunk when the
    configured TTS provider is a streaming provider. A one-shot/command provider
    (like the voxcpm2 wrapper) delivers no chunks: then this answers JSON
    ``{"ok": false, "streaming": false, ...}`` and the client stays on ``/tts``.
    """
    import queue
    import threading

    text = str((payload or {}).get("text") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is missing")
    if len(text) > 4000:
        text = text[:4000]
    media = _sdk_media()
    if media is None:
        return {"ok": False, "streaming": False, "error": "SDK services unavailable"}

    q: "queue.Queue[tuple[bytes, int] | None]" = queue.Queue(maxsize=512)
    state: dict = {"err": "", "delivered": False}

    def worker() -> None:
        try:
            def receive(chunk: bytes, rate: int) -> bool:
                q.put((chunk, int(rate)))
                state["delivered"] = True
                return True

            media.stream_pcm(text, receive)
        except Exception as exc:  # noqa: BLE001
            state["err"] = str(exc)
        finally:
            q.put(None)

    threading.Thread(target=worker, daemon=True).start()

    def _next_blocking():
        try:
            return q.get(timeout=120)
        except queue.Empty:
            return None

    first = await asyncio.to_thread(_next_blocking)
    if first is None:
        return {
            "ok": False,
            "streaming": False,
            "error": state["err"] or "provider does not support PCM streaming",
        }

    from fastapi.responses import StreamingResponse

    async def body():
        chunk, _rate = first
        yield chunk
        while True:
            item = await asyncio.to_thread(_next_blocking)
            if item is None:
                break
            yield item[0]

    return StreamingResponse(
        body(),
        media_type="application/octet-stream",
        headers={"X-Sample-Rate": str(first[1]), "Cache-Control": "no-store"},
    )
