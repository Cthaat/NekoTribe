"""One item-23 batch; --plan needs no service, secret, checkout or optional module."""
import argparse
import base64
import hashlib
from importlib import import_module
from importlib.util import find_spec
import json
from pathlib import Path
from uuid import uuid4

from cross_read import Blocked, Mismatch, observe
from batch_checks import CHECKS, run_checks
from part_boundaries import observe as part_boundaries

CLIENT_CASES = {"black-preview", "legacy-media", "local-preview-keys", "local-scope"}

NORMAL_WITNESS_CASES = {"local-scope", "local-preview-keys"}
ADAPTER_CASES = {
    "outbox": {"delete-outbox-atomic", "delete-outbox-retry", "delete-outbox-guards",
               "delete-outbox-readiness"},
    "protocol": {"sigv4", "store-down", "admission", "provider-parts", "verify-bytes",
                 "zip-allowlist", "cross-stack-object-keys", "store-binding"},
    "recovery": {"claim-race", "uncertain-commit", "expired-lease", "lease-deadline-order",
                 "orphan-promotion", "references-and-cleanup", "variant-alias-lock"},
    "access": {"authentication", "owner-and-expiry", "private-bind", "rate-limit", "readiness"},
}

HERE = Path(__file__).resolve().parent
STACKS = ("nuxt", "go", "rust")

def read(path):
    return json.loads(path.read_bytes())

def check_adapter_files(files):
    for name, expected in files.items():
        path = HERE / name
        if path.parent != HERE or path.name != name or path.is_symlink():
            raise Blocked("adapter file must be beside the batch entry")
        if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            raise Blocked("fixed adapter file missing or changed: " + name)

def load_adapter(manifest, group):
    pin = manifest.get("adapters", {}).get(group)
    if not pin:
        raise Blocked("reviewed " + group + " adapter pending")
    module = pin["module"]
    if not module.isidentifier() or module + ".py" not in pin["files"]:
        raise Blocked("invalid adapter entry pin")
    check_adapter_files(pin["files"])
    spec = find_spec(module)
    if not spec or spec.origin is None or Path(spec.origin).resolve() != HERE / (module + ".py"):
        raise Blocked("adapter import does not resolve to its pinned entry")
    adapter = import_module(module)
    if set(adapter.CASES) != ADAPTER_CASES[group] or not callable(adapter.observe):
        raise Blocked("adapter does not match its assigned scenarios")
    return adapter.observe, set(pin.get("offlineCases", []))

def rows(manifest, coverage):
    if len(manifest["cases"]) != 30 or set(manifest["cases"]) != set(coverage):
        raise ValueError("scenario/coverage mismatch")
    for case in manifest["cases"]:
        mode, need = coverage[case]
        if mode == "pair":
            for a in STACKS:
                for b in STACKS:
                    yield case, a + "->" + b, need
        elif mode == "joint":
            yield case, "multi-stack", need
        elif mode == "each":
            for stack in STACKS:
                yield case, stack, need
        else:
            raise ValueError("invalid case scope")

