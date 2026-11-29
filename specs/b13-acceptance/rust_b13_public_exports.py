"""Emit the public Rust B1.3 vector records from a pristine, pinned candidate."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

HEAD = "c416672fcde82bf925a44c05290173dbb8cc0ce2"
AUTHORITY = "4968b38d58bf231b8fe93e31eb4c2f7385b97d87"
PATCH = Path(__file__).with_name("rust-b13-public-exports.patch")
CASES = {"sigv4", "cross-stack-object-keys"}
MARKER = "B13_PUBLIC_VECTOR "
COMMAND = ["cargo", "test", "--locked", "--offline", "--lib", "b13_export_public_",
           "--", "--ignored", "--nocapture", "--test-threads=1"]


def git(folder, *args):
    return subprocess.check_output(["git", "-C", str(folder), *args])


def observations(stdout):
    records = {}
    for line in stdout.decode("utf-8", errors="strict").splitlines():
        _, marker, payload = line.partition(MARKER)
        if not marker:
            continue
        case, sep, raw = payload.partition(" ")
        if not sep or case not in CASES or case in records:
            raise ValueError("unexpected or duplicate public vector record")
        records[case] = json.loads(raw)
    if set(records) != CASES:
        raise ValueError("missing one or both candidate exports")
    return records


def export(candidate):
    if git(candidate, "rev-parse", "HEAD").decode().strip() != HEAD:
        raise ValueError("Rust candidate does not match the pinned SHA")
    if git(candidate, "status", "--porcelain", "--untracked-files=normal"):
        raise ValueError("Rust candidate must be clean before export")
    patch_hash = hashlib.sha256(PATCH.read_bytes()).hexdigest()
    # Build a disposable archive of the actual commit. Repository tests keep
    # their clean pinned checkout and never see the observation patch.
    with tempfile.TemporaryDirectory(prefix="b13-rust-public-") as folder:
        root = Path(folder)
        archive, source = root / "candidate.zip", root / "candidate"
        with archive.open("wb") as output:
            subprocess.run(["git", "-C", str(candidate), "archive", "--format=zip", HEAD],
                           stdout=output, check=True)
        with zipfile.ZipFile(archive) as zipped:
            zipped.extractall(source)
        apply = ["git", "apply", "--no-index"]
        subprocess.run([*apply, "--check", str(PATCH)], cwd=source, check=True)
        subprocess.run([*apply, str(PATCH)], cwd=source, check=True)
        # The probe uses fixed config closures and only the public store ID
        # in its environment. No provider API request is made.
        env = {**os.environ, "STORAGE_S3_STORE_ID": "media-eu.1"}
        result = subprocess.run(COMMAND, cwd=source, env=env, stdout=subprocess.PIPE, check=True)
    records = observations(result.stdout)
    raw_hash = hashlib.sha256(result.stdout).hexdigest()
    for case, record in records.items():
        record.update(head=HEAD, authority=AUTHORITY,
                      observationReceipt=f"rust-b13-public:{HEAD}:{patch_hash}:{raw_hash}:{case}")
    return {"multipartProtocol": {"offline": {"rust": records}}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate", type=Path, required=True)
    args = parser.parse_args()
    try:
        report = export(args.candidate.resolve())
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        print(f"Rust public export failed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
