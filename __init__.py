"""hermes-nook — Agent-Half (SDK).

Registriert den /meet Slash-Command. Der Handler ist absichtlich winzig: er
erzeugt kein UI im Backend, sondern schickt ein Event an die Desktop-Haelfte
(plugin.hermes-nook.meet.open), die den Dialog oeffnet.
"""

from __future__ import annotations

from hermes_sdk import CommandContext, Plugin, ToolCall

plugin = Plugin()
plugin.skill(
    "avatar-builder",
    "skills/avatar-builder/SKILL.md",
    description="Eigene Avatare bauen: Rig-Vorlagen, 26 Clips, Mimik-Morphs, Validierung",
)


@plugin.command(
    "meet",
    description="Meeting starten (Dialog: Mikro, Lautsprecher, Start)",
)
def meet(ctx: CommandContext, raw_args: str = "") -> str:
    """Open the meeting dialog in the desktop app."""
    try:
        ctx.services.events.emit("meet.open", {})
    except Exception as exc:  # noqa: BLE001 — eine Meldung ist besser als ein Crash
        return f"Meeting konnte nicht geöffnet werden: {exc}"
    return ""


@plugin.tool(
    toolset="hermes-nook",
    summary="Command the 3D room avatar (go to a station, eat, emote)",
    emoji="🏠",
)
def nook_scene(ctx: ToolCall, action: str, target: str = "") -> str:
    """Send a scene command to the Hermes Nook room.

    action: "go" (target: desk, files, stove, window, bed, couch, dock, dining, roam),
            "eat" (sit and eat one bite — only while seated at the dining table),
            "emote" (target: wave, yawn, happy, sad, thinking …) or "wave".
    """
    act = str(action or "").strip().lower()
    tgt = str(target or "").strip().lower()
    if act not in ("go", "eat", "emote", "wave"):
        return f"unknown action {act!r} (use go, eat, emote, wave)"
    if act == "go" and not tgt:
        return "go needs a target station (desk, files, stove, window, bed, couch, dock, dining, roam)"
    payload: dict[str, object] = {"cmd": act, "value": tgt}
    try:
        ok = ctx.services.events.emit("scene.cmd", payload)
    except Exception as exc:  # noqa: BLE001
        return f"scene command failed: {exc}"
    return f"scene: {act} {tgt}".strip() + (" (sent)" if ok else " (not accepted)")
