"""Repository command groups, with separate evidence from the 30 product scenarios."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess

CHECKS = {
    "authority": {
        "contracts":["node","scripts/contracts.mjs","check"],
        "parity":["node","scripts/parity.mjs","check"],
        "catalog":["node","scripts/media-multipart-schema-catalog.mjs","--check"],
        "all-catalogs":["yarn","schema-catalog:check"],
        "migration-plan":["node","scripts/migrate-db.mjs","--plan"]},
    "nuxt": {
        "focused":["node","--test","tests/media-multipart-signing.test.mjs",
                   "tests/media-multipart-content.test.mjs","tests/media-upload-lifecycle.test.mjs",
                   "tests/media-delete-guard.test.mjs","tests/media-delete-lifecycle.test.mjs",
                   "tests/media-delete-outbox.test.mjs","tests/media-private-read.test.mjs"],
        "typecheck":["yarn","typecheck"], "full":["yarn","test"]},
    "go": {
        "vet":["go","vet","./..."], "focused":["go","test","-count=1","./internal/server","-run",
            "Test(Multipart|CompletedUploadRoute|FrozenBlackMediaPreview|PrivatePreviewProjection|ReceiptUsesCompactUnicode)"],
        "full":["go","test","-count=1","./..."]},
    "rust":{"full":["cargo","test","--locked"]},
}

def checkout_ok(folder, expected):
    if not folder or not folder.is_dir():
        return False
    def git(*args):
        return subprocess.check_output(["git","-C",str(folder),*args],stderr=subprocess.DEVNULL).strip()
    return (git("rev-parse","HEAD").decode() == expected and
            not git("status","--porcelain","--untracked-files=normal"))

def verify_plan(log, folder):
    catalog=json.loads((folder/"specifications/requirements/media-multipart-schema-catalog.json").read_bytes())
    data=json.loads(log.read_bytes())
    rows=[x for x in data["plan"] if x["feature"]=="media-multipart"]
    if data["mode"]!="offline-plan" or len(rows)!=1:
        return False
    steps=rows[0]["steps"]
    expected={k:v for k,v in catalog["migrationChecksums"].items() if k.startswith("b13-")}
    return len(steps)==len(expected)==6 and {s["id"]:s["checksum"] for s in steps}==expected

def run_checks(authority, root, manifest, out, run):
    failures=[]
    with (out/"repository.jsonl").open("x",encoding="utf-8") as receipts:
        for stack, groups in CHECKS.items():
            folder=authority if stack=="authority" else (root/stack if root else None)
            pin=manifest["authority"] if stack=="authority" else manifest["heads"][stack]
            try:
                ready=checkout_ok(folder,pin)
            except (OSError,subprocess.SubprocessError):
                ready=False
            prep_root = os.environ.get("B13_PREP_DIR")
            prep = Path(prep_root) / f"prepare-{stack}.rc" if prep_root else None
            dependencies_missing = (
                stack != "authority" and prep is not None and
                (not prep.is_file() or prep.read_text().strip() != "0")
            )
            for name, argv in groups.items():
                row=dict(run=run,scope="repository",stack=stack,head=pin,group=name,command=argv)
                log=out/(stack+"-"+name+".log")
                if not ready or not shutil.which(argv[0]):
                    row.update(status="BLOCKED",reason="missing tool or clean pinned checkout")
                elif dependencies_missing:
                    row.update(status="BLOCKED", reason=f"prepare-{stack} did not complete")
                else:
                    try:
                        with log.open("xb") as output:
                            result=subprocess.run(argv,cwd=folder,stdout=output,stderr=subprocess.STDOUT,
                                timeout=5400,env={**os.environ,**({"CGO_ENABLED":"0"} if stack=="go" else {})})
                        good=result.returncode==0
                        if good and name=="migration-plan":
                            good=verify_plan(log,folder)
                        row.update(status="PASS" if good else "FAIL",rc=result.returncode,
                                   evidence=log.name,logSha256=hashlib.sha256(log.read_bytes()).hexdigest())
                    except (OSError,ValueError,KeyError,subprocess.SubprocessError) as exc:
                        row.update(status="FAIL",reason=type(exc).__name__)
                receipts.write(json.dumps(row)+"\n")
                receipts.flush()
                failures.append(row["status"])
    return failures
