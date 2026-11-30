"""Check out and assemble the fixed B2.2 server inputs."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys


def main(root):
    here = Path(__file__).resolve().parent
    pins = json.loads((here / "candidates.json").read_bytes())
    if pins["status"] != "frozen":
        raise SystemExit("B2.2 handoff has not been frozen")
    repo = root / "repo"

    def git(*args, path=repo):
        return subprocess.check_output(["git", "-c", "core.autocrlf=false", "-C", str(path), *args])

    def attach(pin, target, ref=None):
        head = pin["head"]
        if ref:
            try:
                git("fetch", "--no-tags", "origin", ref)
            except subprocess.CalledProcessError:
                pass
            if subprocess.run(["git", "-C", str(repo), "cat-file", "-e", head],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode:
                git("fetch", "--no-tags", "origin", head)
        target.parent.mkdir(parents=True, exist_ok=True)
        git("worktree", "add", "--detach", str(target), head)
        if git("rev-parse", "HEAD", path=target).decode().strip() != head:
            raise ValueError("head differs")
        if pin.get("tree") and git("rev-parse", "HEAD^{tree}", path=target).decode().strip() != pin["tree"]:
            raise ValueError("tree differs")
        for path, expected in pin.get("artifacts", {}).items():
            raw = (target / path).read_bytes()
            if hashlib.sha256(raw).hexdigest() != expected["sha256"]:
                raise ValueError(f"pinned input bytes differ at {path}")

    authority, gate = pins["authority"], pins["contractGate"]
    attach(gate, root / "contract", f"refs/pull/{gate['pr']}/head")
    attach(authority, root / "authority")
    ready = set()
    for group, directory in (("formal", "formal"), ("candidates", "trees")):
        for stack, pin in pins[group].items():
            ref = (f"refs/heads/{pin['branch']}" if group == "formal"
                   else f"refs/pull/{pin['chain'][-1]['pr']}/head")
            try:
                attach(pin, root / directory / stack, ref)
                ready.add((group, stack))
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                print(f"BLOCKED {group}.{stack}: {type(error).__name__}", file=sys.stderr)

    def overlay(stack, entries):
        for source, destination in entries:
            path = root / "assembled" / stack / destination
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(git("show", f"{gate['head']}:{source}"))

    try:
        oracle = pins["oracle"]
        git("fetch", "--no-tags", "origin", "refs/pull/185/head")
        raw = git("show", f"{oracle['b21Authority']}:{oracle['b21Catalog']}")
        if hashlib.sha256(raw).hexdigest() != oracle["b21CatalogSource"]["sha256"]:
            raise ValueError("B2.1 catalog bytes differ")
        (root / "b21-catalog.json").write_bytes(raw)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"BLOCKED combined catalog: {type(error).__name__}", file=sys.stderr)

    authority_files = ["doc/v2.openapi.json", "doc/runtime-addresses.md", "doc/contracts.manifest.json",
                       "scripts/contracts.mjs", "scripts/b22-candidate-nitro.mjs",
                       "server/database/schema-definition.mjs"]
    mirrors = {"go": "manifest.json", "rust": "manifest.json", "flutter": "source.json"}
    for stack in ("nuxt", *mirrors):
        group = "formal" if stack == "flutter" else "candidates"
        if (group, stack) not in ready:
            continue
        pin = pins[group][stack]
        try:
            attach(pin, root / "assembled" / stack)
            if stack == "nuxt":
                overlay(stack, [(path, path) for path in authority_files])
            else:
                overlay(stack, [("doc/v2.openapi.json", "contracts/v2.openapi.json"),
                                ("doc/runtime-addresses.md", "contracts/runtime-addresses.md"),
                                ("doc/contracts.manifest.json", f"contracts/{mirrors[stack]}")])
            (root / "assembled" / f"{stack}.ready").touch()
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            print(f"BLOCKED assembled.{stack}: {type(error).__name__}", file=sys.stderr)


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
