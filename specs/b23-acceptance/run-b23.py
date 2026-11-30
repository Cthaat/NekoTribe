"""Single B2.3 acceptance entry. Drafts permit plan and preflight only."""

import argparse
from datetime import datetime, timezone
import hashlib
from itertools import permutations
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory, TemporaryFile
from uuid import uuid4

ROOT = Path(__file__).resolve().parent
STACKS = ("nuxt", "go", "rust")
MAX_RECEIPT = 256 * 1024
TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}\Z")
METHODS = {"get", "post", "patch", "delete"}


def read(path):
    return json.loads(path.read_bytes())


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def token(value):
    return isinstance(value, str) and TOKEN.fullmatch(value) is not None


def git(path, *args):
    return subprocess.check_output(["git", "-C", str(path), *args], stderr=subprocess.DEVNULL)


def pinned(path, pin):
    if path is None or not pin:
        return False
    try:
        return (git(path, "rev-parse", "HEAD").decode().strip() == pin["head"]
                and git(path, "rev-parse", "HEAD^{tree}").decode().strip() == pin["tree"]
                and not git(path, "status", "--porcelain=v1", "--untracked-files=normal")
                and all(sha((path / name).read_bytes()) == digest
                        for name, digest in pin.get("artifacts", {}).items()))
    except (OSError, subprocess.SubprocessError):
        return False


def from_authority(pin, checkout, name):
    raw = ((checkout / name).read_bytes() if checkout else
           git(ROOT, "show", f"{pin['head']}:{name}"))
    if sha(raw) != pin["artifacts"][name]:
        raise ValueError(f"Authority bytes differ: {name}")
    return json.loads(raw)


def build_plan(pins, coverage, checkout):
    authority = pins["authority"]
    vector = from_authority(authority, checkout, authority["vector"])
    api = from_authority(authority, checkout, authority["api"])
    operations = sorted(f"{method.upper()} {path}" for path, item in api["paths"].items()
                        for method in item if method in METHODS)
    if (coverage["authority"] != authority["head"] or vector["revision"] != coverage["vectorRevision"]
            or tuple(vector["stacks"]) != STACKS or len(operations) != 8):
        raise ValueError("Authority revision or operation set differs")
    if [case["id"] for case in vector["cases"]] != [case["id"] for case in coverage["cases"]]:
        raise ValueError("Coverage must follow the authority IDs in order")
    result = []
    if len({case["id"] for case in vector["cases"]}) != 20 or len(vector["cases"]) != 20:
        raise ValueError("Expected 20 distinct authority vectors")
    vectors = {}
    for case, source in zip(coverage["cases"], vector["cases"]):
        vectors[case["id"]] = sha(json.dumps(source, sort_keys=True, ensure_ascii=False).encode())
        measurements = [(check["source"], check["key"]) for check in case["checks"]]
        covered = {item for check in case["checks"] for item in check["covers"]}
        if (case["scope"] != source["scope"] or case["group"] not in coverage["owners"]
                or covered != set(range(1, len(source["expect"]) + 1))
                or len(measurements) != len(set(measurements))
                or any(not token(provider) or not token(key) for provider, key in measurements)):
            raise ValueError(f"Incomplete authority mapping: {case['id']}")
        targets = {
            "each": STACKS,
            "ordered": tuple(f"{left}->{right}" for left, right in permutations(STACKS, 2)),
            "joint": ("joint",),
        }[case["scope"]]
        result.extend((case, target) for target in targets)
    return operations, result, vectors


def driver_command(group, driver):
    directory = ROOT / "drivers" / group
    if not driver or directory.resolve() != directory or not directory.is_dir():
        return None
    files = driver.get("files", {})
    entry = driver.get("entry")
    members = list(directory.rglob("*"))
    actual = {path.relative_to(directory).as_posix() for path in members if path.is_file()}
    if (entry not in files or any(path.is_symlink() for path in members) or set(files) != actual
            or any(sha((directory / name).read_bytes()) != digest for name, digest in files.items())):
        return None
    for path, digest in driver.get("shared", {}).items():
        file = (ROOT / path).resolve()
        if not file.is_relative_to(ROOT.parent) or not file.is_file() or sha(file.read_bytes()) != digest:
            return None
    runtime = {"node": "node", "python": "python3"}.get(driver.get("runtime"))
    executable = shutil.which(runtime) if runtime else None
    return [executable, str(directory / entry)] if executable else None


def pinned_files(files):
    try:
        return all((ROOT / name).is_file() and (ROOT / name).resolve().is_relative_to(ROOT)
                   and sha((ROOT / name).read_bytes()) == digest for name, digest in files.items())
    except OSError:
        return False


