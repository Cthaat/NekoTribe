"""B1.3 R3 witnessed recovery and reference cases for the single batch runner."""
import hashlib
import json
import re
import subprocess
from datetime import datetime
from pathlib import Path
from uuid import UUID

from cross_read import Blocked, require

STACKS = ("nuxt", "go", "rust")
JOINT = frozenset(("claim-race", "uncertain-commit", "expired-lease", "lease-deadline-order", "orphan-promotion"))
EACH = frozenset(("references-and-cleanup", "variant-alias-lock"))
CASES = JOINT | EACH
AUTHORITY = "4968b38d58bf231b8fe93e31eb4c2f7385b97d87"
FIXTURE = "461028f5b2c7ccef4602439c641d1c7d0d5315f48f7f89cb1ffb5dc9ed9644de"
ROLES = ("original", "thumb", "medium")
SUFFIX = ("original", "thumb.jpg", "medium.jpg")
PREFIXES = ("/upload/", "/uploads/", "/storage/")
HEX = re.compile(r"[0-9a-f]{64}")
UTC = re.compile(r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z")


def need(obj, key, kind):
    if not isinstance(obj, dict) or key not in obj or type(obj[key]) is not kind:
        raise Blocked("missing or malformed " + key + " witness")
    return obj[key]


def utc(obj, key):
    match = UTC.fullmatch(need(obj, key, str))
    if not match:
        raise Blocked("missing exact Oracle UTC for " + key)
    try:
        seconds = datetime.fromisoformat(match[1])
    except ValueError:
        raise Blocked("invalid Oracle UTC for " + key) from None
    return seconds, int((match[2] or "").ljust(9, "0"))


def http(data, status, code, media=None):
    response = need(data, "http", dict)
    require((need(response, "status", int), need(response, "code", int)) == (status, code),
            "HTTP and v2 code")
    if media is not None:
        require(need(response, "mediaId", int) == media, "response media identity")


def one_ready(data, media):
    require(need(data, "readyIds", list) == [media], "one reserved ready media row")


def none_ready(data):
    require(need(data, "readyIds", list) == [], "no ready media rows")


def no_calls(data, field):
    require(need(data, field, list) == [], "expected no " + field)


def receipt(data, field="receipt"):
    value = need(data, field, str)
    if not HEX.fullmatch(value):
        raise Blocked("receipt fingerprint required")
    return value


class Trial:
    def __init__(self, reply, request, trace, bindings, owner, store):
        for key in ("run", "trial", "case", "target", "heads", "fixtureSha256", "authority", "siteBinding"):
            if reply.get(key) != request[key]:
                raise Blocked("administrator receipt identity mismatch")
        if reply.get("status") != "observed":
            raise Blocked("administrator fault or witness capability unavailable")
        self.phases = iter(need(reply, "phases", list))
        self.trace, self.trial = trace, request["trial"]
        self.audit_ids = set()
        self.uploads, self.media_ids = set(), set()
        self.bindings, self.owner, self.store = bindings, owner, store

    def phase(self, name, stack, *sources):
        record = next(self.phases, None)
        if (not isinstance(record, dict) or record.get("name") != name
                or record.get("stack") != stack):
            raise Blocked("missing ordered stage " + name)
        proofs = need(record, "witnesses", dict)
        for source in sources:
            proof = need(proofs, source, dict)
            audit = need(proof, "id", str)
            if (not audit or audit in self.audit_ids or proof.get("trial") != self.trial
                    or proof.get("phase") != name or proof.get("binding") != self.bindings[source]):
                raise Blocked("incomplete or unbound " + source + " witness")
            if source == "storage" and proof.get("scope") != "trial-provider-egress":
                raise Blocked("storage witness must include all trial provider calls")
            self.audit_ids.add(audit)
        self.trace["phase"] = name
        self.trace["witnessedPhases"].append(name)
        return need(record, "data", dict)

    def new_upload(self, name, stack):
        data = self.phase(name, stack, "http", "oracle", "storage")
        http(data, 200, 200)
        session = need(data, "session", dict)
        require(need(session, "state", str) == "open", "fresh Oracle upload session")
        media, owner = need(session, "mediaId", int), need(session, "ownerId", int)
        upload = need(session, "uploadId", str)
        try:
            parsed = UUID(upload)
        except ValueError:
            require(False, "application upload ID")
        require(parsed.version == 4 and str(parsed) == upload and upload not in self.uploads
                and media > 0 and media not in self.media_ids and owner == self.owner
                and need(session, "storeId", str) == self.store, "fresh reserved identity and shared store")
        self.uploads.add(upload)
        self.media_ids.add(media)
        return Upload(media, owner, upload, receipt(data), self.store)

    def finish(self):
        if next(self.phases, None) is not None:
            raise Blocked("administrator provided unexpected stages")
        self.trace["phase"] = "done"


class Upload:
    def __init__(self, media, owner, upload, fingerprint, store):
        self.media, self.owner, self.upload, self.fingerprint = media, owner, upload, fingerprint
        self.store = store
        self.final_keys = dict(zip(ROLES, (f"posts/b13/v1/{owner}/{media}/{upload}/{end}"
                                          for end in SUFFIX), strict=True))

    def session(self, data, state):
        row = need(data, "session", dict)
        require(need(row, "state", str) == state and need(row, "mediaId", int) == self.media
                and need(row, "ownerId", int) == self.owner and need(row, "uploadId", str) == self.upload
                and need(row, "storeId", str) == self.store,
                "authoritative session and reserved identity")
        if state in ("complete", "verifying"):
            require(receipt(row) == self.fingerprint, "identical durable receipt")
        return row

    def attempt(self, data, same=True):
        require((receipt(data) == self.fingerprint) == same, "submitted receipt identity")

    def completed(self, data):
        self.attempt(data)
        http(data, 200, 200, self.media)
        one_ready(data, self.media)
        return self.session(data, "complete")

    def finals(self, data, *, matching=True):
        objects = need(data, "finals", dict)
        roles = set(objects)
        require(roles == set(ROLES) if matching else bool(roles) and roles <= set(ROLES),
                "observed expected final object roles")
        evidence = {}
        for role in roles:
            key = self.final_keys[role]
            item = need(objects, role, dict)
            upload = need(item, "sourceUploadId", str)
            source = need(item, "sourceSha256", str)
            owned = (upload, source) == (self.upload, FIXTURE)
            expected_dimensions = {"original": [1600, 800], "thumb": [320, 160], "medium": [1280, 640]}
            digest = receipt(item, "observedSha256")
            require(need(item, "key", str) == key and need(item, "metadataRole", str) == role
                    and receipt(item, "metadataSha256") == digest, "exact key and verified object bytes")
            if matching:
                require(owned and need(item, "dimensions", list) == expected_dimensions[role]
                        and need(item, "mime", str) == ("image/png" if role == "original" else "image/jpeg"),
                        "owned final object, type and dimensions")
                if role == "original":
                    require(digest == FIXTURE, "exact staged original bytes")
                else:
                    require(need(item, "transform", str) == "jpeg-v1", "preview provenance")
            evidence[role] = upload, source, digest
        if not matching:
            require(any(fields[:2] != (self.upload, FIXTURE) for fields in evidence.values()),
                    "foreign final object present")
        return evidence


def claim_race(t):
    u = t.new_upload("init", "go")
    paused = t.phase("go-claim-paused", "go", "control", "oracle")
    claim = u.session(paused, "verifying")
    require(need(claim, "epoch", int) > 0, "durable first epoch")
    none_ready(paused)
    other = t.phase("rust-contender", "rust", "http", "oracle", "control")
    u.attempt(other)
    http(other, 409, 40901)
    require(need(u.session(other, "verifying"), "epoch", int) == claim["epoch"], "no second claim")
    none_ready(other)
    winner = u.completed(t.phase("go-released", "go", "control", "http", "oracle"))
    require(need(winner, "epoch", int) == claim["epoch"], "original claimant commits its epoch")
    replay = t.phase("nuxt-replay", "nuxt", "http", "oracle", "storage")
    u.completed(replay)
    no_calls(replay, "providerCalls")
    changed = t.phase("changed-receipt", "nuxt", "http", "oracle", "storage")
    u.attempt(changed, same=False)
    http(changed, 409, 40901)
    one_ready(changed, u.media)


def uncertain_commit(t):
    for outcome in ("committed", "rolled-back"):
        u = t.new_upload(outcome + "-init", "go")
        fault = t.phase(outcome + "-lost-ack", "go", "control", "oracle", "storage")
        require(need(fault, "faultPoint", str) == "commit-ack"
                and need(fault, "transport", str) == "connection-lost"
                and need(fault, "actualCommit", str) == outcome, "both actual Oracle commit outcomes")
        no_calls(fault, "deleteCalls")
        u.session(fault, "complete" if outcome == "committed" else "verifying")
        if outcome == "committed":
            one_ready(fault, u.media)
        else:
            none_ready(fault)
        finals = u.finals(fault)
        result = t.phase(outcome + "-reconciled", "rust", "control", "http", "oracle", "storage")
        u.completed(result)
        require(u.finals(result) == finals, "reconciliation preserves verified finals")
        no_calls(result, "finalCreateCalls")
        no_calls(result, "deleteCalls")


def expired_lease(t):
    u = t.new_upload("init", "go")
    paused = t.phase("go-paused", "go", "oracle", "control")
    first = u.session(paused, "verifying")
    higher = t.phase("rust-takeover", "rust", "oracle", "control")
    second = u.session(higher, "verifying")
    require(need(second, "epoch", int) > need(first, "epoch", int)
            and utc(second, "oracleUtc") >= utc(first, "leaseUntil"), "expired lease and higher epoch")
    stale = t.phase("go-released-stale", "go", "control", "oracle", "storage")
    none_ready(stale)
    require(need(u.session(stale, "verifying"), "epoch", int) == second["epoch"], "stale release retains higher epoch")
    no_calls(stale, "finalCreateCalls")
    no_calls(stale, "deleteCalls")
    winner = u.completed(t.phase("rust-winner", "rust", "http", "oracle", "control"))
    require(need(winner, "epoch", int) == second["epoch"], "only the current epoch commits")
    deleted = t.phase("delete-committed", "rust", "http", "oracle")
    http(deleted, 200, 200)
    none_ready(deleted)
    no_calls(deleted, "assetIds")
    replay = t.phase("replay-deleted", "nuxt", "http", "oracle", "storage")
    u.attempt(replay)
    http(replay, 404, 40401)
    none_ready(replay)
    no_calls(replay, "assetIds")
    no_calls(replay, "deleteCalls")
    no_calls(replay, "finalCreateCalls")


def lease_deadline_order(t):
    open_upload = t.new_upload("open-init", "go")
    expired = t.phase("open-at-expiry", "rust", "http", "oracle", "storage", "control")
    http(expired, 404, 40401)
    open_upload.attempt(expired)
    open_row = open_upload.session(expired, "open")
    require(utc(open_row, "oracleUtc") == utc(open_row, "expiresAt"), "exact open deadline")
    no_calls(expired, "providerCalls")
    no_calls(expired, "newPartUrls")
    u = t.new_upload("verifying-init", "go")
    paused = t.phase("claimed-before-expiry", "go", "oracle", "control")
    first = u.session(paused, "verifying")
    require(utc(first, "claimAt") < utc(first, "expiresAt") < utc(first, "leaseUntil"), "claim and deadline order")
    for phase, same in (("identical-live-lease", True), ("different-after-expiry", False)):
        data = t.phase(phase, "rust", "http", "oracle", "control", "storage")
        u.attempt(data, same)
        http(data, 409, 40901)
        row = u.session(data, "verifying")
        now, expiry = utc(row, "oracleUtc"), utc(first, "expiresAt")
        require(expiry <= now < utc(first, "leaseUntil") and (not same or now == expiry),
                "expired session while claim is live")
        no_calls(data, "providerCalls")
        no_calls(data, "newPartUrls")
    sweep = t.phase("sweep-live-claim", "multi-stack", "control", "oracle", "storage")
    require(need(u.session(sweep, "verifying"), "epoch", int) == first["epoch"], "sweep preserves live epoch")
    no_calls(sweep, "deleteCalls")
    no_calls(sweep, "abortCalls")
    no_calls(sweep, "newPartUrls")
    race = t.phase("lease-equality-race", "multi-stack", "control", "http", "oracle", "storage")
    entries = need(race, "attempts", list)
    require(len(entries) == 2 and {need(a, "stack", str) for a in entries} == {"go", "rust"},
            "both claimants observed")
    winners = []
    for attempt in entries:
        u.attempt(attempt)
        require(utc(attempt, "oracleUtc") == utc(first, "leaseUntil"), "exact lease equality")
        no_calls(attempt, "newPartUrls")
        if need(attempt, "claimed", bool):
            winners.append(attempt)
        else:
            http(attempt, 409, 40901)
    require(len(winners) == 1 and need(winners[0], "epoch", int) > need(first, "epoch", int),
            "exactly one higher epoch at equality")
    replay = t.phase("nuxt-replay", "nuxt", "http", "oracle", "storage")
    row = u.completed(replay)
    require(need(row, "epoch", int) == winners[0]["epoch"], "version of the committed claim")
    no_calls(replay, "newPartUrls")
    no_calls(replay, "providerCalls")


def orphan_promotion(t):
    for kind in ("matching", "foreign"):
        u = t.new_upload(kind + "-init", "go")
        fault = t.phase(kind + "-post-create-crash", "go", "control", "oracle", "storage")
        require(need(fault, "faultPoint", str) == "after-create-before-commit", "post-create crash")
        none_ready(fault)
        epoch = need(u.session(fault, "verifying"), "epoch", int)
        before = u.finals(fault, matching=kind == "matching")
        result = t.phase(kind + "-takeover", "rust", "http", "oracle", "storage", "control")
        u.attempt(result)
        if kind == "matching":
            row = u.completed(result)
        else:
            http(result, 503, 50301)
            none_ready(result)
            row = u.session(result, "verifying")
        require(need(row, "epoch", int) > epoch and u.finals(result, matching=kind == "matching") == before,
                "higher epoch preserves exact original and derivatives")
        no_calls(result, "finalCreateCalls")
        no_calls(result, "overwriteCalls")
        no_calls(result, "deleteCalls")
        no_calls(result, "newMediaIds")


def asset(data, owner):
    media = need(data, "mediaId", int)
    keys = need(data, "ownedKeys", dict)
    require(media > 0 and need(data, "ownerId", int) == owner and set(keys) == set(ROLES)
            and all(isinstance(key, str) and key.startswith("posts/") for key in keys.values())
            and len(set(keys.values())) == 3,
            "public ready asset with independently recorded exact keys")
    canonical = need(data, "publicUrl", str)
    require(bool(canonical) and canonical.split("?", 1)[0].endswith("/" + keys["original"]),
            "canonical original public URL")
    one_ready(data, media)
    return media, keys, canonical


def references_cleanup(t, target):
    media, keys, _ = asset(t.phase("fixture-ready", target, "http", "oracle", "storage"), t.owner)
    held = t.phase("delete-referenced", target, "http", "oracle", "storage", "control")
    require(media in need(held, "referencedMediaIds", list), "active reference")
    http(held, 409, 40901)
    one_ready(held, media)
    no_calls(held, "deleteCalls")
    failure = t.phase("post-commit-cleanup-fault", target, "http", "oracle", "storage", "control")
    require(need(failure, "actualCommit", str) == "committed"
            and utc(failure, "commitAt") <= utc(failure, "firstDeleteAt"), "confirmed commit before provider delete")
    none_ready(failure)
    no_calls(failure, "assetIds")
    require(need(failure, "referencedMediaIds", list) == [], "references removed")
    owned = set(keys.values())
    require(need(failure, "faultPoint", str) == "physical-delete"
            and need(failure, "providerRejectedDelete", bool), "observed post-commit provider fault")
    failed = need(failure, "failedDeleteKey", str)
    attempted = set(need(failure, "deleteCalls", list))
    require(failed in attempted <= owned, "fault only after an owned delete attempted")
    remaining = set(need(failure, "presentOwnedKeys", list))
    require(failed in remaining <= owned, "failed object remains for reconciliation")
    recovered = t.phase("owned-only-reconcile", target, "control", "oracle", "storage")
    retried = set(need(recovered, "deleteCalls", list))
    require(remaining <= retried <= owned, "retry covers outstanding owned keys exclusively")
    no_calls(recovered, "presentOwnedKeys")
    none_ready(recovered)
    no_calls(recovered, "assetIds")


def variant_alias_lock(t, target):
    for role in ROLES:
        for prefix in PREFIXES:
            name = role + "-" + prefix.strip("/")
            media, keys, canonical = asset(t.phase(name + "-ready", target, "http", "oracle", "storage"), t.owner)
            bind = t.phase(name + "-row-lock", target, "http", "control", "oracle", "storage")
            require(need(bind, "boundAlias", str) == prefix + keys[role]
                    and need(bind, "lockedMediaId", int) == media
                    and need(bind, "bindingCommitted", bool), "exact alias locks its source asset")
            require(need(bind, "storedUrl", str) == canonical
                    and need(bind, "deleteObservedWaiting", bool), "canonical binding and competing delete lock")
            http(bind, 409, 40901)  # response of the concurrent delete
            one_ready(bind, media)
            no_calls(bind, "deleteCalls")
    for name in ("historical-cover", "historical-list"):
        record = t.phase(name, target, "http", "oracle", "storage")
        media, keys, _ = asset(record, t.owner)
        http(record, 409, 40901)
        ref_key = need(record, "referenceKey", str)
        ref_url = need(record, "referenceUrl", str).split("?", 1)[0].split("#", 1)[0]
        require(need(record, "referenceMediaId", int) == media and ref_key in keys.values()
                and ref_url.endswith("/" + ref_key), "historical alias has the exact key")
        no_calls(record, "deleteCalls")
    for name in ("unpublished-sibling", "unrelated-prefix", "private"):
        data = t.phase(name, target, "http", "oracle", "storage")
        key, published = need(data, "candidateKey", str), need(data, "publishedKeys", list)
        require(need(data, "submittedAlias", str) in {prefix + key for prefix in PREFIXES},
                "controlled invalid alias input")
        if name == "private":
            require(key.startswith(("private/chat/", "private/post/"))
                    and need(data, "privateReady", bool), "real private fixture")
        elif name == "unpublished-sibling":
            require(key.endswith(("/thumb.jpg", "/medium.jpg", ".thumb.jpg", ".medium.jpg"))
                    and key not in published, "unpublished derivative candidate")
        else:
            require(key not in published and any(isinstance(p, str) and bool(p) and key.startswith(p) for p in published), "prefix-only collision")
        response = need(data, "http", dict)
        require(400 <= need(response, "status", int) < 500, "invalid alias denied")
        require(not need(data, "bindingCommitted", bool) and not need(data, "publishedKeyMatch", bool),
                "invalid alias has no published match or persisted binding")
        no_calls(data, "deleteCalls")


DRIVERS = {fn.__name__.replace("_", "-"): fn for fn in (
    claim_race, uncertain_commit, expired_lease, lease_deadline_order, orphan_promotion,
    references_cleanup, variant_alias_lock,
)}
DRIVERS["references-and-cleanup"] = DRIVERS.pop("references-cleanup")


def observe(site, heads, case, target, trace, *, run, trial):
    case_id = case["id"]
    if case_id not in CASES or (target != "multi-stack" if case_id in JOINT else target not in STACKS):
        raise Blocked("recovery scenario or target outside this module")
    if not isinstance(site, dict) or site.get("isolated") is not True:
        raise Blocked("isolated site required")
    deployed = need(site, "servers", dict)
    wanted = STACKS if case_id in JOINT else (target,)
    for stack in wanted:
        server = need(deployed, stack, dict)
        if server.get("head") != heads.get(stack) or not server.get("deploymentReceipt"):
            raise Blocked("pinned isolated deployment required")
    config = need(site, "recoveryReferenceWitness", dict)
    allowed = need(config, "approvedCases", list)
    if case_id not in allowed:
        raise Blocked("administrator has not approved this isolated scenario")
    bindings = need(config, "bindings", dict)
    sources = {"http", "control", "oracle", "storage"}
    if (set(bindings) != sources or any(not isinstance(value, str) or not value for value in bindings.values())
            or len(set(bindings.values())) != len(sources)):
        raise Blocked("independent HTTP, control, Oracle and storage witnesses required")
    owner, store = need(site, "trialOwner", int), need(site, "storeId", str)
    if owner <= 0 or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", store):
        raise Blocked("approved fixture owner and shared store required")
    path = Path(need(config, "executable", str))
    if not path.is_absolute() or not path.is_file():
        raise Blocked("protected local administrator driver unavailable")
    try:
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        raise Blocked("administrator driver inaccessible") from None
    if digest != need(config, "executableSha256", str):
        raise Blocked("administrator driver digest mismatch")
    fixture = Path(__file__).with_name("black.png")
    if not fixture.is_file() or hashlib.sha256(fixture.read_bytes()).hexdigest() != FIXTURE:
        raise Blocked("approved decodable black PNG unavailable")
    request = dict(run=run, trial=trial, case=case_id, target=target, authority=AUTHORITY,
                   heads={stack: heads[stack] for stack in wanted}, fixture=str(fixture),
                   trialOwner=owner, storeId=store,
                   fixtureSha256=FIXTURE, siteBinding=need(config, "siteBinding", str))
    if not request["siteBinding"]:
        raise Blocked("missing isolated site identity")
    try:
        process = subprocess.run([str(path)], input=json.dumps(request).encode(),
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=300,
                                 check=False)
        if process.returncode or len(process.stdout) > 1024 * 1024:
            raise Blocked("administrator could not supply bounded observations")
        reply = json.loads(process.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError):
        raise Blocked("administrator witness unavailable") from None
    if not isinstance(reply, dict):
        raise Blocked("administrator witness must be a JSON object")
    trace["witnessedPhases"] = []
    recorded = Trial(reply, request, trace, bindings, owner, store)
    if case_id in JOINT:
        DRIVERS[case_id](recorded)
    else:
        DRIVERS[case_id](recorded, target)
    recorded.finish()
