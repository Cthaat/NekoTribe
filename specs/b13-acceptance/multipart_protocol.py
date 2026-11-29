"""Eight B1.3 protocol rows. The frozen parent owns invocation and receipts."""
import base64
import hashlib
import hmac
import json
import re
from pathlib import Path
from urllib.parse import parse_qsl, quote, urlencode, urlsplit
from uuid import UUID

from cross_read import Blocked, envelope, origin, require

CASES = frozenset({
    "sigv4", "cross-stack-object-keys", "zip-allowlist", "verify-bytes",
    "admission", "provider-parts", "store-binding", "store-down",
})
R3 = "4968b38d58bf231b8fe93e31eb4c2f7385b97d87"
INIT = "/api/v2/media/uploads/init"
PART = 8388608
SPEC = Path("specifications/scenarios")
OFFLINE = {"sigv4", "cross-stack-object-keys"}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def mac(key, value):
    return hmac.digest(key, value.encode(), "sha256")


def frozen_signing_check(report, fixture, case):
    path = case["expect"]["canonicalPath"]
    base = dict(parse_qsl(fixture["canonicalQuery"]))
    scope = "/".join((fixture["utc"][:8], fixture["region"], "s3", "aws4_request"))
    key = b"AWS4fixture"
    for item in scope.split("/"):
        key = mac(key, item)

    def expected(length, part):
        query = urlencode(sorted({**base, "partNumber": str(part)}.items()), quote_via=quote)
        canonical = "\n".join((
            "PUT", path, query, f"content-length:{length}\nhost:{fixture['host']}\n",
            "content-length;host", "UNSIGNED-PAYLOAD",
        ))
        canonical_hash = digest(canonical.encode())
        string_to_sign = "\n".join(("AWS4-HMAC-SHA256", fixture["utc"], scope, canonical_hash))
        return query, canonical_hash, mac(key, string_to_sign).hex()

    length, part = fixture["contentLength"], fixture["partNumber"]
    require(expected(length, part) == (fixture["canonicalQuery"], fixture["canonicalRequestSha256"],
                                      fixture["signature"]), "frozen signing formula")
    for name, size, number in (("baseline", length, part), ("changedLength", length + 1, part),
                               ("changedPart", length, part + 1)):
        query, canonical_hash, signature = expected(size, number)
        actual = urlsplit(report[name])
        require(actual.scheme == "https" and actual.netloc == fixture["host"] and
                actual.path == path and not actual.fragment and
                actual.query == query + "&X-Amz-Signature=" + signature,
                "exact public signing output for " + name)
        require(report[name + "CanonicalSha256"] == canonical_hash, "canonical digest for " + name)
        if name != "baseline":
            require(signature != fixture["signature"], "request mutation changes signature")


def offline_observe(site, heads, case, target, trace, run, trial, authority, receipts):
    scenario = case["id"]
    if receipts and receipts.is_file():
        rows = (json.loads(line) for line in receipts.read_text(encoding="utf8").splitlines())
        group = "full" if target == "rust" else "focused"
        row = next((r for r in rows if r.get("run") == run and r.get("stack") == target and
                    r.get("head") == heads[target] and r.get("group") == group), None)
        if row:
            trace["repositoryGroup"] = group
            trace["repositoryStatus"] = row["status"]
    offline = ((site or {}).get("multipartProtocol", {}).get("offline", {})
               .get(target, {}).get(scenario))
    if not offline or offline.get("head") != heads[target] or offline.get("authority") != R3 or \
            offline.get("run", run) != run or offline.get("trial", trial) != trial or \
            not offline.get("observationReceipt"):
        raise Blocked("exact backend fixture export missing; repository group is partial evidence")
    trace["phase"] = "public-vector"
    if scenario == "sigv4":
        spec = json.loads((authority / SPEC / "media-multipart.json").read_bytes())
        frozen_signing_check(offline["output"], spec["signingFixture"], case)
    else:
        require(offline.get("fixture") == case["given"], "exact frozen object-key input")
        output = offline["output"]
        axes = {"baseline", "month", "filename", "leaseEpoch", "endpointAlias"}
        require(set(output) == axes, "complete backend object-key mutation matrix")
        for axis in sorted(axes):
            require(output[axis] == case["expect"], "fixed object identities across " + axis)
    trace["phase"] = "done"


