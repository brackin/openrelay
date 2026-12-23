"""No Hermes install, provider calls, or real user files are used by these tests."""
import importlib.util
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[3] / "deploy/hermes/routing_plugin.py"
SPEC = importlib.util.spec_from_file_location("routing_plugin", SOURCE)
plugin = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(plugin)


class JournalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="hermes-routing-plugin-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "journal"
        self.journal = plugin.RoutingJournal(str(self.root))
        self.sid = "test_session_123"

    def bind(self, **overrides):
        nonce = "a" * 64
        self.prompt = "<!-- openrelay-atlas-routing:v1:" + nonce + " -->\nRead the fixture."
        (self.root / "pending").mkdir(parents=True, mode=0o700)
        registration = {"schemaVersion": 1, "promptSha256": plugin.digest(self.prompt),
                        "expiresAtMs": int(time.time() * 1000) + 60000, **overrides}
        self.pending = self.root / "pending" / (nonce + ".json")
        self.pending.write_text(json.dumps(registration))
        return self.journal.pre_llm_call(session_id=self.sid, user_message=self.prompt)

    def state(self):
        return json.loads((self.root / "sessions" / (plugin.digest(self.sid) + ".json")).read_text())

    def call(self, number, tool="read_file", args=None, result=None, status="ok", **extra):
        args = args or {"path": "/fixture/file.txt"}
        kwargs = {"session_id": self.sid, "tool_call_id": "call_" + str(number), "turn_id": "turn_fixture"}
        decision = self.journal.pre_tool_call(tool, args, **kwargs)
        if decision:
            result, status = json.dumps({"error": decision["message"]}), "blocked"
        result = result if result is not None else json.dumps({"content": "private source contents", "total_lines": 1, "truncated": False})
        self.journal.post_tool_call(tool, args, result, status=status, **kwargs, **extra)
        return decision

    def test_unregistered_sessions_have_no_effect(self):
        self.assertIsNone(self.journal.pre_llm_call(session_id=self.sid, user_message="ordinary prompt"))
        self.assertIsNone(self.journal.pre_tool_call("terminal", {"command": "anything"}, session_id=self.sid))
        self.journal.post_tool_call("terminal", {}, "opaque", session_id=self.sid)
        self.assertFalse(self.root.exists())

    def test_binding_requires_exact_hash_expiry_and_single_session(self):
        self.assertIsNone(self.bind())
        other = self.journal.pre_llm_call(session_id="other", user_message=self.prompt)
        self.assertEqual(other["action"], "block")
        self.assertFalse((self.root / "sessions" / (plugin.digest("other") + ".json")).exists())
        self.assertEqual(self.state()["sessionId"], self.sid)

    def test_expired_or_tampered_registration_blocks_before_inference(self):
        self.assertEqual(self.bind(expiresAtMs=1)["action"], "block")
        self.assertFalse((self.root / "sessions" / (plugin.digest(self.sid) + ".json")).exists())

    def test_tampered_prompt_and_unknown_read_tool_registration_block(self):
        self.assertEqual(self.bind(promptSha256="0" * 64)["action"], "block")
        self.pending.unlink()
        registration = {"schemaVersion": 1, "promptSha256": plugin.digest(self.prompt),
                        "expiresAtMs": int(time.time() * 1000) + 60000, "requiredReadTools": ["terminal"]}
        self.pending.write_text(json.dumps(registration))
        self.assertEqual(self.journal.pre_llm_call(session_id=self.sid, user_message=self.prompt)["action"], "block")

    def test_successful_reads_record_bounded_metadata_not_source_contents(self):
        self.bind()
        for number in range(12):
            self.assertIsNone(self.call(number))
        self.journal.post_llm_call(session_id=self.sid)
        state = self.state()
        self.assertTrue(state["completeHook"])
        self.assertEqual(len(state["successfulReads"]), 8)
        self.assertFalse(state["escalationForbidden"])
        self.assertEqual(state["pendingCalls"], {})
        raw = (self.root / "journals" / (plugin.digest(self.sid) + ".jsonl")).read_text()
        self.assertNotIn("private source contents", raw)
        self.assertEqual(json.loads(raw.splitlines()[-1])["sequence"], state["sequence"])

    def test_third_identical_failed_required_read_is_blocked(self):
        self.bind(requiredReads=[{"tool": "read_file", "args": {"path": "/fixture/file.txt"}}])
        failure = json.dumps({"error": "File not found", "not_found": True})
        self.assertIsNone(self.call(1, result=failure, status="error"))
        self.assertIsNone(self.call(2, result=failure, status="error"))
        decision = self.call(3, result=failure, status="error")
        self.assertIn(plugin.RETRY_BLOCK, decision["message"])
        state = self.state()
        self.assertTrue(state["readFailure"])
        self.assertTrue(state["retryExhausted"])
        self.assertFalse(state["escalationForbidden"])
        self.assertEqual(list(state["failedReads"].values()), [2])

    def test_default_optional_reads_are_limited_but_not_escalation_evidence(self):
        self.bind()
        for number in range(4):
            self.call(number, result=json.dumps({"error": "File not found"}), status="error")
        self.assertTrue(self.state()["retryExhausted"])
        self.assertFalse(self.state()["escalationForbidden"])
        self.assertFalse(self.state()["missingRequiredSource"])
        self.assertEqual(self.state()["requiredReadTools"], [])
        self.assertEqual(self.state()["requiredReadFingerprints"], [])

    def test_parallel_identical_reads_reserve_the_two_attempt_budget(self):
        self.bind()
        args = {"path": "/fixture/file.txt"}
        for call_id in ("one", "two"):
            self.assertIsNone(self.journal.pre_tool_call("read_file", args, session_id=self.sid, tool_call_id=call_id))
        decision = self.journal.pre_tool_call("read_file", args, session_id=self.sid, tool_call_id="three")
        self.assertEqual(decision["action"], "block")
        for call_id in ("one", "two"):
            self.journal.post_tool_call("read_file", args, '{"error":"read failed"}',
                                       session_id=self.sid, tool_call_id=call_id, status="error")
        self.journal.post_tool_call("read_file", args, json.dumps({"error": decision["message"]}),
                                   session_id=self.sid, tool_call_id="three", status="blocked")
        self.assertEqual(list(self.state()["failedReads"].values()), [2])
        self.assertFalse(self.state()["escalationForbidden"])

    def test_successful_retry_clears_failure_and_missing_source(self):
        self.bind(requiredReads=[{"tool": "read_file", "args": {"path": "/fixture/file.txt"}}])
        self.call(1, result='{"error":"File not found","not_found":true}', status="error")
        self.assertTrue(self.state()["missingRequiredSource"])
        self.call(2)
        state = self.state()
        self.assertEqual(state["failedReads"], {})
        self.assertFalse(state["missingRequiredSource"])
        self.assertFalse(state["readFailure"])
        self.assertFalse(state["retryExhausted"])

    def test_empty_searches_are_successful_and_not_missing_required_sources(self):
        self.bind(requiredReadTools=["read_file", "web_search", "search_files"])
        self.call(1, result='{"error":"The document discusses 404 pages"}', status="error")
        self.assertFalse(self.state()["missingRequiredSource"])
        self.call(2, tool="web_search", args={"query": "fixture"}, result='{"success":true,"data":{"web":[]}}')
        self.assertFalse(self.state()["missingRequiredSource"])
        self.call(3, tool="search_files", args={"pattern": "fixture"}, result='{"total_count":0}')
        self.assertFalse(self.state()["missingRequiredSource"])
        self.assertEqual(self.state()["successfulReads"][-1]["matches"], 0)
        self.assertTrue(plugin.missing_source("read_file", {"errno": "ENOENT"}))
        self.assertTrue(plugin.missing_source("web_extract", {"results": [{"status_code": 404}]}))
        self.assertFalse(plugin.missing_source("read_file", {"content": "404", "total_lines": 1}))

    def test_required_contract_matches_exact_tool_and_arguments(self):
        self.bind(requiredReads=[{"tool": "read_file", "args": {"path": "/required.txt"}}])
        failure = '{"error":"File not found","not_found":true}'
        self.call(1, args={"path": "/optional.txt"}, result=failure, status="error")
        self.assertFalse(self.state()["missingRequiredSource"])
        self.call(2, args={"path": "/required.txt"}, result=failure, status="error")
        self.assertTrue(self.state()["missingRequiredSource"])
        raw = (self.root / "journals" / (plugin.digest(self.sid) + ".jsonl")).read_text()
        intents = [json.loads(line) for line in raw.splitlines() if json.loads(line)["event"] == "intent"]
        self.assertEqual([row["required"] for row in intents], [False, True])
        receipts = [json.loads(line) for line in raw.splitlines() if json.loads(line)["event"] == "receipt"]
        self.assertEqual([row["missingSource"] for row in receipts], [True, True])

    def test_invalid_required_contract_blocks_registration(self):
        self.assertEqual(self.bind(requiredReads=[{"tool": "terminal", "args": {"command": "cat file"}}])["action"], "block")

    def test_terminal_unknown_and_mutation_are_never_read_classified(self):
        self.bind()
        for number, tool in enumerate(("terminal", "execute_code", "write_file", "custom_tool", "memory")):
            self.assertIsNone(self.call(number, tool=tool, args={"command": "cat safe.txt"}, result='{"success":true}'))
        self.assertTrue(self.state()["possibleWrite"])
        self.assertTrue(self.state()["escalationForbidden"])

    def test_approval_policy_refusal_and_guardrail_forbid_escalation(self):
        self.bind()
        self.call(1, result='{"error":"Permission denied"}', status="error")
        self.call(2, result='{"error":"repeat refused","guardrail_refusal":true}', status="error")
        self.call(3, result='{"error":"denied"}', status="blocked", error_type="approval_denied")
        state = self.state()
        self.assertTrue(state["approvalBlocked"])
        self.assertTrue(state["escalationForbidden"])
        self.assertEqual(state["failedReads"], {})

    def test_web_extract_nested_policy_refusal_is_not_retryable(self):
        self.bind(requiredReads=[{"tool": "web_extract", "args": {"urls": ["https://example.com"]}}])
        self.call(1, tool="web_extract", args={"urls": ["https://example.com"]}, status="error",
                  result='{"results":[{"url":"https://example.com","status_code":404,"error":"Blocked by policy"}]}')
        self.assertTrue(self.state()["escalationForbidden"])
        self.assertFalse(self.state()["missingRequiredSource"])
        self.assertEqual(self.state()["failedReads"], {})

    def test_opaque_truncated_or_large_results_forbid_escalation(self):
        self.bind()
        for number, result in enumerate(("not json", '{"content":"x","total_lines":1,"truncated":true}', "x" * 5001)):
            self.call(number, result=result)
        self.assertTrue(self.state()["uncertain"])
        self.assertEqual(self.state()["successfulReads"], [])

    def test_missing_receipt_and_ids_are_uncertain(self):
        self.bind()
        self.journal.pre_tool_call("read_file", {"path": "fixture"}, session_id=self.sid, tool_call_id="missing_post")
        self.journal.post_llm_call(session_id=self.sid)
        self.assertTrue(self.state()["uncertain"])
        self.assertTrue(self.state()["pendingCalls"])

    def test_pre_journal_failure_blocks_and_post_journal_failure_poisoned(self):
        self.bind()
        with patch.object(self.journal, "_record", side_effect=OSError("disk full")):
            decision = self.journal.pre_tool_call("read_file", {}, session_id=self.sid, tool_call_id="bad")
        self.assertEqual(decision["action"], "block")
        self.assertIn(self.sid, self.journal.poisoned)
        self.journal.post_llm_call(session_id=self.sid)
        self.assertTrue(self.state()["escalationForbidden"])

    def test_post_journal_failure_keeps_unmatched_intent_and_blocks_next_tool(self):
        self.bind()
        self.journal.pre_tool_call("read_file", {}, session_id=self.sid, tool_call_id="a")
        with patch.object(self.journal, "_record", side_effect=OSError("disk full")):
            self.journal.post_tool_call("read_file", {}, '{"content":"x","total_lines":1}',
                                       session_id=self.sid, tool_call_id="a", status="ok")
        self.assertIn("a", self.state()["pendingCalls"])
        self.assertEqual(self.journal.pre_tool_call("read_file", {}, session_id=self.sid, tool_call_id="b")["action"], "block")

    def test_symlink_session_state_is_refused(self):
        self.bind()
        path = self.root / "sessions" / (plugin.digest(self.sid) + ".json")
        target = self.root / "target.json"
        path.rename(target)
        path.symlink_to(target)
        decision = self.journal.pre_tool_call("read_file", {}, session_id=self.sid, tool_call_id="a")
        self.assertEqual(decision["action"], "block")

    def test_disappearing_active_session_state_fails_closed(self):
        self.bind()
        (self.root / "sessions" / (plugin.digest(self.sid) + ".json")).unlink()
        decision = self.journal.pre_tool_call("read_file", {}, session_id=self.sid, tool_call_id="a")
        self.assertEqual(decision["action"], "block")
        self.assertIn(self.sid, self.journal.poisoned)

    def test_known_web_and_search_shapes(self):
        fixtures = [
            ("search_files", {"path": "/fixture"}, {"total_count": 1, "files": ["fixture.txt"]}),
            ("web_search", {}, {"success": True, "data": {"web": [{"url": "https://example.com"}]}}),
            ("web_extract", {}, {"results": [{"url": "https://example.com", "content": "fixture", "error": None}]}),
        ]
        for tool, args, data in fixtures:
            verdict, summary = plugin.read_evidence(tool, args, json.dumps(data))
            self.assertEqual(verdict, "ok")
            self.assertEqual(summary["tool"], tool)
        self.assertEqual(plugin.read_evidence("web_extract", {}, '{"results":[{"error":"not found"}]}')[0], "error")
        self.assertEqual(plugin.read_evidence("search_files", {}, '{"total_count":0}')[0], "ok")
        self.assertEqual(plugin.read_evidence("search_files", {}, '{"total_count":1}')[0], "unknown")


if __name__ == "__main__":
    unittest.main()
