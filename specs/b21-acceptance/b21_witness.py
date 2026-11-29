"""Validate structured measurements emitted by an isolated site operator."""
from contextlib import ExitStack
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory, TemporaryFile

TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}\Z")
MAX_RECEIPT = 256 * 1024


class Blocked(Exception):
    pass


def token(value):
    return isinstance(value, str) and TOKEN.fullmatch(value) is not None


def in_window(item, opened, closed):
    try:
        start, end = (datetime.fromisoformat(item[key].replace("Z", "+00:00"))
                      for key in ("startedAt", "finishedAt"))
        return opened <= start <= end <= closed
    except (AttributeError, KeyError, TypeError, ValueError):
        return False


def collector(site, group, driver, root):
    if driver:
        folder = root / "drivers" / group
        try:
            if folder.resolve(strict=True) != folder:
                raise Blocked("driver package path differs from its pin")
            entries = driver["files"]
            if not entries or driver["entry"] not in entries:
                raise Blocked("driver entry is not pinned")
            members = list(folder.rglob("*"))
            if any(path.is_symlink() or path.resolve(strict=True) != path for path in members):
                raise Blocked("driver package contains an untrusted path")
            actual = {path.relative_to(folder).as_posix() for path in members if path.is_file()}
            if actual != set(entries):
                raise Blocked("driver package file inventory differs from pin")
            for name, expected in entries.items():
                path = folder / name
                if path.resolve(strict=True) != path or path.is_symlink():
                    raise Blocked("driver path escapes its package")
                if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
                    raise Blocked("driver file changed: " + name)
            runtime = {"python": sys.executable, "node": shutil.which("node")}.get(driver["runtime"])
            if not runtime:
                raise Blocked("pinned driver runtime unavailable")
            return [runtime, str(folder / driver["entry"])], folder
        except (KeyError, OSError, TypeError) as exc:
            raise Blocked("pinned driver package unavailable") from None
    command = site.get("collector", {})
    if not isinstance(command, dict) or not isinstance(command.get("executable"), str):
        raise Blocked("private collector configuration missing")
    executable = Path(command["executable"])
    if not executable.is_absolute() or executable.is_symlink() or not executable.is_file():
        raise Blocked("trusted private collector executable missing")
    if hashlib.sha256(executable.read_bytes()).hexdigest() != command.get("sha256"):
        raise Blocked("collector executable differs from pin")
    return [str(executable)], executable.parent


def preflight(site, identity, case, pins, *, driver, root, site_path):
    if not isinstance(site, dict) or site.get("isolated") is not True or site_path is None:
        raise Blocked("isolated product site and independent observer are required")
    group = identity["group"]
    argv, cwd = collector(site, group, driver, root)
    if driver and driver.get("siteRequired"):
        config = site.get(group)
        if not isinstance(config, dict) or any(not config.get(key) for key in driver["siteRequired"]):
            raise Blocked("private " + group + " site capabilities not configured")
    if not token(site.get("binding")):
        raise Blocked("site audit binding missing")
    deployments = site.get("deployments", {})
    if not isinstance(deployments, dict):
        raise Blocked("fixed isolated deployments missing")
    deploy = {}
    for stack, head in identity["heads"].items():
        deployment = deployments.get(stack, {})
        if (not isinstance(deployment, dict) or deployment.get("head") != head
                or deployment.get("tree") != pins[stack]["tree"]
                or not token(deployment.get("receipt"))):
            raise Blocked("fixed isolated deployment receipt missing for " + stack)
        deploy[stack] = deployment["receipt"]
    bindings = site.get("sourceBindings", {})
    sources = {check["source"] for check in case["checks"]}
    if not isinstance(bindings, dict) or any(not token(bindings.get(source)) for source in sources):
        raise Blocked("required independent evidence source is not configured")
    required_bindings = {source: bindings[source] for source in sources}
    if len(set(required_bindings.values())) != len(required_bindings):
        raise Blocked("independent evidence source bindings must be distinct")
    return argv, cwd, deploy, required_bindings


def observe(site, identity, case, vector, pins, *, driver, root, site_path):
    argv, cwd, deploy, required_bindings = preflight(
        site, identity, case, pins, driver=driver, root=root, site_path=site_path)
    sources = set(required_bindings)
    opened = datetime.now(timezone.utc)
    vector_sha = hashlib.sha256(json.dumps(vector, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    request = {**identity, "openedAt": opened.isoformat(), "vectorSha256": vector_sha, "protocol": "b21-observation/1", "siteBinding": site["binding"],
               "deploymentReceipts": deploy, "sourceBindings": required_bindings,
               "measurements": [{"source": check["source"], "key": check["key"]} for check in case["checks"]]}
    try:
        with ExitStack() as resources:
            output = resources.enter_context(TemporaryFile())
            manifest_path = root / "candidates.json"
            if driver and driver.get("manifestSibling"):
                stage = Path(resources.enter_context(TemporaryDirectory(prefix="b21-driver-"))) / "entry"
                shutil.copytree(cwd, stage)
                shutil.copyfile(manifest_path, stage / "candidates.json")
                cwd, argv = stage, [argv[0], str(stage / driver["entry"])]
            env = {**os.environ, "B21_SITE_FILE": str(site_path), "B21_CANDIDATES_FILE": str(manifest_path),
                   "PYTHONDONTWRITEBYTECODE": "1"}
            result = subprocess.run(argv, input=json.dumps(request).encode(), cwd=cwd, env=env,
                                    stdout=output, stderr=subprocess.DEVNULL, timeout=1200)
            output.seek(0)
            raw = output.read(MAX_RECEIPT + 1)
        if result.returncode != 0 or len(raw) > MAX_RECEIPT:
            raise Blocked("private collector unavailable or output exceeds limit")
        reply = json.loads(raw)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise Blocked("private collector unavailable: " + type(exc).__name__) from None
    if not isinstance(reply, dict) or reply.get("binding") != request:
        raise Blocked("private collector run/trial binding mismatch")
    if reply.get("status") != "observed":
        raise Blocked("required product observations not supplied")
    evidence = reply.get("evidence", {})
    if not isinstance(evidence, dict):
        raise Blocked("private collector returned malformed evidence")
    closed = datetime.now(timezone.utc)
    audit_ids, failures, missing = {}, [], []
    for source in sources:
        item = evidence.get(source, {})
        if (not isinstance(item, dict) or item.get("binding") != required_bindings[source]
                or item.get("trial") != identity["trial"] or item.get("complete") is not True
                or not token(item.get("receipt")) or not in_window(item, opened, closed)):
            missing.append(source)
        else:
            audit_ids[source] = item["receipt"]
    if len(set(audit_ids.values())) != len(audit_ids):
        raise Blocked("independent evidence receipts must be distinct")
    for check in case["checks"]:
        source, key = check["source"], check["key"]
        if source not in audit_ids:
            continue
        actual = evidence[source].get("values", {})
        if not isinstance(actual, dict) or key not in actual:
            missing.append(source + "." + key)
        elif json.dumps(actual[key], sort_keys=True) != json.dumps(check["expected"], sort_keys=True):
            failures.append(source + "." + key)
    # Only opaque references and predefined field names cross the report boundary.
    return {"status": "FAIL" if failures else "BLOCKED" if missing else "PASS",
            "failedChecks": failures, "missingEvidence": missing, "evidence": audit_ids}
