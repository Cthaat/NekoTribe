#!/usr/bin/env python3
"""B2.1 history b21-observation/1 collector for an authorized isolated site."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from hashlib import sha256
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryFile
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import uuid4


STACKS = {"nuxt", "go", "rust"}
HISTORY_IDS = {
    "reader-matrix", "revoked-next-page", "ordinary-post-scope",
    "descending-continuation", "full-lob-and-markdown", "no-op-rollback-and-race",
    "retention-utc-edge", "synchronous-erasure", "readiness-and-rollout", "invalid-query",
}
METADATA = {"revision_no", "content", "markdown", "archived_at"}
RATE_HEADERS = ["ratelimit-limit", "ratelimit-remaining", "ratelimit-reset", "retry-after"]
MAX_BODY = 8 * 1024 * 1024
MAX_ID = 9_007_199_254_740_991
SAFE_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}\Z")
HEX = re.compile(r"[a-f0-9]{64}\Z")


class Blocked(Exception):
    pass


def valid_id(value):
    return type(value) is int and 0 < value <= MAX_ID


def token(value):
    return isinstance(value, str) and SAFE_TOKEN.fullmatch(value) is not None


def utc():
    return datetime.now(timezone.utc).isoformat()


def require(condition, reason):
    if not condition:
        raise Blocked(reason)


def json_object(raw):
    result = json.loads(raw)
    require(isinstance(result, dict), "expected a JSON object")
    return result


def path_env(name):
    path = Path(os.environ.get(name, ""))
    require(path.is_absolute() and path.is_file(), "private site file missing")
    return path


def load_site(request):
    site = json_object(path_env("B21_SITE_FILE").read_bytes())
    require(site.get("isolated") is True and site.get("binding") == request["siteBinding"],
            "site isolation or binding missing")
    cfg = site.get("history", {})
    require(isinstance(cfg, dict) and isinstance(cfg.get("origins"), dict),
            "history origins missing")
    helper = cfg.get("helper", {})
    require(isinstance(helper, dict) and isinstance(helper.get("executable"), str)
            and isinstance(helper.get("sha256"), str) and HEX.fullmatch(helper["sha256"]),
            "history helper pin missing")
    exe = Path(helper["executable"])
    require(exe.is_absolute() and not exe.is_symlink() and exe.is_file(),
            "history helper executable missing")
    require(sha256(exe.read_bytes()).hexdigest() == helper["sha256"], "history helper pin mismatch")
    manifest = json_object(Path(__file__).with_name("candidates.json").read_bytes())
    require(manifest.get("status") == "frozen" and manifest["authority"]["head"] == request["authority"],
            "frozen candidate manifest does not match trial")
    stack = request["target"]
    pin, deployment = manifest["candidates"][stack], site["deployments"][stack]
    require(request["heads"][stack] == pin["head"] == deployment["head"]
            and deployment["tree"] == pin["tree"]
            and request["deploymentReceipts"][stack] == deployment["receipt"],
            "target deployment does not match trial")
    return cfg, exe, manifest["candidates"], site["deployments"]


def loopback_origin(value):
    require(isinstance(value, str) and value.isascii() and not any(c.isspace() for c in value),
            "invalid isolated origin")
    host = urlsplit(value)
    require(host.scheme in {"http", "https"} and host.hostname in {"127.0.0.1", "::1"}
            and host.port is not None and host.username is None and host.password is None
            and host.path in {"", "/"} and not host.query and not host.fragment,
            "isolated HTTP origin must be a fixed loopback port")
    return value.rstrip("/")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def display_digest(text):
    if text is None:
        return None
    if not isinstance(text, str):
        return {"invalidType": True}
    raw = text.encode("utf-8")
    return {"bytes": len(raw), "scalars": len(text), "sha256": sha256(raw).hexdigest()}


class Result:
    def __init__(self, status, headers, data, trace, response_id):
        self.status = status
        self.headers = headers
        self.data = data
        self.trace = trace
        self.response_id = response_id
        code = data.get("code")
        self.code = (code if type(code) is int and data.keys() == {"code", "message", "data", "meta"}
                     and isinstance(data["message"], str) and (data["meta"] is None or isinstance(data["meta"], dict))
                     and (status == 200 if code == 200 else status == code // 100)
                     else "invalid-v2-envelope")

    @property
    def rows(self):
        rows = self.data.get("data")
        return rows if isinstance(rows, list) else []

    @property
    def no_store(self):
        directives = set(self.headers.get("cache-control", "").lower().replace(" ", "").split(","))
        return {"private", "no-store"} <= directives

    def numbers(self):
        if self.code != 200 or not isinstance(self.data.get("data"), list):
            return ["invalid-history-page"]
        return [row["revision_no"] if isinstance(row, dict) and valid_id(row.get("revision_no"))
                else "invalid-revision" for row in self.rows]

    def receipt_detail(self):
        detail = {"requestId": self.trace, "responseId": self.response_id, "status": self.status,
                  "code": self.code, "noStore": self.no_store}
        if isinstance(self.data.get("data"), list):
            detail["revisions"] = [
                {"revision": row["revision_no"] if valid_id(row.get("revision_no")) else None,
                 "content": display_digest(row.get("content")), "markdown": display_digest(row.get("markdown"))}
                for row in self.rows if isinstance(row, dict)]
        return detail


class Trial:
    def __init__(self, request):
        self.request = request
        self.target = request["target"]
        self.cfg, self.exe, self.pins, self.deployments = load_site(request)
        self.observations = {}
        self.http = {}
        self.side = {}
        self.fixture_posts = {}

    def helper(self, action, phase, **fields):
        call = {"protocol": "b21-history-site/1", "request": self.request, "action": action,
                "phase": phase, **fields}
        with TemporaryFile() as out:
            p = subprocess.run([str(self.exe)], input=json.dumps(call).encode(), stdout=out,
                               stderr=subprocess.DEVNULL, timeout=55)
            out.seek(0)
            raw = out.read(MAX_BODY + 1)
        require(p.returncode == 0 and len(raw) <= MAX_BODY, "site helper unavailable")
        result = json_object(raw)
        require(result.get("trial") == self.request["trial"] and result.get("phase") == phase
                and result.get("action") == action and result.get("status") == "ok",
                "site phase lacks a bound observation or authorization")
        return result

    def fixture(self, phase, *, cross=False, anonymous=False, same_as=None):
        value = self.helper("fixture", phase).get("fixture")
        require(isinstance(value, dict) and valid_id(value.get("post")), "invalid fixture post")
        origin = self.cfg["origins"].get(value.get("origin"))
        require(isinstance(origin, dict), "fixture origin missing")
        stack = origin.get("stack")
        require(stack in STACKS and ((stack != self.target) if cross else (stack == self.target)),
                "fixture stack differs from the scenario role")
        pin = self.pins[stack]
        require(origin.get("head") == pin["head"] and origin.get("tree") == pin["tree"]
                and token(origin.get("receipt")), "fixture deployment pin mismatch")
        if value.get("origin") == stack:
            require(origin["receipt"] == self.deployments[stack]["receipt"], "default deployment receipt mismatch")
        auth = value.get("authorization")
        require((anonymous and auth is None) or (not anonymous and isinstance(auth, str)
                and re.fullmatch(r"Bearer [A-Za-z0-9._~+/=-]{1,8192}", auth) is not None),
                "fixture must use the requested private session role")
        if same_as is not None:
            require(value["post"] == self.fixture_posts[same_as], "fixtures must use the same post")
        self.fixture_posts[phase] = value["post"]
        return value, loopback_origin(origin.get("url")), origin["receipt"]

    def control(self, phase, **fields):
        return self.helper("control", phase, **fields)

    def send(self, phase, *, mode="read", query="", cross=False, anonymous=False,
             fixture=None, trace=None, same_as=None):
        value, origin, deployment = fixture or self.fixture(
            phase, cross=cross, anonymous=anonymous, same_as=same_as)
        post = value["post"] if mode != "unsafe-id" else MAX_ID + 1
        path = f"/api/v2/posts/{post}"
        method = "GET"
        body = None
        if mode in {"read", "unsafe-id"}:
            path += "/revisions" + query
        elif mode in {"patch", "put"}:
            method = mode.upper()
            payload = value.get("payload")
            require(isinstance(payload, dict) and bool(payload)
                    and set(payload) <= {"content", "markdown", "media_ids"},
                    "fixture lacked the approved body or attachment edit")
            body = json.dumps(payload, ensure_ascii=False).encode()
            require(len(body) <= MAX_BODY, "fixture body exceeds limit")
        elif mode != "detail":
            raise Blocked("unsupported history business operation")
        trace = trace or str(uuid4())
        headers = {"Accept": "application/json", "Cache-Control": "no-cache", "X-Request-Id": trace}
        if value.get("authorization"):
            headers["Authorization"] = value["authorization"]
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = Request(origin + path, data=body, method=method, headers=headers)
        opener = build_opener(ProxyHandler({}), NoRedirect())
        started = utc()
        try:
            try:
                response = opener.open(req, timeout=60)
            except HTTPError as err:
                response = err
            with response:
                status, headers = response.status, response.headers
                raw = response.read(MAX_BODY + 1)
        except (URLError, TimeoutError, OSError, http.client.HTTPException):
            raise Blocked("isolated history HTTP observation unavailable") from None
        require(len(raw) <= MAX_BODY, "history response exceeds evidence limit")
        response_id = headers.get("x-request-id")
        try:
            result_data = json_object(raw)
        except (ValueError, Blocked):
            result_data = {}
        result = Result(status, headers, result_data, trace, response_id if token(response_id) else None)
        self.observations[phase] = {**result.receipt_detail(), "deployment": deployment,
                                    "post": post, "startedAt": started, "finishedAt": utc()}
        return result

    def held_request(self, name, *, mode="read", query="", second=None, peer_id=None, fixture=None):
        fixture = fixture or self.fixture(name)
        request_id = str(uuid4())
        binding = {"requestId": request_id, "post": fixture[0]["post"]}
        if peer_id is not None:
            binding["peerId"] = peer_id
        self.control(name + "-arm", **binding)
        with ThreadPoolExecutor(max_workers=2) as pool:
            request = pool.submit(self.send, name, mode=mode, query=query, fixture=fixture, trace=request_id)
            competitor = None
            try:
                self.control(name + "-waiting", **binding)
                if second is not None:
                    competitor = pool.submit(second)
                self.control(name + "-act", **binding)
            finally:
                self.control(name + "-release", **binding)
            response = request.result()
            return (response, competitor.result()) if competitor is not None else response

    def finish(self):
        result = self.helper("finish", self.request["case"], observations=self.observations,
                             supplementary=self.side)
        evidence = result.get("evidence")
        require(isinstance(evidence, dict), "no independent site receipts")
        keys = {}
        for field in self.request["measurements"]:
            keys.setdefault(field["source"], set()).add(field["key"])
        selected = {}
        for source, names in keys.items():
            record = evidence.get(source)
            if not isinstance(record, dict):
                continue
            values = self.http if source == "http" else record.get("values", {})
            if not isinstance(values, dict):
                continue
            selected[source] = {key: record.get(key) for key in (
                "binding", "trial", "complete", "receipt", "startedAt", "finishedAt")}
            selected[source]["values"] = {key: values[key] for key in names if key in values}
        return selected


def reader_matrix(t):
    roles = ("author", "scoped-reviewer", "wrong-scope-reviewer", "unrelated-reader", "anonymous", "revoked-token")
    results = [t.send("author")]
    results.extend(t.send(role, anonymous=role == "anonymous", same_as="author") for role in roles[1:])
    t.http.update(codes=[r.code for r in results],
                  deniedHistoryRows=sum(r.data.get("data") is not None for r in results[2:]),
                  privateNoStoreAll=all(r.no_store for r in results))


def continuation(first):
    marker = (first.data.get("meta") or {}).get("next_before_revision_no")
    numbers = first.numbers()
    return (f"?limit=2&before_revision_no={marker}"
            if first.code == 200 and (first.data.get("meta") or {}).get("has_next") is True
            and valid_id(marker) and numbers and numbers[-1] == marker else None)


def revoked_next_page(t):
    codes = []
    for change in ("hidden", "soft-deleted", "unassigned", "case-closed", "roster-revoked"):
        initial = t.send(change + "-first", query="?limit=2")
        query = continuation(initial)
        if query is None:
            codes.append("initial-page-missing")
            continue
        t.control(change + "-commit", post=t.fixture_posts[change + "-first"], firstRequestId=initial.trace)
        next_page = t.send(change + "-next", query=query, same_as=change + "-first")
        codes.append(next_page.code if next_page.data.get("data") is None and next_page.no_store
                     else "old-page-disclosed-or-cacheable")
    for phase in ("pool-wait-self", "pool-wait-unrelated", "in-flight-self", "in-flight-unrelated"):
        r = t.held_request(phase, query="?limit=2")
        t.side[phase] = {"code": r.code, "status": r.status, "requestId": r.trace}
    t.http.update(oldPageCodes=codes, afterPoolWaitRevokedCode=t.side["pool-wait-self"]["code"])
    # The site must correlate real cache telemetry to every request before supplying staleCacheHits.
    stats = t.control("cache-audit", requestIds=[r["requestId"] for r in t.observations.values()])
    if type(stats.get("staleCacheHits")) is int:
        t.http["staleCacheHits"] = stats["staleCacheHits"]


def ordinary_post_scope(t):
    t.http["codes"] = [t.send(phase).code for phase in ("group-post-id", "missing-post", "nonordinary-post")]


def descending_continuation(t):
    initial = t.send("first", query="?limit=2")
    query = continuation(initial)
    if query is None:
        t.http["revisionPages"] = [initial.numbers(), ["initial-page-missing"]]
        return
    append = t.send("append-from-other-stack", mode="patch", cross=True, same_as="first")
    probe = t.send("latest-after-append", query="?limit=1", same_as="first")
    final = t.send("next", query=query, same_as="first")
    observed = probe.numbers()
    prior = initial.numbers()
    append_seen = (append.code == 200 and observed and prior and valid_id(observed[0])
                   and valid_id(prior[0]) and observed[0] > prior[0])
    t.http.update(
        revisionPages=[prior, final.numbers()] if append_seen else [prior, ["append-not-observed"]],
        nextBefore=[(r.data.get("meta") or {}).get("next_before_revision_no", "missing") for r in (initial, final)],
        hasNext=[(r.data.get("meta") or {}).get("has_next", "missing") for r in (initial, final)],
    )


def full_lob_and_markdown(t):
    writes = [t.send("long-content", mode="patch"),
              t.send("replace-markdown", mode="put", same_as="long-content"),
              t.send("clear-markdown", mode="patch", same_as="long-content")]
    current = writes[-1].data.get("data")
    t.http["markdownClearedOnPost"] = all(r.code == 200 for r in writes) and isinstance(current, dict) and current.get("markdown") is None
    history = t.send("history", query="?limit=3", same_as="long-content")
    t.http["actorMetadataFields"] = (sum(len(row.keys() ^ METADATA) if isinstance(row, dict) else 1
                                         for row in history.rows)
                                     if history.code == 200 and len(history.rows) == 3 else "invalid-history-page")


def no_op_rollback_and_race(t):
    noop = t.send("same-content", mode="patch")
    attachment = t.send("attachment-only", mode="patch")
    rollback = t.held_request("abort-after-archive", mode="patch")
    primary = t.fixture("race-first")
    writer = t.fixture("race-second", same_as="race-first")
    other_id = str(uuid4())
    first, second = t.held_request("race-first", mode="patch", fixture=primary, peer_id=other_id, second=lambda: t.send(
        "race-second", mode="put", fixture=writer, trace=other_id))
    t.send("after-race", same_as="race-first")
    t.http.update(noopAttachmentRaceCodes=[r.code for r in (noop, attachment, first, second)],
                  rollbackRequestRefused=isinstance(rollback.code, int) and rollback.status >= 400)


def retention_utc_edge(t):
    by_zone = []
    for phase in ("utc-zone-a", "utc-zone-b"):
        fixture = t.fixture(phase)
        numbers = fixture[0].get("ageRevisionNos")
        require(isinstance(numbers, list) and len(numbers) == 3 and all(map(valid_id, numbers))
                and len(set(numbers)) == 3, "three distinct age fixtures required")
        page = t.send(phase, query="?limit=50", fixture=fixture)
        by_zone.append([n in page.numbers() for n in numbers] if page.code == 200 else ["invalid-history-page"])
    t.http["visibleByAge"] = by_zone[0] if by_zone[0] == by_zone[1] else by_zone
    t.control("purge-first")
    t.control("purge-second")
    r = t.send("edit-after-purge", mode="patch")
    page = t.send("history-after-purge", same_as="edit-after-purge")
    t.http["afterPurgeHttpCodes"] = [r.code, page.code]


def synchronous_erasure(t):
    t.control("approved-hard-delete")
    t.control("approved-erase")
    t.control("approved-erase-fault-after-delete")
    t.control("approved-erase-t25-absent")
    t.control("approved-erase-t25-recorded-missing")
    t.control("approved-erase-t25-alias")
    primary = t.fixture("edit-competing-with-erase")
    operator_id = str(uuid4())
    t.held_request("edit-competing-with-erase", mode="patch", fixture=primary,
                   peer_id=operator_id, second=lambda: t.control(
                       "approved-erase-competing", post=primary[0]["post"], operationId=operator_id))
    t.send("history-after-erasure", same_as="edit-competing-with-erase")


def readiness_and_rollout(t):
    t.http["historyWithIncompleteSchema"] = [
        t.send(phase).code for phase in ("missing-history-table", "missing-expiry-index", "missing-revision-counter")]
    t.http["t25ArchiveStates"] = [t.send(phase, mode="patch").code for phase in (
        "t25-absent", "t25-ready", "t25-recorded-missing", "t25-alias")]
    legacy = t.send("disabled-legacy-edit", mode="patch")
    detail = t.send("disabled-legacy-detail", mode="detail")
    t.http["legacyDefaultWorks"] = legacy.code == detail.code == 200
    t.control("observe-writers-ready")
    t.control("observe-explicit-migration-and-rerun")


def invalid_query(t):
    results = [t.send(name, query=query) for name, query in (
        ("duplicate-cursor", "?before_revision_no=2&before_revision_no=1"),
        ("unknown-parameter", "?invalid=1"), ("leading-zero", "?before_revision_no=01"))]
    results.append(t.send("unsafe-id", mode="unsafe-id"))
    results.append(t.send("limit-overflow", query="?limit=51"))
    t.control("arm-isolated-rate-limit")
    limited = t.send("rate-limited")
    t.http.update(invalidCodes=[r.code for r in results], throttledCode=limited.code,
                  privateNoStoreAll=all(r.no_store for r in [*results, limited]),
                  limitedHeaders=[key for key in RATE_HEADERS if limited.headers.get(key)])


CASES = {handler.__name__.replace("_", "-"): handler for handler in (
    reader_matrix, revoked_next_page, ordinary_post_scope, descending_continuation,
    full_lob_and_markdown, no_op_rollback_and_race, retention_utc_edge,
    synchronous_erasure, readiness_and_rollout, invalid_query,
)}


def accept_request(request):
    return (request.get("protocol") == "b21-observation/1" and request.get("group") == "history"
            and request.get("target") in STACKS and request.get("case") in HISTORY_IDS
            and all(token(request.get(k)) for k in ("run", "trial", "authority", "siteBinding"))
            and isinstance(request.get("vectorSha256"), str) and HEX.fullmatch(request["vectorSha256"])
            and isinstance(request.get("heads"), dict) and set(request["heads"]) == {request["target"]}
            and isinstance(request.get("deploymentReceipts"), dict)
            and set(request["deploymentReceipts"]) == {request["target"]}
            and isinstance(request.get("measurements"), list)
            and all(isinstance(f, dict) and set(f) == {"source", "key"} and token(f["key"])
                    and f["source"] in {"http", "oracle", "dml", "control", "admin"}
                    for f in request["measurements"]))


def main():
    request = None
    trial = None
    finished = False
    try:
        raw = sys.stdin.buffer.read(65537)
        require(len(raw) <= 65536, "observation request too large")
        request = json_object(raw)
        require(accept_request(request), "invalid history observation request")
        trial = Trial(request)
        trial.helper("prepare", request["case"])
        CASES[request["case"]](trial)
        evidence = trial.finish()
        reply = {"binding": request, "status": "observed", "evidence": evidence}
        finished = True
    except (Blocked, OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        reply = {"binding": request, "status": "blocked"}
    finally:
        if trial is not None and not finished:
            try:
                trial.helper("abort", request["case"], observations=trial.observations, supplementary=trial.side)
            except (Blocked, OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
                pass
    print(json.dumps(reply, separators=(",", ":")))


if __name__ == "__main__":
    main()
