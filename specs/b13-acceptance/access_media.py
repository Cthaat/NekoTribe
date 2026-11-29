"""Five per-stack B1.3 cases, imported by the frozen run-b13.py."""
from contextlib import contextmanager
import hashlib
import json
from pathlib import Path
import re
import subprocess
import time
from uuid import UUID, uuid4

from cross_read import Blocked, Mismatch, origin, require

CASES = frozenset({"authentication", "owner-and-expiry", "private-bind", "rate-limit", "readiness"})
STACKS = {"nuxt", "go", "rust"}
INIT = "/api/v2/media/uploads/init"
TIMEOUT = dict(max_redirects=0, timeout=15000)
FRESH_MPU = "preStagedOpenWithReceipt"
QUOTA_HEADERS = ("ratelimit-limit", "ratelimit-remaining", "ratelimit-reset", "retry-after")


def need(condition, reason):
    if not condition:
        raise Blocked(reason)


def positive(value):
    return type(value) is int and 0 < value <= 9007199254740991


def uuid4_value(value):
    try:
        return UUID(value).version == 4 and str(UUID(value)) == value
    except (TypeError, AttributeError, ValueError):
        return False


def response_json(response):
    try:
        data = response.json()
    except ValueError:
        raise Mismatch("expected a JSON response") from None
    require(type(data) is dict, "expected a JSON object")
    return data


def error(response, status, code):
    require(response.status == status, f"expected HTTP {status}, got {response.status}")
    value = response_json(response)
    payload = value.get("data")
    require(value.get("error") is True and value.get("statusCode") == status and
            all(type(value.get(k)) is str for k in ("url", "statusMessage", "message")) and
            type(payload) is dict and type(payload.get("code")) is int and payload["code"] == code and
            type(payload.get("message")) is str and all(k in payload and payload[k] is None for k in ("data", "meta")),
            "v2 error transport")
    if status == 503:
        require(not re.search(r"ORA-\d+|DPI-\d+|SQLSTATE|X-Amz-Signature|Traceback|stack trace",
                              json.dumps(value), re.I), "dependency error exposed provider details")


def cache_policy(response):
    require({s.strip().lower() for s in response.headers.get("cache-control", "").split(",")}
            == {"private", "no-store"}, "private no-store")


def success(response, message=None):
    require(response.status == 200, f"expected success, got HTTP {response.status}")
    value = response_json(response)
    require(value.get("code") == 200 and isinstance(value.get("message"), str) and
            "data" in value and "meta" in value and value["meta"] is None, "v2 success envelope")
    if message:
        require(set(value) == {"code", "message", "data", "meta"} and
                value["message"] == message, "multipart success envelope")
        cache_policy(response)
    return value["data"]


