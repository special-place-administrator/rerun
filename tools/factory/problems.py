import re

import cutshape
import states

DEPENDENCY = re.compile(r"^dependency #(\d+) ended ")
ENDED = ("blocked", "failed", "rejected")
IDLE_BEATS = 10
REPEATS = 5
WINDOW_S = 3600


def ended(j, since):
    return j["state"] in ENDED and str(j.get("ended_at") or "") >= since


def ended_line(j):
    return "job #%d ended %s: %s; pull request %s" % (
        j["issue"], j["state"], j.get("reason") or "-", "#%s" % j["pr"] if j.get("pr") else "none")


def chains(jobs, open_issues, since):
    by = {j["issue"]: j for j in jobs}
    roots = {}
    for j in jobs:
        if j["state"] == "waiting":
            for r, st in j.get("dead") or []:
                if st in states.PROBLEM:
                    roots.setdefault(r, (st, set()))[1].add(j["issue"])
        m = DEPENDENCY.match(j.get("reason") or "") if j["state"] == "blocked" else None
        if m and ended(j, since) and open_issues is not None and j["issue"] in open_issues:
            roots.setdefault(int(m.group(1)), (j["reason"][m.end():], set()))[1].add(j["issue"])
    out = {}
    for r, (st, members) in roots.items():
        while more := {j["issue"] for j in jobs if j["state"] == "waiting" and members.intersection(j.get("waiting") or ())} - members - {r}:
            members |= more
        out[r] = (ended_line(by[r]) if r in by else "job #%d ended %s" % (r, st), sorted(members))
    return out


class Watch:
    def __init__(self):
        self.heard, self.idle, self.idle_line, self.repeats, self.repeat_line = [], 0, None, None, None

    def find(self, jobs, refused, open_issues, line, now, texts, since="", held=False, room=None, parked=()):
        out = {"unreadable #%d" % n: "\n".join(e) for n, e in refused.items()}
        if room:
            out["no room"] = room
        work, busy = False, False
        dev = [j for j in jobs if j.get("dev_result") in ("green", "red") and j.get("dev_since") is not None]
        latest = max(dev, key=lambda j: j["dev_since"], default=None)
        if latest and latest["dev_result"] == "red":
            out["dev red"] = (
                "dev is red at %s after the merge of pull request #%s (job #%d): %s\n"
                "The resolver re-runs the failed run (`gh run rerun <id> --failed`) when the failure is not from this change, "
                "or files the fix as a factory issue and ends with FILED: #<n>. Only that issue is merged while dev is red."
            ) % ((latest.get("merge_sha") or "-")[:7], latest.get("pr") or "-", latest["issue"], latest.get("dev_why") or "-")
        parents = {cutshape.parse({"number": j["issue"], "body": j.get("body") or ""})["parent"] for j in jobs}
        dead = chains(jobs, open_issues, since)
        for r, (text, members) in dead.items():
            out["dead chain #%d" % r] = text + "\nwaits on it: " + ", ".join("#%d" % m for m in members)
        quiet = set(dead).union(*(members for _, members in dead.values()))
        for j in jobs:
            n, st = j["issue"], j["state"]
            if j.get("checkout_failed") and (st not in states.END or (
                    str(j.get("ended_at") or "") >= since and open_issues is not None and n in open_issues)):
                out["checkout failed #%d" % n] = j["checkout_failed"]
            if st == "waiting" and any(d[1] not in states.PROBLEM for d in j.get("dead") or []):
                out["dead #%d" % n] = j.get("wait_line") or "waits on dead dependencies"
            elif ended(j, since) and open_issues is not None and n in open_issues and n not in parents and n not in quiet:
                out["ended #%d" % n] = ended_line(j)
            work = work or (st in states.QUEUE and n not in parked)
            busy = busy or (st in states.RUNNING and bool(j.get("agent")))
        self.idle = self.idle + 1 if work and not busy and not held else 0
        if self.idle < IDLE_BEATS:
            self.idle_line = None
        elif self.idle_line is None:
            self.idle_line = "no run in flight for %d beats while work waits; beat line: %s" % (IDLE_BEATS, line)
        if self.idle_line:
            out["idle line"] = self.idle_line
        self.heard = [(t, x) for t, x in self.heard if now - t < WINDOW_S] + [(now, x) for x in texts]
        count = {}
        for _, x in self.heard:
            count[x] = count.get(x, 0) + 1
        repeats = sorted(x for x, c in count.items() if c >= REPEATS)
        if repeats != self.repeats:
            self.repeats = repeats
            self.repeat_line = "\n".join("%s (%d times in the last hour)" % (x, count[x]) for x in repeats)
        if repeats:
            out["repeating error"] = self.repeat_line
        return out
