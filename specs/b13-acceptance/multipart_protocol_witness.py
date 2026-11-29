"""Validate the isolated operator's multipart HTTP, Oracle, provider and edge witnesses."""
import base64
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryFile
from uuid import UUID

from cross_read import Blocked, require

AUTHORITY = "4968b38d58bf231b8fe93e31eb4c2f7385b97d87"
PROTOCOL = "b13-multipart-observation/1"
LIMIT = 131072
PART = 8388608
VARIANTS = {
    "verify-bytes": ("wrong-assembled-size",),
    "provider-parts": ("wrong-part-length", "extra-part"),
    "store-binding": ("matching", "wrong-store", "missing-store", "wrong-case", "wrong-staging", "local"),
}
TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}", re.ASCII)
SHA = re.compile(r"[0-9a-f]{64}", re.ASCII)


def need(condition, reason):
    if not condition:
        raise Blocked(reason)


def field(record, key, kind):
    need(isinstance(record, dict) and type(record.get(key)) is kind, "missing " + key + " observation")
    return record[key]


def token(record, key):
    value = field(record, key, str)
    need(TOKEN.fullmatch(value) is not None, "invalid " + key + " observation ID")
    return value


def instant(record, key):
    value = field(record, key, str)
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise Blocked("invalid " + key + " observation time") from None
    need(parsed.utcoffset() is not None, "missing time zone for " + key)
    return parsed


def uuid4_value(value):
    try:
        parsed = UUID(value)
        return parsed.version == 4 and str(parsed) == value
    except (TypeError, ValueError, AttributeError):
        return False


def read_collector(config, request):
    path = Path(field(config, "executable", str))
    sha = field(config, "sha256", str)
    need(path.is_absolute() and path.is_file() and SHA.fullmatch(sha),
         "trusted pinned local multipart collector required")
    try:
        hasher = hashlib.sha256()
        with path.open("rb") as source:
            for block in iter(lambda: source.read(65536), b""):
                hasher.update(block)
        need(hasher.hexdigest() == sha, "multipart collector digest mismatch")
        with TemporaryFile() as output:
            completed = subprocess.run([str(path)], input=json.dumps(request).encode(),
                                       stdout=output, stderr=subprocess.DEVNULL,
                                       timeout=90, check=False)
            output.seek(0)
            payload = output.read(LIMIT + 1)
            need(completed.returncode == 0 and len(payload) <= LIMIT,
                 "multipart collector unavailable or oversized response")
        result = json.loads(payload)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        raise Blocked("multipart collector did not return a usable receipt") from None
    need(isinstance(result, dict) and result.get("status") == "observed" and
         all(result.get(key) == value for key, value in request.items()),
         "multipart collector evidence is not bound to this run, trial and deployment")
    return result


def witnesses(record, bindings, sources, context, window, seen):
    proofs = field(record, "witnesses", dict)
    for source in sources:
        observed = field(proofs, source, dict)
        audit = token(observed, "auditId")
        need(source in bindings and observed.get("sourceBinding") == bindings[source] and
             audit not in seen and all(observed.get(k) == v for k, v in context.items()),
             "missing independent request correlation for " + source)
        need(observed.get("coverageComplete") is True and instant(observed, "openedAt") <= window[0] and
             instant(observed, "closedAt") >= window[1], "incomplete " + source + " request window")
        if source == "provider":
            need(observed.get("scope") == "request-provider-egress", "full provider egress observation required")
        if source == "edge":
            need(observed.get("scope") == "trial-public-visibility", "public route observation required")
        if source == "oracle":
            need(observed.get("readOnly") is True, "read-only Oracle observation required")
        seen.add(audit)


def http(data, status, code, upload_id=None):
    reply = field(data, "http", dict)
    path = "/api/v2/media/uploads/" + (upload_id + "/complete" if upload_id else "init")
    require(field(reply, "status", int) == status and field(reply, "code", int) == code,
            "observed HTTP status or v2 business code")
    require(field(reply, "method", str) == "POST" and field(reply, "path", str) == path,
            "observed request uses the expected product operation")
    return reply


def session(data, owner, uploads, media_ids, fixture):
    row = field(data, "session", dict)
    media = field(row, "mediaId", int)
    uid = field(row, "uploadId", str)
    receipt = field(row, "receiptSha256", str)
    require(uuid4_value(uid) and uid not in uploads and media > 0 and media not in media_ids and
            field(row, "ownerId", int) == owner and SHA.fullmatch(receipt) is not None and
            receipt == field(row, "requestReceiptSha256", str), "fresh session, owner and exact submitted receipt")
    require(field(row, "expectedBytes", int) == fixture["bytes"] and
            field(row, "expectedSha256", str) == fixture["sha256"] and
            field(row, "scope", str) == "public", "admitted public isolated fixture identity")
    uploads.add(uid)
    media_ids.add(media)
    return row, f"temp/b13/v1/{owner}/{media}/{uid}/source"