class Trial:
    def __init__(self, site, heads, case, stack, trace, run, trial, pw):
        self.stack, self.case, self.trace = stack, case, trace
        self.context = dict(run=run, trial=trial, case=case["id"], target=stack, head=heads[stack])
        server = site["servers"][stack]
        self.base = server["api"]
        need(site.get("isolated") is True and server["head"] == heads[stack] and
             server.get("deploymentReceipt") and origin(self.base) == self.base,
             "isolated deployment, HTTPS origin and candidate receipt required")
        cfg = site.get("accessMedia", {})
        self.cfg = cfg.get("cases", {}).get(stack, {}).get(case["id"], {})
        self.tokens = {**self.cfg.get("tokens", {}), "owner":server["ownerToken"]}
        self.bridge = cfg.get("fixtureCommand")
        self.audit = Path(cfg.get("auditDir", ""))
        need(isinstance(self.bridge, list) and self.bridge and
             all(isinstance(x, str) for x in self.bridge) and Path(self.bridge[0]).is_absolute() and
             self.audit.is_absolute() and self.audit.is_dir(),
             "missing existing isolated controller or independent audit directory")
        self.pw = pw
        self.trace.update(phase="preflight", calls=[], observations=[])

    def record(self, phase, ref, checks=None):
        # Only scalar facts and explicitly checked counters are copied to the shared trace.
        endpoint = self.audit / (ref + "." + phase + ".json")
        deadline = time.monotonic() + 3
        while not endpoint.is_file() and time.monotonic() < deadline:
            time.sleep(.05)
        need(endpoint.is_file(), "missing independent witness: " + phase)
        raw = endpoint.read_bytes()
        doc = json.loads(raw)
        identity = dict(**self.context, ref=ref, phase=phase)
        need(all(doc.get(k) == v for k,v in identity.items()), "witness belongs to a different trial or request")
        facts = doc.get("facts")
        need(type(facts) is dict, "missing observed facts: " + phase)
        item = dict(phase=phase, ref=ref, sha256=hashlib.sha256(raw).hexdigest(), facts={})
        self.trace["observations"].append(item)
        for key, expected in (checks or {}).items():
            need(key in facts, "missing observed field: " + key)
            actual = facts[key]
            item["facts"][key] = {"expected":expected,
                                  "actual":actual if type(actual) in (bool,int) or actual == expected else "[unexpected]"}
            require(type(actual) is type(expected) and actual == expected, phase + " " + key)
        return facts

    def gate(self, phase, ref, **params):
        # The existing private fixture owner is the only process allowed to set
        # conditions, migrate schemas or prepare counters. No request retries.
        request = dict(**self.context, phase=phase, ref=ref, params=params)
        try:
            proc = subprocess.run(self.bridge, input=json.dumps(request), text=True, capture_output=True,
                                  timeout=150 if phase.startswith("apply-") else 25)
            result = json.loads(proc.stdout)
        except (OSError, ValueError, subprocess.SubprocessError):
            raise Blocked("fixture unavailable: " + phase) from None
        need(proc.returncode == 0 and type(result) is dict and result.get("available") is True and
             all(result.get(k) == v for k,v in request.items() if k != "params"),
             "unavailable or uncorrelated fixture: " + phase)

    def fixture(self, action, checks=None, **params):
        ref = str(uuid4())
        self.gate(action, ref, **params)
        return self.record(action, ref, checks)

    def credentials(self, actor):
        headers = {"Accept":"application/json", "Accept-Encoding":"identity"}
        if actor != "missing":
            token = self.tokens.get(actor)
            need(type(token) is str and token and not re.search(r"[\r\n]",token),
                 "missing private credential for " + actor)
            headers["Authorization"] = "Bearer " + token
        return headers

    def http(self, label, method, path, actor, payload=None, headers=None, arm=None):
        ref = str(uuid4())
        self.trace["phase"] = label
        if arm is not None:
            self.gate(arm, ref, actor=actor, operation=label)
            self.record(arm, ref, {"armed":True})
        request_headers = {"X-Request-ID":ref, "X-B13-Run":self.context["run"],
                           "X-B13-Trial":self.context["trial"], **(headers or {})}
        self.trace["calls"].append(dict(step=label, ref=ref, method=method, actor=actor))
        with disposable(self.pw.request.new_context(base_url=self.base,
                        extra_http_headers=self.credentials(actor))) as client:
            with disposable(client.fetch(path, method=method, headers=request_headers,
                            **({"data":payload} if payload is not None else {}), **TIMEOUT)) as response:
                self.trace["calls"][-1]["status"] = response.status
                captured = Captured(response, label, method)
        return captured, ref

    def seed(self, name):
        item = self.cfg.get("uploads", {}).get(name)
        need(type(item) is dict and uuid4_value(item.get("uploadId")), "missing seeded application upload")
        parts = item.get("parts")
        need(type(parts) is list and 0 < len(parts) <= 63 and all(
            type(p) is dict and set(p)=={"part_number","etag"} and
            type(p["part_number"]) is int and p["part_number"]==i and type(p["etag"]) is str and
            re.fullmatch(r'"[^"\r\n]+"',p["etag"]) for i,p in enumerate(parts,1)),
            "missing correct ordered part receipt")
        return item

    def complete(self, label, seed, actor="owner", arm=None, upload_id=None):
        path = f"/api/v2/media/uploads/{upload_id or seed['uploadId']}/complete"
        return self.http(label,"POST",path,actor,{"parts":seed["parts"]},arm=arm)

    def init(self, label, actor="owner", scope="public", arm=None):
        # Real byte expectations from the fixed black PNG in the handoff tree.
        return self.http(label,"POST",INIT,actor,{"file_name":"black.png","mime_type":"image/png",
            "access_scope":scope,"file_size":self.size,"sha256":self.digest},arm=arm)


