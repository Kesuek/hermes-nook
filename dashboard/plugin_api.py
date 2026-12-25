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

from fastapi import APIRouter, Body, HTTPException, Query, Request

_router = APIRouter()

PLUGIN_ID = "hermes-nook"

DEFAULTS: dict = {
    "room": "room-v2",
    "avatar": "herman",
    "session": "",  # "" = active session; else pinned session id
    "stt": {"language": "de", "enabled": True},
    "tts": {"enabled": True, "muted": False},
    "layout": None,  # list of {key, x, z, yaw}; None = DEFAULT_LAYOUT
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
]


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
    try:
        from hermes_constants import get_hermes_home

        return Path(get_hermes_home())
    except Exception:
        return Path(os.environ.get("HERMES_HOME") or (Path.home() / ".hermes"))


def _settings_path() -> Path:
    return _hermes_home() / "plugin-data" / PLUGIN_ID / "settings.json"


def _pkg_dir() -> Path:
    # dashboard/plugin_api.py → package root
    return Path(__file__).resolve().parent.parent


def _assets_dir() -> Path:
    return _pkg_dir() / "assets"


def _load() -> dict:
    path = _settings_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            merged = dict(DEFAULTS)
            merged.update(data)
            return merged
    except FileNotFoundError:
        pass
    except Exception:
        pass
    return dict(DEFAULTS)


def _save(data: dict) -> dict:
    path = _settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    return data


@_router.get("/settings")
async def get_settings() -> dict:
    return {"settings": _load()}


def _tts_provider_meta() -> tuple[str, dict]:
    """Provider *metadata* (provider name + its settings block) for the voice catalog.

    Only used to locate the provider's voice catalog (``voices`` / ``voices_url`` /
    ``base_url``+``model`` → ``/models``). The effective voice itself comes from the
    SDK media service.
    """
    try:
        import yaml

        cfg = yaml.safe_load((_hermes_home() / "config.yaml").read_text(encoding="utf-8")) or {}
    except Exception:  # noqa: BLE001
        return "", {}
    tts = cfg.get("tts") or {}
    provider = str(tts.get("provider") or "")
    providers = tts.get("providers") or {}
    entry = providers.get(provider) if isinstance(providers, dict) else None
    if not isinstance(entry, dict):
        entry = tts.get(provider)
    return provider, (entry if isinstance(entry, dict) else {})


