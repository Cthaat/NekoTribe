#!/usr/bin/env python3
"""Run the frozen B1.1 three-PR Gitleaks matrix in a private temporary clone."""
import argparse
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile

REPO = "https://github.com/Cthaat/NekoTribe.git"
VERSION = "8.30.1"
AUTHORITY = "da155665593b53aff05b3149261a8b7383f31e5a"
SOURCE = "specifications/scenarios/global-search.json"
MERGE = "3f7f01c303dcda3a3cd138f281335a9fc39adc2f"
TREE = "623fa8c4699abdd3333fd14e497238606946cc37"
# Base, review, introduction, candidate, old/new ignore blob, three-fingerprint SHA-256.
PINS = {
    "go": ("28f5d4eb8f56e889ed444caed90ec660c86b8709", "056b77bc7d805f3db34c0d317a23b7a02b16839d",
           "36f074f21d154e35267b4a35f21bf5d1f0dddcfc", "36f074f21d154e35267b4a35f21bf5d1f0dddcfc",
           "6ac6743b4d97a6c14201fe2d2f6765ef0b4befc7", "9bbc8796fc7d4b507bed564d6fd72fdb9ee2f54c",
           "e9d1af3de53ff5cfad594d41fbd45232f37715c0579636492be18d2dc2cc330e"),
    "rust": ("c1f352748415d8da0ebc31af127f99e2c9738de8", "5ade054001dece41d3bd8995fa4b839fdb0a6ad2",
             "26596e774a0c577d9f4da09fa059346ca7fc5ede", "26596e774a0c577d9f4da09fa059346ca7fc5ede",
             "149b971b705a7813cd5a0d77880eb0093dca9e6d", "a7119a59e884968f3a7267b9cd3daaebcdd8a390",
             "ce209ec03283ace5b4d234b2d66fbd13a469ce37d5752a3a233c6277e0bed9e8"),
    "nuxt": ("70cd5a490b3cf633a62b0e45c38905879888f8fd", "af7635332e03c1dfc5e6d8efceeaf979a3a34f3b",
             AUTHORITY, "d1fb57ba766676d0e085846664e334ef9e2314b1",
             "e9162e670abb109952f515b86d898a243cb3bed0", "25e01494608cb6a1d4a26aafcb97bd1be9d3287a",
             "e34a2c170ce27386c57727aa800eda2ce7e265d8b8ff1b7ae1520b76cd691e0f"),
}
INTRO_PARENT = {"go": "cf54c11d75d30d04ebe2ca1a72292a8c671b7da6", "rust": "eab8951edc901eb7480d7b695198fb93ce3932c1"}

def require(ok, message):
    if not ok:
        raise ValueError(message)

def sha(data):
    return hashlib.sha256(data).hexdigest()

def fingerprints(items):
    return "".join(x + "\n" for x in sorted(set(items))).encode()

def cmd(*args, **kwargs):
    return subprocess.check_output(args, **kwargs)

def git(*args, **kwargs):
    return cmd("git", "-C", str(repo), *args, **kwargs)

def oid(expr):
    return git("rev-parse", expr).decode().strip()

def scanner():
    archive = f"gitleaks_{VERSION}_linux_x64.tar.gz"
    checksums = f"gitleaks_{VERSION}_checksums.txt"
    for name in (archive, checksums):
        cmd("curl", "-fsSL", "--retry", "3", "-o", str(root / name),
            f"https://github.com/gitleaks/gitleaks/releases/download/v{VERSION}/{name}")
    matches = [l.split()[0] for l in (root / checksums).read_text().splitlines()
               if l.split()[-1].lstrip("*") == archive]
    require(matches == [sha((root / archive).read_bytes())], "release archive digest mismatch")
    cmd("tar", "-xzf", str(root / archive), "-C", str(root), "gitleaks")
    tool = root / "gitleaks"
    require(cmd(str(tool), "version").decode().strip() == VERSION, "scanner version mismatch")
    return tool

