"""Single B2.1 acceptance entry for pinned contract, candidates and Oracle receipts."""
import argparse
import hashlib
import itertools
import json
import os
from pathlib import Path
import shutil
import subprocess
from uuid import uuid4

from b21_witness import Blocked, observe, preflight

HERE = Path(__file__).resolve().parent
STACKS = ("nuxt", "go", "rust")
SCENARIOS = {
    "bookmark": "specifications/scenarios/bookmark-collections.json",
    "history": "specifications/scenarios/post-revisions.json",
}
CHECKS = {
    "formal": {
        "contracts": ["node", "scripts/contracts.mjs", "check", "--workspace-root", "{formal}"],
        "parity": ["node", "scripts/parity.mjs", "check", "--workspace-root", "{formal}"],
    },
    "authority": {
        "strict-routes": ["node", "scripts/contracts.mjs", "check"],
        "bookmark-catalog": ["node", "scripts/bookmark-collections-schema-catalog.mjs", "--check"],
        "history-catalog": ["node", "scripts/post-revisions-schema-catalog.mjs", "--check"],
        "migration-plan": ["node", "scripts/migrate-db.mjs", "--plan"],
    },
    "nuxt": {
        "focused": ["node", "--test", "tests/post-markdown.test.mjs", "tests/startup-safety.test.mjs"],
        "typecheck": ["yarn", "typecheck"],
        "full": ["yarn", "test"],
    },
    "go": {
        "focused": ["go", "test", "-mod=readonly", "-count=1", "./internal/server", "-run", "Test(Bookmark|PostBookmark|PostRevision)"],
        "full": ["go", "test", "-mod=readonly", "./..."],
    },
    "rust": {"full": ["cargo", "test", "--locked"]},
}
FEATURES = {
    "bookmark-collections": ("bookmark-collections-schema-catalog.json", "t28-", 5),
    "post-revisions": ("post-revisions-schema-catalog.json", "b21-post-", 3),
}


def read(path):
    return json.loads(path.read_bytes())


def git(path, *args):
    return subprocess.check_output(["git", "-C", str(path), *args], stderr=subprocess.DEVNULL)


def pinned(path, pin):
    try:
        return (git(path, "rev-parse", "HEAD").decode().strip() == pin["head"]
                and ("tree" not in pin or git(path, "rev-parse", "HEAD^{tree}").decode().strip() == pin["tree"])
                and not git(path, "status", "--porcelain=v1", "--untracked-files=normal"))
    except (OSError, subprocess.SubprocessError):
        return False


def matrix(coverage):
    counts = {"bookmark": 11, "history": 10, "interop": 2}
    if set(coverage) != set(counts) or any(len(coverage[group]) != count for group, count in counts.items()):
        raise ValueError("configured scenario count drift")
    if len({case["id"] for cases in coverage.values() for case in cases}) != sum(counts.values()):
        raise ValueError("duplicate case ID")
    for group, cases in coverage.items():
        for case in cases:
            targets = STACKS if group != "interop" else (
                writer + "->" + reader for writer, reader in itertools.product(STACKS, repeat=2)
            )
            for target in targets:
                yield group, case, target


def authority_vectors(root, authority, coverage):
    if not pinned(root, authority):
        raise SystemExit("authority checkout must be clean and exact")
    for path, expected in authority["artifacts"].items():
        if hashlib.sha256((root / path).read_bytes()).hexdigest() != expected:
            raise SystemExit("authority bytes changed: " + path)
    result = {}
    for group, path in SCENARIOS.items():
        vectors = read(root / path)["cases"]
        if [case["id"] for case in vectors] != [case["id"] for case in coverage[group]]:
            raise SystemExit("authority vector ID/order mismatch: " + group)
        result.update((case["id"], case) for case in vectors)
    return result


def check_plan(log, authority_root):
    data = read(log)
    if data["mode"] != "offline-plan":
        return False
    for feature, (name, prefix, count) in FEATURES.items():
        catalog = read(authority_root / "specifications/requirements" / name)
        expected = {key: val for key, val in catalog["migrationChecksums"].items() if key.startswith(prefix)}
        matching = [row["steps"] for row in data["plan"] if row["feature"] == feature]
        if (len(expected) != count or len(matching) != 1 or len(matching[0]) != count or
                {step["id"]: step["checksum"] for step in matching[0]} != expected):
            return False
    return True


def append(out, row):
    out.write(json.dumps(row, ensure_ascii=False) + "\n")
    out.flush()


