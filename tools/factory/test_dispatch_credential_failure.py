import unittest
from unittest.mock import patch
from test_dispatch import Base, T0, ready, run_shape


class AcceptedCredentialFailure(Base):
    builders = ["b1"]

    def setUp(self):
        super().setUp()
        self.primary = {"id": "primary", "provider": "openrouter", "connected": True,
                        "credentialRejected": False, "models": ["router-model"]}
        self.reserve = {"id": "reserve", "provider": "codex", "connected": True,
                        "credentialRejected": False, "models": ["gpt-model"]}
        self.w.issues[0]["title"] = "synthetic-original-brief"
        self.w.open_numbers.add(5)
        self.account = self.w.account
        self.w.account = self.route_account

    def route_account(self, tool, args, **kw):
        if tool == "list_ai_connections":
            return {"default": {"connectionId": "primary", "model": "router-model"},
                    "connections": [self.primary, self.reserve]}
        if tool == "get_agent":
            return {"id": args["agentId"], "runsOn": {"connectionId": "primary", "model": "router-model"}}
        return self.account(tool, args, **kw)

    def attempts(self):
        return [(a["connectionId"], "original" if "synthetic-original-brief" in a["message"] else
                 "independent" if "synthetic-independent-brief" in a["message"] else "unexpected")
                for a in self.w.send_args]

    def check_no_replay(self, error, *, code=None, alternate_initially_up=True):
        self.tick()
        self.assertEqual(self.attempts(), [("primary", "original")])
        self.assertEqual(self.w.rows("SELECT run_id, status FROM fires WHERE job=?", "5"), [("run1", "running")])
        self.w.runs["run1"] = {"status": "error", "error": error, **({"errorCode": code} if code else {})}
        self.primary.update(credentialRejected=True, connected=False)
        self.reserve["connected"] = alternate_initially_up
        self.tick()
        self.reserve["connected"] = True
        for _ in range(3):
            self.w.clock += 600
            self.tick()
        self.close()
        self.w.issues.append({"number": 6, "title": "synthetic-independent-brief", "body": ready(), "comments": []})
        self.w.open_numbers.add(6)
        for _ in range(3):
            self.w.clock += 600
            self.tick()
        self.assertEqual(self.attempts(), [("primary", "original"), ("reserve", "independent")])
        self.assertEqual(self.state(5), "failed")
        self.assertEqual(self.state(6), "building")
        self.assertEqual(self.w.rows("SELECT run_id, status FROM fires WHERE job=? ORDER BY id", "5"), [("run1", "error")])
        assert self.d is not None
        self.assertFalse(self.d.store.retries("5", "transient"))

    def test_terminal_auth_failure_cannot_immediately_resend_to_the_alternate(self):
        self.check_no_replay("synthetic failure", code="provider_unauthorized")

    def test_terminal_auth_failure_cannot_enter_the_delayed_retry_queue(self):
        self.check_no_replay("403 attention required: rate limit", code="provider_unauthorized", alternate_initially_up=False)

    def test_existing_engine_credential_rejection_without_code_is_not_replayed(self):
        self.check_no_replay("Provider credentials were rejected for the selected connection.")

    def test_a_retry_already_delayed_before_restart_rechecks_the_accepted_run(self):
        self.tick()
        assert self.d is not None
        j = self.d.store.get_job("5")
        assert j is not None
        self.d.store.close_fire(j["fire_id"], "run1", "held")
        self.d.store.put_job("5", "queued", dict(j, state="queued", retry_attempt=1, not_before=self.w.clock + 60))
        self.w.runs["run1"] = {"status": "error", "errorCode": "provider_unauthorized", "error": "synthetic failure"}
        self.primary.update(credentialRejected=True, connected=False)
        self.close()
        self.w.clock += 600
        account = self.account

        def wrong_run(tool, args, **kw):
            if tool == "get_run":
                return {"runId": "another-run", "status": "error", "errorCode": "provider_unavailable"}
            return account(tool, args, **kw)

        with patch.object(self, "account", wrong_run):
            self.tick()
        self.assertEqual(self.state(5), "queued")
        self.assertEqual(self.attempts(), [("primary", "original")])
        self.tick(3)
        self.assertEqual(self.attempts(), [("primary", "original")])
        self.assertEqual(self.state(5), "failed")

    def watchdog_race(self, alternate):
        self.reserve['connected'] = alternate
        self.w.clock = T0
        self.tick()
        self.w.runs['run1'] = run_shape('run1', 7, T0)
        self.tick()
        self.w.clock += 601
        original = self.account

        def cancel(tool, args, **kw):
            if tool == 'cancel_run':
                self.w.cancels.append((args['agentId'], args['runId']))
                self.w.runs['run1'] = {'status': 'error', 'errorCode': 'provider_unauthorized', 'inputTokens': 12, 'outputTokens': 4}
                return dict(self.w.runs['run1'], runId='run1', wasRunning=True)
            return original(tool, args, **kw)

        with patch.object(self, 'account', cancel):
            self.tick()
        self.tick(3, fresh=True)
        self.assertEqual(self.w.cancels, [('b1', 'run1')])
        self.assertEqual(self.attempts(), [('primary', 'original')])
        self.assertEqual(self.w.order, [('run1', 'b1')])
        self.assertEqual(self.state(), 'failed')
        self.assertEqual(self.w.rows("SELECT run_id,status,tokens_in,tokens_out FROM fires WHERE job='5'"), [('run1', 'error', 12, 4)])

    def test_clock_cancel_auth_terminal_wins_with_same_route(self):
        self.watchdog_race(False)

    def test_clock_cancel_auth_terminal_wins_with_alternate(self):
        self.watchdog_race(True)

    def test_stop_preserves_an_already_terminal_credential_failure(self):
        self.tick()
        assert self.d is not None
        self.d.run_state = "STOPPED"
        account = self.account

        def cancel_after_failure(tool, args, **kw):
            if tool == "cancel_run":
                self.w.cancels.append((args["agentId"], args["runId"]))
                return {"runId": "run1", "status": "error", "errorCode": "provider_unauthorized", "wasRunning": False}
            return account(tool, args, **kw)

        with patch.object(self, "account", cancel_after_failure):
            self.tick()
        self.assertEqual(self.w.cancels, [("b1", "run1")])
        self.assertEqual(self.attempts(), [("primary", "original")])
        self.assertEqual(self.state(5), "failed")


if __name__ == "__main__":
    unittest.main()
