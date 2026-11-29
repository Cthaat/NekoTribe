"""Read local R1 receipts and extract the eight focused Flutter test outcomes."""
import hashlib
import json
from pathlib import Path

R1_HANDOFF = "02fcdf9743bcb0ce8da41287e50ca1131f834d5f"
R1_UNCHANGED = {"web.focused", "web.full", "web.typecheck", "go.focused", "go.full",
                "rust.focused", "rust.full", "formal.contracts", "formal.parity"}

def reusable(directory, manifest, label, argv):
    if not directory or label not in R1_UNCHANGED:
        return None
    try:
        raw = (directory / "receipts.jsonl").read_bytes()
        rows = [json.loads(line) for line in raw.splitlines()]
        if len({r["group"] for r in rows}) != len(rows):
            return None
        index = {row["group"]:row for row in rows}
        targets = (["formal-" + n for n in manifest["formal"]] if label.startswith("formal.")
                   else [label.split(".")[0]])
        for name in targets:
            receipt = index["checkout." + name]
            pin = manifest["formal"][name[7:]] if name.startswith("formal-") else manifest["trees"][name][2]
            if (receipt["status"], receipt["head"], receipt["tree"]) != ("PASS", pin, manifest["gitTrees"][name]):
                return None
        row = index[label]
        if row["status"] != "PASS" or row["rc"] != 0 or row["command"] != argv:
            return None
        log = (directory / (label + ".log")).read_bytes()
        if not log:
            return None
        return dict(handoff=R1_HANDOFF, group=label, logSha256=hashlib.sha256(log).hexdigest(),
                    ledgerSha256=hashlib.sha256(raw).hexdigest())
    except (KeyError, TypeError, OSError, ValueError):
        return None

FLUTTER_NAMES = (
    "background suspends reconciliation and resume restores foreground TTL",
    "requires a complete sample and a count-free invalidation hint",
    "coalesces three hints and replaces all six counters",
    "retired socket ignores HTTP during backoff (error=false)",
    "retired socket ignores HTTP during backoff (error=true)",
    "socket replacement reconciles and preserves current-owner revocation receipts",
    "account round trip drops old HTTP results and socket frames",
    "switching the backend retires the old HTTP client for the same account",
)

def flutter_cases(log, outfile):
    results = dict.fromkeys(FLUTTER_NAMES, "BLOCKED")
    suites, tests = set(), {}
    if log.exists():
        for line in log.read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if not isinstance(event, dict):
                continue
            kind = event.get("type")
            if kind == "suite":
                suite = event["suite"]
                if suite["path"].replace(chr(92), "/").endswith("/test/features/unread_summary_test.dart"):
                    suites.add(suite["id"])
            if kind == "testStart":
                test = event["test"]
                if test["suiteID"] in suites and test["name"] in results:
                    tests[test["id"]] = test["name"]
            if kind == "testDone" and event["testID"] in tests:
                state = "BLOCKED" if event.get("skipped") else ("PASS" if event["result"] == "success" else "FAIL")
                results[tests[event["testID"]]] = state
    outfile.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    return results
