#!/usr/bin/env python3
"""
Agent hook that records each session's state for the Agent Sessions deck
plugins. Claude Code and Grok run it from ~/.claude/settings.json (Grok reads
Claude's hooks), and GitHub Copilot from ~/.copilot/settings.json with
`--agent copilot`.

Registered for several hook events (see install.sh). Reads the hook payload
from stdin and writes ~/.cache/agent-deck/<session_id>.json atomically. It
must never print to stdout (SessionStart/UserPromptSubmit stdout is injected
into the agent's context) and must never fail the hook, so every error is
swallowed and it always exits 0.
"""

import json
import os
import sys
import tempfile
import time
from urllib.parse import urlparse

# Deliberately not $XDG_CACHE_HOME: inside the StreamController Flatpak that
# points into the sandbox, and both sides must agree on this path.
STATE_DIR = os.path.expanduser("~/.cache/agent-deck")
# Written by agent_deck_statusline.py; removed with the session.
STATS_DIR = os.path.expanduser("~/.cache/agent-deck-stats")

WORKING = "working"
IDLE = "idle"  # fresh session, nothing asked yet
DONE = "done"  # the agent finished its turn; your move
PERMISSION = "permission"  # blocked on an approval / question

CLAUDE = "claude"
COPILOT = "copilot"
GROK = "grok"
# Agents whose approval dialog the deck recognizes (see APPROVE_DIALOGS in the front ends).
APPROVABLE = (CLAUDE, COPILOT, GROK)
# Grok has no PermissionRequest: a tool approval comes only as a Notification with this message.
GROK_TOOL_PERMISSION = "Tool permission requested"

# Events that only update a session the hook already knows about. Grok sends a
# Stop after SessionEnd, which would otherwise bring the session back.
UPDATE_ONLY = ("Stop", "Notification")


def agent_name() -> str:
    if "--agent" in sys.argv[1:-1]:
        return sys.argv[sys.argv.index("--agent") + 1]
    # Grok runs the same registration as Claude Code, from Claude's settings.
    if os.environ.get("GROK_HOOK_EVENT"):
        return GROK
    return CLAUDE


def normalize(payload: dict) -> dict:
    """Copilot's PermissionRequest payload is camelCase with no hook_event_name."""
    if payload.get("hookName") == "permissionRequest":
        payload.setdefault("hook_event_name", "PermissionRequest")
    for snake, camel in (("session_id", "sessionId"), ("tool_name", "toolName"), ("tool_input", "toolInput")):
        if snake not in payload and camel in payload:
            payload[snake] = payload[camel]
    return payload


def state_for(payload: dict, agent: str) -> str | None:
    event = payload.get("hook_event_name")

    if event == "SessionStart":
        return IDLE
    if event in ("UserPromptSubmit", "PostToolUse", "PostToolUseFailure"):
        return WORKING
    if event == "Stop":
        return DONE
    if event == "PermissionRequest":
        # Copilot fires it for every tool call, before deciding whether to ask
        # (autopilot, allowed commands); only its permission_prompt means a dialog.
        return None if agent == COPILOT else PERMISSION
    if event == "Notification":
        kind = payload.get("notification_type")
        message = str(payload.get("message", "")).lower()
        if kind in ("permission_prompt", "elicitation_dialog") or (
            kind is None and "permission" in message
        ):
            return PERMISSION
        if kind == "idle_prompt" or (kind is None and "waiting for your input" in message):
            return DONE
    return None


def summarize_request(tool: str, tool_input: dict) -> str:
    """One short line describing what the agent wants to do, for the deck."""
    tool_input = tool_input if isinstance(tool_input, dict) else {}
    if tool.lower() in ("bash", "run_terminal_command"):
        command = str(tool_input.get("command", "")).strip().splitlines()
        return "$ " + (command[0] if command else "")
    if "file_path" in tool_input or "notebook_path" in tool_input:
        path = tool_input.get("file_path") or tool_input.get("notebook_path")
        return f"{tool} {os.path.basename(str(path))}"
    if tool == "WebFetch":
        return "Fetch " + urlparse(str(tool_input.get("url", ""))).netloc
    if tool == "WebSearch":
        return "Search: " + str(tool_input.get("query", ""))
    if tool.startswith("mcp__"):
        # mcp__<server>__<tool>
        _, server, name = (tool.split("__", 2) + ["", ""])[:3]
        return f"{server}: {name}"
    return tool


def copilot_request(message: str) -> tuple[str, str | None]:
    """
    Copilot's permission_prompt message, e.g. "Run command: <command>": the
    request text, and what the prompted tool's input will contain (None if unknown).
    """
    kind, _, detail = message.partition(": ")
    if kind == "Run command":
        return summarize_request("bash", {"command": detail}), detail
    if kind == "Edit file":
        # Its PostToolUse input is a patch, which may name the file relative to cwd.
        path = detail.strip()
        return summarize_request("Edit", {"file_path": path}), os.path.basename(path)
    if kind == "Fetch URL":
        return summarize_request("WebFetch", {"url": detail.strip()}), detail.strip()
    return message, None


def finishes_request(record: dict, payload: dict) -> bool:
    """
    Copilot runs tools in parallel, so another tool can finish while a prompt
    is up. Only the prompted tool's PostToolUse ends the request.
    """
    detail = record.get("request_detail")
    if not detail:
        return True
    tool_input = payload.get("tool_input")
    if isinstance(tool_input, dict):
        tool_input = "\n".join(str(value) for value in tool_input.values())
    return detail in str(tool_input)


