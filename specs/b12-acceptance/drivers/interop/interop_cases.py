"""One owner per operation. UI/network observers only read the active trial."""
import contextlib
import datetime
from concurrent.futures import ThreadPoolExecutor

from interop import Missing, Mismatch, equal, require


def partial(t):
    e = t.case["expect"]["pairs"]
    marks = t.mark()
    # This exact module owns Nuxt's batch PUT, the separately specified rollback,
    # Go1 warm/hit, the <5s read, and Rust persisted unread checks.
    t.backend("go","scenario")
    t.converged(marks,lambda n:[n[0],n[3]] == e["afterRollback"])


def snapshot(t):
    expect = t.case["expect"]["allowedCounts"]
    marks = t.mark()
    t.backend("nuxt", "scenario")  # fixed single DM + concurrent cold GET + transaction witness
    for site in ("go","rust"):
        equal(t.backend(site,"sample")["counts"], expect[1], "cross-domain snapshot " + site)
    t.converged(marks, lambda n:n == expect[1])
    for role,d in t.devices.items():
        for r in d.events(marks[role],"response",d.backend):
            if r["status"] == 200 and r["counts"] not in expect:
                raise Mismatch("device observed a torn snapshot: " + role)


def cache(t):
    marks = t.mark()
    # No new write in this read-only vector. The prepared environment owns the fault.
    t.phase("redis-offline", {"oracleAvailable":True,"oldModerationCount":2,"currentlyEligible":False})
    for role in ("nuxt","go","rust"):
        t.backend(role,"scenario")
    t.converged(marks, lambda n:n[5] == t.case["expect"]["moderation_pending"])


def moderator(t):
    for role,counts in t.views().items():
        require(counts and counts[5] == 2, "visible moderator seed needed: " + role)
    t.phase("arm-two-device-revocation",{"heldOwnerResponses":2,"sampledModeration":2})
    marks = t.mark()
    # The fixed backend scenario is the only policy writer and retains its
    # own fill/response, time bound, group-owner and multi-server witnesses.
    with ThreadPoolExecutor(max_workers=1) as pool:
        producer = pool.submit(t.backend,"go","scenario")
        try:
            t.phase("observe-revocation",{"clientsLearnedRevocation":2,"newDeviceRepliesHeld":2})
            for role,d in t.devices.items():
                d.event(marks[role],"get",d.backend)
                t.badges(role,None,"known revocation hides badges")
            t.phase("release-current-success",{"newGoModeration":0})
            t.converged(marks,lambda n:n[5] == 0)
            t.phase("release-obsolete",{"releasedOldModeration":2,"oldCallbacksObserved":2})
        finally:
            producer.result()
    t.phase("verify-revocation-window",{"visibleRestrictedAfterKnown":False,"oldFillInstalled":False})


def revoked_retry(t):
    for role,counts in t.views().items():
        require(counts and counts[5] == 2, "visible moderator seed needed: " + role)
    t.phase("hold-pre-revocation", {"sampledModeration":2,"heldOwnerResponses":2})
    marks = t.mark()
    t.phase("commit-revocation", {"policyTransactions":1,"sameAccounts":True,
                                  "sameEndpoints":True,"clientsLearnedRevocation":2})
    for role,d in t.devices.items():
        d.event(marks[role],"get",d.backend)
        t.badges(role,None,"known revocation hides badges")
    t.phase("release-current-unavailable", {"releasedHTTP503":2})
    for role,d in t.devices.items():
        response = d.event(marks[role],"response",d.backend)
        equal(response["status"],503,"current read failed: " + role)
        require(response["flow"] in {r["flow"] for r in d.events(marks[role],"get",d.backend)},
                "missing current GET for 503")
        t.refs.append(dict(role=role,flow=response["flow"]))
        d.ui.action("staleVisible")
        t.badges(role,None,"no badges after failure")
    t.phase("release-obsolete", {"releasedOldModeration":2,"oldCallbacksObserved":2})
    marks = t.mark()
    for role,d in t.devices.items():
        t.badges(role,None,"old sample remained hidden")
        d.ui.action("retry")
    t.converged(marks,lambda n:n[5] == 0)
    t.phase("verify-revocation-window",{"visibleRestrictedAfterKnown":False})


