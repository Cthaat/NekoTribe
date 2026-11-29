#!/usr/bin/env python3
"""Client-only adapter for run-b12.py. Use with a private, provisioned device lease."""
import contextlib
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

from ui_surface import Blocked, Different, Surface, wait


def check(condition, message):
    if not condition:
        raise Different(message)


class Observation:
    def __init__(self, req, log):
        self.req, self.log = req, log
        self.case = req["case"]
        target = req["target"].split("-")
        self.kind = target[0]
        mode = self.case["id"] if req["group"] == "mode" else "enabled"
        if self.kind not in ("web", "flutter") or req["group"] not in ("client", "mode"):
            raise Blocked("this adapter owns only the Web and Flutter client groups")
        cfg = json.loads(Path(os.environ["B12_UI_CONFIG"]).read_text())
        self.backend = target[1] if len(target) == 2 else cfg["modeBackend"]
        self.cfg = cfg["leases"]["/".join([self.kind, mode, self.backend])]
        receipt = json.loads(Path(self.cfg["buildReceipt"]).read_text())
        for key, value in {"client": self.kind, "mode": mode, "head": req["heads"][self.kind],
                           "tree": req["trees"][self.kind], "run": req["run"]}.items():
            if receipt.get(key) != value:
                raise Blocked("provisioned client build does not match frozen request: " + key)
        for backend in {self.backend, *self.cfg.get("switchBackends", [])}:
            if receipt.get("backendHeads", {}).get(backend) != req["heads"][backend]:
                raise Blocked("backend deployment receipt does not match frozen request")
        self.ui = Surface(self.kind, self.cfg)
        self.root = Path(self.cfg["wireDir"])
        self.trace = self.root / "wire.jsonl"
        self.live("capture")
        self.start = self.mark()
        log.append({"build": receipt["head"], "mode": mode, "backend": self.backend,
                    "buildReceiptSha256": hashlib.sha256(Path(self.cfg["buildReceipt"]).read_bytes()).hexdigest()})

    def mark(self):
        return self.trace.stat().st_size

    def live(self, service):
        path = self.root / (service + ".alive")
        if not path.is_file() or time.time() - path.stat().st_mtime > 2:
            raise Blocked(service + " on this device is unavailable")

    def events(self, start, kind=None, backend=None):
        with self.trace.open("rb") as f:
            f.seek(start)
            # The writer flushes one complete JSON line. Ignore the unfinished last line.
            rows = [json.loads(line) for line in f if line.endswith(b"\n")]
        return [row for row in rows if (not kind or row["kind"] == kind)
                and (not backend or row.get("backend") == backend)]

    def event(self, start, kind, backend, timeout=9):
        return wait(lambda: self.events(start, kind, backend), "missing device traffic: " + kind, timeout)[0]

    def compare(self, label, actual, expected):
        self.log.append(dict(step=label, actual=actual, expected=expected))
        check(actual == expected, label + " differs")

    @contextlib.contextmanager
    def gate(self, name):
        path = self.root / name
        try:
            path.touch(exist_ok=False)
        except FileExistsError as exc:
            raise Blocked("wire barrier already owned") from exc
        try:
            yield
        finally:
            path.unlink(missing_ok=True)

    def six(self, mark, backend=None, expected=None, label="visible six"):
        response = self.event(mark, "response", backend or self.backend)
        check(any(r["flow"] == response["flow"] for r in self.events(mark, "get", backend or self.backend)),
              "HTTP sample came from an earlier request")
        self.compare("HTTP status", response["status"], 200)
        counts = response["counts"]
        check(isinstance(counts, list) and len(counts) == 6, "summary omitted a counter")
        if expected is not None:
            self.compare(label + " authority", counts, expected)
        last = {}
        def rendered():
            last["actual"] = self.ui.sample()
            return last["actual"] == counts
        try:
            wait(rendered, "rendered rows differ from the device GET", timeout=3)
        finally:
            self.log.append(dict(step=label, actual=last.get("actual"), expected=counts))
        return response

    def login(self, enabled):
        self.ui.action("prepareSignedOut")
        start = self.mark()
        self.ui.action("loginA")
        self.ui.action("identityA")
        self.ui.action("notifications")
        try:
            mailbox = self.event(start, "mailbox", self.backend)
        except Different as exc:
            raise Blocked("device HTTP capture not confirmed by ordinary mailbox GET") from exc
        self.compare("ordinary mailbox status", mailbox["status"], 200)
        # Arrival of the device's WS, for this target, also proves that the capture
        # path is working when testing the absence of a summary GET.
        self.event(start, "open", self.backend)
        self.event(start, "connected", self.backend)
        if enabled:
            self.ui.action("openPanel")
            self.ui.action("panelReady")
        return start

    def foreground(self):
        self.ui.arm_visibility()
        mark = self.mark()
        self.ui.foreground_cycle()
        self.log.append({"step": "observed background and foreground"})
        return mark

    def reconnect(self, change=None):
        # Observe actual close + new connected WS. Never reload the client or synthesize a DOM event.
        self.live("relay")
        mark = self.mark()
        with self.gate("disconnect"):
            try:
                closed = self.event(mark, "close", self.backend)
            except Different as exc:
                raise Blocked("WS gate did not produce an observable device disconnect") from exc
            if change:
                self.fixture(change)
        self.event(mark, "open", self.backend)
        opened = self.event(mark, "connected", self.backend)
        check(opened["flow"] != closed["flow"], "WS connection did not change")
        return mark, opened

    def fixture(self, action):
        cmd = self.cfg.get("fixtureCommand")
        if not cmd:
            raise Blocked("isolated backend fixture needed for " + action)
        msg = {**self.req, "fixtureAction": action}
        proc = subprocess.run(cmd, input=json.dumps(msg), text=True, capture_output=True, timeout=25)
        if proc.returncode:
            raise Blocked("backend fixture did not acknowledge " + action)
        resp = json.loads(proc.stdout)
        if resp.get("action") != action or resp.get("run") != self.req["run"]:
            raise Blocked("unbound backend fixture acknowledgement")
        self.log.append({"fixtureAction": action})

    def count(self, mark, expected, label):
        self.compare(label, len(self.events(mark, "get")), expected)

    def mode(self):
        enabled = self.case["id"] == "enabled"
        mark = self.login(enabled)
        if enabled:
            self.six(mark)
            return
        if self.kind == "flutter":
            self.compare("summary action visible", bool(self.ui.visible(
                ["accessibility id", "Unread summary"])), False)
        else:
            self.compare("summary present", self.ui.sample() is not None, False)
            self.compare("summary error visible", self.ui.js("""
                return [...document.querySelectorAll('[role=status]')].some(el =>
                    el.getClientRects().length && el.innerText.includes('Unread counts could not be refreshed.'))
            """), False)
        self.foreground()
        self.reconnect()
        time.sleep(5.1)  # observe a full contract TTL after the last trigger
        self.live("capture")
        self.count(mark, 0, "default GETs after login, foreground, reconnect and TTL")

    def lifecycle(self):
        expect = self.case["expect"]
        if not self.cfg.get("synchronizedDeviceClock"):
            raise Blocked("device and server clock synchronization needed for TTL attribution")
        mark = self.login(True)
        first = self.six(mark)
        self.count(mark, expect["GETsPerTrigger"][0], "login GETs")
        mark = self.foreground()
        current = self.six(mark)
        prior_stamp = dt.datetime.fromisoformat(first["stamp"].replace("Z", "+00:00")).timestamp() * 1000
        if self.event(mark, "get", self.backend)["ms"] >= prior_stamp + 5000:
            raise Blocked("foreground return coincided with original sample expiry")
        self.count(mark, expect["GETsPerTrigger"][1], "foreground GETs")
        self.compare("fields per GET", len(current["counts"]), expect["replacedFieldsPerSuccess"])
        # Attribute the next read to the current sample's deadline; any earlier eligible
        # read already present between our UI assertion and the checkpoint is visible.
        already = {row["flow"] for row in self.events(mark, "get") if row["flow"] == current["flow"]}
        def next_get():
            return next((row for row in self.events(mark, "get") if row["flow"] not in already), None)
        due = wait(next_get, "no foreground TTL GET", timeout=7)
        stamp = dt.datetime.fromisoformat(current["stamp"].replace("Z", "+00:00")).timestamp() * 1000
        age = round(due["ms"] - stamp)
        self.log.append({"step": "sample age at TTL GET (ms)", "actual": age})
        if 4950 <= age < 5000:
            raise Blocked("GET near 5s threshold; clock uncertainty prevents attribution")
        check(5000 <= age <= 5750, "TTL read outside synchronized-clock observation window")
        self.six_for_flow(mark, due["flow"])
        self.count(mark, sum(expect["GETsPerTrigger"][1:]), "foreground and TTL GETs")
        self.compare("hints since login", len(self.events(self.start, "hint")), 0)
        if any(r["kind"] in ("open", "close", "connected") for r in self.events(mark)):
            raise Blocked("transport changed during isolated foreground/TTL trigger")
        self.compare("login fields", len(first["counts"]), expect["replacedFieldsPerSuccess"])

    def six_for_flow(self, mark, flow):
        matching = wait(lambda: [r for r in self.events(mark, "response") if r["flow"] == flow],
                        "pending TTL GET did not complete")[0]
        self.compare("TTL status", matching["status"], 200)
        check(isinstance(matching["counts"], list) and len(matching["counts"]) == 6, "TTL sample incomplete")
        last = {}
        def rendered():
            last["counts"] = self.ui.sample()
            return last["counts"] == matching["counts"]
        try:
            wait(rendered, "TTL display differs", 3)
        finally:
            self.log.append({"step": "TTL six", "actual": last.get("counts"), "expected": matching["counts"]})

    def recovered(self):
        given, expect = self.case["given"], self.case["expect"]
        start = self.login(True)
        first = self.six(start, expected=given["displayed"])
        if not self.cfg.get("synchronizedDeviceClock"):
            raise Blocked("synchronized clocks required to exclude TTL during reconnect")
        mark, opened = self.reconnect("commit-while-offline")
        read = self.event(mark, "get", self.backend)
        stamp = dt.datetime.fromisoformat(first["stamp"].replace("Z", "+00:00")).timestamp() * 1000
        if read["ms"] - stamp >= 5000 or read["ms"] < opened["ms"]:
            raise Blocked("recovery could not be isolated before TTL and after WS recovery")
        self.six(mark, expected=expect["displayedAfterSuccess"])
        self.count(mark, expect["GETs"], "reconnect GETs")
        self.compare("reconnect hints", len(self.events(mark, "hint")), expect["deliveredHints"])

    def switches(self):
        # Run the normal UI journeys even when a separate same-millisecond stale-callback
        # barrier is unavailable. Keep the full frozen vector BLOCKED in that case.
        given = self.case["given"]
        before = self.case["expect"]["beforeSwitch"]["displayedCounts"]
        after = self.case["expect"]["afterCurrentSuccess"]["displayedCounts"]
        if self.backend != "go":
            # Cover a normal account switch on this backend even though the full
            # frozen vector specifically names Go1/Rust and late deliveries.
            start = self.login(True)
            self.six(start)
            with self.gate("hold"):
                mark = self.mark()
                self.ui.action("switch-A-to-B")
                self.ui.action("identityB")
                self.ui.action("ensurePanel")
                self.ui.action("panelReady")
                held = self.event(mark, "held", self.backend)
                self.compare("ordinary account switch while pending", self.ui.sample(), None)
            self.six_for_flow(mark, held["flow"])
            raise Blocked("normal account switch observed; frozen old-generation matrix starts at Go1")
        seeded = bool(self.cfg.get("fixtureCommand"))
        # Exercise a reachable account switch even when the endpoint picker is unavailable.
        for journey in sorted(given["switches"], key=lambda j: any("Rust" in s for s in j)):
            if any("Rust" in s for s in journey) and "rust" not in self.cfg.get("switchBackends", []):
                raise Blocked("normal account switch observed; pinned Rust endpoint unavailable")
            if seeded:
                self.fixture("reset-switch-" + "-".join(journey))
            mark = self.login(True)
            self.six(mark, expected=before if seeded else None)
            if seeded:
                self.fixture("arm-destination-" + "-".join(journey))
            with self.gate("hold"):
                for old, new in zip(journey, journey[1:]):
                    account, host = new.split("@")
                    backend = {"Go1": "go", "Rust": "rust"}[host]
                    mark = self.mark()
                    document = self.ui.js("return performance.timeOrigin") if self.kind == "web" else None
                    self.ui.action("switch-" + old + "-to-" + new)
                    self.ui.action("identity" + account)
                    self.ui.action("ensurePanel")
                    self.ui.action("panelReady")
                    if document is not None and self.ui.js("return performance.timeOrigin") != document:
                        raise Blocked("switch replaced Web document; same-instance isolation unobserved")
                    held = self.event(mark, "held", backend)
                    self.compare("destination pending " + new, self.ui.sample(), None)
                    self.log.append({"step": "held destination", "backend": backend, "flow": held["flow"]})
            self.six_for_flow(mark, held["flow"])
            if seeded:
                self.compare("current destination", self.ui.sample(), after)
        raise Blocked("normal switch journeys observed; obsolete-generation HTTP 200/503 and closed-WS hint replay still require a controlled client callback barrier")

    def run(self):
        if self.req["group"] == "mode":
            if self.case["id"] not in ("default", "enabled"):
                raise Blocked("unknown client mode")
            self.mode()
            return
        cases = {"reconnect": self.recovered, "lifecycle-reads": self.lifecycle,
                 "late-backend-response": self.switches}
        method = cases.get(self.case["id"])
        if not method:
            raise Blocked("requires case-specific broker, authority or transaction barriers beyond this UI slice")
        method()


