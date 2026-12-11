#!/usr/bin/env python3
"""Verify a pinned NekoTribe contract snapshot using only local Git objects."""
import argparse
from dataclasses import dataclass
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import unicodedata

STACKS = ("nuxt", "go", "rust", "flutter")
RECORD = "scripts/fixtures/b11-offline-snapshots.json"
DOCS = ("v2.openapi.json", "runtime-addresses.md")
GATES = ("scripts/contracts.mjs", "scripts/parity.mjs")
# Local imports of the two gates at both frozen verifier commits (other imports are node: builtins).
GATE_MODULES = (*GATES, "scripts/lib/parity.mjs", "scripts/lib/ai-public-terms-catalog.mjs")
RETAINED = {"nuxt": (), "go": ("contracts/.gitattributes", "contracts/public_terms.go",
                               "contracts/schema_catalog.go"),
            "rust": ("contracts/.gitattributes",), "flutter": ("contracts/.gitattributes",)}
ENV = {**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1",
       "GIT_TERMINAL_PROMPT": "0"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def git(repo, *args, data=None):
    return subprocess.check_output(["git", "-C", str(repo), *args], input=data, env=ENV)


def commit(repo, ref):
    require(isinstance(ref, str) and re.fullmatch("[0-9a-f]{40}", ref), f"expected full commit: {ref}")
    require(git(repo, "cat-file", "-t", ref).strip() == b"commit", f"expected commit object: {ref}")
    return ref


@dataclass(frozen=True)
class Entry:
    mode: str
    blob: str


def safe_path(path):
    parts = path.split("/")
    require(all(part not in ("", ".", "..") and part.casefold() != ".git" for part in parts)
            and not any(c in path for c in "\\:\x00\r\n\t"), f"unsafe path: {path!r}")


def listing(repo, tree):
    files = {}
    spellings = {}
    for row in git(repo, "ls-tree", "-rz", "-t", tree).split(b"\0"):
        if not row:
            continue
        header, name = row.split(b"\t", 1)
        mode, kind, oid = header.decode("ascii").split()
        path = name.decode("utf-8")
        safe_path(path)
        key = unicodedata.normalize("NFC", path).casefold()
        require(key not in spellings, f"path collision: {path}")
        spellings[key] = path
        if kind == "tree":
            require(oid != "4b825dc642cb6eb9a060e54bf8d69288fbee4904", f"extra empty directory: {path}")
        else:
            files[path] = Entry(mode, oid)
    return files


def blobs(repo, entries):
    ids = sorted({entry.blob for entry in entries})
    stream = io.BytesIO(git(repo, "cat-file", "--batch", data=("\n".join(ids) + "\n").encode()))
    result = {}
    for oid in ids:
        actual, kind, size = stream.readline().decode("ascii").split()
        require(actual == oid and kind == "blob", f"expected regular blob: {oid}")
        result[oid] = stream.read(int(size))
        require(len(result[oid]) == int(size) and stream.read(1) == b"\n", f"incomplete blob: {oid}")
    return result


def exact_paths(actual, expected, label):
    for diff, name in ((expected - actual, "missing"), (actual - expected, "extra")):
        require(not diff, f"{label}: {name} path: {min(diff) if diff else ''}")


def manifest(files, contents):
    rows = [[p, e.mode, e.blob, digest(contents[e.blob])] for p, e in sorted(files.items())]
    return digest(json.dumps(rows, separators=(",", ":"), ensure_ascii=False).encode() + b"\n")


def mapping(ledger, stack):
    paths = {}
    sources = set()
    for row in ledger["sharedFiles"]:
        src = row["source"]["path"]
        safe_path(src)
        require(src not in sources and src.startswith(("specifications/requirements/", "specifications/scenarios/")),
                f"invalid or duplicate shared source: {src}")
        sources.add(src)
        if stack != "nuxt" and stack not in row["copies"]:
            continue
        path = src if stack == "nuxt" else row["copies"][stack]
        safe_path(path)
        require(stack == "nuxt" or path.startswith(("contracts/requirements/", "contracts/scenarios/")),
                f"unexpected copy namespace: {path}")
        require(path not in paths, f"{stack}: duplicate mapped path: {path}")
        paths[path] = row["source"]["sha256"]
    return paths


def source_pack(repo, stack, pin, ledger):
    source = commit(repo, pin["source"])
    location = "specifications" if stack == "nuxt" else "contracts"
    entries = {location + "/" + p: e for p, e in listing(repo, source + ":" + location).items()}
    shared = mapping(ledger, stack)
    require(len(shared) == pin["shared"], f"{stack}: shared mapping count")
    domain = (location + "/requirements/", location + "/scenarios/")
    if stack != "nuxt":
        # A pinned source checkout can carry a historical copy mapped only to peers.
        # This distinction applies to source selection, never to a stage or the projection.
        peer_only = {path for row in ledger["sharedFiles"] if stack not in row["copies"]
                     for path in row["copies"].values()} - set(shared)
        for path in entries.keys() & peer_only:
            require(path.startswith(domain) and entries[path].mode in ("100644", "100755"),
                    f"{stack}: invalid peer copy in source template: {path}")
            del entries[path]
    exact_paths({p for p in entries if p.startswith(domain)}, set(shared), stack + " ledger")
    if stack == "nuxt":
        top = listing(repo, source + ":doc")
        for name in (*DOCS, "contracts.manifest.json"):
            entries["doc/" + name] = top[name]
    else:
        top = "source.json" if stack == "flutter" else "manifest.json"
        selected = set(shared) | {"contracts/" + n for n in (*DOCS, top)}
        exact_paths(set(entries), selected | set(RETAINED[stack]), stack + " source template")
        entries = {p: entries[p] for p in sorted(selected)}
    for p, entry in entries.items():
        require(entry.mode in ("100644", "100755"), f"{stack}: non-regular source: {p}")
    contents = blobs(repo, entries.values())
    for path, expected in shared.items():
        require(digest(contents[entries[path].blob].replace(b"\r\n", b"\n")) == expected,
                f"{stack}: shared digest: {path}")
    return entries, contents


def verify_stage(repo, stack, stage, openapi, expected):
    subtree = commit(repo, stage) + ":contract-releases/" + openapi
    raw = listing(repo, subtree)
    exact_paths(set(raw), set(expected), stack + " staged")
    for path, entry in sorted(raw.items()):
        require(entry.mode == expected[path].mode, f"{stack}: staged mode: {path}")
        require(entry.blob == expected[path].blob, f"{stack}: staged blob: {path}")
    # Matching object IDs refer to the same local bytes; independently hash the raw pack too.
    return raw, blobs(repo, raw.values())


def domains(stack):
    return ("specifications", "doc") if stack == "nuxt" else ("contracts",)


def export_source(repo, source, target, stack):
    # Start with empty data roots. Historical doc archives are not verifier inputs.
    # Only the exact non-data paths above may survive in these namespaces.
    target.mkdir()
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "-C", str(repo), "-c", "core.autocrlf=false", "archive", "--format=tar", source],
                       env=ENV, stdout=archive, check=True)
        archive.seek(0)
        with tarfile.open(fileobj=archive) as tar:
            for member in tar:
                safe_path(member.name)
                if member.name.split("/")[0] in domains(stack) and member.name not in RETAINED[stack]:
                    continue
                require(member.isdir() or member.isfile(), f"unsupported archive entry: {member.name}")
                tar.extract(member, target, filter="data")


