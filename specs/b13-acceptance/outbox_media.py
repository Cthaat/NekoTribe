"""R3 ordinary media acceptance. Called only by the isolated batch."""
import json
from http.client import HTTPException
from pathlib import Path
import re
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import uuid4

from cross_read import Blocked, origin, require

CASES = frozenset("delete-outbox-" + suffix for suffix in ("atomic", "retry", "guards", "readiness"))
STACKS = ("nuxt", "go", "rust")
STORES = ("local", "s3")
PAIRS = (("nuxt", "go"), ("go", "rust"), ("rust", "nuxt"))
IDENT = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
SHA = re.compile(r"[0-9a-f]{64}")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def positive(value):
    return type(value) is int and 0 < value <= 9007199254740991


def required(data, key, kind):
    if key not in data or type(data[key]) is not kind:
        raise Blocked("missing typed witness: " + key)
    return data[key]


def equal(data, **expected):
    for key, value in expected.items():
        require(required(data, key, type(value)) == value, "observed " + key)

def capability(facts, field):
    if not required(facts, field, bool):
        raise Blocked("fixture capability unavailable: " + field)


def same_ids(data, field, expected):
    values = required(data, field, list)
    require(all(type(value) is str and SHA.fullmatch(value) for value in values),
            "invalid opaque identity set: " + field)
    require(len(values) == len(set(values)) and set(values) == set(expected),
            "observed identity set: " + field)


