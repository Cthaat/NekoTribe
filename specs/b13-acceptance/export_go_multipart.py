"""Launch the pinned Go candidate's public fixture exporter in the unified batch."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile

HEAD = "3943a7afd988137b05864e67eaf2a461b7bd133f"
AUTHORITY = "4968b38d58bf231b8fe93e31eb4c2f7385b97d87"
VECTOR_SHA = "e29cff974023f9d9e34456fb32598419c285a2e72b2462a96a063319f0a5d404"
HERE = Path(__file__).resolve().parent
SERVER = Path("internal/server")


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def splice(text, old, new):
    if text.count(old) != 1:
        raise SystemExit("pinned source overlay anchor differs")
    return text.replace(old, new, 1)


def overlays(tree, root, fixture):
    originals = {name: (tree / SERVER / name).read_text(encoding="utf-8") for name in (
        "multipart_provider.go", "multipart_init.go", "multipart_protocol_test.go")}
    provider = splice(
        originals["multipart_provider.go"],
        "\tdigest := sha256.Sum256([]byte(canonical))\n",
        "\tdigest := sha256.Sum256([]byte(canonical))\n"
        "\tif b13ExportObserveCanonical != nil { b13ExportObserveCanonical(digest) }\n",
    ) + "\nvar b13ExportObserveCanonical func([32]byte)\n"
    init = splice(
        originals["multipart_init.go"],
        "\tu.ID, e = randomUUID()\n",
        "\tif b13ExportUploadID == \"\" { u.ID, e = randomUUID() } else { u.ID = b13ExportUploadID }\n",
    ) + "\nvar b13ExportUploadID string\n"
    imports = ("bytes", "context", "encoding/hex", "encoding/json", "fmt", "image", "image/png",
               "io", "net/http", "net/http/httptest", "os")
    tests = splice(originals["multipart_protocol_test.go"], "import (\n",
                   "import (\n" + "".join(f'\t"{name}"\n' for name in imports))
    tests += "\n" + fixture.decode("utf-8")

    replacements = {}
    for name, text in zip(originals, (provider, init, tests), strict=True):
        overlay = root / name
        overlay.write_bytes(text.encode())
        replacements[str(tree / SERVER / name)] = str(overlay)
    return {"Replace": replacements}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--go-tree", required=True, type=Path)
    parser.add_argument("--authority", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    tree = args.go_tree.resolve(strict=True)
    if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=tree, text=True).strip() != HEAD:
        raise SystemExit("Go worktree must be checked out at the frozen candidate")
    if subprocess.check_output(["git", "status", "--porcelain=v1", "--untracked-files=all"], cwd=tree).strip():
        raise SystemExit("Go worktree must be clean")
    if args.out.exists() or args.out.resolve().is_relative_to(tree):
        raise SystemExit("report must be a fresh path outside the Go checkout")
    scenario = (args.authority / "specifications/scenarios/media-multipart.json").read_bytes()
    if sha(scenario) != VECTOR_SHA:
        raise SystemExit("authority vector digest mismatch")
    vector = json.loads(scenario)
    signing_input = {key: vector["signingFixture"][key] for key in
                     ("host", "key", "bucket", "region", "utc", "sessionToken", "uploadId",
                      "partNumber", "contentLength", "expiresSeconds")}
    objects = next(case["given"] for case in vector["cases"] if case["id"] == "cross-stack-object-keys")
    fixture = (HERE / "go_vectors_fixture.go.txt").read_bytes()
    with tempfile.TemporaryDirectory(prefix="b13-go-export-") as temp:
        root = Path(temp)
        overlay = root / "overlay.json"
        overlay.write_text(json.dumps(overlays(tree, root, fixture)), encoding="utf-8")
        inputs, result = root / "inputs.json", root / "actual.json"
        inputs.write_text(json.dumps({"signing": signing_input, "objects": objects}), encoding="utf-8")
        env = dict(os.environ, GOFLAGS="", GOWORK="off", GOTOOLCHAIN="local", GOPROXY="off", GOSUMDB="off",
                   CGO_ENABLED="0", B13_EXPORT_INPUT=str(inputs), B13_EXPORT_RESULT=str(result))
        subprocess.run(["go", "test", "-mod=readonly", "-count=1", "-timeout=2m", "-overlay",
                        str(overlay), "./internal/server", "-run",
                        "^(TestMultipartSigningFixture|TestMultipartPublicVectorExport)$"],
                       cwd=tree, env=env, check=True, timeout=600)
        observed = json.loads(result.read_bytes())
    if set(observed) != {"sigv4", "cross-stack-object-keys"}:
        raise SystemExit("candidate exporter returned an incomplete report")
    receipt = "go-public-vector:" + sha(Path(__file__).read_bytes() + b"\x00" + fixture)
    report = {name: {"head": HEAD, "authority": AUTHORITY, "observationReceipt": receipt, "output": value}
              for name, value in observed.items()}
    report["cross-stack-object-keys"]["fixture"] = objects
    with args.out.open("x", encoding="utf-8", newline="\n") as output:
        json.dump(report, output, indent=2)
        output.write("\n")


if __name__ == "__main__":
    main()