def nuxt_merge(base, candidate):
    tree = git("merge-tree", "--write-tree", base, candidate).decode().strip()
    require(tree == TREE, "Nuxt projected tree mismatch")
    env = os.environ.copy()
    for role, fmt in (("AUTHOR", "a"), ("COMMITTER", "c")):
        for name, field in (("NAME", "n"), ("EMAIL", "e")):
            env[f"GIT_{role}_{name}"] = git("show", "-s", f"--format=%{fmt}{field}", candidate).decode().strip()
        env[f"GIT_{role}_DATE"] = "1795912400 +0800"
    made = git("-c", "i18n.commitEncoding=UTF-8", "-c", "commit.gpgSign=false", "commit-tree", tree,
               "-p", base, "-p", candidate, "-m", "Temporary read-only B1.1 candidate scan", env=env).decode().strip()
    require(made == MERGE, "Nuxt synthetic SHA mismatch")
    return made

def private_paths(checkout, start, end):
    # Same basename predicate as the three CI workflows. Check both the selected
    # scanner checkout and the target tree, plus changed paths through history.
    groups = [git("ls-tree", "-rz", "--name-only", rev) for rev in {checkout, end}]
    groups.append(git("log", "--diff-filter=AMCR", "--name-only", "--format=", "-z", start+".."+end))
    for group in groups:
        for path in group.split(b"\0"):
            name = path.rsplit(b"/", 1)[-1].lower()
            require(not ((name == b".env" or name.startswith(b".env.")) and not name.endswith(b".example")),
                    "private environment path present")

def scope(stack):
    base, review, intro, candidate, old, new, digest = PINS[stack]
    path = SOURCE if stack == "nuxt" else "contracts/scenarios/global-search.json"
    listed = [f"{intro}:{path}:generic-api-key:{line}" for line in (33, 34, 35)]
    require(oid(review+"^") == base and git("diff", "--numstat", base, review).strip() == b"3\t0\t.gitleaksignore", "review delta mismatch")
    require((oid(base+":.gitleaksignore"), oid(review+":.gitleaksignore")) == (old, new), "ignore blob mismatch")
    before, after = (git("cat-file", "blob", v) for v in (old, new))
    require(after.startswith(before) and sorted(after[len(before):].decode().splitlines()) == sorted(listed)
            and len(after[len(before):].splitlines()) == 3 and sha(fingerprints(listed)) == digest, "added fingerprint set mismatch")
    data = git("show", candidate+":"+path)
    require(data == git("show", intro+":"+path) == git("show", AUTHORITY+":"+SOURCE)
            and sha(data) == "d7f36096c974e8304aeded4955a665aa49e6950aaa71bb816b4174f511e4f420", "scenario blob mismatch")
    for n, label in enumerate(("search", "history", "escaped"), 33):
        case = json.loads(data.splitlines()[n-1].strip().rstrip(b","))
        require(case["id"] == "cursor-golden-"+label, "fixture identity mismatch")
        given = case["given"]
        seg = base64.urlsafe_b64encode(given["payloadUtf8"].encode()).rstrip(b"=")
        sig = base64.urlsafe_b64encode(hmac.digest(bytes(range(32)), seg, "sha256")).rstrip(b"=")
        require(hmac.compare_digest(given["token"].encode(), seg+b"."+sig), "public fixture signature mismatch")
    if stack == "nuxt":
        ranges = [("full", base, nuxt_merge(base, candidate))]
    else:
        require(oid(intro+"^") == INTRO_PARENT[stack], "introducing parent mismatch")
        ranges = [("delta", INTRO_PARENT[stack], intro), ("full", base, candidate)]
    for kind, checkout, blob, want in (("old", base, old, listed), ("new", review, new, [])):
        for name, start, end in ranges:
            yield kind+"-"+name, checkout, blob, start, end, want
    yield "self", review, new, base, review, []