def repositories(args, manifest, ready, run, out):
    inputs = {"authority": args.authority, "formal": args.formal / "nuxt",
              **{stack: args.trees / stack for stack in STACKS}}
    pins = {"authority": manifest["authority"], "formal": manifest["formal"]["nuxt"],
            **manifest["candidates"]}
    formal_ready = all(pinned(args.formal / stack, pin) for stack, pin in manifest["formal"].items())
    states = []
    with (out / "repository.jsonl").open("x", encoding="utf-8") as receipts:
        for stack, groups in CHECKS.items():
            for group, command in groups.items():
                argv = [arg.replace("{formal}", str(args.formal)) for arg in command]
                row = {"run": run, "stack": stack, "group": group, "head": pins[stack]["head"], "command": argv}
                if stack == "formal":
                    row["heads"] = {name: pin["head"] for name, pin in manifest["formal"].items()}
                prep = args.prep / ("prepare-" + stack + ".rc") if args.prep and stack in STACKS else None
                deps_ready = prep is None or (prep.is_file() and prep.read_text().strip() == "0")
                if ((stack == "formal" and not formal_ready) or (stack in STACKS and stack not in ready)
                        or not deps_ready or not shutil.which(argv[0])):
                    row.update(status="BLOCKED", reason="missing tool, dependencies or clean pinned tree")
                else:
                    log = out / f"{stack}-{group}.log"
                    try:
                        with log.open("xb") as output:
                            env = {**os.environ, **({"CGO_ENABLED": "0"} if stack == "go" else {})}
                            result = subprocess.run(argv, cwd=inputs[stack], stdout=output,
                                                    stderr=subprocess.STDOUT, env=env, timeout=5400)
                        passed = result.returncode == 0 and (group != "migration-plan" or check_plan(log, args.authority))
                        row.update(status="PASS" if passed else "FAIL", rc=result.returncode)
                    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
                        row.update(status="FAIL", reason=type(exc).__name__)
                    if log.is_file():
                        row.update(log=log.name, logSha256=hashlib.sha256(log.read_bytes()).hexdigest())
                append(receipts, row)
                states.append(row["status"])
    return states


def counts(states):
    return {state: states.count(state) for state in ("PASS", "FAIL", "BLOCKED")}


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--plan", action="store_true")
    mode.add_argument("--preflight", action="store_true")
    mode.add_argument("--execute", action="store_true")
    for option in ("authority", "trees", "formal", "out", "site", "prep"):
        parser.add_argument("--" + option, type=lambda value: Path(value).resolve())
    args = parser.parse_args()
    manifest = read(HERE / "candidates.json")
    coverage = read(HERE / "coverage.json")
    rows = list(matrix(coverage))
    if args.plan:
        print(json.dumps({"status": manifest["status"], "repository": CHECKS,
                          "matrix": [(group, case["id"], target) for group, case, target in rows]}, indent=2))
        return 0
    try:
        site = read(args.site) if args.site else None
    except (OSError, ValueError):
        site = None
    if args.preflight:
        report = []
        for group, case, target in rows:
            row = {"group": group, "case": case["id"], "target": target}
            pins = manifest["candidates"]
            identity = {"group": group, "heads": {stack: pins[stack]["head"] for stack in target.split("->")}}
            try:
                preflight(site, identity, case, pins, driver=manifest.get("drivers", {}).get(group),
                          root=HERE, site_path=args.site)
                row["state"] = "READY_TO_ATTEMPT"
            except Blocked as exc:
                row.update(state="BLOCKED", reason=str(exc))
            report.append(row)
        print(json.dumps({"manifest": manifest["status"], "productRows": report}, ensure_ascii=False))
        return 0
    if manifest["status"] != "frozen" or any(not getattr(args, name) for name in ("authority", "trees", "formal", "out")):
        parser.exit(2, "A frozen handoff and fixed inputs are required.\n")
    vectors = authority_vectors(args.authority, manifest["authority"], coverage)
    eligible = {stack for stack in STACKS if pinned(args.trees / stack, manifest["candidates"][stack])}
    args.out.mkdir(mode=0o700, parents=True, exist_ok=False)
    run = str(uuid4())
    repo_states = repositories(args, manifest, eligible, run, args.out)
    product_states = []
    with (args.out / "receipts.jsonl").open("x", encoding="utf-8") as output:
        for group, case, target in rows:
            involved = target.split("->")
            row = {"run": run, "trial": str(uuid4()), "group": group, "case": case["id"],
                   "target": target, "authority": manifest["authority"]["head"],
                   "heads": {stack: manifest["candidates"][stack]["head"] for stack in involved}}
            try:
                if any(stack not in eligible for stack in involved):
                    raise Blocked("candidate clean checkout not available")
                driver = manifest.get("drivers", {}).get(group)
                row.update(observe(site, row, case, vectors.get(case["id"]), manifest["candidates"],
                                   driver=driver, root=HERE, site_path=args.site))
            except Blocked as exc:
                row.update(status="BLOCKED", reason=str(exc))
            except Exception as exc:
                row.update(status="FAIL", reason=type(exc).__name__ + "; inspect runner or private input")
            append(output, row)
            product_states.append(row["status"])
    print(json.dumps({"run": run, "product": counts(product_states), "repository": counts(repo_states)}))
    states = repo_states + product_states
    return 1 if "FAIL" in states else 2 if "BLOCKED" in states else 0


if __name__ == "__main__":
    raise SystemExit(main())
