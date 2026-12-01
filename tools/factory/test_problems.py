import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import problems
from test_dispatch import Base, ready, D


def job(n, state, **kw):
    return dict({"issue": n, "state": state}, **kw)


class Find(unittest.TestCase):
    def find(self, w, jobs=(), refused=None, open_issues=None, line="L", now=0.0, texts=(), since="", held=False, **kw):
        return w.find(list(jobs), refused or {}, open_issues, line, now, list(texts), since, held, **kw)

    def test_only_a_job_that_ended_since_the_watch_began_is_a_problem(self):
        jobs = [job(1, "blocked", reason="old", ended_at="2026-11-15T10:00:00Z"),
                job(2, "failed", reason="new", ended_at="2026-11-15T12:00:00Z")]
        got = self.find(problems.Watch(), jobs, open_issues={1, 2}, since="2026-11-15T11:00:00Z")
        self.assertEqual(sorted(got), ["ended #2"])

    def test_no_idle_line_while_a_hold_stops_all_sending(self):
        w = problems.Watch()
        for _ in range(12):
            got = self.find(w, [job(5, "queued")], held=True)
        self.assertEqual(got, {})

    def test_no_idle_line_when_every_waiting_job_is_parked_by_the_work_order(self):
        w = problems.Watch()
        for _ in range(12):
            got = self.find(w, [job(5, "queued")], parked={5})
        self.assertEqual(got, {})

    def test_a_refused_issue_is_a_problem_with_its_cutshape_errors(self):
        got = self.find(problems.Watch(), refused={5: ["plan line: bad", "files: no **Files** heading"]})
        self.assertEqual(got, {"unreadable #5": "plan line: bad\nfiles: no **Files** heading"})

    def test_a_waiting_job_with_dead_dependencies_is_a_problem_with_its_wait_line(self):
        jobs = [job(6, "waiting", dead=[[532, "closed as not planned"]], wait_line="waits on dead #532 (closed as not planned)"), job(7, "waiting")]
        self.assertEqual(self.find(problems.Watch(), jobs), {"dead #6": "waits on dead #532 (closed as not planned)"})

    def test_a_job_that_waits_on_a_job_the_factory_ended_is_no_problem_of_its_own(self):
        for state in ("rejected", "blocked", "returned", "failed", "unsolvable"):
            jobs = [job(6, "waiting", dead=[[532, state]], wait_line="waits on dead #532 (%s)" % state)]
            self.assertEqual(self.find(problems.Watch(), jobs), {"dead chain #532": "job #532 ended %s\nwaits on it: #6" % state}, state)
        mixed = [job(6, "waiting", dead=[[532, "blocked"], [533, "not found"]], wait_line="waits on two")]
        self.assertEqual(self.find(problems.Watch(), mixed),
                         {"dead chain #532": "job #532 ended blocked\nwaits on it: #6", "dead #6": "waits on two"})

    def test_a_job_that_ended_blocked_failed_or_rejected_on_an_open_issue_is_a_problem(self):
        jobs = [job(1, "blocked", reason="BLOCKED: plan: x", pr=40), job(2, "failed", reason="merge refused"),
                job(3, "rejected", reason="VERDICT: REJECT @abc: y", pr=41), job(4, "returned", reason="r"),
                job(8, "merged"), job(9, "blocked", reason="closed one")]
        got = self.find(problems.Watch(), jobs, open_issues={1, 2, 3, 4, 8})
        self.assertEqual(got, {"ended #1": "job #1 ended blocked: BLOCKED: plan: x; pull request #40",
                               "ended #2": "job #2 ended failed: merge refused; pull request none",
                               "ended #3": "job #3 ended rejected: VERDICT: REJECT @abc: y; pull request #41"})
        self.assertEqual(self.find(problems.Watch(), jobs, open_issues=None), {})

    def test_a_dead_chain_is_one_problem_that_names_the_waiters(self):
        jobs = [job(7, "failed", reason="20 passes in a row failed in state building", ended_at="2026-11-15T12:00:00Z"),
                job(5, "waiting", dead=[[7, "failed"]], waiting=[7], wait_line="waits on dead #7 (failed)"),
                job(6, "waiting", waiting=[5]),
                job(8, "returned", reason="r"),
                job(10, "blocked", reason="dependency #8 ended returned", dead=[[8, "returned"]], ended_at="2026-11-15T12:00:00Z")]
        got = self.find(problems.Watch(), jobs, open_issues={5, 6, 7, 8, 10}, since="2026-11-15T11:00:00Z")
        self.assertEqual(got, {
            "dead chain #7": "job #7 ended failed: 20 passes in a row failed in state building; pull request none\nwaits on it: #5, #6",
            "dead chain #8": "job #8 ended returned: r; pull request none\nwaits on it: #10"})

    def test_a_job_that_ended_and_was_cut_into_children_is_no_problem(self):
        ended = job(1, "failed", reason="20 passes in a row failed in state building")
        self.assertEqual(self.find(problems.Watch(), [ended, job(2, "merged", body="**Part of**: #1")], open_issues={1}), {})
        self.assertEqual(self.find(problems.Watch(), [ended], open_issues={1}),
                         {"ended #1": "job #1 ended failed: 20 passes in a row failed in state building; pull request none"})

    def test_the_line_is_idle_after_ten_beats_with_work_and_no_run_and_keeps_the_first_line(self):
        w = problems.Watch()
        queued = [job(5, "queued")]
        for n in range(1, 10):
            self.assertEqual(self.find(w, queued, line="beat %d" % n), {})
        self.assertEqual(self.find(w, queued, line="beat 10"), {"idle line": "no run in flight for 10 beats while work waits; beat line: beat 10"})
        self.assertEqual(self.find(w, queued, line="beat 11"), {"idle line": "no run in flight for 10 beats while work waits; beat line: beat 10"})
        self.assertEqual(self.find(w, queued + [job(6, "building", agent="b1")], line="beat 12"), {})
        for n in range(9):
            self.assertNotIn("idle line", self.find(w, queued, line="x"))

    def test_only_queued_work_counts_for_the_idle_line_not_unreadable_or_dead_ones(self):
        w, queued = problems.Watch(), problems.Watch()
        dead = job(6, "waiting", dead=[[532, "rejected"]], wait_line="waits on dead #532 (rejected)")
        for _ in range(12):
            got = self.find(w, [dead], refused={5: ["e"]})
            idle = self.find(queued, [job(7, "queued")])
        self.assertNotIn("idle line", got)
        self.assertIn("idle line", idle)

    def test_the_same_pass_error_five_times_within_an_hour_is_a_problem_and_it_ages_out(self):
        w = problems.Watch()
        for t in range(4):
            self.assertEqual(self.find(w, now=t * 600.0, texts=["reconcile: gh issue view failed", "other"][:1 + (t == 0)]), {})
        got = self.find(w, now=2400.0, texts=["reconcile: gh issue view failed"])
        self.assertEqual(got, {"repeating error": "reconcile: gh issue view failed (5 times in the last hour)"})
        self.assertEqual(self.find(w, now=3000.0), got)
        self.assertEqual(self.find(w, now=3700.0), {})


class Heard(Base):
    def test_pass_level_log_lines_are_collected_and_a_new_dispatcher_starts_empty(self):
        D.log("-", "left over")
        self.tick()
        D.log("-", "intake: boom")
        D.log(5, "per item")
        self.assertEqual(D.HEARD, ["intake: boom"])
        self.close()
        self.new().close()
        self.assertEqual(D.HEARD, [])

    def test_intake_keeps_the_cutshape_errors_of_each_refused_issue(self):
        self.w.issues.append({"number": 6, "title": "bad", "body": ready().replace("**Files**", "Files"), "comments": []})
        self.tick()
        self.assertEqual(sorted(self.d.refused), [6])
        self.assertIn("files: no **Files** heading", self.d.refused[6])
        self.assertEqual(self.d.unreadable, 1)


if __name__ == "__main__":
    unittest.main()