def repeats_request(record: dict, payload: dict, agent: str) -> bool:
    """
    A reminder about the tool request already recorded: Claude's permission_prompt
    follows its PermissionRequest by about 6s. For other agents, it's the request itself.
    """
    if payload.get("hook_event_name") != "Notification":
        return False
    if record.get("state") != PERMISSION or record.get("request_kind") != "tool":
        return False
    kind = payload.get("notification_type")
    return kind == "idle_prompt" or (agent == CLAUDE and kind == "permission_prompt")


def project_name(cwd: str) -> str:
    if not cwd:
        return "?"
    if os.path.normpath(cwd) == os.path.expanduser("~"):
        return "~"
    return os.path.basename(os.path.normpath(cwd))


def write_atomic(path: str, data: dict) -> None:
    fd, tmp = tempfile.mkstemp(dir=STATE_DIR, prefix=".tmp-")
    with os.fdopen(fd, "w") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def remove_session(session_id: str) -> None:
    for path in (os.path.join(STATE_DIR, f"{session_id}.json"), os.path.join(STATS_DIR, f"{session_id}.json")):
        try:
            os.remove(path)
        except FileNotFoundError:
            pass


def supersede(pane: str, session_id: str) -> None:
    """A pane runs one agent at a time, so a new session there replaces any
    older one (resumed or started over without a SessionEnd for the old one)."""
    for name in os.listdir(STATE_DIR):
        if not name.endswith(".json") or name == f"{session_id}.json":
            continue
        try:
            with open(os.path.join(STATE_DIR, name)) as f:
                if json.load(f).get("tmux_pane") != pane:
                    continue
        except (OSError, ValueError, AttributeError):
            continue
        remove_session(name[:-5])


def main() -> None:
    payload = normalize(json.load(sys.stdin))
    session_id = payload.get("session_id")
    if not session_id:
        return

    os.makedirs(STATE_DIR, exist_ok=True)
    path = os.path.join(STATE_DIR, f"{session_id}.json")

    if payload.get("hook_event_name") == "SessionEnd":
        remove_session(session_id)
        return

    try:
        with open(path) as f:
            record = json.load(f)
    except (OSError, ValueError):
        record = {}

    agent = record.get("agent") or agent_name()
    new_state = state_for(payload, agent)
    # An idle_prompt can arrive after a permission prompt was already shown;
    # don't let it downgrade the more urgent state.
    if new_state == DONE and record.get("state") == PERMISSION and payload.get(
        "hook_event_name"
    ) == "Notification":
        new_state = PERMISSION
    if not record and payload.get("hook_event_name") in UPDATE_ONLY:
        return
    if new_state is None and record:
        return
    # Without writing: a new `updated` would also reset the front ends' dialog check.
    if (
        new_state == WORKING
        and record.get("state") == PERMISSION
        and payload.get("hook_event_name") in ("PostToolUse", "PostToolUseFailure")
        and not finishes_request(record, payload)
    ):
        return
    if repeats_request(record, payload, agent):
        return

    pane = os.environ.get("TMUX_PANE")
    if pane and record.get("tmux_pane") != pane:
        supersede(pane, session_id)

    now = time.time()
    cwd = payload.get("cwd") or record.get("cwd") or ""
    state = new_state or record.get("state") or IDLE

    record.update(
        {
            "session_id": session_id,
            "agent": agent,
            "cwd": cwd,
            # cwd follows the agent around (cd in a shell); keep the label stable.
            "project": record.get("project") or project_name(cwd),
            "tmux_pane": pane or record.get("tmux_pane"),
            "started": record.get("started", now),
            "updated": now,
        }
    )
    # Claude Code fires no hook when you interrupt it (Esc) or answer a dialog
    # with feedback, only writes it to the transcript; the front ends look
    # there (transcript_state / transcriptState).
    if payload.get("transcript_path"):
        record["transcript_path"] = payload["transcript_path"]
    if payload.get("hook_event_name") == "UserPromptSubmit":
        record["prompted"] = now
    if record.get("state") != state:
        record["state"] = state
        record["since"] = now
    if state != PERMISSION:
        record.pop("request", None)
        record.pop("request_kind", None)
        record.pop("request_detail", None)
    elif payload.get("hook_event_name") == "PermissionRequest":
        record["request"] = summarize_request(
            str(payload.get("tool_name", "")), payload.get("tool_input")
        )[:120]
        # Only tool approvals may be approved from the deck, and only for agents
        # whose dialog the deck can recognize before answering it.
        record["request_kind"] = "tool" if agent in APPROVABLE else "other"
    elif agent == COPILOT and payload.get("notification_type") == "permission_prompt":
        request, detail = copilot_request(str(payload.get("message", "")))
        record["request"] = request[:120]
        record["request_kind"] = "tool"
        record["request_detail"] = detail
    elif "request" not in record:
        # Notification-only fallback (e.g. a question rather than a tool call).
        message = str(payload.get("message", ""))
        record["request"] = message[:120]
        record["request_kind"] = "tool" if agent == GROK and message == GROK_TOOL_PERMISSION else "other"

    write_atomic(path, record)


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001 - a hook must never break the agent
        pass
    sys.exit(0)
