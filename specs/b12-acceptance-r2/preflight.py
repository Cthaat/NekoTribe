"""Offline site inventory. Input is an operator's public capability receipt only."""
import argparse
import json
from pathlib import Path
import re
import shutil

BACKENDS = ("nuxt", "go", "rust")
FACILITIES = ("oracle-isolated", "redis-isolated", "fixture-accounts", "request-audit",
              "redis-channel-observer", "policy-atomic-rotation", "trial-witness",
              "clock-barrier", "rollback-barrier", "cache-fill-barrier", "wire-relay")
CAPABILITIES = FACILITIES + tuple(
    prefix + stack for stack in BACKENDS for prefix in ("service-", "pair-", "default-")
) + ("device-web", "device-flutter")
TOOLS = ("git", "python3", "node", "yarn", "go", "rustc", "cargo", "flutter")

def blank(run):
    return {"run": run, "capabilities": {k: {"status": "unknown", "evidence": ""}
                                          for k in CAPABILITIES}}

def read_site(file, run):
    data = json.loads(Path(file).read_text(encoding="utf-8-sig"))
    if set(data) != {"run", "capabilities"} or data["run"] != run:
        raise ValueError("site receipt run or format mismatch")
    caps = data["capabilities"]
    if set(caps) != set(CAPABILITIES):
        raise ValueError("site capability keys differ from template")
    for key, row in caps.items():
        if (not isinstance(row, dict) or set(row) != {"status", "evidence"} or
            row["status"] not in ("unknown", "missing", "attested") or
            not isinstance(row["evidence"], str) or
            (row["status"] == "attested" and not re.fullmatch(r"ev-[0-9]{1,12}", row["evidence"])) or
            (row["status"] != "attested" and row["evidence"] != "")):
            raise ValueError("invalid public receipt for " + key)
    return caps

def required(group, target, case):
    common = ["oracle-isolated", "fixture-accounts"]
    if group == "interop":
        return common + ["service-" + n for n in BACKENDS] + [
            "redis-isolated", "device-web", "device-flutter", "trial-witness"]
    if group == "client" or (group == "mode" and target in ("web", "flutter")):
        client, _, stack = target.partition("-")
        return ["device-" + client, "wire-relay", "fixture-accounts"] + (
            ["service-" + stack] if stack else [])
    keys = common + ["service-" + target]
    if group == "mode" and case == "default":
        return ["service-" + target, "default-" + target, "fixture-accounts", "request-audit"]
    if group == "broker":
        keys += ["pair-" + target, "redis-isolated", "redis-channel-observer"]
    elif group == "policy":
        keys += ["pair-" + target, "policy-atomic-rotation", "request-audit"]
    elif group == "http" and case != "overlap":
        keys += ["request-audit"]
        keys += {"snapshot-ttl":["clock-barrier","cache-fill-barrier"],
                 "invite-expiry":["clock-barrier"], "partial-commit":["rollback-barrier"],
                 "moderator-revoked":["policy-atomic-rotation","cache-fill-barrier"]}.get(case, [])
    return keys

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--run", required=True)
    options = parser.add_mutually_exclusive_group(required=True)
    options.add_argument("--template", action="store_true")
    options.add_argument("--site", type=Path)
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", args.run):
        parser.error("invalid run id")
    if args.template:
        print(json.dumps(blank(args.run), indent=2))
        return 0
    caps = read_site(args.site, args.run)
    tools = {k: bool(shutil.which(k)) for k in TOOLS}
    print(json.dumps({"run":args.run, "toolOnPath":tools, "facilities":caps,
                      "unattested":[k for k in caps if caps[k]["status"] != "attested"],
                      "acceptanceResults":0}, indent=2))
    return 0 if all(tools.values()) and all(x["status"] == "attested" for x in caps.values()) else 2

if __name__ == "__main__":
    raise SystemExit(main())