def check_disk_file(root, path, entry, contents, label):
    dest = root / path
    mode = dest.lstat().st_mode
    require(stat.S_ISREG(mode) and stat.S_IMODE(mode) == int(entry.mode[-3:], 8),
            f"{label}: file type/mode: {path}")
    require(dest.read_bytes() == contents[entry.blob], f"{label}: bytes: {path}")


def verify_materialized(root, stack, entries, contents):
    label = stack + " materialized"
    expected_dirs = {str(parent) for path in entries for parent in Path(path).parents if parent != Path(".")}
    files = set()
    pending = list(domains(stack))
    while pending:
        path = pending.pop()
        dest = root / path
        if stat.S_ISDIR(dest.lstat().st_mode):
            require(path in expected_dirs, f"{label}: extra directory: {path}")
            pending.extend(sorted((p.relative_to(root).as_posix() for p in dest.iterdir()), reverse=True))
        else:
            files.add(path)
    exact_paths(files, set(entries), label)
    for path, entry in sorted(entries.items()):
        check_disk_file(root, path, entry, contents, label)


def pinned_files(repo, source, paths):
    if not paths:
        return {}, {}
    entries = {}
    for row in git(repo, "ls-tree", "-rz", source, "--", *paths).split(b"\0"):
        if row:
            header, path = row.split(b"\t", 1)
            mode, kind, oid = header.decode("ascii").split()
            require(kind == "blob" and mode in ("100644", "100755"), "non-regular pinned source")
            entries[path.decode()] = Entry(mode, oid)
    exact_paths(set(entries), set(paths), "pinned source")
    return entries, blobs(repo, entries.values())