def provider(data):
    storage = field(data, "provider", dict)
    count = field(storage, "calls", int)
    require(count >= 0, "valid provider call count")
    return storage, count


def wrong_assembled(data, case, row, canonical_stage):
    storage, calls = provider(data)
    require(calls > 0 and field(storage, "inventoryMatched", bool) and
            field(storage, "assembledByteCheckReached", bool), "valid inventory and observed assembled-body read")
    expected = field(storage, "declaredBytes", int)
    actual = field(storage, "observedAssembledBytes", int)
    require(expected == field(row, "expectedBytes", int) and expected > 0 and actual >= 0 and actual != expected and
            field(storage, "assembledKey", str) == canonical_stage, "wrong size observed on the admitted staging object")
    http(data, case["expect"]["status"], 40001, row["uploadId"])
    stem = f"b13/v1/{row['ownerId']}/{row['mediaId']}/{row['uploadId']}"
    expected_reads = [canonical_stage, *(f"posts/{stem}/{name}" for name in ("original", "thumb.jpg", "medium.jpg"))]
    checked = field(data, "visibilityCheckedKeys", list)
    require(all(isinstance(key, str) for key in checked) and sorted(checked) == sorted(expected_reads),
            "staging and all three prospective finals were probed")
    require(field(data, "readyIds", list) == [] and field(data, "visibleKeys", list) == [] and
            field(data, "oracleState", str) == "rejected", "bad bytes did not publish and session was rejected")
    return {"declaredBytes":expected, "observedAssembledBytes":actual,
            "providerCalls":calls, "visibilityProbes":len(checked)}


def inventory_conflict(data, name, case, row, canonical_stage):
    storage, calls = provider(data)
    require(calls > 0 and field(storage, "listPartsObserved", bool), "provider inventory recorded")
    submitted = field(storage, "submittedParts", list)
    listed = field(storage, "listedParts", list)
    planned = field(storage, "plannedBytes", list)
    planned_size = field(row, "expectedBytes", int)
    require(all(type(x) is int for x in submitted + planned) and submitted == [1, 2] and
            PART < planned_size <= 2 * PART and planned == [PART, planned_size - PART] and
            field(storage, "listedKey", str) == canonical_stage, "valid submitted two-part plan and stage")
    require(field(storage, "firstTwoETagsMatch", bool), "inventory fault isolated from ETag mismatch")
    sizes = [field(item, "bytes", int) for item in listed]
    parts = [field(item, "partNumber", int) for item in listed]
    require(all(size > 0 for size in sizes) and len(parts) == len(set(parts)),
            "observed distinct inventory entries")
    if name == "wrong-part-length":
        require(parts == [1, 2] and sizes != planned, "wrong provider length with no extra parts")
    else:
        require(parts[:2] == [1, 2] and sizes[:2] == planned and len(parts) > 2 and
                all(part > 2 for part in parts[2:]), "extra provider part with valid submitted inventory")
    http(data, case["expect"]["status"], case["expect"]["code"], row["uploadId"])
    require(field(data, "readyIds", list) == [], "inventory conflict produced no ready row")
    return {"submittedParts":len(submitted), "providerParts":len(parts),
            "plannedPartBytes":planned, "listedPartBytes":sizes, "providerCalls":calls}