async def _apply_hermes_voice(voice: str) -> tuple[bool, str]:
    """Write the TTS voice into Hermes' config (the SDK has no voice setter)."""
    provider, entry = _tts_provider_meta()
    try:
        import yaml

        cfg = yaml.safe_load((_hermes_home() / "config.yaml").read_text(encoding="utf-8")) or {}
        providers = (cfg.get("tts") or {}).get("providers") or {}
        custom = isinstance(providers, dict) and isinstance(providers.get(provider), dict)
    except Exception:  # noqa: BLE001
        custom = False
    if provider and "voice_id" in entry and "voice" not in entry:
        key = f"tts.{provider}.voice_id"
    elif provider and (custom or entry):
        key = f"tts.providers.{provider}.voice" if custom else f"tts.{provider}.voice"
    else:
        key = "tts.voice"
    try:
        proc = await asyncio.create_subprocess_exec(
            "hermes", "config", "set", key, voice, "--force",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        out, err = await asyncio.wait_for(proc.communicate(), 25)
        if proc.returncode != 0:
            return False, (err or out).decode(errors="replace").strip()[:200]
        return True, ""
    except Exception as exc:  # noqa: BLE001
        return False, str(exc)


def _valid_voice(name: str) -> bool:
    import re

    return bool(re.fullmatch(r"[A-Za-z0-9 _.-]{1,32}", name or ""))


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
    voice_ok = None
    voice_err = ""
    voice = body.get("voice")
    if isinstance(voice, str) and voice.strip():
        voice = voice.strip()
        if not _valid_voice(voice):
            raise HTTPException(status_code=400, detail="ungültiger Voice-Name")
        voice_ok, voice_err = await _apply_hermes_voice(voice)
        if voice_ok:
            body["voice"] = voice
        else:
            body.pop("voice", None)
    current.update(body)
    saved = _save(current)
    res: dict = {"settings": saved}
    if voice_ok is not None:
        res["voice_applied"] = voice_ok
        if not voice_ok:
            res["voice_error"] = voice_err
    return res


@_router.get("/bootstrap")
async def bootstrap() -> dict:
    """Everything the pane needs to build the scene: HTML, module defs, layout, settings."""
    base = _assets_dir()
    scene_path = base / "scene.html"
    if not scene_path.exists():
        raise HTTPException(status_code=500, detail="assets/scene.html fehlt im Plugin-Paket")
    room = base / "room"

    def _json(name: str) -> dict:
        p = room / name
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            return {}

    settings = _load()
    layout = settings.get("layout") or DEFAULT_LAYOUT
    vendor_path = base / "vendor" / "three.iife.min.js"
    try:
        vendor_js = vendor_path.read_text(encoding="utf-8")
    except Exception:
        vendor_js = ""
    return {
        "scene_html": scene_path.read_text(encoding="utf-8"),
        "vendor_js": vendor_js,
        "modules": _module_catalog(),
        "aktionen": _json("Actions.json"),
        "layout": layout,
        "default_layout": DEFAULT_LAYOUT,
        "settings": settings,
        "avatars": _avatar_choices(),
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
_BUILTIN_AVATAR_FILES: dict[str, str] = {"herman": "Herman.glb", "hermine": "Hermine.glb", "hermobot": "Hermobot.glb"}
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
        raise HTTPException(status_code=404, detail=f"asset fehlt: {name}")
    raw = path.read_bytes()
    return {"name": name, "size": len(raw), "b64": base64.b64encode(raw).decode("ascii")}


@_router.get("/vendor")
async def vendor() -> dict:
    """Bundled Three.js (base64) — fallback when /bootstrap did not carry vendor_js."""
    path = _assets_dir() / "vendor" / "three.iife.min.js"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="vendor bundle fehlt")
    return {"name": path.name, "b64": base64.b64encode(path.read_bytes()).decode("ascii")}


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
            raise HTTPException(status_code=400, detail="ungültiger JSON-Body")
        b64 = str((body or {}).get("audio_b64") or "")
        if not b64:
            raise HTTPException(status_code=400, detail="audio_b64 fehlt")
        mime = str((body or {}).get("mime") or "audio/webm").lower()
        suffix = _AUDIO_EXT.get(mime, ".webm")
        try:
            raw = base64.b64decode(b64, validate=True)
        except Exception:
            raise HTTPException(status_code=400, detail="audio_b64 ist kein gültiges Base64")
    else:
        try:
            form = await request.form()
        except Exception:
            raise HTTPException(status_code=400, detail="Formular-Body erwartet")
        up = form.get("file")
        if up is None or not hasattr(up, "read"):
            raise HTTPException(status_code=400, detail="file fehlt")
        raw = await up.read()
        mime = str(getattr(up, "content_type", "") or "").split(";")[0].lower()
        suffix = _AUDIO_EXT.get(mime, ".webm")
    if not raw:
        raise HTTPException(status_code=400, detail="Audio ist leer")
    if len(raw) > 30 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Audio ist zu groß")
    media = _sdk_media()
    if media is None:
        return {"ok": False, "error": "STT nicht verfügbar: Media-Service fehlt"}
    fd, path = tempfile.mkstemp(prefix="mya-stt-", suffix=suffix)
    os.close(fd)
    try:
        Path(path).write_bytes(raw)
        tr = await asyncio.to_thread(media.transcribe, path)
    except Exception as exc:  # noqa: BLE001
        err = str(exc)
        if "empty transcript" in err.lower() or "no speech" in err.lower():
            return {"ok": True, "transcript": ""}
        return {"ok": False, "error": f"STT nicht verfügbar: {err}"}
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
        raise HTTPException(status_code=400, detail="text fehlt")
    if len(text) > 4000:
        text = text[:4000]
    media = _sdk_media()
    if media is None:
        return {"ok": False, "error": "TTS nicht verfügbar: Media-Service fehlt"}
    try:
        audio = await asyncio.to_thread(media.synthesize, text)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"TTS nicht verfügbar: {exc}"}
    paths = [str(x) for x in (getattr(audio, "paths", ()) or ()) if x]
    if not paths:
        return {"ok": False, "error": "TTS-Audiodatei fehlt"}
    fp = paths[0]
    try:
        data = Path(fp).read_bytes()
    finally:
        for extra in paths[1:]:
            try:
                Path(extra).unlink()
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
        raise HTTPException(status_code=400, detail="text fehlt")
    if len(text) > 4000:
        text = text[:4000]
    media = _sdk_media()
    if media is None:
        return {"ok": False, "streaming": False, "error": "SDK-Services nicht verfügbar"}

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
            "error": state["err"] or "Provider unterstützt kein PCM-Streaming",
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