def validate(repo, record_commit, version, stages):
    record = json.loads(git(repo, "show", commit(repo, record_commit) + ":" + RECORD))
    require(record["schema"] == 1 and record["default"] == "225", "invalid offline fixture record")
    version = version or record["default"]
    require(version in record["versions"], "unknown contract snapshot")
    snapshot = record["versions"][version]
    openapi = snapshot["openapiSha256"]
    require(re.fullmatch("[0-9a-f]{64}", openapi), "invalid OpenAPI digest")
    pins = snapshot["stacks"]
    exact_paths(set(pins), set(STACKS), "record stacks")
    verifier = commit(repo, snapshot["verifier"])
    authority = commit(repo, pins["nuxt"]["source"])
    ledger = json.loads(git(repo, "show", authority + ":specifications/parity.json"))
    packs = {}
    receipt = {"record": record_commit, "version": version, "openapiSha256": openapi,
               "verifier": verifier, "stacks": {}}
    for stack in STACKS:
        pin = pins[stack]
        entries, contents = source_pack(repo, stack, pin, ledger)
        expected_hash = pin["manifestSha256"]
        require(manifest(entries, contents) == expected_hash, f"{stack}: source manifest digest")
        if stack in stages:
            entries, contents = verify_stage(repo, stack, stages[stack], openapi, entries)
            require(manifest(entries, contents) == expected_hash, f"{stack}: staged manifest digest")
        spec = ("doc/" if stack == "nuxt" else "contracts/") + DOCS[0]
        require(digest(contents[entries[spec].blob]) == openapi, f"{stack}: OpenAPI digest")
        packs[stack] = entries, contents
        source_tree = git(repo, "rev-parse", pin["source"] + "^{tree}").decode().strip()
        receipt["stacks"][stack] = {"source": pin["source"], "sourceTree": source_tree, "stage": stages.get(stack),
                                    "manifestSha256": expected_hash, "shared": pin["shared"],
                                    "files": len(entries)}
    with tempfile.TemporaryDirectory(prefix="b11-contracts-") as tmp:
        root = Path(tmp)
        for stack, (entries, contents) in packs.items():
            target = root / stack
            source = pins[stack]["source"]
            export_source(repo, source, target, stack)
            for path, entry in entries.items():
                dest = target / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                with dest.open("xb") as out:
                    out.write(contents[entry.blob])
                dest.chmod(int(entry.mode[-3:], 8))
            retained, retained_bytes = pinned_files(repo, source, RETAINED[stack])
            verify_materialized(target, stack, entries | retained, contents | retained_bytes)
        require(git(repo, "rev-parse", verifier + ":scripts") == git(repo, "rev-parse", authority + ":scripts"),
                "verifier scripts tree differs from materialized source")
        modules, module_bytes = pinned_files(repo, verifier, GATE_MODULES)
        for path, entry in modules.items():
            check_disk_file(root / "nuxt", path, entry, module_bytes, "exported verifier")
        node_env = {k: v for k, v in os.environ.items() if k not in ("NODE_OPTIONS", "NODE_PATH")}
        for script in GATES:
            run = subprocess.run(["node", script, "check", "--workspace-root", ".."], cwd=root / "nuxt",
                                 env=node_env, stdout=subprocess.PIPE, text=True, check=True)
            report = json.loads(run.stdout)
            require(report["operations"] == int(version), f"{script}: operation count")
            receipt[Path(script).stem] = {k: report[k] for k in ("operations", "sharedFiles", "sha256")
                                          if k in report}
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--record-commit", required=True)
    parser.add_argument("--version", choices=("225", "230"))
    parser.add_argument("--stage", action="append", default=[], metavar="STACK=COMMIT")
    args = parser.parse_args()
    require(sys.version_info >= (3, 12) and os.name == "posix", "requires POSIX and Python >= 3.12")
    stages = {}
    for item in args.stage:
        stack, sep, ref = item.partition("=")
        require(sep and stack in STACKS and stack not in stages, "invalid or duplicate stage: " + stack)
        stages[stack] = ref
    print(json.dumps(validate(args.repo.resolve(), args.record_commit, args.version, stages), sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, KeyError, TypeError, subprocess.CalledProcessError, tarfile.TarError) as error:
        print(f"contract snapshot: {error}", file=sys.stderr)
        sys.exit(1)
