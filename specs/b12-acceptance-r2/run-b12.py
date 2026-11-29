"""Item 23 B1.2 isolated batch. Runs only on an explicitly frozen manifest."""
from preflight import read_site, required
from r2_evidence import reusable, flutter_cases
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
BACKENDS = ("nuxt", "go", "rust")
CLIENTS = ("web", "flutter")
CLIENT_CASES = {"reconnect", "late-backend-response", "lifecycle-reads", "inflight-hints", "revoked-retry"}
MIXED_CASES = {"moderator-revoked", "invite-expiry", "delivery-isolation"}

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--mirror", type=Path, required=True)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--site", required=True, type=Path, help="public preflight receipt for this run")
    p.add_argument("--reuse-r1", type=Path, help="operator-verified R1 directory with equivalent tools and environment")
    args = p.parse_args()
    site = read_site(args.site, args.out.resolve().name)
    manifest = json.loads((HERE / "candidates.json").read_text())
    if manifest["status"] != "frozen":
        p.exit(2, "DRAFT: no checkout, commands or test dispatch. Wait for Home's pinned release.\n")
    out = args.out.resolve()
    out.mkdir(mode=0o700, parents=True, exist_ok=False)
    mirror = args.mirror.resolve()
    assets = HERE.parent / "b12-acceptance"
    backend_dir = assets / "drivers" / "backend"
    coverage = json.loads((backend_dir.parent / "backend-coverage.json").read_text())
    ui_dir = assets / "drivers" / "client"
    ui = json.loads((ui_dir.parent / "client-coverage.json").read_text())
    ui_partial = set(ui["client"]["partial"])
    ui_cases = set(ui["client"]["conditional"]) | ui_partial
    policy = json.loads((assets/"drivers"/"policy-coverage.json").read_text())
    broker_dir = assets / "drivers" / "broker"
    broker_modes = {row["id"]: row["mode"] for row in json.loads((broker_dir / "coverage.json").read_bytes())}
    interop_dir = assets / "drivers" / "interop"
    interop = json.loads((interop_dir / "coverage.json").read_bytes())
    backend_http = coverage["http"]
    partial_http = set(backend_http["partial"])
    bundled_http = set(backend_http["observable"] + backend_http["requiresWitness"]) | partial_http
    pins = {name: value[2] for name, value in manifest["trees"].items()}
    tree_ids = {}
    ledger = out / "receipts.jsonl"
    def record(group, state, **fields):
        with ledger.open("a") as f:
            f.write(json.dumps(dict(group=group, status=state, **fields), ensure_ascii=False) + "\n")
    def git(*items):
        return subprocess.check_output(["git", "--git-dir", str(mirror), *items], text=True,
                                       stderr=subprocess.DEVNULL).strip()
    def checkout(group, sha, ancestors, path):
        try:
            if not re.fullmatch("[0-9a-f]{40}", sha) or git("rev-parse", sha+"^{commit}") != sha:
                raise ValueError("unavailable input")
            for prior in ancestors:
                git("merge-base", "--is-ancestor", prior, sha)
            if git("rev-parse", sha+"^{tree}") != manifest["gitTrees"][group]:
                raise ValueError("tree differs from frozen manifest")
            git("worktree", "add", "--detach", str(path), sha)
            tree_ids[group] = git("rev-parse", sha+"^{tree}")
            record("checkout."+group, "PASS", head=sha, tree=tree_ids[group])
            return True
        except (OSError, ValueError, subprocess.SubprocessError):
            record("checkout."+group, "BLOCKED", reason="missing object, failed ancestry or checkout", head=sha)
            return False
    work = out / "trees"
    work.mkdir()
    ready = {n: checkout(n, sha, a, work/n) for n, (_, _, sha, a) in manifest["trees"].items()}
    formal = out/"formal"
    formal.mkdir()
    formal_ok = [checkout("formal-"+n, sha, [], formal/n) for n, sha in manifest["formal"].items()]
    def cmd(label, path, argv, available=True, env=None):
        reference = reusable(args.reuse_r1, manifest, label, argv) if available else None
        if reference:
            record(label,"PASS", origin="R1", reference=reference, command=argv, rc=0)
            return True
        if not available or not shutil.which(argv[0]):
            record(label,"BLOCKED",reason="missing prerequisite or tool", command=argv)
            return False
        try:
            with (out/(label+".log")).open("w") as log:
                result = subprocess.run(argv, cwd=path, stdout=log, stderr=subprocess.STDOUT,
                                        timeout=5400, env={**os.environ, **(env or {})})
            if label == "flutter.focused":
                per_case = flutter_cases(out/(label+".log"), out/"flutter-eight.json")
                if result.returncode == 0 and set(per_case.values()) != {"PASS"}:
                    record(label, "FAIL" if "FAIL" in per_case.values() else "BLOCKED",
                           rc=result.returncode, command=argv, reason="eight per-test outcomes required")
                    return False
            record(label,"PASS" if result.returncode==0 else "FAIL", rc=result.returncode, command=argv)
            return result.returncode==0
        except subprocess.TimeoutExpired:
            record(label,"FAIL",reason="timeout",command=argv)
        except OSError:
            record(label,"BLOCKED",reason="cannot start process",command=argv)
        return False
    for script in ("contracts","parity"):
        cmd("formal."+script,formal/"nuxt",["node","scripts/"+script+".mjs","check","--workspace-root",".."],all(formal_ok))
    for name, files in {
        "nuxt":["auth-token-vectors","realtime-subscription","unread-summary-http","unread-summary-cache"],
        "web":["unread-summary-client"]}.items():
        root=work/name
        deps=cmd(name+".deps",root,["yarn","install","--frozen-lockfile"],ready[name])
        cmd(name+".focused",root,["node","--experimental-transform-types","--test",
            *["tests/"+f+".test.mjs" for f in files]],deps)
        cmd(name+".typecheck",root,["yarn","typecheck"],deps)
        cmd(name+".full",root,["yarn","test"],deps)
    cmd("go.focused",work/"go",["go","test","-count=1","./internal/server"],ready["go"])
    cmd("go.full",work/"go",["go","test","-count=1","./..."],ready["go"])
    cmd("rust.focused",work/"rust",["cargo","test","--locked","--test","unread_summary_test"],ready["rust"])
    cmd("rust.full",work/"rust",["cargo","test","--locked"],ready["rust"])
    root=work/"flutter"
    deps=cmd("flutter.deps",root,["flutter","pub","get","--enforce-lockfile"],ready["flutter"])
    cmd("flutter.focused",root,["flutter","test","--dart-define=NEKOTRIBE_UNREAD_SUMMARY=true",
                               "--machine", "test/features/unread_summary_test.dart",
                               "test/features/group_manage_screen_test.dart"],deps)
    if not (out/"flutter-eight.json").exists():
        flutter_cases(out/"flutter.focused.log", out/"flutter-eight.json")
    cmd("flutter.full",root,["flutter","test"],deps)
    def live(group, target, case, requires):
        label=".".join([group,target,case["id"]])
        bundled = target in BACKENDS and (
            (group == "mode" and case["id"] in coverage["mode"]) or
            (group == "http" and case["id"] in bundled_http))
        policy_owned = group == policy["group"] and target in policy["targets"] and case["id"] in policy["cases"]
        broker_owned = group == "broker" and target in BACKENDS
        interop_owned = group == interop["group"] and target == interop["target"] and case["id"] in interop["cases"]
        ui_mode = group == "mode" and target in CLIENTS and case["id"] in ui["mode"]
        ui_target = group == "client" and target in {c+"-"+b for c in CLIENTS for b in BACKENDS}
        ui_owned = ui_mode or (ui_target and case["id"] in ui_cases)
        if ui_target and case["id"] in ui["client"]["needsBarrier"]:
            record(label,"BLOCKED",reason="no fixed client barrier adapter for this vector")
            return
        missing = [k for k in required(group,target,case["id"]) if site[k]["status"] != "attested"]
        if missing:
            record(label,"BLOCKED",reason="site prerequisites missing or unconfirmed",capabilities=missing)
            return
        if not all(ready[n] for n in requires):
            record(label,"BLOCKED",reason="required candidate checkout unavailable")
            return
        if bundled:
            if group == "mode" and case["id"] == "default" and "formal-"+target not in tree_ids:
                record(label,"BLOCKED",reason="formal mode comparison checkout unavailable")
                return
            if not shutil.which("node"):
                record(label,"BLOCKED",reason="backend adapter requires Node")
                return
            command = ["node", str(backend_dir/"backend-driver.mjs")]
        elif interop_owned:
            command = [sys.executable, str(interop_dir / interop["adapter"])]
        elif broker_owned:
            if not shutil.which("node"):
                record(label,"BLOCKED",reason="broker adapter requires Node")
                return
            command = ["node", str(broker_dir / "broker-driver.mjs")]
        elif policy_owned:
            if not shutil.which("node"):
                record(label,"BLOCKED",reason="policy adapter requires Node")
                return
            command = ["node", str(assets/policy["entry"])]
        elif ui_owned:
            command = [sys.executable, str(ui_dir/"client_ui.py")]
        else:
            record(label,"BLOCKED",reason="no integrated adapter for this group and case")
            return
        request=dict(group=group,target=target,case=case,heads=pins,trees=tree_ids,
                     checkouts=str(work),run=out.name)
        try:
            r=subprocess.run(command,input=json.dumps(request),text=True,
                             stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=600)
            report=json.loads(r.stdout)
            state=report["status"]
            if state not in ("PASS","FAIL","BLOCKED") or report["id"]!=label or report["run"]!=out.name:
                raise ValueError()
            if (r.returncode!={"PASS":0,"FAIL":1,"BLOCKED":2}[state] or
                not report.get("evidence") or not report.get("observed")):
                raise ValueError()
            if bundled or policy_owned or broker_owned:
                file = Path(report["evidence"]).resolve()
                if policy_owned and state == "PASS" and file.parent != out/"policy-evidence":
                    raise ValueError("unexpected policy evidence location")
                evidence = json.loads(file.read_text(encoding="utf-8"))
                if any(evidence.get(k) != report[k] for k in ("id","run","status","observed")):
                    raise ValueError("backend evidence does not match stdout")
                if evidence.get("head") != pins[target] or evidence.get("tree") != tree_ids[target]:
                    raise ValueError("backend evidence is from a different target")
                if broker_owned:
                    if evidence.get("contract") != pins["contract"] or evidence.get("vectorBlob") != "53c439e01e51e251a46edf0b2768ba23a2a0f9d9":
                        raise ValueError("broker evidence input mismatch")
                    if state == "PASS" and (file.parent != out/"broker-evidence" or broker_modes.get(case["id"]) not in ("product","conditional")):
                        raise ValueError("broker pass outside verified coverage")
                if policy_owned and state == "PASS":
                    phases = [step.get("phase") for step in evidence["steps"] if "committedAt" in step and "previous" in step]
                    if phases != ["granted","subset","empty","outside","missing","restored"]:
                        raise ValueError("incomplete policy rotation evidence")
                if state == "PASS" and group == "http" and case["id"] in partial_http:
                    raise ValueError("partial backend path cannot pass the whole case")
            if interop_owned:
                file = Path(report["evidence"]).resolve()
                if file.parent != out/"interop-evidence":
                    raise ValueError("unexpected interop evidence location")
                evidence = json.loads(file.read_bytes())
                if any(evidence.get(k) != report[k] for k in ("id","run","status","observed")) or evidence.get("heads") != pins or evidence.get("trees") != tree_ids:
                    raise ValueError("interop evidence identity mismatch")
                if len(evidence["trace"]) != report["observed"]["steps"]:
                    raise ValueError("interop trace length mismatch")
                if state == "PASS":
                    claim = file.parent / (case["id"] + ".claimed")
                    if not evidence["trial"] or claim.read_text() != evidence["trial"] or not any(t.get("phase") == "seal" for t in evidence["trace"]):
                        raise ValueError("missing linked trial evidence")
            if ui_owned:
                file = Path(report["evidence"]).resolve()
                if file.parent != out/"client-ui-evidence":
                    raise ValueError("unexpected device evidence location")
                evidence = json.loads(file.read_text(encoding="utf-8"))
                if any(evidence.get(k) != report[k] for k in ("id","run","status")) or evidence.get("heads") != pins:
                    raise ValueError("device evidence identity mismatch")
                if report["observed"] != {"reason":evidence["reason"],"steps":evidence["observations"]}:
                    raise ValueError("device observations differ from receipt")
                if state == "PASS" and ui_target and case["id"] in ui_partial:
                    raise ValueError("partial device journey cannot pass the whole case")
            record(label,state,observed=report["observed"],evidence=report["evidence"],rc=r.returncode)
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
            record(label,"FAIL",reason="invalid driver receipt, timeout or driver failure")
    for n in (*BACKENDS,*CLIENTS):
        for mode in ("default","enabled"):
            live("mode",n,{"id":mode},[n])
    for n in policy["targets"]:
        for cid in policy["cases"]:
            live(policy["group"],n,{"id":cid},[n])
    if ready["contract"]:
        directory=work/"contract"/"specifications"/"scenarios"
        for name,key,count in (("unread-summary","cases",22),("notification-websocket","brokerCases",24)):
            try:
                data=(directory/(name+".json")).read_bytes()
                if hashlib.sha1(b"blob "+str(len(data)).encode()+b"\0"+data).hexdigest() != manifest["vectorBlobs"][name]:
                    raise ValueError("vector bytes differ from frozen manifest")
                cases=json.loads(data)[key]
                if len(cases)!=count or len({c["id"] for c in cases})!=count: raise ValueError()
                record("vectors."+name,"PASS",count=count,sha256=hashlib.sha256(data).hexdigest())
            except (OSError,ValueError,TypeError,KeyError):
                record("vectors."+name,"BLOCKED",reason="expected frozen cases unavailable")
                continue
            for case in cases:
                cid=case["id"]
                if key=="brokerCases":
                    for n in BACKENDS: live("broker",n,case,[n])
                    continue
                if cid not in CLIENT_CASES:
                    for n in BACKENDS: live("http",n,case,[n])
                if cid in CLIENT_CASES|MIXED_CASES:
                    for client in CLIENTS:
                        for backend in BACKENDS:
                            live("client",client+"-"+backend,case,[client,backend])
                if cid in interop["cases"]:
                    live("interop","five-targets",case,[*BACKENDS,*CLIENTS])
    else: record("vectors.all","BLOCKED",reason="contract checkout unavailable: 22 summary and 24 broker cases")
    states=[json.loads(line)["status"] for line in ledger.read_text().splitlines()]
    print(json.dumps({state:states.count(state) for state in ("PASS","FAIL","BLOCKED")}))
    return 1 if "FAIL" in states else 2 if "BLOCKED" in states else 0

if __name__=="__main__":
    sys.exit(main())
