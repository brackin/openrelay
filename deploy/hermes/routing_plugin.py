"""Opt-in Hermes v0.23.3 read receipts; never selects a model or changes permissions.

Install as a Hermes plugin's __init__.py. Configure its fixed local ``directory``
through ctx.get_config. The host creates pending/<nonce>.json before launching a
fresh session, and prefixes the EXACT prompt with:
    <!-- openrelay-atlas-routing:v1:<64 lowercase hex characters> -->
Registration: {schemaVersion: 1, promptSha256, expiresAtMs, requiredReads?}.
requiredReads is a host-known list of {tool, args} exact contracts. No reads are
implicitly task-required. requiredReadTools is a coarse explicit compatibility
override, default []; the retry limiter covers all four known read-only tools.
The hook binds that one-use registration to Hermes' session_id, never to a path
from a prompt. Read sessions/<sha256(session_id)>.json AND its matching journal.
Missing receipts, journal/state sequence mismatch, or any uncertainty forbid
escalation. The host must additionally require native settled success and no
pending approval; hook success alone is not task completion.
"""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import time
from contextlib import contextmanager

# Keep equal to READ_TOOLS in run-hermes.mjs; tests/core/release/standalone-copies.test.mjs checks them.
SAFE_READS = frozenset({"read_file", "search_files", "web_search", "web_extract"})
MARKER = re.compile(r"\A<!-- openrelay-atlas-routing:v1:([0-9a-f]{64}) -->\n")
RETRY_BLOCK = "ATLAS_READ_RETRY_EXHAUSTED"
MAX_RECORDS = 256


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def missing_source(tool, value):
    """Structured absence only; never infer it from prose or arbitrary error text."""
    if tool not in ("read_file", "web_extract"):
        return False
    if value.get("not_found") is True or value.get("errno") == "ENOENT" or value.get("code") == "ENOENT" or value.get("status_code") == 404:
        return True
    if tool == "web_extract":
        rows = value.get("results")
        return isinstance(rows, list) and any(isinstance(row, dict) and
            (row.get("not_found") is True or row.get("status_code") == 404) for row in rows)
    return False


def read_evidence(tool, args, result):
    """Accept known JSON shapes only. Summaries contain no source content or errors.

    These are receipts of reads, not assertions that the source was truthful or
    that the task succeeded. Large/partial results are deliberately uncertain.
    """
    if not isinstance(result, str) or len(result) > 5000:
        return "unknown", None
    try:
        value = json.loads(result)
    except (TypeError, ValueError):
        return "unknown", None
    if not isinstance(value, dict):
        return "unknown", None
    policy_rows = [value]
    if tool == "web_extract" and isinstance(value.get("results"), list):
        policy_rows += [row for row in value["results"] if isinstance(row, dict)]
    if any(row.get("blocked_by_policy") or row.get("guardrail_refusal") or
           any(word in str(row.get("error", "")).lower() for word in ("approval", "denied", "forbidden", "blocked", "permission"))
           for row in policy_rows):
        return "blocked", None
    if value.get("error") or value.get("success") is False:
        return "error", None
    if missing_source(tool, value):
        return "error", None
    if any(value.get(k) for k in ("truncated", "truncated_lines", "warning", "_omitted")):
        return "unknown", None
    summary = {"tool": tool, "resultSha256": digest(result)}
    if tool == "read_file" and isinstance(value.get("content"), str) and type(value.get("total_lines")) is int:
        summary.update(source=str(args.get("path", ""))[:256], lines=value["total_lines"], chars=len(value["content"]))
    elif tool == "search_files" and type(value.get("total_count")) is int and value["total_count"] >= 0:
        if value["total_count"] > 0 and not any(isinstance(value.get(key), kind) and value[key] for key, kind in
                   (("matches", list), ("matches_text", str), ("files", list), ("counts", dict))):
            return "unknown", None
        summary.update(source=str(args.get("path", "."))[:256], matches=value["total_count"])
    elif tool == "web_search" and value.get("success") is True and isinstance(value.get("data"), dict):
        rows = value["data"].get("web")
        if not isinstance(rows, list) or any(not isinstance(r, dict) or not isinstance(r.get("url"), str) for r in rows):
            return "unknown", None
        summary.update(sources=[r["url"][:256] for r in rows[:4]], matches=len(rows))
    elif tool == "web_extract" and isinstance(value.get("results"), list) and value["results"]:
        rows = value["results"]
        if any(not isinstance(r, dict) for r in rows):
            return "unknown", None
        if any(r.get("error") for r in rows):
            return "error", None
        if any(r.get("truncated") or not isinstance(r.get("url"), str) or not isinstance(r.get("content"), str)
               or not r["content"] or "truncat" in r["content"].lower() for r in rows):
            return "unknown", None
        summary.update(sources=[r["url"][:256] for r in rows[:4]], chars=sum(len(r["content"]) for r in rows))
    else:
        return "unknown", None
    return "ok", summary


