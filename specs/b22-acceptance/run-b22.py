"""Single B2.2 observation entry, with a read-only draft preflight."""

import argparse
from datetime import datetime, timezone
import hashlib
from itertools import product
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryFile
from uuid import uuid4

ROOT = Path(__file__).resolve().parent
TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}\Z")
STACKS = ("nuxt", "go", "rust")
MAX_RECEIPT = 256 * 1024


def read(path):
    return json.loads(path.read_bytes())


def hash_bytes(value):
    return hashlib.sha256(value).hexdigest()


def token(value):
    return isinstance(value, str) and TOKEN.fullmatch(value) is not None


def rows(coverage):
    if coverage["owners"] != {"search": "web", "thread": "flutter", "call": "go", "rollout": "shared"}:
        raise ValueError("B2.2 ownership differs")
    ids = {case["id"] for case in coverage["cases"]}
    if len(ids) != 17 or len(coverage["cases"]) != 17:
        raise ValueError("B2.2 vector IDs differ")
    for case in coverage["cases"]:
        pairs = [(check["source"], check["key"]) for check in case["checks"]]
        if len(pairs) != len(set(pairs)) or {source for source, _ in pairs} != set(case["evidence"]):
            raise ValueError("Invalid measurement keys for " + case["id"])
        for stack in STACKS:
            yield case, stack
        if case.get("cross"):
            for left, right in product(STACKS, repeat=2):
                if left != right:
                    yield case, f"{left}->{right}"


def pinned(path, pin):
    def git(*args):
        return subprocess.check_output(["git", "-C", str(path), *args], stderr=subprocess.DEVNULL).decode()
    try:
        return (git("rev-parse", "HEAD").strip() == pin["head"]
                and git("rev-parse", "HEAD^{tree}").strip() == pin["tree"]
                and not git("status", "--porcelain=v1", "--untracked-files=normal"))
    except (OSError, subprocess.SubprocessError):
        return False


def package_directory(group, files):
    directory = ROOT / "drivers" / group
    if directory.resolve() != directory or not files:
        return None
    members = list(directory.rglob("*"))
    if any(path.is_symlink() for path in members):
        return None
    actual = {path.relative_to(directory).as_posix() for path in members if path.is_file()}
    if actual != set(files) or any(hash_bytes((directory / name).read_bytes()) != digest for name, digest in files.items()):
        return None
    return directory


def driver_command(group, driver):
    if not driver or driver["entry"] not in driver["files"]:
        return None
    directory = package_directory(group, driver["files"])
    if not directory:
        return None
    executable = shutil.which({"node": "node", "python": "python3"}.get(driver["runtime"], ""))
    return [executable, str(directory / driver["entry"])] if executable else None


def window(evidence, opened, closed):
    try:
        start = datetime.fromisoformat(evidence["startedAt"].replace("Z", "+00:00"))
        end = datetime.fromisoformat(evidence["finishedAt"].replace("Z", "+00:00"))
        return opened <= start <= end <= closed
    except (AttributeError, TypeError, KeyError, ValueError):
        return False


def observe(command, request, case, args, opened):
    env = {**os.environ, "B22_SITE_FILE": str(args.site),
           "B22_AUTHORITY_TREE": str(args.authority), "B22_FORMAL_TREES": str(args.formal),
           "B22_CANDIDATE_TREES": str(args.trees),
           "B22_CANDIDATES_FILE": str(ROOT / "candidates.json"), "PYTHONDONTWRITEBYTECODE": "1"}
    with TemporaryFile() as output:
        result = subprocess.run(command, input=json.dumps(request).encode(), stdout=output,
                                stderr=subprocess.DEVNULL, env=env, cwd=ROOT, timeout=1200)
        output.seek(0)
        raw = output.read(MAX_RECEIPT + 1)
    if result.returncode or len(raw) > MAX_RECEIPT:
        raise ValueError("Observation process did not return a bounded receipt")
    reply = json.loads(raw)
    if reply.get("binding") != request or reply.get("status") not in ("observed", "blocked"):
        raise ValueError("Receipt does not bind to the trial")
    received = reply.get("evidence", {})
    missing, failed, receipts = [], [], {}
    closed = datetime.now(timezone.utc)
    for source, binding in request["sourceBindings"].items():
        evidence = received.get(source, {})
        if (evidence.get("binding") == binding and evidence.get("trial") == request["trial"]
                and evidence.get("complete") is True and token(evidence.get("receipt"))
                and window(evidence, opened, closed)):
            receipts[source] = evidence["receipt"]
    if len(set(receipts.values())) != len(receipts):
        raise ValueError("Independent sources returned the same receipt")
    for check in case["checks"]:
        source, key, expected = check["source"], check["key"], check["expected"]
        values = received[source].get("values", {}) if source in receipts else {}
        if key not in values:
            missing.append(f"{source}.{key}")
        elif json.dumps(values[key], sort_keys=True) != json.dumps(expected, sort_keys=True):
            failed.append(f"{source}.{key}")
    status = "FAIL" if failed else "BLOCKED" if missing or reply["status"] == "blocked" else "PASS"
    return {"status": status, "failedChecks": failed, "missingEvidence": missing, "evidence": receipts}