def binding_case(data, name, case, row, expected_stage):
    persisted = case["given"]["persisted"]
    expected_store = dict(zip(VARIANTS["store-binding"][:4], case["given"]["configured"], strict=True))
    actual_store = data.get("configuredStore")
    wanted_store = expected_store.get(name, persisted)
    need("configuredStore" in data and (actual_store is None or isinstance(actual_store, str)),
         "configured store witness")
    require((actual_store or "") == wanted_store and field(row, "persistedStore", str) == persisted,
            "exact configured and persisted storage bindings")
    stage = field(row, "stagingKey", str)
    require(bool(stage) and (stage != expected_stage) == (name == "wrong-staging"), "intended staging identity")
    _, calls = provider(data)
    ready = field(data, "readyIds", list)
    if name == "matching":
        reply = http(data, 200, 200, row["uploadId"])
        require(calls > 0 and ready == [row["mediaId"]] and
                field(reply, "mediaId", int) == row["mediaId"], "matching store published the reserved asset")
    else:
        code = case["expect"]["bindingOrStagingMismatch"]
        http(data, code // 100, code, row["uploadId"])
        require(calls == case["expect"]["callsOnMismatch"] and ready == [],
                "mismatched binding stopped before all provider calls")
    return {"providerCalls":calls, "readyRows":len(ready)}


def frozen_fixture(authority, scenario):
    if scenario == "provider-parts":
        payload = bytes(PART) + b"b"
        fixture_id = "zero-first-part-ascii-b-last-part"
    else:
        path = authority / "specifications/scenarios/media-container-samples.json"
        samples = json.loads(path.read_bytes())["cases"]
        sample = next(item for item in samples if item["id"] == "large-png")
        payload = base64.b64decode(sample["base64"], validate=True)
        fixture_id = sample["id"]
    return {"id":fixture_id, "bytes":len(payload), "sha256":hashlib.sha256(payload).hexdigest()}


def observe_faults(site, heads, case, target, trace, *, run, trial, authority):
    scenario = case["id"]
    config = site.get("multipartProtocol", {}).get("faultWitness", {}).get(target, {})
    owner = site.get("trialOwner")
    need(type(owner) is int and owner > 0 and site.get("openSessionCleanupReceipt") and
         uuid4_value(run) and uuid4_value(trial), "isolated fixture owner, cleanup and run/trial identity required")
    deployments = field(field(config, "deploymentReceipts", dict), scenario, dict)
    bindings = field(config, "bindings", dict)
    expected_variants = VARIANTS[scenario]
    need(set(deployments) == set(expected_variants) and all(TOKEN.fullmatch(x) if isinstance(x, str) else False
         for x in deployments.values()), "expected variant-specific pinned deployment receipts required")
    fixture = frozen_fixture(authority, scenario)
    request = {"protocol": PROTOCOL, "authority": AUTHORITY, "run": run, "trial": trial,
               "case": scenario, "target": target, "head": heads[target], "ownerId": owner,
               "siteBinding": token(config, "siteBinding"), "variants": list(expected_variants),
               "deploymentReceipts": deployments, "fixture":fixture,
               "requestedAt": datetime.now(timezone.utc).isoformat()}
    reply = read_collector(config, request)
    records = field(reply, "observations", list)
    need(len(records) == len(expected_variants), "one observation is required for each variant")
    seen, req_ids, uploads, media_ids = set(), set(), set(), set()
    trace["faultObservations"] = []
    for name, record in zip(expected_variants, records, strict=True):
        request_id = token(record, "requestId")
        context = {**{k:request[k] for k in ("run", "trial", "case", "target", "head", "ownerId", "siteBinding")},
                   "variant":name, "requestId":request_id, "deploymentReceipt":deployments[name]}
        need(request_id not in req_ids and all(record.get(k) == v for k, v in context.items()),
             "ordered independent variant/request identity required")
        req_ids.add(request_id)
        window = instant(record, "requestStartedAt"), instant(record, "requestFinishedAt")
        need(instant(request, "requestedAt") <= window[0] < window[1] <= datetime.now(timezone.utc),
             "observations must come from this collector invocation")
        sources = ("http", "oracle", "provider", "edge") if scenario == "verify-bytes" else ("http", "oracle", "provider")
        data = field(record, "data", dict)
        if name == "local":
            witnesses(record, bindings, sources, context, window, seen)
            response = http(data, 200, 200)
            _, calls = provider(data)
            require("configuredStore" in data and data["configuredStore"] in ("", None) and
                    field(response, "plan", dict) == {"mode":"local", "upload_path":"/api/v2/media"} and
                    field(response, "requestedBytes", int) == fixture["bytes"] and
                    field(response, "requestedSha256", str) == fixture["sha256"] and
                    calls == 0 and field(data, "readyIds", list) == [] and field(data, "sessionRows", int) == 0,
                    "local control used no S3 binding, provider, upload session or published asset")
            metrics = {"providerCalls":calls, "readyRows":0, "sessionRows":data["sessionRows"]}
        else:
            row, stage = session(data, owner, uploads, media_ids, fixture)
            linked = {**context, "uploadId":row["uploadId"], "mediaId":row["mediaId"],
                      "receiptSha256":row["receiptSha256"]}
            witnesses(record, bindings, sources, linked, window, seen)
            if scenario == "verify-bytes":
                metrics = wrong_assembled(data, case, row, stage)
            elif scenario == "provider-parts":
                metrics = inventory_conflict(data, name, case, row, stage)
            else:
                metrics = binding_case(data, name, case, row, stage)
        trace["faultObservations"].append({"variant":name, "requestId":request_id,
                                            "evidenceId":token(record, "evidenceId"), **metrics})
    trace["phase"] = "done"