def main():
    req = json.load(sys.stdin)
    label = ".".join((req["group"], req["target"], req["case"]["id"]))
    root = Path(req["checkouts"]).resolve().parent
    if root.name != req["run"] or not re.fullmatch(r"[a-zA-Z0-9.-]+", label):
        raise ValueError("unbound output directory or case")
    evidence = root / "client-ui-evidence"
    evidence.mkdir(mode=0o700, exist_ok=True)
    log = []
    obs = None
    wire = []
    state, reason = "PASS", "UI and device traffic matched"
    try:
        obs = Observation(req, log)
        # Linux server: serialize operations for this device, including file-based WS/HTTP barriers.
        import fcntl
        with (obs.root / "device.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if any((obs.root / flag).exists() for flag in ("disconnect", "hold")):
                raise Blocked("wire barrier already active at entry")
            obs.start = obs.mark()
            try:
                obs.run()
                obs.live("capture")
            finally:
                wire = obs.events(obs.start)
    except Different as exc:
        state, reason = "FAIL", str(exc)
    except Blocked as exc:
        state, reason = "BLOCKED", str(exc)
    except KeyError as exc:
        state, reason = "BLOCKED", "missing device configuration field or lease: " + str(exc)
    except (OSError, TypeError, ValueError, AttributeError, subprocess.SubprocessError) as exc:
        state, reason = "BLOCKED", "missing or incompatible device provision: " + type(exc).__name__
    record = dict(id=label, run=req["run"], status=state, reason=reason, observations=log, wire=wire,
                  expected=req["case"].get("expect"), heads=req["heads"])
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", suffix=".json", prefix=label + ".",
                                     dir=evidence, delete=False) as f:
        json.dump(record, f, ensure_ascii=False, indent=2)
    print(json.dumps(dict(id=label, run=req["run"], status=state, observed={"reason": reason, "steps": log},
                          evidence=f.name)))
    return {"PASS": 0, "FAIL": 1, "BLOCKED": 2}[state]


if __name__ == "__main__":
    sys.exit(main())
