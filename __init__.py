"""hermes-nook — agent half (SDK).

Registers the /meet slash command (emits the meet.open event the Desktop half turns
into the meeting dialog) and the nook_scene tool (station/eat/emote commands to the
3D room), plus the avatar-builder skill.
"""

from __future__ import annotations

from hermes_sdk import CommandContext, Plugin, ToolCall

plugin = Plugin()
plugin.skill(
    "avatar-builder",
    "skills/avatar-builder/SKILL.md",
    description="Build custom avatars and furniture for Hermes Nook (rig templates, clips, morphs, validation)",
)


@plugin.command(
    "meet",
    description="Meeting starten (Dialog: Mikro, Lautsprecher, Start)",
)
def meet(ctx: CommandContext, raw_args: str = "") -> str:
    """Open the meeting dialog in the desktop app."""
    try:
        ctx.services.events.emit("meet.open", {})
    except Exception as exc:  # noqa: BLE001 — a message beats a crash
        return f"Could not open the meeting: {exc}"
    return ""


@plugin.tool(
    toolset="hermes-nook",
    summary="Command the 3D room avatar (go to a station, eat, emote)",
    emoji="🏠",
)
def nook_scene(ctx: ToolCall, action: str, target: str = "") -> str:
    """Send a scene command to the Hermes Nook room.

    action: "go" (target: desk, files, files:1..3, files:4, fridge, stove, window, bed,
                  couch, dock, dining, dining:<L1|L2|R1|R2>, panel, roam),
            "eat" (sit and eat one bite — only while seated at the dining table),
            "gesture" (target: clap, cheer, laugh, bellyrub),
            "light" (target: on, off, brighter, darker, wider, narrower, multi, a hex color,
                      or tokens like power:150, spread:80, tint:#ff8800),
            "tv" (target: on | off — pauses/resumes the TV video and blanks the screen),
            "emote" (target: face: smile, sad, angry, yawn, surprised; body emotes:
                    wave, clap, cheer, laugh, bellyrub) or "wave".
    """
    act = str(action or "").strip().lower()
    tgt = str(target or "").strip().lower()
    if act not in ("go", "eat", "emote", "wave", "gesture", "light", "tv"):
        return f"unknown action {act!r} (use go, eat, gesture, light, tv, emote, wave)"
    if act == "go" and not tgt:
        return "go needs a target station (desk, files, files:1..3, fridge, stove, window, bed, couch, dock, dining, panel, roam)"
    payload: dict[str, object] = {"cmd": act, "value": tgt}
    try:
        ok = ctx.services.events.emit("scene.cmd", payload)
    except Exception as exc:  # noqa: BLE001
        return f"scene command failed: {exc}"
    return f"scene: {act} {tgt}".strip() + (" (sent)" if ok else " (not accepted)")
