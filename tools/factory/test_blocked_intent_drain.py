import contextlib
import io
import json
import os
import sqlite3
from unittest import mock

import dispatch as D
import intent_drain
from test_lines import Pair


class BlockedIntentDrain(Pair):
    def setUp(self):
        super().setUp()
        self.enterContext(mock.patch.dict(os.environ, {"FACTORY_DATA_DIR": self.dir.name}))
        self.start()

    def block(self, repo="o/r", issue=5, agent="b1", stage="build", linked=True):
        store = self.d.lines[repo].store
        at = D.iso(self.w.clock - 86400)
        fid = store.intent(str(issue), "", stage, coworker=agent, at=at)
        if linked:
            store.put_job(str(issue), "blocked", dict(issue=issue, agent=agent, copy=1, sending=stage, fire_id=fid,
                                                       intent_at=at, relabelled=True))
        return fid

    def mark_update(self):
        mark = os.path.join(self.dir.name, "drain")
        open(mark, "w").close()
        os.utime(mark, (self.w.clock, self.w.clock))

    def drain(self):
        self.d.learn_control({"state": "DRAINING", "by": "operator", "at": D.iso(self.w.clock)})
        self.d.apply_controls()

    def interrupted_ack(self):
        self.close()
        worker = D.settings()["types"]["coder"]["coworkers"][0]
        self.cfg["builders"] = [worker]
        self.d = self.new()
        line = self.d.lines["o/r"]
        with mock.patch.object(line, "ack_send"):
            self.tick()
        job = line.store.get_job("5")
        fire = line.store.running()[0]
        self.assertEqual((job["agent"], fire["coworker"]), (worker["id"], worker["name"]))
        self.assertNotEqual(job["agent"], fire["coworker"])
        self.w.finish(worker["id"], "PR: https://github.com/o/r/pull/9")
        self.drain()
        return fire

    def test_drain_requires_the_original_coworker_after_restart(self):
        fire = self.interrupted_ack()
        store = self.d.lines["o/r"].store
        store.db.execute("UPDATE fires SET coworker='other' WHERE id=?", (fire["id"],))
        self.tick(fresh=True)
        store = self.d.lines["o/r"].store
        self.assertEqual(store.get_job("5")["sending"], "build")
        self.assertEqual(self.d.control(), "DRAINING")
        store.db.execute("UPDATE fires SET coworker=? WHERE id=?", (fire["coworker"], fire["id"]))
        self.tick()
        self.assertEqual((store.get_job("5")["run"], store.get_job("5")["sending"]), (fire["run_id"], None))
        self.assertEqual((len(self.w.sends), self.w.cancels), (1, []))

    def test_cli_does_not_offer_or_settle_another_coworkers_receipt(self):
        fire = self.interrupted_ack()
        self.d.lines["o/r"].store.db.execute("UPDATE fires SET coworker='other' WHERE id=?", (fire["id"],))
        self.close()
        account = mock.Mock(wraps=self.w.account)
        def invoke(args):
            out = io.StringIO()
            with (mock.patch.object(D, "settings", return_value=self.cfg),
                  mock.patch.object(D, "read_secret", return_value="fixture-only"),
                  mock.patch.object(D, "make_account", return_value=account),
                  mock.patch.dict(os.environ, {"DISPATCH_ACCOUNT_URL": "http://synthetic.invalid"}),
                  contextlib.redirect_stdout(out)):
                code = D.main(args)
            return code, json.loads(out.getvalue())

        settle = ["reconcile-intent", "o/r", "5", str(fire["id"]), fire["run_id"], "INC-123", "--by", "operator"]
        code, result = invoke(settle)
        self.assertEqual((code, result["outcome"]), (1, "receipt_unverified"))
        self.assertIsNone(invoke(["intent-status", "o/r"])[1]["intents"][0]["run_id"])
        account.assert_not_called()
        self.d = self.new()
        self.d.lines["o/r"].store.db.execute("UPDATE fires SET coworker=? WHERE id=?", (fire["coworker"], fire["id"]))
        self.close()
        self.assertEqual(invoke(["intent-status", "o/r"])[1]["intents"][0]["run_id"], fire["run_id"])
        self.assertEqual(invoke(settle)[1]["outcome"], "settled")
        self.assertEqual((len(self.w.sends), self.w.cancels), (1, []))

    def test_old_intent_reports_blocked_and_never_acknowledges_zero(self):
        fid = self.block(linked=False)
        self.drain()
        self.mark_update()
        self.tick()
        self.assertEqual(self.w.reports[-1]["holds"][0]["kind"], "drain blocked: unresolved intent")
        report = self.w.reports[-1].get("intent_drain", {})
        self.assertEqual(report.get("state"), "blocked")
        self.assertEqual(report.get("reason"), "unresolved_intent")
        self.assertEqual(report.get("count"), 1)
        self.assertEqual(report.get("intents", [])[0]["fire_id"], fid)
        with open(os.path.join(self.dir.name, "drain-left")) as f:
            self.assertEqual(f.read().strip(), "1")
        self.assertEqual(self.d.control(), "DRAINING")
        self.assertEqual(self.w.sends, [])

    def check_replan_marker(self, repo):
        line = self.d.lines.get(repo) or self.d.open(repo)
        world = self.worlds[repo]
        world.issues.clear()
        at = D.iso(self.w.clock)
        fid = line.store.intent('5', '', 'replan', coworker='B1', at=at)
        run = world.account('send_message', {'agentId': 'b1', 'message': 'synthetic re-plan', 'waitSeconds': 0})['runId']
        line.store.fired(fid, run)
        line.store.put_job('5', 'returned', dict(issue=5, state='returned', reason='withdrawn', agent='b1',
                                                  replan_run=run, run=run, fire_id=fid, relabelled=True, commented=True))
        self.mark_update()
        self.tick()
        left = os.path.join(self.dir.name, 'drain-left')
        with open(left) as count:
            self.assertEqual(count.read().strip(), '1')
        self.tick(fresh=True)
        with open(left) as count:
            self.assertEqual(count.read().strip(), '1')
        world.finish('b1', 'done')
        self.tick(2)
        with open(left) as count:
            self.assertEqual(count.read().strip(), '0')
        self.assertEqual(world.rows('SELECT status FROM fires WHERE id=?', fid), [('done',)])

    def test_update_marker_counts_active_replan_until_terminal(self):
        self.check_replan_marker('o/r')

    def test_update_marker_counts_finishing_replan_until_terminal(self):
        self.check_replan_marker('p/q')

    def check_retaken_replan(self, switch_project):
        self.close()
        self.cfg['types'] = {
            'coder': {'coworkers': [{'id': 'b1', 'name': 'B1', 'runs': 1}]},
            'planner': {'coworkers': [{'id': 'p1', 'name': 'Boss', 'runs': 1}]},
        }
        with contextlib.closing(D.Dispatcher(self.cfg, self.w.account, self.w.gh, now=lambda: self.w.clock)) as line:
            line.once()
            self.w.finish('b1', 'BLOCKED: plan: a file outside its paths')
            line.once()
            original = line.store.get_job('5')
            assert original is not None
            run = original['replan_run']
            self.w.unlabelled.clear()
            line.once()
            retaken = line.store.get_job('5')
            assert retaken is not None
            self.assertEqual(retaken['state'], 'building')
            self.assertNotEqual(retaken['run'], run)
        self.d = self.new()
        self.w.finish('b1', 'BLOCKED: cannot write the file')
        self.mark_update()
        if switch_project:
            self.select('p/q')
        self.tick(2)
        self.assertEqual(self.d.active, 'p/q' if switch_project else 'o/r')
        left = os.path.join(self.dir.name, 'drain-left')
        with open(left) as count:
            self.assertEqual(count.read().strip(), '1')
        self.tick(fresh=True)
        if switch_project:
            self.assertIn('o/r', json.loads(self.d.kv.get_all('-')['finishing']))
        self.w.finish('p1', 'PLAN: done')
        self.w.runs[run].update(inputTokens=10, outputTokens=3)
        self.tick(fresh=True)
        self.assertEqual(self.w.rows('SELECT status,tokens_in,tokens_out FROM fires WHERE run_id=?', run), [('done', 10, 3)])
        with open(left) as count:
            self.assertEqual(count.read().strip(), '0')
        self.assertEqual(len(self.w.sends), 3)

    def test_retaken_issue_settles_the_original_replan(self):
        self.check_retaken_replan(False)

    def test_retaken_issue_settles_the_original_replan_on_a_finishing_project(self):
        self.check_retaken_replan(True)

    def test_detached_replan_requires_the_original_agent_and_an_exact_terminal_read(self):
        line = self.d.lines['o/r']
        old = D.iso(self.w.clock - D.STALE_RUN_S - 1)
        fid = line.store.intent('5', '', 'replan', coworker='Old name', at=old, agent_id='original-agent')
        line.store.fired(fid, 'original-run')
        reads = mock.Mock(side_effect=[D.Error('unavailable'), {'runId': 'other', 'status': 'done'},
                                       {'runId': 'original-run', 'status': 'running'}, {'runId': 'original-run', 'status': 'cancelled'}])
        with mock.patch.object(line, 'account', reads):
            for remaining in [1, 1, 1, 0]:
                line.close_stale()
                line.close_replans()
                self.assertEqual(line.drain_left(), remaining)
        self.assertEqual(reads.call_args_list, [mock.call('get_run', {'agentId': 'original-agent', 'runId': 'original-run'})] * 4)
        self.assertEqual(self.w.rows('SELECT status FROM fires WHERE id=?', fid), [('cancelled',)])

    def test_reconcile_refuses_a_replan_receipt_bound_to_another_agent(self):
        fid = self.block(stage='replan')
        store = self.d.lines['o/r'].store
        store.fired(fid, 'synthetic-run')
        store.db.execute('UPDATE fires SET agent_id=? WHERE id=?', ('original', fid))
        result, account = self.decide(fid, {'runId': 'synthetic-run', 'status': 'done'})
        self.assertEqual(result['outcome'], 'receipt_unverified')
        account.assert_not_called()
        self.assertEqual([fire['id'] for fire in store.running()], [fid])

    def test_station_stop_requires_its_own_fire_and_cancel_receipt(self):
        line = self.d.lines['o/r']
        store = line.store
        mine = store.intent('accept:5', '', 'accept', coworker='B1', agent_id='b1')
        sibling = store.intent('accept:6', '', 'accept', coworker='B2', agent_id='b2')
        for fid in (mine, sibling):
            store.fired(fid, 'shared')
        store.set_many('accept:5', [('state', 'running'), ('run', 'shared'), ('agent', 'b1'), ('fire', sibling)])
        account = mock.Mock(return_value={'runId': 'other', 'status': 'cancelled'})
        with mock.patch.object(line.acceptance, 'account', account):
            line.acceptance.owner_stop(D.log)
            account.assert_not_called()
            store.set('accept:5', 'fire', mine)
            line.acceptance.owner_stop(D.log)
            self.assertEqual(store.get_all('accept:5')['state'], 'running')
            self.assertEqual([row['id'] for row in store.running()], [mine, sibling])
            account.return_value = {'runId': 'shared', 'status': 'cancelled'}
            line.acceptance.owner_stop(D.log)
        self.assertEqual([row['id'] for row in store.running()], [sibling])
        self.assertEqual(self.w.rows('SELECT status FROM fires WHERE id=?', mine), [('cancelled',)])
        self.assertEqual(account.call_args_list, [mock.call('cancel_run', {'agentId': 'b1', 'runId': 'shared'})] * 2)

    def test_accepted_build_accounts_only_for_its_own_fire(self):
        self.tick()
        line = self.d.lines['o/r']
        job = line.store.get_job('5')
        fid = line.store.intent('5', '', 'replan', coworker='Original', agent_id='planner')
        line.store.fired(fid, job['run'])
        self.w.finish(job['agent'], 'BLOCKED: cannot write the file')
        self.w.runs[job['run']].update(inputTokens=16, outputTokens=2)
        self.tick(fresh=True)
        sql = 'SELECT status, tokens_in, tokens_out FROM fires WHERE id=?'
        self.assertEqual(self.w.rows(sql, job['fire_id']), [('done', 16, 2)])
        self.assertEqual(self.w.rows(sql, fid), [('running', 0, 0)])
        self.assertEqual(self.d.lines['o/r'].drain_left(), 1)
        self.assertEqual(len(self.w.sends), 1)

    def stale_sibling(self, coworker, reply_run, expected, *, migrate=False, switch=False):
        self.w.issues.clear()
        self.p.issues.clear()
        self.mark_update()
        line = self.d.lines['o/r']
        at = D.iso(self.w.clock - D.STALE_RUN_S - 1)
        planner = line.store.intent('5', '', 'replan', coworker='Original', agent_id='planner', at=at)
        sibling = line.store.intent('6', '', 'build', coworker=coworker, agent_id='b1' if coworker == 'B1' else None, at=at)
        for fid in (planner, sibling):
            line.store.fired(fid, 'shared')
        if migrate:
            line.store.db.execute('ALTER TABLE fires DROP COLUMN agent_id')
        if switch:
            self.select('p/q')
        self.close()
        transport = self.w.account
        reads = []

        def account(tool, args, **kw):
            if tool != 'get_run':
                return transport(tool, args, **kw)
            reads.append((args['agentId'], args['runId']))
            return {'runId': reply_run, 'status': 'done', 'inputTokens': 12, 'outputTokens': 3}

        self.w.account = account
        self.tick(2, fresh=True)
        self.assertEqual(self.w.rows('SELECT status, ended_at, tokens_in FROM fires WHERE id=?', planner), [('running', None, 0)])
        self.assertEqual(self.w.rows('SELECT status FROM fires WHERE id=?', sibling), [(expected,)])
        self.assertEqual(set(reads), {('b1', 'shared')} if coworker == 'B1' else set())
        self.assertEqual(self.d.lines['o/r'].drain_left(), 1)
        with open(os.path.join(self.dir.name, 'drain-left')) as marker:
            self.assertEqual(marker.read().strip(), '1')
        if switch:
            self.assertEqual(self.d.active, 'p/q')
            self.assertIn('o/r', json.loads(self.d.kv.get_all('-')['finishing']))
        self.assertEqual((self.w.sends, self.p.sends, self.w.cancels), ([], [], []))

        store = self.d.lines['o/r'].store
        store.db.execute("UPDATE fires SET run_id='independent' WHERE id=?", (sibling,))
        self.tick(fresh=True)
        if migrate:
            self.assertEqual(self.d.lines['o/r'].drain_left(), 1)
            self.assertNotIn(('planner', 'shared'), reads)
        else:
            self.assertIn(('planner', 'shared'), reads)
            self.assertEqual(self.w.rows('SELECT status FROM fires WHERE id=?', planner),
                             [('done' if reply_run == 'shared' else 'running',)])
            with open(os.path.join(self.dir.name, 'drain-left')) as marker:
                self.assertEqual(marker.read().strip(), '0' if reply_run == 'shared' else '1')

    def test_missing_stale_coworker_cannot_release_replan_after_reopen(self):
        self.stale_sibling('retired', 'shared', 'running')

    def test_terminal_stale_sibling_cannot_release_finishing_replan(self):
        self.stale_sibling('B1', 'shared', 'done', switch=True)

    def test_wrong_run_from_stale_sibling_cannot_settle_either_fire(self):
        self.stale_sibling('B1', 'different', 'running', switch=True)

    def test_missing_stale_coworker_cannot_release_migrated_unproven_replan(self):
        self.stale_sibling('retired', 'shared', 'running', migrate=True)

    def test_historical_unidentified_competitor_prevents_lookup_of_known_owner(self):
        self.w.issues.clear()
        line = self.d.lines['o/r']
        at = D.iso(self.w.clock - D.STALE_RUN_S - 1)
        a = line.store.intent('5', '', 'build', coworker='B1', agent_id='b1', at=at)
        b = line.store.intent('6', '', 'replan', coworker='retired', at=at)
        for fid in (a, b):
            line.store.fired(fid, 'shared')
        line.store.db.execute("UPDATE fires SET status='done',tokens_in=9 WHERE id=?", (b,))
        with mock.patch.object(line, 'account') as rpc:
            line.close_stale()
            rpc.assert_not_called()
        self.assertEqual(self.w.rows('SELECT status,tokens_in FROM fires WHERE id IN (?,?) ORDER BY id', a, b), [('running',0),('done',9)])

    def test_a_legacy_replan_without_ownership_proof_stays_counted(self):
        line = self.d.lines['o/r']
        old = D.iso(self.w.clock - D.STALE_RUN_S - 1)
        fid = line.store.intent('5', '', 'replan', coworker='B1', at=old)
        line.store.fired(fid, 'original-run')
        with mock.patch.object(line, 'account') as account:
            line.close_replans()
            line.close_stale()
            account.assert_not_called()
        self.assertEqual(line.drain_left(), 1)

    def test_terminal_reservation_on_an_inactive_line_survives_restart(self):
        self.d.open("p/q")
        fid = self.block("p/q")
        self.drain()
        self.mark_update()
        self.tick()
        with open(os.path.join(self.dir.name, "drain-left")) as f:
            self.assertEqual(f.read().strip(), "1")
        self.assertIn("p/q", self.d.lines)
        self.assertIn("p/q", json.loads(self.d.kv.get_all("-")["finishing"]))
        self.tick(fresh=True)
        self.assertEqual(self.d.control(), "DRAINING")
        self.assertEqual(self.w.reports[-1]["intent_drain"]["intents"][0]["fire_id"], fid)
        self.assertEqual(self.d.lines["p/q"].unresolved(), {"b1"})
        self.assertEqual(self.p.sends, [])

    def decision(self, fid, run="synthetic-run"):
        return {"repo": "o/r", "issue": 5, "fire_id": fid, "run_id": run, "by": "operator", "reference": "INC-123"}

    def decide(self, fid, response, side_effect=None):
        store = self.d.lines["o/r"].store
        account = mock.Mock(return_value=response, side_effect=side_effect)
        result = intent_drain.reconcile(store, account, self.decision(fid), self.cfg)
        return result, account

    def test_verified_operator_settlement_is_atomic_and_preserves_other_intents(self):
        fid, other = self.block(), self.block(issue=6, agent="b2")
        self.drain()
        store = self.d.lines["o/r"].store
        store.fired(fid, "synthetic-run")
        response = {"runId": "synthetic-run", "status": "done"}
        store.db.execute("CREATE TRIGGER refuse_operator_audit BEFORE INSERT ON events WHEN NEW.key='intent_reconciliation' "
                         "BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "synthetic audit failure"):
            self.decide(fid, response)
        self.assertEqual(store.get_job("5")["sending"], "build")
        self.assertEqual([r["id"] for r in store.running()], [fid])
        store.db.execute("DROP TRIGGER refuse_operator_audit")
        result, account = self.decide(fid, response)
        self.assertEqual(result["outcome"], "settled")
        account.assert_called_once_with("get_run", {"agentId": "b1", "runId": "synthetic-run"})
        self.assertEqual(store.get_job("5")["state"], "cancelled")
        self.assertIsNone(store.get_job("5")["sending"])
        self.assertEqual([r["id"] for r in store.pending()], [other])
        self.assertEqual(store.events()[-1]["to"], result)
        self.assertEqual(self.decide(fid, response)[0]["outcome"], "target_mismatch")
        self.tick(fresh=True)
        self.assertEqual(self.d.control(), "DRAINING")
        self.assertEqual(self.d.lines["o/r"].unresolved(), {"b2"})

    def test_reconcile_refuses_redirect_then_settles_only_the_direct_response(self):
        from email.message import Message
        from urllib.request import HTTPSHandler
        from test_account_transport import Response

        fid = self.block()
        self.drain()
        store = self.d.lines['o/r'].store
        store.fired(fid, 'synthetic-run')
        url = 'https://account.invalid/mcp'
        rpc = D.make_account(url, 'fixture-only')
        calls = []
        def transport(handler, req):
            calls.append(req.full_url)
            headers = Message()
            if len(calls) == 1:
                headers['Location'] = 'https://other.invalid/mcp'
                return Response(io.BytesIO(b''), headers, req.full_url, 302)
            body = {'jsonrpc': '2.0', 'id': json.loads(req.data)['id'], 'result': {'content': [{'type': 'text', 'text': json.dumps({'runId': 'synthetic-run', 'status': 'done'})}]}}
            return Response(io.BytesIO(json.dumps(body).encode()), headers, req.full_url, 200)

        with mock.patch.object(HTTPSHandler, 'https_open', transport):
            result = intent_drain.reconcile(store, rpc, self.decision(fid), self.cfg)
            self.assertEqual((calls, result['outcome']), ([url], 'read_unavailable'))
            self.assertEqual((store.get_job('5')['sending'], store.running()[0]['id']), ('build', fid))
            result = intent_drain.reconcile(store, rpc, self.decision(fid), self.cfg)
            self.assertEqual((calls, result['outcome']), ([url, url], 'settled'))
            self.assertIsNone(store.get_job('5')['sending'])

    def test_operator_refuses_unbound_wrong_running_empty_and_unavailable_reads(self):
        fid = self.block()
        self.drain()
        store = self.d.lines["o/r"].store
        result, account = self.decide(fid, {"runId": "synthetic-run", "status": "done"})
        self.assertEqual(result["outcome"], "receipt_unverified")
        account.assert_not_called()
        store.fired(fid, "synthetic-run")
        for response, fault in (({}, None), ({"runId": "wrong", "status": "done"}, None),
                                ({"runId": "synthetic-run", "status": "running"}, None), (None, D.Error("unavailable"))):
            with self.subTest(response=response, fault=fault):
                result, _ = self.decide(fid, response, fault)
                self.assertNotEqual(result["outcome"], "settled")
                self.assertEqual(store.get_job("5")["sending"], "build")
                self.assertEqual(store.events()[-1]["to"], result)

    def test_legacy_display_receipt_requires_a_unique_resolved_agent(self):
        fid = self.block()
        store = self.d.lines["o/r"].store
        store.fired(fid, "synthetic-run")
        store.db.execute("UPDATE fires SET coworker='Code' WHERE id=?", (fid,))
        cfg = {"types": {"coder": {"coworkers": [{"name": "Code"}]}}}
        agents = [{"id": "b1", "handle": "code"}, {"id": "b2", "handle": "code"}]

        def account(tool, args):
            if tool == "list_agents":
                return {"agents": agents}
            self.assertEqual((tool, args), ("get_run", {"agentId": "b1", "runId": "synthetic-run"}))
            return {"status": "done", "runId": "synthetic-run"}

        def outcome():
            return intent_drain.reconcile(store, account, self.decision(fid), cfg)["outcome"]

        self.assertEqual(outcome(), "receipt_unverified")
        self.assertEqual(store.get_job("5")["sending"], "build")
        agents.pop()
        self.assertEqual(outcome(), "settled")

    def test_operator_requires_the_requested_ledger_job_to_own_the_fire(self):
        fid = self.block(issue=6)
        store = self.d.lines["o/r"].store
        store.fired(fid, "synthetic-run")
        store.put_job("5", "blocked", store.get_job("6"))
        result, account = self.decide(fid, {"runId": "synthetic-run", "status": "done"})
        self.assertEqual(result["outcome"], "target_mismatch")
        account.assert_not_called()
        self.assertEqual([r["id"] for r in store.running()], [fid])

    def test_drain_does_not_adopt_an_unrelated_discovered_run(self):
        fid = self.block()
        line = self.d.lines["o/r"]
        store = line.store
        j = store.get_job("5")
        store.put_job("5", "building", j)
        self.drain()
        inner = line.account
        calls = []

        def account(tool, args, **kw):
            if tool == "list_runs":
                calls.append(args)
                return {"runs": [{"runId": "unrelated", "startedAt": D.iso(self.w.clock)}]}
            return inner(tool, args, **kw)

        line.account = account
        self.tick()
        self.assertEqual(calls, [])
        self.assertEqual(store.get_job("5")["sending"], "build")
        self.assertEqual([r["id"] for r in store.pending()], [fid])

    def test_cli_refuses_live_writer_then_reconciles_under_persisted_stop(self):
        fid = self.block()
        self.d.learn_control({"state": "STOPPED", "by": "operator", "at": D.iso(self.w.clock)})
        self.d.lines["o/r"].store.fired(fid, "synthetic-run")
        self.cfg["proof"] = True
        argv = ["reconcile-intent", "o/r", "5", str(fid), "synthetic-run", "INC-123", "--by", "operator"]
        account = mock.Mock(return_value={"runId": "synthetic-run", "status": "cancelled"})
        out = io.StringIO()
        with (mock.patch.object(D, "settings", return_value=self.cfg),
              mock.patch.object(D, "read_secret", return_value="fixture-only"),
              mock.patch.object(D, "make_account", return_value=account),
              mock.patch.dict(os.environ, {"DISPATCH_ACCOUNT_URL": "http://synthetic.invalid"}),
              contextlib.redirect_stdout(out), contextlib.redirect_stderr(out)):
            self.assertEqual(D.main(argv), 1)
            self.assertIn("locked", out.getvalue())
            account.assert_not_called()
            self.close()
            out.seek(0)
            out.truncate()
            self.assertEqual(D.main(["intent-status", "o/r"]), 0)
            self.assertEqual(json.loads(out.getvalue())["state"], "blocked")
            out.seek(0)
            out.truncate()
            self.assertEqual(D.main(argv), 0)
            self.assertEqual(json.loads(out.getvalue())["outcome"], "settled")
        self.d = self.new()
        self.assertEqual(self.d.control(), "STOPPED")
        self.assertEqual(self.d.lines["o/r"].store.get_job("5")["state"], "cancelled")
        self.assertEqual(self.d.lines["o/r"].unresolved(), set())

    def test_missing_finishing_ledger_cannot_be_replaced_by_an_empty_ledger(self):
        self.d.kv.set("-", "finishing", json.dumps(["p/q"]))
        self.drain()
        self.mark_update()
        left = os.path.join(self.dir.name, "drain-left")
        with open(left, "w") as f:
            f.write("0")
        self.tick(fresh=True)
        self.assertEqual(self.w.reports[-1].get("intent_drain", {}).get("reason"), "ledger_unavailable")
        self.assertEqual(self.d.control(), "DRAINING")
        self.assertFalse(os.path.exists(self.p.ledger))
        self.assertEqual(json.loads(self.d.kv.get_all("-")["finishing"]), ["p/q"])
        with open(left) as f:
            self.assertEqual(f.read().strip(), "?")

    def test_drain_reuses_exact_receipt_only_after_terminal_read(self):
        fid = self.block()
        line = self.d.lines["o/r"]
        store = line.store
        j = store.get_job("5")
        store.put_job("5", "building", j)
        store.fired(fid, "synthetic-run")
        self.drain()
        response = {"runId": "other-run", "status": "done"}
        inner = line.account

        def account(tool, args, **kw):
            if tool == "get_run" and args == {"agentId": "b1", "runId": "synthetic-run"}:
                return dict(response)
            return inner(tool, args, **kw)

        line.account = account
        self.tick()
        self.assertEqual(store.get_job("5")["sending"], "build")
        self.assertEqual(self.d.control(), "DRAINING")
        response.update(runId="synthetic-run", output="PR: https://github.com/o/r/pull/9")
        self.tick()
        self.assertIsNone(store.get_job("5")["sending"])
        self.assertEqual(self.d.control(), "DRAINING")
        self.tick()
        self.assertEqual(self.d.control(), "STOPPED")
        self.assertEqual(self.w.sends, [])