class Captured:
    def __init__(self, response, label, method):
        self.status, self.headers = response.status,response.headers
        self.data = None
        if method == 'HEAD':
            self.data = response.body()
        elif label.startswith("content-") and response.status in (200,206):
            # Device fixture is a small frozen PNG. Avoid reading unexpected large content.
            if re.fullmatch(r"[0-9]{1,7}", self.headers.get("content-length","")) and int(self.headers["content-length"]) <= 65536:
                self.data = response.body()
        elif "json" in self.headers.get("content-type","").lower():
            self.data = response.body()

    def json(self):
        return json.loads(self.data or b"")


@contextmanager
def disposable(obj):
    try:
        yield obj
    finally:
        obj.dispose()


def observe(site, heads, case, target, trace, *, run, trial):
    need(target in STACKS and case["id"] in CASES and uuid4_value(run) and uuid4_value(trial),
         "wrong batch route or trial")
    from playwright.sync_api import sync_playwright, Error as PlaywrightError
    try:
        with sync_playwright() as pw:
            t = Trial(site,heads,case,target,trace,run,trial,pw)
            t.fixture("preflight", {"exclusiveFixture":True,"verifiedDeployment":True,"enabledMultipart":True,
                                    "independentAudit":True})
            data = Path(__file__).with_name("black.png").read_bytes()
            t.size, t.digest = len(data),hashlib.sha256(data).hexdigest()
            need(t.digest == "461028f5b2c7ccef4602439c641d1c7d0d5315f48f7f89cb1ffb5dc9ed9644de",
                 "fixed black PNG differs")
            t.data = data
            HANDLERS[case["id"]](t)
            trace["phase"] = "done"
    except (KeyError, TypeError, ValueError, OSError, PlaywrightError):
        raise Blocked("isolated dependency, fixture, or HTTP transport unavailable") from None

def authentication(t):
    e = t.case["expect"]
    seed = t.seed("authentication")
    t.fixture("credentials-ready", {"missingIsAnonymous":True,"credentialActuallyRevoked":True,
                 "prohibitedCredentialValid":True,"accountProhibited":True,FRESH_MPU:True})
    for actor in ("revoked","prohibited"):
        t.credentials(actor)
    for actor,status,code in zip(("missing","revoked","prohibited"),e["statuses"],e["codes"],strict=True):
        for operation in ("init","complete"):
            call = t.init if operation == "init" else lambda label,who:t.complete(label,seed,who)
            r,ref = call("authentication-"+operation,actor)
            t.record("request",ref,{"storageCalls":e["storageCalls"],"businessWrites":0,
                                     "credentialClass":actor,"admitted":True})
            error(r,status,code)


def owner_and_expiry(t):
    e = t.case["expect"]
    seed = t.seed("owner-and-expiry")
    t.credentials("other")
    t.fixture("owner-seed-ready",{FRESH_MPU:True,"twoDistinctUsers":True,
                                  "correctReceipt":True,"policyAllowsBoth":True})
    for probe,actor,arm,uid in (
        ("foreign-owner","other",None,None),
        ("unknown-v4","owner",None,str(uuid4())),
        ("exact-expiry","owner","arm-db-equality",None),
    ):
        # Unknown uses a locally generated v4. The request observer confirms
        # absence using the actual route UUID before counting the result.
        r,ref = t.complete(probe,seed,actor,arm,uid)
        checks = dict(providerReads=e["providerReads"],providerWrites=0,admitted=True)
        if probe == "exact-expiry":
            checks.update(ownerMatched=True,openAtLookup=True,dbNowMinusExpiresUs=0)
        elif probe == "foreign-owner":
            checks.update(ownerMatched=False,openAtLookup=True,beforeExpiry=True)
        else:
            checks.update(unknownApplicationUploadId=True)
        t.record("request",ref,checks)
        error(r,e["status"],e["code"])


