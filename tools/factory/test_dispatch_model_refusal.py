import io
import json

import test_dispatch as T
import dispatch as D


def row(connection, models):
    return {"id": connection, "provider": "claude", "connected": True, "credentialRejected": False, "models": models}


def reply(payload, error=True):
    return {"content": [{"type": "text", "text": json.dumps(payload)}], "isError": error}


class ModelRefusal(T.Base):
    builders = ["b1"]

    def setUp(self):
        super().setUp()
        self.rows = [row("primary", ["example/model-a", "example/model-b"])]
        self.model = "example/model-a"
        self.attempts = []
        self.inventory_unreadable = False
        self.reject = lambda args: None
        self.observe = self.w.account
        self.w.account = self.account
        self.engine = D.make_account("https://account.example.invalid/mcp", "synthetic", self.open_reply)

    def open_reply(self, req, timeout):
        args = json.loads(req.data)["params"]["arguments"]
        return io.BytesIO(json.dumps({"jsonrpc": "2.0", "id": json.loads(req.data)["id"], "result": self.reject(args)}).encode())

    def account(self, tool, args):
        if tool == "list_ai_connections":
            if self.inventory_unreadable:
                self.inventory_unreadable = False
                raise D.Error("synthetic inventory timeout")
            return {"connections": self.rows, "default": {"connectionId": "primary", "model": self.model}}
        if tool == "get_agent":
            return {"runsOn": {"connectionId": "primary", "model": self.model, "followsWorkspaceDefault": True}}
        if tool == "send_message":
            self.attempts.append((args["connectionId"], args["model"], args.get("thinkingLevel")))
            if self.should_refuse(args):
                return self.engine(tool, args)
        return self.observe(tool, args)

    def should_refuse(self, args):
        return args["connectionId"] == "primary" and args["model"] == self.model

    def preflight(self, args):
        code = "no_usable_connection"
        error = (f"No connection can run this coworker now: {args['connectionId']} cannot run {args['model']}, "
                 "and the default picked under Providers cannot either. It runs once one of them is connected again.")
        return reply({"code": code, "error": "The coworker could not be reached: 503 " + json.dumps({"code": code, "error": error})})

    def fires(self):
        return self.w.rows("SELECT model, status, run_id FROM fires WHERE job='5' ORDER BY id")

    def test_matching_preflight_refusal_uses_other_advertised_model_after_restart(self):
        self.reject = self.preflight
        self.tick()
        self.assertEqual(self.fires(), [("example/model-a", "lost", None)])
        self.tick(4, fresh=True)
        self.assertEqual(self.attempts, [("primary", "example/model-a", None), ("primary", "example/model-b", None)])
        self.assertEqual(self.fires(), [("example/model-a", "lost", None), ("example/model-b", "running", "run1")])

    def test_engine_plan_substitution_does_not_disqualify_the_connection(self):
        self.model = 'anthropic/claude-opus-5.5'
        self.rows = [dict(row('primary', [self.model, 'zeta/trial']), provider='openrouter')]
        self.reject = lambda args: self.preflight(dict(args, model='anthropic/claude-sonnet-5.5'))
        self.tick()
        self.tick(3, fresh=True)
        self.assertEqual(self.attempts, [('primary', self.model, None), ('primary', 'zeta/trial', None)])
        self.assertEqual(self.fires(), [(self.model, 'lost', None), ('zeta/trial', 'running', 'run1')])

    def test_tier_override_refusal_does_not_repeat_the_refused_model(self):
        premium = "anthropic/claude-opus-5.5"
        self.rows[0]["models"] = [self.model, premium]
        self.cfg["tier_models"] = {"build": {"medium": {"model": premium, "thinkingLevel": "high"}}}
        self.cfg["tiers"] = {"build": {"medium": "medium"}}
        self.w.issues[0]["body"] = T.ready("**Size**: medium")
        self.should_refuse = lambda args: args["model"] == premium
        self.reject = lambda args: reply({"error": "Opus 5.5 is available with a paid plan."})
        self.tick(5)
        self.assertEqual(self.attempts, [("primary", premium, "high"), ("primary", self.model, None)])
        self.assertEqual(self.fires(), [(premium, "lost", None), (self.model, "running", "run1")])

    def test_all_primary_models_are_tried_before_selecting_another_connection(self):
        self.rows += [row("secondary", [self.model]), dict(row("disabled", [self.model]), enabled=False)]
        self.should_refuse = lambda args: args["connectionId"] == "primary"
        self.reject = self.preflight
        self.tick(6)
        self.assertEqual(self.attempts, [("primary", self.model, None), ("primary", "example/model-b", None),
                                         ("secondary", self.model, None)])
        self.assertEqual(self.fires(), [(self.model, "lost", None), ("example/model-b", "lost", None),
                                       (self.model, "running", "run1")])

    def test_failed_credentials_disqualify_the_whole_connection(self):
        self.rows.append(row("secondary", ["example/model-a"]))

        def rejected(args):
            self.rows[0].update(connected=False, credentialRejected=True)
            return self.preflight(args)

        self.reject = rejected
        self.tick(5)
        self.assertEqual(self.attempts, [("primary", "example/model-a", None), ("secondary", "example/model-a", None)])
        self.assertEqual(self.fires(), [("example/model-a", "lost", None), ("example/model-a", "running", "run1")])

    def test_unreadable_followup_inventory_does_not_disqualify_other_models(self):
        def rejected(args):
            self.inventory_unreadable = True
            return self.preflight(args)

        self.reject = rejected
        self.tick(5)
        self.assertEqual(self.attempts, [("primary", self.model, None), ("primary", "example/model-b", None)])

    def test_a_terminal_error_code_with_run_id_does_not_choose_a_second_route(self):
        self.reject = lambda args: reply({"runId": "accepted-run", "status": "error", "errorCode": "provider_model_not_in_plan"}, error=False)
        self.tick(5)
        self.assertEqual(self.attempts, [("primary", "example/model-a", None)])
        self.assertEqual(self.fires(), [("example/model-a", "running", "accepted-run")])

    def test_unscoped_provider_error_remains_an_uncertain_send(self):
        self.reject = lambda args: reply({"code": "provider_model_not_in_plan", "error": "model unavailable"})
        self.tick(5, fresh=True)
        self.assertEqual(self.attempts, [("primary", "example/model-a", None)])
        self.assertEqual(self.fires(), [("example/model-a", "intent", None)])

    def test_refusal_with_conflicting_acceptance_evidence_remains_uncertain(self):
        self.reject = lambda args: dict(self.preflight(args), structuredContent={"runId": "accepted-run"})
        self.tick(5, fresh=True)
        self.assertEqual(self.attempts, [("primary", self.model, None)])
        self.assertEqual(self.fires(), [(self.model, "intent", None)])