def main():
    parser = argparse.ArgumentParser()
    modes = parser.add_mutually_exclusive_group(required=True)
    for flag in ("plan", "preflight", "execute"):
        modes.add_argument("--" + flag, action="store_true")
    for flag in ("authority", "trees", "formal", "site", "out"):
        parser.add_argument("--" + flag, type=lambda value: Path(value).resolve())
    args = parser.parse_args()
    pins, coverage = read(ROOT / "candidates.json"), read(ROOT / "coverage.json")
    matrix = list(rows(coverage))
    if coverage["authority"] != pins["authority"]["head"]:
        parser.error("Coverage authority differs")
    if args.plan:
        print(json.dumps({"status": pins["status"], "owners": coverage["owners"],
                          "rows": [{"case": case["id"], "target": target, "group": case["group"]}
                                   for case, target in matrix]}))
        return 0
    if args.execute and (pins["status"] != "frozen" or coverage["status"] != "frozen"
                         or not all((args.authority, args.trees, args.formal, args.out))):
        parser.error("Execution requires a frozen handoff and fixed tree inputs")
    site = read(args.site) if args.site else {}
    driver_pins = pins.get("drivers", {})
    commands = {group: driver_command(group, driver_pins.get(group)) for group in coverage["owners"]}
    available = {group for group, command in commands.items() if command}
    if package_directory("shared", pins.get("sharedDrivers", {}).get("files", {})):
        available.add("shared")
    for group in commands:
        if not set(driver_pins.get(group, {}).get("dependsOn", [])) <= available:
            commands[group] = None
    if args.preflight:
        print(json.dumps({"status": pins["status"], "drivers": {group: bool(command) for group, command in commands.items()},
                          "isolatedSiteConfigured": site.get("isolated") is True, "observations": len(matrix),
                          "authorityPinned": pinned(args.authority, pins["authority"]) if args.authority else None,
                          "formalPinned": {stack: pinned(args.formal / stack, pin)
                                           for stack, pin in pins["formal"].items()} if args.formal else {},
                          "candidatesPinned": {stack: pinned(args.trees / stack, pin)
                                               for stack, pin in pins["candidates"].items()} if args.trees else {}}))
        return 0
    authority = pins["authority"]
    if not pinned(args.authority, authority) or any(
        hash_bytes((args.authority / path).read_bytes()) != digest["sha256"]
        for path, digest in authority["artifacts"].items()
    ):
        parser.error("Authority checkout differs")
    vector_file = read(args.authority / authority["vector"])
    if (vector_file["revision"] != coverage["vectorRevision"]
            or [case["id"] for case in vector_file["cases"]] != [case["id"] for case in coverage["cases"]]):
        parser.error("Authority vector list differs")
    vectors = {case["id"]: case for case in vector_file["cases"]}
    formal_ready = all(pinned(args.formal / stack, pin) for stack, pin in pins["formal"].items())
    candidates = pins["candidates"]
    ready = {stack for stack, pin in candidates.items() if pinned(args.trees / stack, pin)}
    run = str(uuid4())
    counts = dict.fromkeys(("PASS", "FAIL", "BLOCKED"), 0)
    with args.out.open("x", encoding="utf-8") as output:
        for case, target in matrix:
            group = case["group"]
            heads = {stack: candidates[stack]["head"] for stack in target.split("->")}
            item = {"run": run, "trial": str(uuid4()), "group": group, "case": case["id"], "target": target,
                    "authority": authority["head"], "heads": heads}
            missing = [f"{check['source']}.{check['key']}" for check in case["checks"]]
            observed = {"status": "BLOCKED", "reason": "Driver, candidate or site proof unavailable",
                        "missingEvidence": missing}
            deployment = {stack: site.get("deployments", {}).get(stack, {}) for stack in heads}
            if (commands[group] and site.get("isolated") is True and token(site.get("binding"))
                    and set(heads) <= ready and (group != "rollout" or formal_ready)
                    and all(proof.get("head") == heads[stack] and proof.get("tree") == candidates[stack]["tree"]
                            and token(proof.get("receipt")) for stack, proof in deployment.items())):
                bindings = {source: site.get("sourceBindings", {}).get(source) for source in case["evidence"]}
                bindings = {source: value for source, value in bindings.items() if token(value)}
                if bindings and len(set(bindings.values())) == len(bindings):
                    now = datetime.now(timezone.utc)
                    opened = now.replace(microsecond=now.microsecond // 1000 * 1000)
                    request = {**item, "protocol": "b22-observation/1", "openedAt": opened.isoformat(),
                               "vectorSha256": hash_bytes(json.dumps(vectors[case["id"]], sort_keys=True, ensure_ascii=False).encode()),
                               "siteBinding": site["binding"], "deploymentReceipts": {stack: proof["receipt"] for stack, proof in deployment.items()},
                               "sourceBindings": bindings,
                               "measurements": [{"source": check["source"], "key": check["key"]}
                                                for check in case["checks"] if check["source"] in bindings]}
                    try:
                        observed = observe(commands[group], request, case, args, opened)
                    except (OSError, ValueError, AttributeError, subprocess.SubprocessError):
                        observed = {"status": "BLOCKED", "reason": "Observation receipt unavailable or invalid",
                                    "missingEvidence": missing}
            counts[observed["status"]] += 1
            output.write(json.dumps({**item, **observed}) + "\n")
            output.flush()
    print(json.dumps({"run": run, "counts": counts}))
    return 1 if counts["FAIL"] else 2 if counts["BLOCKED"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
