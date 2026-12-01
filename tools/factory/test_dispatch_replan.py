import io, json, os, sys, unittest, unittest.mock
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dispatch as D
from test_dispatch import Base


def hub_tool_error(payload):
    answer = {"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": json.dumps(payload)}], "isError": True}}
    return D.make_account("https://hub/mcp", "k", opener=lambda req, timeout: io.BytesIO(json.dumps(dict(answer, id=json.loads(req.data)["id"])).encode()))


def engine_refusal(prose):
    body = json.dumps({"error": prose, "code": D.NO_ROUTE})
    return {"error": "The coworker could not be reached: 503 " + body, "code": D.NO_ROUTE}


class Replan(Base):
    def setUp(self):
        super().setUp()
        self.cfg["types"] = {
            "coder": {"max_jobs": 8, "coworkers": [{"id": "b1", "name": "B1", "runs": 1}]},
            "reviewer": {"coworkers": [{"id": "r1", "name": "R1", "runs": 1}]},
            "planner": {"coworkers": [{"id": "p1", "name": "Boss", "runs": 1}, {"id": "p2", "name": "IKE", "runs": 1}]},
        }

    def data(self):
        return json.loads(self.w.rows("SELECT data FROM jobs WHERE job='5'")[0][0])

    def planner_sends(self, agent=None):
        return [s for s in self.w.sends if s[0] in (("p1", "p2") if agent is None else (agent,))]

    def block(self, text="BLOCKED: plan: a file outside its paths"):
        self.tick()
        self.w.finish("b1", text)
        self.tick()

    def test_a_plan_return_goes_to_the_first_planner_with_the_reason(self):
        self.block()
        self.assertEqual(self.state(), "returned")
        sent = self.planner_sends()
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0][0], "p1")
        for part in ("a file outside its paths", "Re-plan 1 of 2", "**Corrections**", "--add-label factory --remove-label factory-blocked"):
            self.assertIn(part, sent[0][1])
        self.assertEqual(self.data()["replans"], 1)

    def test_the_replan_brief_keeps_proof_counts_out_of_corrections(self):
        self.block()
        sent = self.planner_sends()
        self.assertEqual(len(sent), 1)
        self.assertIn("never carries a count from your own local proof", sent[0][1])
        self.assertIn("issue comment", sent[0][1])
        self.assertIn("not in either Change or Corrections", sent[0][1])

    def test_an_ordinary_block_is_not_replanned(self):
        self.block("BLOCKED: cannot write the file")
        self.assertEqual(self.state(), "blocked")
        self.assertEqual(self.planner_sends(), [])

    def test_at_most_two_replans_then_it_ends_unsolvable(self):
        self.block()
        self.w.unlabelled.clear()
        self.block()
        self.w.unlabelled.clear()
        self.block()
        self.assertEqual(self.state(), "unsolvable")
        self.assertEqual(len(self.planner_sends("p1")), 2)
        self.assertEqual(self.planner_sends("p2"), [])
        self.assertEqual(self.data()["replans"], 2)
        self.tick(3)
        self.assertEqual(len(self.planner_sends()), 2)

    def test_a_send_that_raised_is_counted_once_after_its_run_is_recovered(self):
        self.tick()
        self.w.finish("b1", "BLOCKED: plan: a file outside its paths")
        self.w.cut_off_next_send = False
        original = self.w.account

        def cut(tool, args):
            if tool == "send_message" and args["agentId"] == "p1" and not getattr(self, "cut_done", False):
                self.cut_done = True
                self.w.cut_off_next_send = True
            return original(tool, args)

        self.w.account = cut
        self.tick(fresh=True)
        self.assertNotIn("replans", self.data())
        self.tick()
        self.assertNotIn("replans", self.data())
        self.d.store.fired(self.data()["fire_id"], "run2")
        self.tick(fresh=True)
        self.assertEqual(self.data()["replans"], 1)
        self.assertEqual(len(self.planner_sends()), 1)

    def test_a_refused_replan_stays_parked_until_the_config_changes(self):
        original, refused, beats = self.w.account, [], []
        repaired = []

        def refuse(tool, args, **kw):
            if tool == "send_message" and args["agentId"] in ("p1", "p2") and not repaired:
                refused.append(args["agentId"])
                hub_tool_error(engine_refusal("Refusal %d, worded anew by a newer engine" % len(refused)))(tool, args)
            reply = original(tool, args, **kw)
            if tool == "list_ai_connections" and repaired:
                reply["connections"][0]["models"].append("claude-repaired")
            return reply

        self.w.account = refuse
        with unittest.mock.patch.object(D.Dispatcher, "beat_end", lambda d, clean: beats.append(clean)):
            self.tick()
            self.w.finish("b1", "BLOCKED: plan: a file outside its paths")
            self.tick()
            self.tick()
            self.assertEqual(len(refused), 1)
            for _ in range(4):
                self.w.clock += 300
                self.tick()
            self.assertEqual((len(refused), self.state(), self.planner_sends(), self.data().get("replans"), self.data().get("sending")), (1, "returned", [], None, None))
            repaired.append(True)
            self.w.clock += 300
            self.tick(3)
        self.assertEqual((len(self.planner_sends("p1")), self.data()["replans"], self.state()), (1, 1, "returned"))
        self.assertNotIn(False, beats)
        self.assertFalse(self.d.store.retries("5", "transient"))

    def test_the_hub_names_a_refusal_by_its_code_or_older_wording_and_nothing_else(self):
        def named(payload):
            with self.assertRaises(D.Error) as e:
                hub_tool_error(payload)("send_message", {})
            return D.NO_ROUTE in str(e.exception)
        older = {"error": "The coworker could not be reached: 503 {\"error\":\"No connection can run this coworker now: no model\"}"}
        self.assertEqual((named(engine_refusal("anything at all")), named(older), named({"error": "boom"}), named({"error": "x", "code": "other"})), (True, True, False, False))

    def test_a_structured_code_decides_before_the_older_wording(self):
        def named(payload):
            with self.assertRaises(D.Error) as e:
                hub_tool_error(payload)("send_message", {})
            return ("invalid_goal" in str(e.exception), D.NO_ROUTE in str(e.exception))
        self.assertEqual(named({"code": "other", "error": "No connection can run this coworker now"}), (False, False))
        self.assertEqual(named({"code": D.NO_ROUTE, "error": "invalid_goal"}), (False, True))
        self.assertEqual(named({"code": "invalid_goal", "error": "x"}), (True, False))
        self.assertEqual(named({"error": "invalid_goal: lastLineForms is empty"}), (True, False))
        self.assertEqual(named({"code": "", "error": "No connection can run this coworker now"}), (False, True))
        self.assertEqual(named({"error": "Timeout after receiving: No connection can run this coworker now"}), (False, False))

    def test_only_definitive_goal_errors_release_the_intent(self):
        for payload, refused in [({'code': 'invalid_goal', 'error': 'goal rejected'}, True),
                                 ({'error': 'invalid_goal: missing form'}, True),
                                 ({'error': 'timeout after invalid_goal response'}, False),
                                 ({'code': 'different', 'error': 'invalid_goal: missing form'}, False),
                                 ({'code': 'invalid_goal', 'runId': 'accepted'}, False)]:
            with self.subTest(payload=payload), self.assertRaises(D.Error) as error:
                hub_tool_error(payload)('send_message', {'agentId': 'a'})
            self.assertEqual(isinstance(error.exception, D.stops.Refused), refused)

    def test_a_re_plan_never_goes_to_a_planner_without_issue_access(self):
        self.tick()
        self.w.finish("b1", "BLOCKED: plan: a file outside its paths")
        with unittest.mock.patch.object(D.Dispatcher, "running", return_value=[("p1", 1)]):
            self.tick(2)
        self.assertEqual(self.state(), "returned")
        self.assertEqual(self.planner_sends(), [])
        self.assertNotIn("replans", self.data())
        self.tick()
        self.assertEqual([s[0] for s in self.planner_sends()], ["p1"])
        self.assertEqual(self.data()["replans"], 1)


if __name__ == "__main__":
    unittest.main()