class RoutingJournal:
    def __init__(self, directory):
        self.root = Path(directory)
        if not self.root.is_absolute():
            raise ValueError("Routing journal directory must be absolute")
        self.poisoned = set()
        self.bound = set()

    def _directory(self, path):
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise ValueError("Unsafe routing journal directory")

    def _read(self, path):
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "r", encoding="utf-8") as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022 or info.st_size > 131072:
                raise ValueError("Unsafe routing journal file")
            return json.load(file)

    @contextmanager
    def _lock(self):
        self._directory(self.root)
        for name in ("pending", "sessions", "journals"):
            self._directory(self.root / name)
        fd = os.open(self.root / "registry.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            os.close(fd)

    def _save(self, path, value):
        fd, name = tempfile.mkstemp(prefix=".routing-", dir=path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as file:
                file.write(encoded(value) + "\n")
                file.flush()
                os.fsync(file.fileno())
            os.replace(name, path)
            fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            if os.path.exists(name):
                os.unlink(name)

    def _state_path(self, session_id):
        return self.root / "sessions" / (digest(session_id) + ".json")

    def _state(self, session_id):
        path = self._state_path(session_id)
        try:
            state = self._read(path)
        except FileNotFoundError:
            return None
        if state.get("schemaVersion") != 1 or state.get("sessionId") != session_id:
            raise ValueError("Invalid routing session binding")
        return state

    def _active(self, session_id):
        return (isinstance(session_id, str) and bool(session_id) and len(session_id) <= 512
                and (session_id in self.bound or session_id in self.poisoned or self._state_path(session_id).exists()))

    def _record(self, state, event, **fields):
        state["sequence"] += 1
        row = {"schemaVersion": 1, "sessionId": state["sessionId"], "sequence": state["sequence"],
               "event": event, "timestampMs": int(time.time() * 1000), **fields}
        fd = os.open(self.root / "journals" / (digest(state["sessionId"]) + ".jsonl"),
                     os.O_CREAT | os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as file:
            file.write(encoded(row) + "\n")
            file.flush()
            os.fsync(file.fileno())
        self._save(self._state_path(state["sessionId"]), state)

    def pre_llm_call(self, session_id="", user_message=None, **_):
        match = MARKER.match(user_message) if isinstance(user_message, str) else None
        if not match:
            return None
        try:
            if not isinstance(session_id, str) or not session_id or len(session_id) > 512:
                raise ValueError("Missing Hermes session id")
            with self._lock():
                path = self.root / "pending" / (match[1] + ".json")
                registration = self._read(path)
                required = registration.get("requiredReadTools", [])
                contracts = registration.get("requiredReads", [])
                if (registration.get("schemaVersion") != 1 or registration.get("promptSha256") != digest(user_message)
                        or type(registration.get("expiresAtMs")) is not int or registration["expiresAtMs"] < int(time.time() * 1000)
                        or not isinstance(required, list) or any(tool not in SAFE_READS for tool in required)
                        or registration.get("sessionId") not in (None, session_id)):
                    raise ValueError("Invalid registration")
                if (not isinstance(contracts, list) or len(contracts) > 32 or len(encoded(contracts)) > 32768
                        or any(not isinstance(item, dict) or set(item) != {"tool", "args"}
                               or item["tool"] not in SAFE_READS or not isinstance(item["args"], dict) for item in contracts)):
                    raise ValueError("Invalid required-read contracts")
                if self._state(session_id):
                    raise ValueError("Session already registered")
                registration["sessionId"] = session_id
                self._save(path, registration)
                state = {"schemaVersion": 1, "sessionId": session_id, "promptSha256": digest(user_message),
                         "requiredReadTools": required, "requiredReadFingerprints": [digest(encoded([item["tool"], item["args"]])) for item in contracts],
                         "sequence": 0, "possibleWrite": False,
                         "escalationForbidden": False, "approvalBlocked": False, "uncertain": False,
                         "readFailure": False, "missingRequiredSource": False, "retryExhausted": False, "pendingCalls": {},
                         "failedReads": {}, "missingReads": {}, "successfulReads": [], "completeHook": False}
                self._record(state, "bound")
                self.bound.add(session_id)
        except Exception:
            self.poisoned.add(session_id)
            return {"action": "block", "message": "Routing telemetry registration failed; no task executed."}
        return None

    def pre_tool_call(self, tool_name, args, session_id="", tool_call_id="", turn_id="", **_):
        if not self._active(session_id):
            return None
        try:
            with self._lock():
                state = self._state(session_id)
                if state is None:
                    raise ValueError("Routing session binding disappeared")
                if session_id in self.poisoned or state["sequence"] >= MAX_RECORDS:
                    raise ValueError("Routing telemetry unavailable")
                fingerprint = digest(encoded([tool_name, args]))
                safe = tool_name in SAFE_READS
                if not safe:
                    state["possibleWrite"] = state["escalationForbidden"] = True
                if not tool_call_id or tool_call_id in state["pendingCalls"]:
                    state["uncertain"] = state["escalationForbidden"] = True
                required = safe and (tool_name in state["requiredReadTools"] or fingerprint in state["requiredReadFingerprints"])
                inflight = sum(call["fingerprint"] == fingerprint and not call["retryBlocked"]
                               for call in state["pendingCalls"].values())
                exhausted = safe and state["failedReads"].get(fingerprint, 0) + inflight >= 2
                state["pendingCalls"][tool_call_id] = {"tool": tool_name, "fingerprint": fingerprint,
                    "required": required, "retryBlocked": exhausted}
                self._record(state, "intent", tool=tool_name, toolCallId=tool_call_id, turnId=turn_id,
                             fingerprint=fingerprint, required=required, possibleWrite=not safe, retryBlocked=exhausted)
                if exhausted:
                    return {"action": "block", "message": RETRY_BLOCK + ": two identical reads have failed or are in flight; do not issue another."}
        except Exception:
            self.poisoned.add(session_id)
            return {"action": "block", "message": "Routing telemetry failed; tool execution blocked."}
        return None

    def post_tool_call(self, tool_name, args, result, session_id="", tool_call_id="", status="", error_type=None, **_):
        if not self._active(session_id):
            return None
        try:
            with self._lock():
                state = self._state(session_id)
                if state is None:
                    raise ValueError("Routing session binding disappeared")
                pending = state["pendingCalls"].pop(tool_call_id, None)
                fingerprint = digest(encoded([tool_name, args]))
                if not pending or pending["fingerprint"] != fingerprint or not tool_call_id:
                    state["uncertain"] = state["escalationForbidden"] = True
                own_block = bool(pending and pending["retryBlocked"] and status == "blocked")
                if (status == "blocked" and not own_block) or "approval" in str(error_type or "").lower():
                    state["approvalBlocked"] = state["escalationForbidden"] = True
                verdict, summary = read_evidence(tool_name, args, result) if tool_name in SAFE_READS else ("unknown", None)
                if own_block:
                    verdict, summary = "retry_blocked", None
                elif status not in ("ok", "error") or verdict in ("unknown", "blocked"):
                    state["uncertain"] = state["escalationForbidden"] = True
                elif verdict == "error" and pending and tool_name in SAFE_READS:
                    state["readFailure"] = True
                    if pending["required"] and missing_source(tool_name, json.loads(result)):
                        state["missingReads"][fingerprint] = True
                    state["missingRequiredSource"] = bool(state["missingReads"])
                    state["failedReads"][fingerprint] = state["failedReads"].get(fingerprint, 0) + 1
                    state["retryExhausted"] |= state["failedReads"][fingerprint] >= 2
                elif verdict == "ok" and status == "ok" and summary is not None:
                    state["failedReads"].pop(fingerprint, None)
                    state["missingReads"].pop(fingerprint, None)
                    state["missingRequiredSource"] = bool(state["missingReads"])
                    state["readFailure"] = bool(state["failedReads"])
                    state["retryExhausted"] = any(count >= 2 for count in state["failedReads"].values())
                    state["successfulReads"] = (state["successfulReads"] + [summary])[-8:]
                else:
                    state["uncertain"] = state["escalationForbidden"] = True
                self._record(state, "receipt", tool=tool_name, toolCallId=tool_call_id,
                             fingerprint=fingerprint, status=status, evidence=verdict,
                             missingSource=verdict == "error" and missing_source(tool_name, json.loads(result)), summary=summary)
        except Exception:
            # Observer returns cannot veto a completed tool. Missing receipt makes the host
            # refuse escalation, and poison blocks this session's next attempted tool.
            self.poisoned.add(session_id)

    def post_llm_call(self, session_id="", **_):
        if not self._active(session_id):
            return None
        try:
            with self._lock():
                state = self._state(session_id)
                if state is None:
                    raise ValueError("Routing session binding disappeared")
                if state["pendingCalls"] or session_id in self.poisoned:
                    state["uncertain"] = state["escalationForbidden"] = True
                state["completeHook"] = True
                self._record(state, "turn_finished")
        except Exception:
            self.poisoned.add(session_id)


def register(ctx):
    directory = ctx.get_config("directory", "")
    if not directory:
        return
    journal = RoutingJournal(directory)
    for name in ("pre_llm_call", "pre_tool_call", "post_tool_call", "post_llm_call"):
        ctx.register_hook(name, getattr(journal, name))
