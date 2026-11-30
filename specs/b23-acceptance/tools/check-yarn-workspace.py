"""Verify the actual four-tree workspace used by Nuxt's yarn test command."""

import argparse
from collections import defaultdict
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys


PINS = Path(__file__).resolve().parents[1] / "candidates.json"
STACKS = ("nuxt", "go", "rust", "flutter")
TEST_COMMAND = "node --experimental-transform-types --test tests/*.test.mjs server/utils/*.test.ts"
SIBLING = re.compile(r"(?P<ref>(?:\.\./)+(?P<stack>go|rust|flutter)/[A-Za-z0-9_./-]+)")
COMPOSE_INPUTS = ("compose.yaml", "compose.knowledge-client.yaml", "env.example")


def git(root, *args):
    return subprocess.check_output(["git", "-C", str(root), *args], stderr=subprocess.PIPE)


def verify_checkout(root, pin):
    if root.resolve(strict=True) != root or Path(git(root, "rev-parse", "--show-toplevel").decode().strip()) != root:
        raise ValueError(f"{root.name}: not a real sibling checkout")
    head, tree = git(root, "rev-parse", "HEAD", "HEAD^{tree}").decode().splitlines()
    if (head, tree) != (pin["head"], pin["tree"]):
        raise ValueError(f"{root.name}: HEAD/tree mismatch")
    if git(root, "status", "--porcelain=v1", "--untracked-files=normal"):
        raise ValueError(f"{root.name}: dirty checkout (including untracked test inputs)")
    return {"head": head, "tree": tree}


def nuxt_test_sources(nuxt):
    package = json.loads((nuxt / "package.json").read_bytes())
    if package["scripts"]["test"] != TEST_COMMAND:
        raise ValueError("Nuxt yarn test command changed; review sibling usage before proceeding")
    names = git(nuxt, "ls-files", "-z", "--", "tests", "server/utils").decode().split("\0")
    return [name for name in names
            if (PurePosixPath(name).parent == PurePosixPath("tests") and name.endswith(".test.mjs"))
            or (PurePosixPath(name).parent == PurePosixPath("server/utils") and name.endswith(".test.ts"))]


def sibling_inputs(root, sources, compose):
    readers = defaultdict(set)
    nuxt = root / "nuxt"
    for name in sources:
        source = nuxt / name
        for match in SIBLING.finditer(source.read_text(encoding="utf-8")):
            stack = match["stack"]
            actual = (source.parent / match["ref"]).resolve(strict=True)
            expected = root / stack
            if not actual.is_relative_to(expected):
                raise ValueError(f"{name}: sibling reference outside {stack}")
            readers[(stack, actual.relative_to(expected).as_posix())].add(name)
    for stack in ("go", "rust"):
        if "tests/package-native.test.mjs" in sources:
            readers[(stack, "env.example")].add("tests/package-native.test.mjs via scripts/package-native.mjs")
            if not (nuxt / "doc/runtime-addresses.md").exists():
                readers[(stack, "contracts/runtime-addresses.md")].add("scripts/package-native.mjs fallback")
        if compose and "tests/compose-config.test.mjs" in sources:
            for name in COMPOSE_INPUTS:
                readers[(stack, name)].add("tests/compose-config.test.mjs")
    return readers


def verify_files(root, checkout, readers):
    results = []
    for (stack, name), sources in sorted(readers.items()):
        repo = root / stack
        file = repo / name
        if file.resolve(strict=True) != file or not file.is_file():
            raise ValueError(f"{stack}/{name}: not a regular tracked source file")
        expected = checkout[stack]["head"] + ":" + name
        blob = git(repo, "rev-parse", "--verify", expected).decode().strip()
        on_disk = file.read_bytes()
        if on_disk != git(repo, "cat-file", "blob", blob):
            raise ValueError(f"{stack}/{name}: loaded bytes differ from pinned Git blob")
        results.append({"path": f"{stack}/{name}", "blob": blob,
                        "sha256": hashlib.sha256(on_disk).hexdigest(), "readBy": sorted(sources)})
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workspace", type=Path)
    parser.add_argument("profile", choices=("formal", "b21-b22", "b13-b21-b22"))
    parser.add_argument("--compose", action="store_true", help="check extra files for NEKO_TEST_COMPOSE=true")
    args = parser.parse_args()
    try:
        root = args.workspace.resolve(strict=True)
        pins = json.loads(PINS.read_bytes())
        expected = pins["formal"] if args.profile == "formal" else {
            **pins["candidateSets"][args.profile], "flutter": pins["formal"]["flutter"],
        }
        checkout = {stack: verify_checkout(root / stack, expected[stack]) for stack in STACKS}
        sources = nuxt_test_sources(root / "nuxt")
        readers = sibling_inputs(root, sources, args.compose)
        if not sources or not readers:
            raise ValueError("No yarn test sources or sibling inputs detected")
        files = verify_files(root, checkout, readers)
        print(json.dumps({"profile": args.profile, "checkout": checkout, "cwd": "nuxt",
                          "command": TEST_COMMAND, "compose": args.compose,
                          "siblingFiles": files}, sort_keys=True))
        return 0
    except (OSError, KeyError, ValueError, subprocess.SubprocessError) as error:
        print(f"yarn workspace setup: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
