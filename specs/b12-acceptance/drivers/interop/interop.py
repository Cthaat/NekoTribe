"""Imported/invoked only by the frozen batch for interop.five-targets."""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
CASES = {"partial-commit", "snapshot-consistency", "moderator-revoked", "delivery-isolation",
         "cache-unavailable", "reconnect", "late-backend-response", "revoked-retry"}
CONTRACT = "7a5669a1151c479eb78070fc9579555ee5ca98bb"


class Missing(Exception):
    pass


class Mismatch(Exception):
    pass


def require(value, label):
    if not value:
        raise Missing(label)


def equal(value, expected, label):
    if type(value) is not type(expected) or value != expected:
        raise Mismatch(label)


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


class Trial:
    def __init__(self, req, log, stack, root):
        self.req, self.case, self.log = req, req["case"], log
        self.cid = self.case["id"]
        require(req["group"] == "interop" and req["target"] == "five-targets" and self.cid in CASES,
                "wrong batch route")
        tree = Path(req["checkouts"]) / "contract"
        require(req["heads"]["contract"] == CONTRACT, "unknown contract")
        frozen = read(tree / "specifications/scenarios/unread-summary.json")["cases"]
        require(self.case == next(row for row in frozen if row["id"] == self.cid), "case differs from contract")
        cfg = read(os.environ["B12_INTEROP_CONFIG"])
        require(cfg["isolated"] is True and cfg["run"] == req["run"], "private isolated lease required")
        item = cfg["cases"][self.cid]
        self.trial = str(uuid.UUID(item["trial"]))
        self.control = Path(item["controlDir"])
        require(self.control.is_absolute() and self.control.is_dir(), "local fixture rendezvous unavailable")
        require(all(req["heads"].get(k) and req["trees"].get(k)
                    for k in ("nuxt", "go", "rust", "web", "flutter")), "candidate pins incomplete")
        require(not (root / (self.cid + ".claimed")).exists(), "case already claimed; inspect prior evidence")
        # Create before any device action. A crashed/uncertain write is never retried.
        with (root / (self.cid + ".claimed")).open("x") as f:
            f.write(self.trial)
        self.seq = 0
        self.refs = []
        self.devices = {}
        self.marks = {}
        self.stack = stack
        self.req = {**req, "trial": self.trial}

    def phase(self, name, expected=None):
        # An independently provisioned fixture agent consumes a nonce exactly once.
        # It returns collected measurements only after the named barrier is reached.
        self.seq += 1
        nonce = uuid.uuid4().hex
        keys = dict(run=self.req["run"], case=self.cid, trial=self.trial, seq=self.seq,
                    phase=name, nonce=nonce, heads=self.req["heads"], trees=self.req["trees"])
        msg = dict(**keys, refs=list(self.refs))
        dest = self.control / (nonce + ".request.json")
        tmp = dest.with_suffix(".tmp")
        with tmp.open("x") as f:
            json.dump(msg, f)
        tmp.replace(dest)
        end = time.monotonic() + 14
        answer = self.control / (nonce + ".observed.json")
        while not answer.exists() and time.monotonic() < end:
            time.sleep(.04)
        require(answer.exists(), "missing fixture barrier: " + name)
        row = read(answer)
        require(all(row.get(k) == v for k, v in keys.items()) and row.get("refs") == msg["refs"],
                "foreign barrier evidence: " + name)
        self.log.append({"phase":name, "nonce":nonce, "sha256":hashlib.sha256(answer.read_bytes()).hexdigest()})
        require(row.get("available") is True, "unavailable fixture barrier: " + name)
        # Independently written observation, keyed by the same rendezvous and
        # refs. Control acknowledgements alone never establish a result.
        proof = self.control / "witness" / (nonce + ".json")
        require(proof.is_file(), "independent observation missing: " + name)
        payload = proof.read_bytes()
        digest = hashlib.sha256(payload).hexdigest()
        require(row.get("witnessSHA256") == digest, "witness digest differs: " + name)
        record = json.loads(payload)
        require(all(record.get(k) == v for k,v in keys.items()) and record.get("refs") == msg["refs"],
                "independent observation belongs to another action")
        self.log[-1]["witnessSHA256"] = digest
        facts = record["facts"]
        if name in {"commit-while-offline", "commit-revocation"}:
            origin = str(uuid.UUID(record["businessRequest"]))
            require(not any(x.get("businessRequest") == origin for x in self.refs),
                    "duplicate producer request")
            self.refs.append(dict(phase=name,businessRequest=origin))
        self.log[-1]["measurements"] = {}
        for key, want in (expected or {}).items():
            require(key in facts, "missing observed field: " + key)
            value = facts[key]
            safe_value = value if type(value) in (bool,int) or value == want else "[unexpected]"
            self.log[-1]["measurements"][key] = {"actual":safe_value, "expected":want}
            equal(value, want, name + "/" + key)
        return facts

    def backend(self, role, step):
        p = subprocess.run(["node", str(HERE / "backend-step.mjs")],
                           input=json.dumps(dict(req=self.req, role=role, step=step)), text=True,
                           capture_output=True, timeout=100)
        r = json.loads(p.stdout)
        require(p.returncode == {"PASS":0,"FAIL":1,"BLOCKED":2}.get(r.get("status")), "backend receipt invalid")
        self.log.append({"backend":role,"step":step,"events":r["log"],"status":r["status"]})
        self.refs.extend({"role":role,"request":x["request"]} for x in r["log"] if "request" in x)
        if p.returncode == 1:
            raise Mismatch(r["reason"])
        require(p.returncode == 0, r.get("reason") or "backend step unavailable")
        return r.get("result")

    def attach(self):
        from client_ui import Observation
        flutter_host = "go" if self.cid in {"moderator-revoked","revoked-retry","late-backend-response"} else "rust"
        roles = [("web","go","A"), ("flutter",flutter_host,"A")]
        if self.cid == "delivery-isolation":
            roles.append(("web","nuxt","B"))
        leases = set()
        for kind, backend, account in roles:
            device = Observation({**self.req,"group":"client","target":kind+"-"+backend}, self.log)
            require(device.root.resolve() not in leases, "devices share a capture lease")
            leases.add(device.root.resolve())
            lock = self.stack.enter_context((device.root / "device.lock").open("a"))
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require(not any((device.root / flag).exists() for flag in ("hold","disconnect")), "occupied device barrier")
            role = kind + "-" + backend
            self.devices[role] = device
            device.ui.action("identity" + account)
            device.ui.action("ensurePanel")
            device.ui.action("panelReady")
            # Active authenticated device flow belongs to this isolated lease.
            events = device.events(0, backend=backend)
            closed = {e["flow"] for e in events if e["kind"] == "close"}
            live = [e for e in events if e["kind"] == "connected" and e["flow"] not in closed]
            require(len({e["flow"] for e in live}) == 1, "one live owner WS needed: " + role)
            self.refs.append(dict(role=role, account=account, ws=live[-1]["flow"]))
            self.marks[role] = device.mark()
        self.phase("bind-devices", {"dedicatedSessions":True,"sameOwnerAcrossA":True,
                                    "noOtherWriters":True,"serverMappedEveryFlow":True})

    def mark(self):
        return {k:d.mark() for k,d in self.devices.items()}

    def badges(self, role, counts, step):
        shown = self.devices[role].ui.sample()
        self.log.append(dict(role=role, step=step, displayed=shown, expected=counts))
        equal(shown,counts,step)

    def views(self):
        return {k:d.ui.sample() for k,d in self.devices.items() if k != "web-nuxt"}

    def converged(self, marks, check_counts=None):
        # Match an actual GET/response pair on this device to its rendered six rows.
        # Ignore unrelated/in-flight GETs from before the intervention.
        from ui_surface import wait
        for role, d in self.devices.items():
            if role == "web-nuxt":
                continue
            def match():
                rows = d.events(marks[role], backend=d.backend)
                gets = {e["flow"] for e in rows if e["kind"] == "get"}
                for row in reversed(rows):
                    if (row["kind"] == "response" and row["status"] == 200 and row["flow"] in gets
                        and isinstance(row["counts"], list) and len(row["counts"]) == 6
                        and (not check_counts or check_counts(row["counts"])) and d.ui.sample() == row["counts"]):
                        return row
                return None
            row = wait(match, "current HTTP six and device display differ: " + role, 12)
            self.log.append(dict(role=role, flow=row["flow"], counts=row["counts"], stamp=row["stamp"]))
            self.refs.append(dict(role=role, flow=row["flow"]))

    def link_flows(self):
        for role,d in self.devices.items():
            flows = {r["flow"] for r in d.events(self.marks[role]) if "flow" in r}
            self.refs.extend(dict(role=role, capturedFlow=f) for f in sorted(flows))

    def collect(self):
        for role, d in self.devices.items():
            if role in self.marks:
                self.log.append(dict(role=role, wire=d.events(self.marks[role])))