def main():
    parser = argparse.ArgumentParser()
    arg = parser.add_mutually_exclusive_group(required=True)
    arg.add_argument("--plan", action="store_true")
    arg.add_argument("--execute", action="store_true")
    parser.add_argument("--authority", type=Path)
    parser.add_argument("--private-site", type=Path)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--trees", type=Path, help="directory containing clean nuxt, go and rust worktrees")
    args = parser.parse_args()
    manifest = read(HERE / "candidates.json")
    matrix = list(rows(manifest, read(HERE / "coverage.json")))
    if args.plan:
        print(json.dumps({"status":manifest["status"], "observations":0, "repositoryCommands":CHECKS, "matrix":matrix}, indent=2))
        return 0
    if manifest["status"] != "frozen":
        parser.exit(2, "Draft; wait for the reviewed pins and batch release.\n")
    if not args.authority or not args.out:
        parser.error("--authority and a fresh --out are required")
    for path, digest in manifest["artifacts"].items():
        if hashlib.sha256((args.authority/path).read_bytes()).hexdigest() != digest:
            parser.exit(2, "authority input differs: " + path + "\n")
    sample = next(v for v in read(args.authority/"specifications/scenarios/media-container-samples.json")["cases"]
                  if v["id"] == "large-png")
    if hashlib.sha256(base64.b64decode(sample["base64"], validate=True)).hexdigest() != manifest["fixtureSha256"]:
        parser.exit(2, "unexpected fixture bytes\n")
    args.out.mkdir(mode=0o700, parents=True, exist_ok=False)
    site = read(args.private_site) if args.private_site else None
    spec = read(args.authority/"specifications/scenarios/media-multipart.json")
    cases = {c["id"]:c for c in spec["cases"]}
    if list(cases) != manifest["cases"]:
        parser.exit(2,"authority case IDs differ from ledger\n")
    states = []
    run = str(uuid4())
    repo_states = run_checks(args.authority,args.trees,manifest,args.out,run)
    with (args.out/"receipts.jsonl").open("x", encoding="utf-8") as out:
        for case, target, need in matrix:
            trial = str(uuid4())
            trace = {}
            try:
                group = next((g for g, ids in ADAPTER_CASES.items() if case in ids), None)
                if group:
                    adapter, offline_cases = load_adapter(manifest, group)
                    if not site and not (group == "protocol" and case in offline_cases):
                        raise Blocked("missing private isolated site: " + need)
                    context = {"run":run, "trial":trial}
                    if group == "protocol":
                        context.update(authority=args.authority, repository_receipts=args.out/"repository.jsonl")
                    adapter(site,manifest["heads"],cases[case],target,trace,**context)
                elif case in CLIENT_CASES:
                    pin = manifest.get("normalMediaSha256")
                    if not pin:
                        raise Blocked("client author's fixed normal-media adapter pending")
                    files = {"normal_media.py":pin}
                    witness_pin = manifest.get("normalMediaWitnessSha256")
                    if witness_pin:
                        files["normal_media_witness.py"] = witness_pin
                    check_adapter_files(files)
                    if not site:
                        raise Blocked("missing private isolated site: " + need)
                    from normal_media import observe as normal_media
                    context = {"run":run, "trial":trial} if witness_pin and case in NORMAL_WITNESS_CASES else {}
                    normal_media(site,manifest["heads"],cases[case],target,trace,**context)
                elif not site:
                    raise Blocked("missing private isolated site: " + need)
                elif case == "s3-cross-stack":
                    a, b = target.split("->")
                    observe(site,manifest["heads"],a,b,sample,trace)
                elif case == "part-boundaries":
                    part_boundaries(site,manifest["heads"],target,cases[case],trace)
                else:
                    raise Blocked("missing complete driver; required observation: " + need)
                state, reason = "PASS", ""
            except Blocked as exc:
                state, reason = "BLOCKED", str(exc)
            except Mismatch as exc:
                state, reason = "FAIL", str(exc)
            except (ModuleNotFoundError, FileNotFoundError):
                state, reason = "BLOCKED", "missing site dependency"
            except Exception as exc:
                # Third-party exception text can contain a signed URL or an Oracle connect string.
                state = "FAIL" if trace.get("phase") else "BLOCKED"
                reason = type(exc).__name__ + "; inspect private site trace"
            row = dict(run=run,trial=trial,case=case,target=target,heads=manifest["heads"],
                       authority=manifest["authority"],status=state,reason=reason,observed=trace)
            out.write(json.dumps(row) + "\n")
            out.flush()
            states.append(state)
    totals = lambda rows: {s:rows.count(s) for s in ("PASS","FAIL","BLOCKED")}
    print(json.dumps({"product":totals(states),"repository":totals(repo_states)}))
    states += repo_states
    return 1 if "FAIL" in states else 2 if "BLOCKED" in states else 0

if __name__ == "__main__":
    raise SystemExit(main())