def endpoint(client, path, payload, status, code):
    response = client.post(path, data=payload, max_redirects=0, timeout=30000)
    require(response.status == status, "unexpected HTTP status " + str(response.status))
    body = response.json()
    inner = body.get("data") if isinstance(body, dict) else None
    require(isinstance(inner, dict) and body.get("error") is True and
            body.get("statusCode") == status and set(inner) == {"code", "message", "data", "meta"} and
            inner["code"] == code and inner["data"] is None and inner["meta"] is None and
            isinstance(inner["message"], str) and bool(inner["message"]),
            "frozen v2 error envelope")
    return response.status


def init_body(name, data, mime="image/png"):
    return {"file_name": name, "file_size": len(data), "sha256": digest(data),
            "mime_type": mime, "access_scope": "public"}


def api_client(pw, server, head):
    if not server or server.get("head") != head or not server.get("deploymentReceipt") or \
            not server.get("ownerToken") or not server.get("api") or \
            origin(server["api"]) != server["api"]:
        raise Blocked("missing pinned isolated API target, deployment receipt or owner token")
    return pw.request.new_context(base_url=server["api"], extra_http_headers={
        "Authorization": "Bearer " + server["ownerToken"], "Accept": "application/json",
    })


def begin(client, payload, size, trace):
    plan = envelope(client, INIT, payload, "upload initialized")
    require(plan["mode"] == "s3" and plan["part_size"] == PART and
            len(plan["parts"]) == (size + PART - 1) // PART, "bounded signed plan")
    uid = plan["upload_id"]
    require(isinstance(uid, str) and str(UUID(uid)) == uid and UUID(uid).version == 4,
            "canonical application upload ID")
    trace.setdefault("uploadIds", []).append(uid)
    return plan, "/api/v2/media/uploads/" + uid + "/complete"


def upload(storage, plan, data, bucket_origin):
    parts = []
    for number, item in enumerate(plan["parts"], start=1):
        url = item["url"]
        require(item["part_number"] == number and origin(url) == bucket_origin, "isolated PUT origin")
        payload = data[(number - 1) * PART:number * PART]
        require(payload, "nonempty synthetic part")
        response = storage.put(url, data=payload, max_redirects=0, timeout=60000)
        etag = response.headers.get("etag")
        require(200 <= response.status < 300 and isinstance(etag, str) and
                re.fullmatch(r'"[^"\r\n]+"', etag), "provider PUT and quoted receipt")
        parts.append({"part_number": number, "etag": etag})
    return {"parts": parts}


def media_state(cur, owner, upload_id):
    cur.execute("""SELECT s.media_id,s.staging_key,s.state,
             (SELECT COUNT(*) FROM n_media_assets a
              WHERE a.media_id=s.media_id AND a.owner_user_id=s.owner_id AND a.status='ready')
             FROM n_media_upload_sessions s WHERE s.upload_id=:upload_id AND s.owner_id=:owner""",
                upload_id=upload_id, owner=owner)
    rows = cur.fetchall()
    require(len(rows) == 1 and type(rows[0][0]) is int and rows[0][0] > 0, "owned session witness")
    return rows[0]


def no_public_objects(cur, site, storage, plan):
    uid = plan["upload_id"]
    media, stage, state, ready = media_state(cur, site["trialOwner"], uid)
    stem = f"b13/v1/{site['trialOwner']}/{media}/{uid}"
    require(stage == f"temp/{stem}/source" and state != "complete" and ready == 0, "no ready row")
    checks = [stage, *(f"posts/{stem}/{name}" for name in ("original", "thumb.jpg", "medium.jpg"))]
    for base in site["multipartProtocol"]["publicReadBases"]:
        for key in checks:
            response = storage.head(base.rstrip("/") + "/" + quote(key, safe="/"),
                                    max_redirects=0, timeout=15000)
            require(response.status in (400, 403, 404, 410), "public denial not observed for quarantine or final")
    return ready, state


def admission(api, cur, owner, tag, trace):
    payload = init_body(tag + ".png", b"fixture")
    missing_scope = {key:value for key,value in payload.items() if key != "access_scope"}
    upper = {**payload, "sha256": "A" * 64}
    malformed = (
        (INIT, {**payload, "unexpected": True}), (INIT + "?unexpected=1", payload),
        (INIT, missing_scope), (INIT, {**payload, "file_name": tag + "/bad.png"}),
        (INIT, {**payload, "alt_text": "a" * 501}), (INIT, upper),
    )
    trace["phase"] = "malformed-init"
    for path, body in malformed:
        endpoint(api, path, body, 400, 40001)
    cur.execute("SELECT COUNT(*) FROM n_media_assets WHERE owner_user_id=:owner AND file_name IN (:name,:slash)",
                owner=owner, name=payload["file_name"], slash=tag + "/bad.png")
    require(cur.fetchone()[0] == 0, "invalid init published no asset")
    trace["phase"] = "malformed-complete"
    size = PART + 1
    plan, path = begin(api, {**payload, "file_size": size}, size, trace)
    first, second = {"part_number": 1, "etag": '"a"'}, {"part_number": 2, "etag": '"b"'}
    examples = ([{**first, "part_number": 0}, second], [{**first, "etag": "a"}, second],
                [second, first], [first, first], [first])
    for parts in examples:
        endpoint(api, path, {"parts": parts}, 400, 40001)
    require(media_state(cur, owner, plan["upload_id"])[3] == 0, "invalid receipts published no asset")
    trace.update(examples=len(malformed) + len(examples), publishedRows=0)


def public_fixture_data(authority):
    fixtures = json.loads((authority / SPEC / "media-container-samples.json").read_bytes())["cases"]
    return {f["id"]: (base64.b64decode(f["base64"], validate=True), f["expected"]["mime"]) for f in fixtures}


def zip_allowlist(api, cur, storage, site, fixture, case, tag, trace):
    trace["observations"] = []
    for name, status in zip(case["given"]["samples"], case["expect"]["statuses"], strict=True):
        trace["phase"] = name
        data, mime = fixture[name]
        # The declared name/MIME look like ZIP for every case, including OOXML/ODF/JAR.
        plan, path = begin(api, init_body(tag + "-" + name + ".zip", data, "application/zip"), len(data), trace)
        receipt = upload(storage, plan, data, origin(site["s3Origin"]))
        if status == 200:
            asset = envelope(api, path, receipt, "media uploaded")
            live_id, _, state, ready = media_state(cur, site["trialOwner"], plan["upload_id"])
            require(asset["mime_type"] == mime and asset["file_size"] == len(data) and
                    asset["media_id"] == live_id and state == "complete" and ready == 1,
                    "classified subtype and committed ready asset")
        else:
            endpoint(api, path, receipt, status, 40001)
            ready, _ = no_public_objects(cur, site, storage, plan)
        trace["observations"].append({"fixture": name, "sha256": digest(data),
                                      "status": status, "readyRows": ready,
                                      "detectedMime": mime if status == 200 else None})


def verify_bytes(api, cur, storage, site, fixture, tag, trace):
    png = fixture["large-png"][0]
    bad = (("wrong SHA-256", png, "0" * 64), ("unknown magic named image.png", b"fixture text", None),
           ("large-jar named allowed.zip", fixture["large-jar"][0], None),
           ("malformed ZIP directory", fixture["large-zip"][0][:-2], None))
    trace["observations"] = []
    for name, data, expected_digest in bad:
        trace["phase"] = name
        filename, mime = (".zip", "application/zip") if "ZIP" in name or "jar" in name else (".png", "image/png")
        payload = init_body(tag + filename, data, mime)
        if expected_digest:
            payload["sha256"] = expected_digest
        plan, path = begin(api, payload, len(data), trace)
        receipt = upload(storage, plan, data, origin(site["s3Origin"]))
        endpoint(api, path, receipt, 400, 40001)
        ready, state = no_public_objects(cur, site, storage, plan)
        require(state == "rejected", "content-mismatch state")
        trace["observations"].append({"variant": name, "status": 400, "readyRows": ready, "visibleObjects": 0})
    # The signed PUT already binds length. A rejected PUT cannot prove the
    # completion-time assembled byte-count check.
    raise Blocked("needs isolated provider observation of wrong assembled size after valid part inventory")


def provider_parts(api, cur, storage, site, tag, trace):
    trace["phase"] = "valid-two-part-setup"
    data = bytes(PART) + b"b"
    plan, path = begin(api, init_body(tag + ".png", data), len(data), trace)
    receipt = upload(storage, plan, data, origin(site["s3Origin"]))
    first, second = receipt["parts"]
    require(first["etag"] != second["etag"], "distinct synthetic part ETags")
    trace["phase"] = "different-receipt-etag"
    endpoint(api, path, {"parts": [first, {**second, "etag": first["etag"]}]}, 409, 40901)
    require(media_state(cur, site["trialOwner"], plan["upload_id"])[3] == 0, "no ready row after inventory conflict")
    trace["observations"] = [{"variant": "different ETag", "status": 409, "readyRows": 0}]
    raise Blocked("needs isolated provider inventory witnesses for different part length and extra part")


def store_binding_control(pw, config, target, head, tag, trace):
    local = config.get("storeBindingLocal", {}).get(target)
    if not local or not local.get("localWithoutStoreIdReceipt"):
        raise Blocked("missing isolated local control, pinned recovery variants and provider-call witness")
    api = api_client(pw, local, head)
    trace["phase"] = "local-no-store-id"
    plan = envelope(api, INIT, init_body(tag + ".png", b"binding control"), "upload initialized")
    require(plan == {"mode":"local", "upload_path":"/api/v2/media"}, "local does not require S3 store ID")
    trace["localControl"] = True
    raise Blocked("needs pinned four store variants, corrupt-staging fixture and scoped zero-provider-call witness")


def observe(site, heads, case, target, trace, *, run, trial, authority, repository_receipts):
    scenario = case["id"]
    if scenario not in CASES:
        raise ValueError("case is outside multipart protocol coverage")
    if scenario in OFFLINE:
        return offline_observe(site, heads, case, target, trace, run, trial, authority,
                               repository_receipts)
    if not site or site.get("isolated") is not True:
        raise Blocked("missing isolated site")
    config = site.get("multipartProtocol", {})
    if scenario == "store-binding" and not config.get("storeBindingLocal", {}).get(target):
        raise Blocked("needs pinned recovery variants, corrupt-staging fixture, zero-provider-call witness and local control")
    from playwright.sync_api import sync_playwright

    tag = "b13-" + UUID(trial).hex
    if scenario == "store-binding":
        with sync_playwright() as pw:
            store_binding_control(pw, config, target, heads[target], tag, trace)
        return
    if scenario == "store-down":
        target_server = config.get("storeDown", {}).get(target)
        if not target_server or not target_server.get("unavailableS3Receipt"):
            raise Blocked("missing pinned isolated unavailable S3 control")
        with sync_playwright() as pw:
            api = api_client(pw, target_server, heads[target])
            trace["phase"] = "unavailable-s3-init"
            endpoint(api, INIT, init_body(tag + ".png", b"public fixture"), 503, 50301)
            trace.update(status=503, code=50301, localPlan=False, phase="done")
        return

    if not site.get("openSessionCleanupReceipt") or not site.get("readOnlyOracle") or \
            type(site.get("trialOwner")) is not int or site["trialOwner"] <= 0:
        raise Blocked("missing disposable upload namespace, owner or read-only Oracle witness")
    if scenario != "admission":
        if not site.get("s3Origin"):
            raise Blocked("missing approved isolated S3 origin")
        origin(site["s3Origin"])
    if scenario in {"zip-allowlist", "verify-bytes"}:
        bases = config.get("publicReadBases", [])
        if not bases or any(urlsplit(base).query or urlsplit(base).fragment for base in bases):
            raise Blocked("missing approved public storage route bases for visibility checks")
        approved = {origin(value) for value in site.get("publicReadOrigins", [])}
        if any(origin(base) not in approved for base in bases):
            raise Blocked("unapproved public storage origin")
    import oracledb

    with oracledb.connect(**site["readOnlyOracle"]) as db, sync_playwright() as pw:
        db.call_timeout = 15000
        cur = db.cursor()
        cur.execute("SELECT s.upload_id FROM n_media_upload_sessions s JOIN n_media_assets a "
                    "ON a.media_id=s.media_id WHERE 1=0")
        api = api_client(pw, site.get("servers", {}).get(target), heads[target])
        if scenario == "admission":
            admission(api, cur, site["trialOwner"], tag, trace)
        else:
            storage = pw.request.new_context()
            if scenario == "provider-parts":
                provider_parts(api, cur, storage, site, tag, trace)
            elif scenario == "zip-allowlist":
                zip_allowlist(api, cur, storage, site, public_fixture_data(authority), case, tag, trace)
            else:
                verify_bytes(api, cur, storage, site, public_fixture_data(authority), tag, trace)
    trace["phase"] = "done"
