"""meet-your-agent — Agent-Half (SDK).

Registriert den /meet Slash-Command. Der Handler ist absichtlich winzig: er
erzeugt kein UI im Backend, sondern schickt ein Event an die Desktop-Haelfte
(plugin.meet-your-agent.meet.open), die den Dialog oeffnet.
"""

from __future__ import annotations

from hermes_sdk import CommandContext, Plugin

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