def window(receipt, opened, closed):
    try:
        start, end = (datetime.fromisoformat(receipt[key].replace("Z", "+00:00"))
                      for key in ("startedAt", "finishedAt"))
        return opened <= start <= end <= closed
    except (AttributeError, KeyError, TypeError, ValueError):
        return False


def judge(reply, request, checks, opened):
    if reply["binding"] != request or reply["status"] not in ("observed", "blocked"):
        raise ValueError("Unbound trial receipt")
    evidence = reply.get("evidence", {})
    closed = datetime.now(timezone.utc)
    accepted = {}
    for source, binding in request["sourceBindings"].items():
        proof = evidence.get(source, {})
        if (proof.get("binding") == binding and proof.get("trial") == request["trial"]
                and proof.get("complete") is True and token(proof.get("receipt"))
                and isinstance(proof.get("values"), dict) and window(proof, opened, closed)):
            accepted[source] = proof["receipt"]
    if len(set(accepted.values())) != len(accepted):
        raise ValueError("Independent sources returned one receipt")
    missing, failed = [], []
    for check in checks:
        source, key, expected = check["source"], check["key"], check["expected"]
        values = evidence[source]["values"] if source in accepted else {}
        if key not in values:
            missing.append(f"{source}.{key}")
        elif json.dumps(values[key], sort_keys=True) != json.dumps(expected, sort_keys=True):
            failed.append(f"{source}.{key}")
    status = "FAIL" if failed else "BLOCKED" if missing or reply["status"] == "blocked" else "PASS"
    return {"status": status, "missingEvidence": missing, "failedChecks": failed, "evidence": accepted}


def observe(command, request, checks, args, opened):
    env = {**os.environ, "B23_SITE_FILE": str(args.site), "B23_AUTHORITY_TREE": str(args.authority),
           "B23_MIGRATION_TREE": str(args.migration), "B23_FORMAL_TREES": str(args.formal),
           "B23_CANDIDATE_TREES": str(args.trees), "B23_CANDIDATES_FILE": str(args.run_pins),
           "PYTHONDONTWRITEBYTECODE": "1"}
    with TemporaryFile() as output:
        budget = 1950 if request["group"] == "rollout" else 1200
        result = subprocess.run(command, input=json.dumps(request).encode(), stdout=output,
                                stderr=subprocess.DEVNULL, env=env, cwd=ROOT, timeout=budget)
        output.seek(0)
        raw = output.read(MAX_RECEIPT + 1)
    if result.returncode or len(raw) > MAX_RECEIPT:
        raise ValueError("Observer did not return a bounded receipt")
    return judge(json.loads(raw), request, checks, opened)