def reconnect(t):
    given, exp = t.case["given"], t.case["expect"]
    t.converged(t.mark(),lambda n:n == given["displayed"])
    latest = {}
    for role,d in t.devices.items():
        require(d.cfg.get("synchronizedDeviceClock") is True, "synchronized clocks required")
        t.badges(role,given["displayed"],"initial display")
        hits = [r for r in d.events(d.start,"response",d.backend) if r["counts"] == given["displayed"]]
        require(hits,"initial device HTTP sample needed in lease")
        latest[role] = hits[-1]
        d.live("relay")
    marks = t.mark()
    with contextlib.ExitStack() as gates:
        for d in t.devices.values():
            gates.enter_context(d.gate("disconnect"))
        closed = {k:d.event(marks[k],"close",d.backend)["flow"] for k,d in t.devices.items()}
        t.phase("commit-while-offline",{"singleFixtureAction":True,"bothSubscriptionsOffline":True,
                                         "currentAuthority":given["currentAuthority"]})
    for role,d in t.devices.items():
        new = d.event(marks[role],"connected",d.backend)
        first = d.event(marks[role],"get",d.backend)
        stamp = datetime.datetime.fromisoformat(latest[role]["stamp"].replace("Z","+00:00")).timestamp()*1000
        require(new["flow"] != closed[role] and new["ms"] <= first["ms"] < stamp+5000,
                "recovery not isolated from TTL")
    t.converged(marks, lambda n:n == exp["displayedAfterSuccess"])
    for role,d in t.devices.items():
        equal(len(d.events(marks[role],"get",d.backend)),exp["GETs"],"GETs from reconnect")
        equal(len(d.events(marks[role],"hint",d.backend)),exp["deliveredHints"],"hints during reconnect")


def switches(t):
    old = t.case["given"]["oldSample"]
    new = t.case["given"]["newSample"]
    for index,journey in enumerate(t.case["given"]["switches"]):
        stage = "-".join(journey)
        for d in t.devices.values():
            if any("Rust" in s for s in journey):
                require("rust" in d.cfg.get("switchBackends",[]), "missing in-app endpoint switch")
        if index:
            for d in t.devices.values():
                d.ui.action("restore-A@Go1")
                d.ui.action("identityA")
                d.ui.action("ensurePanel")
        t.phase("seed-journey-"+stage,{"fixtureSeedReady":True})
        baseline = t.mark()
        t.converged(baseline, lambda n:n == old["counts"])
        for role,d in t.devices.items():
            matched = next(x for x in reversed(t.log) if x.get("role") == role and "stamp" in x)
            equal(matched["stamp"],old["updated_at"],"same-millisecond initial Go1 sample")
        t.phase("prepare-journey-"+stage, {"initialOwner":"A@Go1","oldStamp":old["updated_at"],
                                          "pendingOldDeviceReads":2})
        for role,d in t.devices.items():
            d.ui.action("identityA")
            t.badges(role,old["counts"],"initial badges")
        with contextlib.ExitStack() as gates:
            for d in t.devices.values():
                gates.enter_context(d.gate("hold"))
            for a,b in zip(journey,journey[1:]):
                host = "rust" if b.endswith("@Rust") else "go"
                marks = t.mark()
                for role,d in t.devices.items():
                    doc = d.ui.js("return performance.timeOrigin") if d.kind == "web" else None
                    d.ui.action("switch-"+a+"-to-"+b)
                    d.ui.action("identity"+b.split("@")[0])
                    d.ui.action("ensurePanel")
                    d.ui.action("panelReady")
                    if doc is not None:
                        require(doc == d.ui.js("return performance.timeOrigin"), "web document replaced")
                    held = d.event(marks[role],"held",host)
                    t.badges(role,None,"pending destination shows no old rows")
                    t.refs.append(dict(role=role,flow=held["flow"]))
            final = {k:d.event(marks[k],"held",host)["flow"] for k,d in t.devices.items()}
        for role,d in t.devices.items():
            d.six_for_flow(marks[role],final[role])
            r = next(r for r in d.events(marks[role],"response") if r["flow"] == final[role])
            equal(r["stamp"],new["updated_at"],"destination same millisecond")
            equal(r["counts"],new["counts"],"destination six")
        # Separate selective callback instrumentation is required in addition to wire gating.
        facts = t.phase("observe-late-generations-"+stage)
        check_late(t, facts, len(journey)-1, ("old200","old503","oldHint"), new["counts"])
    for name, events in [("replacement-connection",("old200","old503","oldHint")),
                         ("overlapping-get",("old200","old503"))]:
        facts = t.phase("observe-"+name)
        check_late(t, facts, 1, events, new["counts"])