def content(t,scope,stage,actor,path,allowed):
    for method,ranged in (("GET",False),("HEAD",False),("GET",True)):
        label = f"content-{scope}-{stage}-{method.lower()}" + ("-range" if ranged else "")
        r,ref = t.http(label,method,path,actor,headers={"Range":"bytes=0-7"} if ranged else None)
        if not allowed:
            t.record("request",ref,{"privatePolicyDenied":True,"providerReads":0})
            if method == "HEAD":
                require(r.status == 404 and not r.data,"denied HEAD status and empty body")
            else:
                error(r,404,40401)
            require("content-range" not in r.headers and "location" not in r.headers,
                    "denial reveals neither range nor location")
            continue
        require(r.status == (206 if ranged else 200),"private content status")
        cache_policy(r)
        require(r.headers.get("accept-ranges") == "bytes" and
                r.headers.get("content-disposition","").split(";")[0].lower() == "attachment" and
                r.headers.get("content-type","").split(";")[0].lower() == "image/png",
                "private content headers")
        length = 8 if ranged else t.size
        require(r.headers.get("content-length") == str(length),"private content length")
        if ranged:
            require(r.headers.get("content-range") == f"bytes 0-7/{t.size}","private content range")
        require(r.data == (b"" if method=="HEAD" else t.data[:length]),"private content bytes")


def private_bind(t):
    e = t.case["expect"]
    other = t.cfg.get("readerUserId")
    group = t.cfg.get("groupId")
    channel = t.cfg.get("channelId")
    need(all(positive(v) for v in (other,group,channel)) and t.cfg.get("disposableWrites") is True,
         "disposable group, channel and reader required")
    t.credentials("reader")
    t.credentials("outsider")
    # The post uses an account block. Finish the chat scope first so that
    # the block cannot change its starting visibility.
    for scope in reversed(t.case["given"]["scope"]):
        seed = t.seed(scope)
        t.fixture("private-seed-ready", {FRESH_MPU:True,"threeDistinctAccounts":True,"ownerCanBind":True,
                    "ownerCanRevoke":True,"readerWillSeeBoundResource":True,
                    "outsiderWillNotSeeBoundResource":True,"fixtureMatchesBlackPNG":True},scope=scope)
        r,ref = t.complete("complete-"+scope,seed)
        media = success(r,"media uploaded")
        require(type(media) is dict,"missing multipart projection")
        mid = media.get("media_id")
        require(positive(mid),"application media ID")
        path = e["public_url"].replace("{id}",str(mid))
        require(media.get("public_url")==path and "thumbnail_url" in media and
                media["thumbnail_url"] == e["thumbnail_url"] and not any(k in media for k in e["absent"])
                and media.get("file_size")==t.size and media.get("mime_type")=="image/png"
                and media.get("status")=="ready","private completion projection")
        t.record("request",ref,{"scope":scope,"privateOriginal":True,"derivativeObjects":0,
                                 "committedBindings":0})
        for actor in ("owner","reader","outsider"):
            content(t,scope,"unbound",actor,path,actor=="owner")
        if scope == "post":
            url = "/api/v2/posts"
            payload = {"content":"B13 private fixture","visibility":"mentioned","mention_user_ids":[other],
                       "media_ids":[mid]}
        else:
            url = f"/api/v2/chat/channels/{channel}/messages"
            payload = {"content":"B13 private fixture","media_ids":[mid]}
        r,ref = t.http("bind-"+scope,"POST",url,"owner",payload)
        success(r)
        t.record("request",ref,{"scope":scope,"bindingCommitted":True,"mediaId":mid})
        for actor in ("owner","reader","outsider"):
            content(t,scope,"bound",actor,path,actor!="outsider")
        if scope == "post":
            method,url,payload = "POST",f"/api/v2/users/me/blocks/{other}",None
        else:
            method,url,payload = "DELETE",f"/api/v2/groups/{group}/members/{other}",{"reason":"B13 fixture"}
        r,ref = t.http("revoke-"+scope,method,url,"owner",payload)
        success(r)
        t.record("request",ref,{"readerVisibilityRevoked":True,"ownerVisibilityRetained":True,
                                 "bindingRetained":True,"mediaId":mid})
        for actor in ("owner","reader","outsider"):
            content(t,scope,"revoked",actor,path,actor=="owner")