# ---------------------------------------------------------------------------
# Voices: the profile's effective TTS choices, read through the SDK media service

@_router.get("/voices")
async def voices() -> dict:
    """Effective speech choices of this profile (Hermes' own TTS/STT settings).

    Strictly SDK: ``services.media.settings()``. The plugin never parses
    config.yaml and never writes TTS settings — whatever Hermes is configured
    with (provider + voice, e.g. ``voice: felix``) is what the meeting uses.
    """
    speech: dict | None = None
    provider = ""
    current = ""
    media = _sdk_media()
    if media is not None:
        try:
            st = media.settings()
            provider = str(st.synthesis_provider or "")
            current = str(st.voice or "")
            speech = {
                "transcription_enabled": bool(st.transcription_enabled),
                "transcription_provider": st.transcription_provider,
                "language": st.language,
                "synthesis_provider": provider,
                "voice": current,
                "wake_phrase": st.wake_phrase,
            }
        except Exception as exc:  # noqa: BLE001
            return {"current": "", "provider": "", "available": [], "source": "sdk-error", "speech": None, "error": str(exc)[:200]}
    # Voice catalog of the configured provider (current voice: SDK, above).
    meta_provider, entry = _tts_provider_meta()
    if not provider:
        provider = meta_provider
    available: list[str] = []
    source = "sdk-media"
    raw_list = entry.get("voices")
    if isinstance(raw_list, list):
        available = [str(v) for v in raw_list if str(v).strip()]
        source = "provider-config"
    elif isinstance(raw_list, str) and raw_list.strip():
        available = [v.strip() for v in raw_list.split(",") if v.strip()]
        source = "provider-config"
    url = str(entry.get("voices_url") or "")
    if url.startswith(("http://", "https://")) and not available:
        try:
            import httpx

            async with httpx.AsyncClient(timeout=2.5) as client:
                data = (await client.get(url)).json()
            if isinstance(data, dict) and isinstance(data.get("voices"), list):
                available = [str(v) for v in data["voices"] if str(v).strip()]
                source = "voices_url"
        except Exception:  # noqa: BLE001
            available = []
    if not available:
        base = str(entry.get("base_url") or "").rstrip("/")
        model = str(entry.get("model") or "")
        if base.startswith(("http://", "https://")) and model:
            try:
                import httpx

                async with httpx.AsyncClient(timeout=2.5) as client:
                    data = (await client.get(base + "/models")).json()
                rows = data.get("data") if isinstance(data, dict) else None
                for row in rows or []:
                    if isinstance(row, dict) and row.get("id") == model and isinstance(row.get("voices"), list):
                        available = [str(v) for v in row["voices"] if str(v).strip()]
                        source = "provider-models"
                        break
            except Exception:  # noqa: BLE001
                available = []
    if current and current not in available:
        available = [current] + available
    if not available and current:
        available = [current]
    return {
        "current": current,
        "provider": provider,
        "available": available,
        "source": source,
        "speech": speech,
    }