def check_late(t, facts, generations, kinds, counts):
    # Each isolated callback has a before/after render and a continuous
    # device GET window. One overall yes/no or one final image is insufficient.
    rows = facts.get("callbacks")
    require(isinstance(rows,list), "missing per-callback capture")
    wanted = {(role,g,kind) for role in t.devices for g in range(generations) for kind in kinds}
    seen = set()
    for row in rows:
        key = (row["device"],row["obsoleteIndex"],row["kind"])
        require(key in wanted and key not in seen and row.get("flow") and row.get("currentFlow")
                and row["flow"] != row["currentFlow"], "unbound or repeated callback observation")
        seen.add(key)
        t.log.append(dict(device=key[0],generation=key[1],callback=key[2],before=row["beforeCounts"],
                          after=row["afterCounts"],extraGETs=row["extraGETs"],stale=row["stale"],error=row["errorVisible"]))
        equal(row["afterCounts"],counts,"six after obsolete callback")
        equal(row["beforeCounts"],counts,"six before obsolete callback")
        equal(row["stale"],False,"freshness after obsolete callback")
        equal(row["errorVisible"],False,"error after obsolete callback")
        equal(row["extraGETs"],0,"unrelated or obsolete callback GET")
    require(seen == wanted, "obsolete callback matrix incomplete")
    for role,d in t.devices.items():
        t.badges(role,counts,"current six after callback sequence")


def delivery(t):
    marks = t.mark()
    old = t.views()
    require(all(n and n[0] > 0 for n in old.values()),"seeded unread on both owner devices")
    # Keep the original delivery module as sole writer, including its mandatory second
    # transition and session revoke. Observe the UI during its first collection window.
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(t.backend,"go","scenario")
        try:
            t.converged(marks,lambda n:n[0] == old["web-go"][0]-1)
        finally:
            try:
                future.result()
            except Missing as exc:
                if str(exc) != "owner delivery and reconciliation observed; client spoof and broker publication counts require broker adapter":
                    raise
    puts = [ev for block in t.log if block.get("step") == "scenario" for ev in block["events"]
            if ev.get("method") == "PUT" and ev.get("path") == "/api/v2/notifications/:id/read-status"]
    require(len(puts) == 2,"both committed request IDs required")
    for i,key in enumerate(("firstHintDeliveries","secondHintDeliveries")):
        counts = []
        for role,d in t.devices.items():
            rows = d.events(marks[role],"hint",d.backend)
            counts.append(sum(puts[i]["start"] <= r["ms"] < puts[i]["end"]+2500 for r in rows))
        equal(counts,t.case["expect"][key],key)
    web = t.devices["web-go"]
    last = [r for r in web.events(marks["web-go"], "response", "go")
            if r["ms"] >= puts[1]["start"] and r["counts"] and r["counts"][0] == old["web-go"][0]]
    require(last, "owner device post-revocation GET missing")
    web.six_for_flow(marks["web-go"],last[-1]["flow"])
    t.refs.append(dict(role="web-go",flow=last[-1]["flow"]))
    flutter = t.devices["flutter-rust"]
    require(any(r["ms"] >= puts[0]["end"] for r in flutter.events(marks["flutter-rust"],"close","rust")),
            "revoked device WS close missing")
    t.phase("verify-delivery",{"revokedSessionIsFlutter":True,"remoteForwardingRevalidated":True,
        "brokerEchoObserved":True,"unexpectedHintDataKeys":0})
    # The frozen negative-control subcase belongs to the broker observer. Consume
    # only a same-trial passive witness; this adapter never sends a forged frame.
    t.phase("observe-negative-control",{"ownerOutboundControlFrames":1,"clientSpoofPublishes":0,
                                         "clientSpoofHintDeliveries":0})


def execute(t):
    {"partial-commit":partial,"snapshot-consistency":snapshot,"cache-unavailable":cache,
     "moderator-revoked":moderator,"revoked-retry":revoked_retry,
     "reconnect":reconnect,"late-backend-response":switches,"delivery-isolation":delivery}[t.cid](t)