def rate_limit(t):
    e = t.case["expect"]
    seed = t.seed("rate-limit")
    t.fixture("rate-fixture-ready", {FRESH_MPU:True,"dedicatedIngressIP":True,"realRedis":True})
    for op in ("init","complete"):
        if op == "init":
            r,ref = t.init("rate-init",arm="arm-transfer-quota")
        else:
            r,ref = t.complete("rate-complete",seed,arm="arm-transfer-quota")
        facts = t.record("request",ref,{"tier":"transfer","admitted":False,"exhausted":True,
                                         "storageCalls":0,"sideEffects":e["sideEffects"],"businessDispatches":0})
        error(r,e["status"],e["businessCode"])
        limit,remaining = facts.get("limit"),facts.get("remainingMsAtDecision")
        need(positive(limit) and positive(remaining),"missing quota decision counts")
        require(bool(r.json()["data"]["message"].strip()),"nonempty throttle message")
        delay = (remaining + 999) // 1000
        expected = (limit,0,delay,delay)
        found = tuple(r.headers.get(key) for key in QUOTA_HEADERS)
        t.trace["calls"][-1].update(quota=list(found) if all(x and re.fullmatch(r"[0-9]{1,12}",x)
                                                          for x in found) else None,
                                     expectedQuota=list(expected),remainingMsAtDecision=remaining)
        require(found == tuple(map(str,expected)),"TierRateLimited four headers")


def checksums(facts):
    ledger = facts.get("ledger")
    need(type(ledger) is dict and bool(ledger) and all(type(k) is str and k and type(v) is str and
         re.fullmatch(r"[0-9A-Fa-f]{64}",v) for k,v in ledger.items()), "missing per-step migration ledger")
    return ledger


def readiness(t):
    e = t.case["expect"]
    faults = {"missing session table":"missing-session-table",
              "missing nullable column":"missing-nullable-column",
              "incompatible expiry index":"incompatible-expiry-index",
              "private T19 absent":"private-t19-absent"}
    for name in t.case["given"]["schema"]:
        fault = faults[name]
        t.credentials("owner")
        before = t.fixture("prepare-readiness",{"disposableSchema":True,"defect":fault,
                          "independentRequestDDLAudit":True},fault=fault)
        historical = checksums(before)
        scope = "post" if fault=="private-t19-absent" else "public"
        r,ref = t.init("readiness-before-"+fault,scope=scope)
        observed = t.record("request",ref,{"defect":fault,"requestDDL":e["requestDDL"],
                             "providerCalls":0,"businessWrites":0,"authenticatedAllowed":True})
        error(r,e["initialStatus"],e["code"])
        require(checksums(observed) == historical,"request changed migration ledger")

        first = t.fixture("apply-readiness-first",{"sameSchema":True,"administratorMigrationCLI":True,
                          "catalogReady":True,"exitCode":0},fault=fault)
        after1 = checksums(first)
        second = t.fixture("apply-readiness-second",{"sameSchema":True,"administratorMigrationCLI":True,
                           "catalogReady":True,"exitCode":0,"newSteps":e["secondApplyNewSteps"]},fault=fault)
        after2 = checksums(second)
        unchanged = all(after1.get(k)==v and after2.get(k)==v for k,v in historical.items())
        t.trace["observations"][-1]["ledgerComparison"] = dict(historicalSteps=len(historical),
            firstSteps=len(after1),secondSteps=len(after2),historicalChecksumsUnchanged=unchanged)
        require(unchanged == e["historicalChecksumsUnchanged"] and after1==after2,
                "explicit migration changed historical checksums or replay ledger")
        r,ref = t.init("readiness-after-"+fault,scope=scope)
        plan = success(r,"upload initialized")
        require(type(plan) is dict and plan.get("mode")=="s3" and uuid4_value(plan.get("upload_id")),
                "enabled init after admin repair")
        t.record("request",ref,{"requestDDL":e["requestDDL"],"readinessPassed":True,
                                "armedCleanupForOpenUpload":True})


HANDLERS = {"authentication":authentication,"owner-and-expiry":owner_and_expiry,
            "private-bind":private_bind,"rate-limit":rate_limit,"readiness":readiness}