def trial(item, case, command, args, pins, site, vector_sha):
    checks = case["checks"]
    missing = [f"{row['source']}.{row['key']}" for row in checks]
    blocked = {"status": "BLOCKED", "missingEvidence": missing}
    if not command:
        return {**blocked, "reason": "Pinned observer unavailable"}
    if case["id"] in pins["drivers"][case["group"]].get("pendingCases", ()):
        return {**blocked, "reason": "Observer revision pending for this scenario"}
    if site.get("isolated") is not True or not token(site.get("binding")):
        return {**blocked, "reason": "Private isolated site unavailable"}
    proofs = {stack: site.get("deployments", {}).get(stack, {}) for stack in item["heads"]}
    if any(proof.get("head") != pins["candidates"][stack]["head"]
           or proof.get("tree") != pins["candidates"][stack]["tree"]
           or not token(proof.get("receipt")) for stack, proof in proofs.items()):
        return {**blocked, "reason": "Candidate deployment proof unavailable"}
    if case["scope"] == "joint" and not token(site.get("jointBinding")):
        return {**blocked, "reason": "Joint database and catalog proof unavailable"}
    bindings = {source: site.get("sourceBindings", {}).get(source)
                for source in {row["source"] for row in checks}}
    bindings = {source: value for source, value in bindings.items() if token(value)}
    if not bindings or len(set(bindings.values())) != len(bindings):
        return {**blocked, "reason": "Independent observer bindings unavailable"}
    now = datetime.now(timezone.utc)
    opened = now.replace(microsecond=now.microsecond // 1000 * 1000)
    request = {**item, "protocol": "b23-observation/1", "openedAt": opened.isoformat(),
               "vectorSha256": vector_sha, "siteBinding": site["binding"],
               "deploymentReceipts": {stack: proof["receipt"] for stack, proof in proofs.items()},
               "sourceBindings": bindings,
               "measurements": [{key: check[key] for key in ("source", "key")}
                                for check in checks if check["source"] in bindings]}
    if case["scope"] == "joint":
        request["jointBinding"] = site["jointBinding"]
    try:
        return observe(command, request, checks, args, opened)
    except (AttributeError, KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError):
        return {**blocked, "reason": "Observation receipt unavailable or invalid"}


def main():
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group(required=True)
    for flag in ("plan", "preflight", "execute"):
        modes.add_argument("--" + flag, action="store_true")
    for flag in ("authority", "migration", "trees", "formal", "site", "out"):
        parser.add_argument("--" + flag, type=lambda value: Path(value).resolve())
    parser.add_argument("--scope")
    args = parser.parse_args()
    pins, coverage = read(ROOT / "candidates.json"), read(ROOT / "coverage.json")
    if args.scope:
        if args.scope not in pins["migration"]["catalogs"]:
            parser.error("Unknown B2.3 migration scope")
        pins["candidates"] = pins["candidateSets"][args.scope]
    if args.execute and (pins["status"] != "frozen" or coverage["status"] != "frozen"):
        parser.error("B2.3 draft cannot execute")
    try:
        operations, rows, vectors = build_plan(pins, coverage, args.authority)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.error(str(error))
    if args.plan:
        print(json.dumps({"status": pins["status"], "operations": operations, "owners": coverage["owners"],
                          "rows": [{"case": case["id"], "group": case["group"], "target": target}
                                   for case, target in rows]}))
        return 0
    site = read(args.site) if args.site else {}
    commands = {group: driver_command(group, pins["drivers"].get(group)) for group in coverage["owners"]}
    authority_ready = pinned(args.authority, pins["authority"]) if args.authority else None
    migration_ready = pinned(args.migration, pins["migration"]) if args.migration else None
    candidates = {stack: pinned(args.trees / stack, pins["candidates"].get(stack))
                  for stack in STACKS} if args.trees else {}
    formal = {stack: pinned(args.formal / stack, pin) for stack, pin in pins["formal"].items()} if args.formal else {}
    probes = pins["tools"]["routeInventory"]["probes"]
    route_probes = {stack: bool(probes.get(stack) and pinned_files(probes[stack]["files"]))
                    for stack in STACKS}
    composer = pins["tools"]["routeInventory"]["gateComposer"]
    gate_composer = pinned_files({composer["path"]: composer["sha256"]})
    pending_cases = [case for driver in pins["drivers"].values() for case in driver.get("pendingCases", ())]
    if args.preflight:
        required_sources = sorted({check["source"] for case, _ in rows for check in case["checks"]})
        print(json.dumps({"status": pins["status"], "observations": len(rows),
                          "drivers": {group: bool(command) for group, command in commands.items()},
                          "routeProbesPinned": route_probes, "gateComposerPinned": gate_composer,
                          "pendingObserverCases": pending_cases,
                          "authorityPinned": authority_ready, "migrationPinned": migration_ready,
                          "candidatesPinned": candidates, "formalPinned": formal,
                          "pendingCandidatePins": [stack for stack in STACKS if not pins["candidates"].get(stack)],
                          "unboundSources": [source for source in required_sources
                                             if not token(site.get("sourceBindings", {}).get(source))],
                          "isolatedSiteConfigured": site.get("isolated") is True}))
        return 0
    if not (args.out and authority_ready and migration_ready and all(candidates.values())
            and len(candidates) == len(STACKS) and len(formal) == 4 and all(formal.values())):
        parser.error("Execution requires the verified authority, migration, four formal and three candidate trees")
    if not all(route_probes.values()) or not gate_composer:
        parser.error("Execution requires the pinned native route probes and gate composer")
    if not args.scope or site.get("catalogScope") != args.scope:
        parser.error("Execution requires the approved catalog scope from the isolated site")
    run = str(uuid4())
    counts = dict.fromkeys(("PASS", "FAIL", "BLOCKED"), 0)
    with TemporaryDirectory(prefix="b23-acceptance-") as private, args.out.open("x", encoding="utf-8") as output:
        args.run_pins = Path(private) / "selected-candidates.json"
        args.run_pins.write_text(json.dumps(pins), encoding="utf-8")
        for case, target in rows:
            stacks = STACKS if target == "joint" else target.split("->")
            item = {"run": run, "trial": str(uuid4()), "group": case["group"], "case": case["id"], "scope": args.scope,
                    "target": target, "authority": pins["authority"]["head"], "migration": pins["migration"]["head"],
                    "heads": {stack: pins["candidates"][stack]["head"] for stack in stacks}}
            observed = trial(item, case, commands[case["group"]], args, pins, site, vectors[case["id"]])
            counts[observed["status"]] += 1
            output.write(json.dumps({**item, **observed}) + "\n")
            output.flush()
    print(json.dumps({"run": run, "counts": counts}))
    return 1 if counts["FAIL"] else 2 if counts["BLOCKED"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