class Exercise:
    def __init__(self, site, pins, case, target, store, writer, worker, variant, run, trial, trace):
        cfg = site.get("outboxMedia") or {}
        command = cfg.get("fixtureCommand")
        if (not isinstance(command, list) or not command or
                not all(isinstance(arg, str) and arg for arg in command) or
                not Path(command[0]).is_absolute()):
            raise Blocked("missing allowlisted local fixtureCommand")
        audit = cfg.get("auditDir")
        if not isinstance(audit, str) or not Path(audit).is_absolute() or not Path(audit).is_dir():
            raise Blocked("missing independent outbox audit directory")
        self.endpoints = {}
        for stack in {writer, worker}:
            endpoint = cfg.get("deployments", {}).get(store, {}).get(stack, {})
            if (endpoint.get("head") != pins[stack] or endpoint.get("provider") != store
                    or not endpoint.get("deploymentReceipt") or not endpoint.get("ownerToken")):
                raise Blocked("missing pinned isolated deployment: " + store + "/" + stack)
            if origin(endpoint.get("api", "")) != endpoint.get("api"):
                raise Blocked("invalid isolated delete API origin")
            self.endpoints[stack] = endpoint
        self.context = dict(run=run, trial=trial, exercise=str(uuid4()), case=case, target=target,
                            store=store, writer=writer, worker=worker, heads={s: pins[s] for s in {writer, worker}},
                            deployments={s: self.endpoints[s]["deploymentReceipt"] for s in self.endpoints},
                            variant=variant, owner=site["trialOwner"])
        self.command, self.audit, self.trace = command, Path(audit), trace
        self.http = build_opener(ProxyHandler({}), NoRedirect())
        self.writer = writer
        self.media = None

    def manage(self, action, request, **fields):
        request_data = dict(self.context, fixtureAction=action, request=request, media=self.media, **fields)
        try:
            process = subprocess.run(self.command, input=json.dumps(request_data).encode(),
                                     capture_output=True, timeout=90, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise Blocked("fixture action unavailable: " + action) from None
        if process.returncode or len(process.stdout) > 8192:
            raise Blocked("fixture action unavailable: " + action)
        try:
            ack = json.loads(process.stdout)
        except (ValueError, UnicodeError):
            raise Blocked("invalid fixture acknowledgement") from None
        if not isinstance(ack, dict) or any(ack.get(key) != value for key, value in {
            "run": self.context["run"], "trial": self.context["trial"],
            "exercise": self.context["exercise"], "action": action, "request": request,
        }.items()):
            raise Blocked("unrelated fixture acknowledgement")
        if ack.get("status") != "READY":
            raise Blocked("fixture capability unavailable: " + action)
        return ack

    def witness(self, request, stage):
        path = self.audit / (request + "." + stage + ".json")
        until = time.monotonic() + 15
        while not path.is_file():
            if time.monotonic() >= until:
                raise Blocked("missing independent witness: " + stage)
            time.sleep(0.15)
        try:
            with path.open("rb") as source:
                raw = source.read(262145)
            if len(raw) > 262144:
                raise ValueError
            row = json.loads(raw)
        except (OSError, ValueError, UnicodeError):
            raise Blocked("unreadable independent witness: " + stage) from None
        if not isinstance(row, dict) or any(row.get(key) != value for key, value in
                dict(self.context, request=request, stage=stage, media=self.media).items()):
            raise Blocked("unrelated independent witness: " + stage)
        source_names = {"oracle", "provider", "deploymentAudit"}
        sources = row.get("sources")
        if (not isinstance(sources, list) or not all(isinstance(name, str) for name in sources)
                or set(sources) != source_names or not isinstance(row.get("facts"), dict)):
            raise Blocked("missing Oracle, storage or deployment audit evidence: " + stage)
        return row["facts"]

    def http_json(self, method, stack, path, request):
        endpoint = self.endpoints[stack]
        headers = {"Authorization": "Bearer " + endpoint["ownerToken"], "Accept": "application/json",
                   "X-Request-ID": request, "X-B13-Run": self.context["run"],
                   "X-B13-Trial": self.context["trial"], "X-B13-Exercise": self.context["exercise"]}
        try:
            response = self.http.open(Request(endpoint["api"] + path, headers=headers, method=method),
                                      timeout=30)
        except HTTPError as exc:
            response = exc
        except (URLError, TimeoutError, OSError, HTTPException):
            return None, None
        with response:
            try:
                raw = response.read(65537)
            except (OSError, HTTPException):
                return None, None
            try:
                body = json.loads(raw) if len(raw) <= 65536 else None
            except (ValueError, UnicodeError):
                body = None
            return response.code, body

    def prepare(self):
        for stack in self.endpoints:
            status, body = self.http_json("GET", stack, "/api/v2/users/me", str(uuid4()))
            if (status != 200 or not isinstance(body, dict) or not isinstance(body.get("data"), dict)
                    or not positive(body["data"].get("user_id"))
                    or body["data"].get("user_id") != self.context["owner"]):
                raise Blocked("cannot verify dedicated owner session: " + stack)
        request = str(uuid4())
        ack = self.manage("prepare", request)
        if not positive(ack.get("media")):
            raise Blocked("missing dedicated disposable media ID")
        self.media = ack["media"]
        baseline = self.witness(request, "prepared")
        equal(baseline, assetRows=1, multipartSessions=0, requestDdl=0, physicalDeletes=0)
        if self.context["variant"] != "external-only":
            capability(baseline, "namespaceBound")
            capability(baseline, "fixtureBytesMatch")
        return baseline

    def delete(self, arm, expected):
        request = str(uuid4())
        self.manage("arm-delete", request, arm=arm)
        status, body = self.http_json("DELETE", self.writer, "/api/v2/media/" + str(self.media), request)
        self.trace.setdefault("http", []).append({"arm": arm, "status": status})
        facts = self.witness(request, "request")
        envelope = isinstance(body, dict) and set(body) == {"code", "message", "data", "meta"}
        server_error = status in (500, 503) and envelope and body.get("code") == status * 100 + 1
        if expected == "lost-ack":
            require(status is None or server_error, "lost commit acknowledgement response")
            equal(facts, commitAckLost=True)
        elif expected == "server-error":
            require(server_error, "transaction failure envelope")
        else:
            if status is None:
                raise Blocked("ordinary DELETE response unavailable")
            code = {200: 200, 409: 40901, 503: 50301}[expected]
            require(status == expected and envelope and body.get("code") == code, "DELETE v2 response")
        return facts

    def advance(self, action):
        request = str(uuid4())
        self.manage(action, request)
        return self.witness(request, action)


def no_mutation(facts):
    equal(facts, assetRows=1, committedIntents=0, physicalDeletes=0, providerDeleteAttempts=0, requestDdl=0)


def pending(facts, identities):
    equal(facts, assetRows=0, pendingIntents=len(identities), committedIntents=len(identities),
          physicalDeletes=0, providerDeleteAttempts=0, requestDdl=0)
    same_ids(facts, "intentIdentities", identities)


def expected_objects(baseline, store):
    capability(baseline, "historicalProvenance")
    capability(baseline, "exclusiveWriters")
    identities = required(baseline, "ownedIdentities", list)
    require(identities and all(type(value) is str and SHA.fullmatch(value) for value in identities)
            and len(identities) == len(set(identities)), "invalid witnessed original identity set")
    kinds = ("fenced-sha256",) if store == "local" else ("s3-version", "fenced-sha256")
    kind = required(baseline, "identityKind", str)
    require(kind in kinds, "storage identity kind")
    if kind == "s3-version":
        capability(baseline, "immutableVersions")
        capability(baseline, "priorVersionsProtected")
    return identities, kind


def completed(facts, identities, kind, worker):
    equal(facts, assetRows=0, doneIntents=len(identities), duplicateEffects=0,
          staleAcknowledgements=0, committedClaimObserved=True, worker=worker)
    same_ids(facts, "intentIdentities", identities)
    same_ids(facts, "removedOrObservedAbsent", identities)
    if kind == "s3-version":
        equal(facts, priorVersionsHidden=True)


def atomic(exercise, baseline, variant):
    identities, kind = expected_objects(baseline, exercise.context["store"])
    expected = {"insert-failure": "server-error", "rollback": "server-error", "commit": 200,
                "lost-rollback": "lost-ack", "lost-commit": "lost-ack"}[variant]
    observed = exercise.delete(variant, expected)
    if variant in {"commit", "lost-commit"}:
        equal(observed, commitOutcome="committed")
        pending(observed, identities)
        recovered = exercise.advance("restart-and-reconcile")
        equal(recovered, peerInstanceObserved=True, oracleObservedBeforeStorage=True)
        completed(recovered, identities, kind, exercise.context["worker"])
    else:
        equal(observed, commitOutcome="rolled-back")
        no_mutation(observed)
        recovered = exercise.advance("restart-and-reconcile")
        equal(recovered, peerInstanceObserved=True)
        no_mutation(recovered)


def retry(exercise, baseline, variant):
    identities, kind = expected_objects(baseline, exercise.context["store"])
    pending(exercise.delete("pause-before-replay", 200), identities)
    failed = exercise.advance("fail-first-physical-delete")
    equal(failed, retryableIntents=len(identities), physicalDeletes=0, transientObserved=True)
    require(required(failed, "providerDeleteAttempts", int) > 0, "observed first provider attempt")
    same_ids(failed, "intentIdentities", identities)
    lost = exercise.advance("restart-peer-and-lose-delete-ack")
    equal(lost, peerInstanceObserved=True, worker=exercise.context["worker"], deleteAckLost=True,
          retiredWorkerHeld=True)
    first_epoch = required(lost, "heldEpoch", int)
    require(first_epoch > 0, "positive held epoch")
    recovered = exercise.advance("reclaim-and-release-stale-worker")
    equal(recovered, staleWorkerReleased=True, absenceReobserved=True)
    require(required(recovered, "finalEpoch", int) > first_epoch, "strictly newer claim after lease")
    completed(recovered, identities, kind, exercise.context["worker"])


def guards(exercise, baseline, variant):
    if variant in {"live-reference", "historical-alias", "shared-key"}:
        equal(baseline, guardCondition=variant, guardConditionObserved=True)
        no_mutation(exercise.delete(variant, 409))
    elif variant in {"unproven", "wrong-store-at-enqueue"}:
        equal(baseline, guardCondition=variant, guardConditionObserved=True)
        no_mutation(exercise.delete(variant, 503))
    elif variant == "external-only":
        capability(baseline, "externalProven")
        equal(exercise.delete(variant, 200), assetRows=0, committedIntents=0, physicalDeletes=0,
              providerDeleteAttempts=0, requestDdl=0)
    else:
        identities, _ = expected_objects(baseline, exercise.context["store"])
        pending(exercise.delete("pause-before-replay", 200), identities)
        after = exercise.advance("introduce-guard-and-replay")
        equal(after, guardCondition=variant, guardConditionObserved=True, assetRows=0,
              committedIntents=len(identities), physicalDeletes=0, providerDeleteAttempts=0, doneIntents=0)
        if variant not in {"wrong-volume", "wrong-bucket"}:
            equal(after, heldIntents=len(identities))
        same_ids(after, "intentIdentities", identities)


def readiness(exercise, baseline, variant):
    identities, kind = expected_objects(baseline, exercise.context["store"])
    equal(baseline, schemaState=variant)
    historic = required(baseline, "historicalChecksumsSha256", str)
    require(SHA.fullmatch(historic) is not None, "historical ledger digest")
    rejected = exercise.delete(variant, 503)
    equal(rejected, assetRows=1, physicalDeletes=0, providerDeleteAttempts=0, requestDdl=0, intentWrites=0)
    for action, repeat in (("admin-apply-first", False), ("admin-apply-second", True)):
        observed = exercise.advance(action)
        equal(observed, schemaState="ready", adminApplyObserved=True,
              historicalChecksumsSha256=historic)
        added = required(observed, "newSteps", int)
        require(added == 0 if repeat else added > 0, "observed migration steps")
    pending(exercise.delete("pause-before-replay", 200), identities)
    completed(exercise.advance("restart-and-reconcile"), identities, kind, exercise.context["worker"])


def plan(case, target):
    suffix = case.removeprefix("delete-outbox-")
    if suffix == "retry":
        for writer, worker in PAIRS:
            for store in STORES:
                yield store, writer, worker, "restart-and-retry"
        return
    variants = {
        "atomic": ("insert-failure", "rollback", "commit", "lost-rollback", "lost-commit"),
        "guards": ("live-reference", "historical-alias", "shared-key", "unproven", "wrong-store-at-enqueue",
                   "external-only", "post-shared", "replacement", "identical-replacement"),
        "readiness": ("missing-table", "incompatible-index"),
    }[suffix]
    for store in STORES:
        for name in variants:
            yield store, target, target, name
        if suffix == "guards":
            yield store, target, target, "wrong-volume" if store == "local" else "wrong-bucket"


def observe(site, pins, case, target, trace, *, run, trial):
    """Observe one existing matrix row. Incomplete subcases keep the row BLOCKED."""
    case_id = case["id"]
    if (case_id not in CASES or (target != "multi-stack" if case_id.endswith("-retry") else target not in STACKS)
            or case["given"].get("uploadSession") is not False
            or set(case["given"]["providers"]) != set(STACKS) or set(case["given"]["storage"]) != set(STORES)):
        raise Blocked("R3 outbox fixture or matrix row mismatch")
    if not site or site.get("isolated") is not True or not positive(site.get("trialOwner")):
        raise Blocked("dedicated isolated test site and fixture owner required")
    handler = {"atomic": atomic, "retry": retry, "guards": guards, "readiness": readiness}
    reports = trace.setdefault("outbox", [])
    missing = []
    for store, writer, worker, variant in plan(case_id, target):
        row = dict(store=store, writer=writer, worker=worker, variant=variant)
        reports.append(row)
        try:
            exercise = Exercise(site, pins, case_id, target, store, writer, worker, variant, run, trial, row)
            trace["phase"] = case_id
            before = exercise.prepare()
            handler[case_id.removeprefix("delete-outbox-")](exercise, before, variant)
            row["status"] = "PASS"
        except Blocked as exc:
            row.update(status="BLOCKED", reason=str(exc))
            missing.append(variant + "/" + store)
        except Exception:
            row["status"] = "FAIL"
            raise
    if missing:
        raise Blocked("incomplete outbox observations: " + ", ".join(missing))
