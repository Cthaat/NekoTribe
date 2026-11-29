#!/usr/bin/env python3
"""Run the three frozen #145 review scans on an independent Linux server."""
import argparse
import importlib.util
import json
import os
import platform
import subprocess
import sys
import tempfile
from pathlib import Path

BASE = "a14069d827c8b11bbc89db141f8d05907667b2ee"
FEATURE = "d08f1b52134c3a3ac952f01196e3cc1c981a5830"
FEATURE_MERGE = "3558207c8aef61019c27f69e08cc8aeb9797db29"
REVIEW = "346a7416989b45016128aa956218ee5ae3b2526e"
REVIEW_MERGE = "5aa63b6c187aa45c265e462b9e694d4f6ca2bed3"
SOURCE = "9adf2cba12f92847eabfd83844dcda587a0e210a"
OLD = "a0ce85a7ebdd69ccfc0013bd810c5e55b0bb74d7"
NEW = "5b4ce81271f86c0fdbe3f08a87f9d0bb6c27ae58"
DIGEST = "91bab98e9bc835bbf8a704bab9c52328b43a4efea17bfa0bd1c7b38766e0f5a3"
SPECS = Path(__file__).resolve().parent

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reuse-old", type=Path, help="trusted receipt directory for the identical positive scan")
    args = parser.parse_args()
    for filename, blob in (("b11-e245-security-rescan.py", "f726fbd6bfcd40d71b29c9a73aa3ea8d250aa5b7"),
                           ("b11-prestage-144-scan.py", "09120176bb57427347ce778d4cb0b8856be3cc22")):
        actual = subprocess.check_output(["git", "hash-object", "--no-filters", str(SPECS / filename)], text=True).strip()
        if actual != blob:
            raise SystemExit("handoff helper blob mismatch: " + filename)
    spec = importlib.util.spec_from_file_location("rescan", SPECS / "b11-e245-security-rescan.py")
    matrix = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(matrix)
    require, git, oid = matrix.require, matrix.git, matrix.oid
    require(platform.system() == "Linux" and platform.machine() in ("x86_64","amd64"), "requires Linux x86_64")
    require(not any(os.getenv(k) for k in ("GITLEAKS_CONFIG","GITLEAKS_CONFIG_TOML")), "unexpected configuration override")
    os.umask(0o077)
    matrix.root = Path(tempfile.mkdtemp(prefix="b11-145-")).resolve()
    matrix.repo = matrix.root / "repo"
    print("Private evidence directory:", matrix.root, flush=True)
    matrix.tool = matrix.scanner()
    matrix.toolsha = matrix.sha(matrix.tool.read_bytes())
    subprocess.run(["git","init","--quiet",str(matrix.repo)], check=True)
    git("config","core.autocrlf","false")
    git("remote","add","origin",matrix.REPO)
    git("fetch","--quiet","--no-tags","origin",BASE,FEATURE,FEATURE_MERGE,REVIEW,REVIEW_MERGE,SOURCE)
    git("merge-base","--is-ancestor","5a958c4c9784f9d2088e8f2d03f7ebe0a38ba126",BASE)
    for merge, head, tree in ((FEATURE_MERGE, FEATURE, "27da4e2538cee719aed4cc1815abd15e989fd0c9"),
                              (REVIEW_MERGE, REVIEW, "df45e24d33138c386cad2b6c75fff0d44f9e06f8")):
        require(git("show","-s","--format=%P",merge).decode().strip()==f"{BASE} {head}", "synthetic parents differ")
        require(oid(merge+"^{tree}")==oid(head+"^{tree}")==tree, "frozen tree mismatch")
    require(oid(REVIEW+"^")==BASE, "review parent differs")
    require(git("diff","--numstat",BASE,REVIEW)==b"191\t0\t.gitleaksignore\n","review patch differs")
    for rev, blob in ((BASE, OLD), (FEATURE_MERGE, OLD), (REVIEW, NEW), (REVIEW_MERGE, NEW)):
        require(oid(rev+":.gitleaksignore")==blob, "pinned ignore blob differs")
    before, after = (git("cat-file","blob",blob) for blob in (OLD, NEW))
    require(before.endswith(b"\n") and after.startswith(before), "existing list changed")
    suffix = after[len(before):]
    wanted = suffix.decode("ascii").splitlines()
    require(len(set(wanted))==len(wanted)==191 and suffix==matrix.fingerprints(wanted)
            and not set(wanted).intersection(before.decode().splitlines()) and matrix.sha(suffix)==DIGEST,
            "approved append-only set mismatch")
    for label, checkout, blob, end, expected in (
        ("old", FEATURE_MERGE, OLD, FEATURE_MERGE, wanted),
        ("new", REVIEW_MERGE, NEW, FEATURE_MERGE, []),
        ("self", REVIEW_MERGE, NEW, REVIEW_MERGE, []),
    ):
        matrix.reuse = args.reuse_old.resolve(strict=True) if label=="old" and args.reuse_old else None
        require(matrix.scan("nuxt144",label,checkout,blob,BASE,end,expected), label+" scan failed")
        if label=="old":
            subprocess.run([sys.executable, str(SPECS/"b11-prestage-144-scan.py"),str(matrix.repo),
                            str(matrix.root/"nuxt144-old.redacted.json")], check=True)
    print(json.dumps({"result":"PASS","matrix":[191,0,0],"privatePaths":"3/3 PASS","review":REVIEW,
                      "reviewMerge":REVIEW_MERGE,"fingerprintSha256":DIGEST}), flush=True)

if __name__=="__main__":
    main()