def scan(stack, label, checkout, blob, start, end, want):
    git("checkout", "--quiet", "--detach", checkout)
    require(not (repo / ".gitleaks.toml").exists(), "default rule configuration differs")
    require(oid("HEAD:.gitleaksignore") == blob and git("hash-object", ".gitleaksignore").decode().strip() == blob,
            "active scan list differs")
    private_paths(checkout, start, end)
    name = stack+"-"+label
    inputs = dict(stack=stack, checkout=checkout, ignoreBlob=blob, start=start, end=end, gitleaks=VERSION,
                  binarySha256=toolsha, rules="default", redact=100)
    receipt = root / (name+".receipt.json")
    report = root / (name+".redacted.json")
    mode = "scan"
    if reuse and (reuse / receipt.name).is_file():
        prior = json.loads((reuse / receipt.name).read_bytes())
        prior_report = reuse / report.name
        if prior.get("status") == "PASS" and prior.get("inputs") == inputs and prior_report.is_file():
            data = prior_report.read_bytes()
            if prior.get("reportSha256") == sha(data):
                report.write_bytes(data)
                rc, mode = prior["exitCode"], "reused"
    if mode == "scan":
        with (root / (name+".private.log")).open("wb") as private:
            rc = subprocess.run([str(tool), "git", "--redact=100", "--no-banner", "--log-opts="+start+".."+end,
                                 "--report-format", "json", "--report-path", str(report), "."],
                                cwd=repo, stdout=private, stderr=subprocess.STDOUT).returncode
    raw = report.read_bytes() if report.is_file() else b""
    records = json.loads(raw) if raw else None
    require(isinstance(records, list), "missing or invalid redacted JSON report; scanner exit "+str(rc))
    actual = [r["Fingerprint"] for r in records]
    ok = sorted(actual) == sorted(want) and rc == (1 if want else 0)
    result = dict(inputs=inputs, status="PASS" if ok else "FAIL", evidence=mode,
                  paths="PASS", exitCode=rc, count=len(actual), fingerprintSha256=sha(fingerprints(actual)),
                  reportSha256=sha(raw))
    if not ok:
        result["extraFingerprints"] = sorted(set(actual) - set(want))
        result["missingFingerprints"] = sorted(set(want) - set(actual))
        result["duplicateCount"] = len(actual) - len(set(actual))
    receipt.write_text(json.dumps(result)+"\n")
    print(json.dumps(result), flush=True)
    return ok

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reuse", type=Path, help="trusted previous independent-server receipts + redacted reports")
    reuse = parser.parse_args().reuse
    if reuse:
        reuse = reuse.resolve(strict=True)
    require(platform.system() == "Linux" and platform.machine() in ("x86_64", "amd64"), "requires Linux x86_64")
    require(not any(os.environ.get(k) for k in ("GITLEAKS_CONFIG", "GITLEAKS_CONFIG_TOML")), "remove scanner config overrides")
    os.umask(0o077)
    root = Path(tempfile.mkdtemp(prefix="b11-e245-")).resolve()
    repo = root / "checkout"
    print("Private evidence directory:", root, flush=True)
    tool = scanner()
    toolsha = sha(tool.read_bytes())
    cmd("git", "init", "--quiet", str(repo))
    git("config", "core.autocrlf", "false")
    git("remote", "add", "origin", REPO)
    revs = sorted({r for pins in PINS.values() for r in pins[:4]})
    git("fetch", "--quiet", "--no-tags", "origin", *revs)
    passed = True
    for stack in PINS:
        try:
            for label, checkout, blob, start, end, want in scope(stack):
                try:
                    passed = scan(stack, label, checkout, blob, start, end, want) and passed
                except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as e:
                    passed = False
                    print(stack, label, "ERROR", type(e).__name__, str(e) if type(e) is ValueError else "", flush=True)
        except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as e:
            passed = False
            print(stack, "preflight ERROR", type(e).__name__, str(e) if type(e) is ValueError else "", flush=True)
    sys.exit(0 if passed else 1)