def main():
    req = json.load(sys.stdin)
    root = Path(req["checkouts"]).resolve().parent
    require(root.name == req["run"] and req["case"]["id"] in CASES, "invalid batch output")
    dest = root / "interop-evidence"
    dest.mkdir(exist_ok=True, mode=0o700)
    label = "interop.five-targets." + req["case"]["id"]
    log, trial = [], None
    status, reason = "PASS", "correlated contract observations matched"
    try:
        verify_modules()
        sys.path.insert(0, str(HERE.parent / "client"))
        from ui_surface import Blocked, Different
        from interop_cases import execute
        with contextlib.ExitStack() as stack:
            trial = Trial(req, log, stack, dest)
            trial.phase("prepare", {"isolatedSeed":True,"exclusiveActorReady":True,"barriersArmed":True})
            try:
                trial.attach()
                execute(trial)
                for d in trial.devices.values():
                    d.live("capture")
                trial.link_flows()
                trial.phase("seal", {"allObservedRefsLinked":True,"singleScenarioHistory":True,
                                      "mutationReplays":0,"otherWriters":0})
            finally:
                trial.collect()
    except Exception as exc:
        # Device errors distinguish an unavailable lease from a measured assertion.
        bad = isinstance(exc, Mismatch) or ("Different" in locals() and isinstance(exc, Different))
        status = "FAIL" if bad else "BLOCKED"
        known = isinstance(exc, (Missing, Mismatch)) or ("Blocked" in locals() and isinstance(exc,(Blocked,Different)))
        reason = str(exc) if known else "unavailable adapter dependency: " + type(exc).__name__
    obs = {"reason":reason,"steps":len(log)}
    report = dict(id=label, run=req["run"], status=status, observed=obs)
    with tempfile.NamedTemporaryFile(mode="w", dir=dest, prefix=label+".", suffix=".json", delete=False) as f:
        json.dump(dict(**report, heads=req["heads"], trees=req["trees"], trial=trial.trial if trial else None,
                       trace=log), f, ensure_ascii=False)
    print(json.dumps(dict(**report,evidence=f.name)))
    return {"PASS":0,"FAIL":1,"BLOCKED":2}[status]


def verify_modules():
    manifest = read(HERE / "modules.json")
    for path, digest in manifest.items():
        require(hashlib.sha256((HERE.parent / path).read_bytes()).hexdigest() == digest,
                "fixed module unavailable: " + path)


if __name__ == "__main__":
    # interop_cases imports the same exception types whether called by file or module name.
    sys.modules["interop"] = sys.modules[__name__]
    sys.exit(main())
