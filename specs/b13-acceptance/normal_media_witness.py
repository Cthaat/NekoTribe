"""Read-only observation protocol for the two local B1.3 media cases."""
from datetime import datetime
import json
from pathlib import Path
import re
import subprocess
from uuid import uuid4

from cross_read import Blocked, require

PROTOCOL = "b13-normal-media/1"
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}", re.ASCII)


def token(value):
    return isinstance(value, str) and ID.fullmatch(value) is not None


def need(condition, reason):
    if not condition:
        raise Blocked(reason)


def count(value):
    return type(value) is int and value >= 0


def timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return instant if instant.utcoffset() is not None else None
    except ValueError:
        return None


class Witness:
    def __init__(self, config, target, case, owner, trace, run, trial):
        probe = config.get("witness")
        self.config = probe if isinstance(probe, dict) else {}
        self.trace = trace
        self.mark = trial if token(trial) else uuid4().hex
        self.request = {"protocol": PROTOCOL, "run": run, "trial": trial, "target": target, "case": case,
                        "head": config["head"], "deploymentReceipt": config["deploymentReceipt"], "ownerId": owner,
                        "fileName": f"black-{self.mark}.png", "storeId": self.config.get("storeId")}
        executable = self.config.get("executable")
        self.executable = Path(executable if isinstance(executable, str) and executable else ".")
        self.started = False
        self.blocked_reason = None
        trace["witnessMarker"] = self.mark

    def _read(self, phase, inputs=None):
        payload = dict(self.request, phase=phase)
        if inputs is not None:
            payload["inputs"] = inputs
        try:
            result = subprocess.run([str(self.executable)], input=json.dumps(payload), text=True,
                                    encoding="utf-8", stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    timeout=30, check=False)
            need(result.returncode == 0 and len(result.stdout) <= 65536, "local witness collector unavailable")
            value = json.loads(result.stdout)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            raise Blocked("local witness collector unavailable") from None
        need(isinstance(value, dict) and all(value.get(k) == payload[k] for k in (
            "protocol", "run", "trial", "phase", "case", "target", "head", "deploymentReceipt",
            "ownerId", "fileName", "storeId")), "witness correlation or deployment binding missing")
        return value

    def __enter__(self):
        try:
            need(token(self.request["run"]) and token(self.request["trial"]), "batch run and trial correlation")
            need(self.executable.is_absolute() and self.executable.is_file()
                 and token(self.request["storeId"]), "local witness executable and store binding")
            value = self._read("start")
            self.started = True
            self.opened_at = timestamp(value.get("openedAt"))
            need(value.get("status") == "ready" and self.opened_at is not None,
                 "isolated local witness window unavailable")
        except Blocked as exc:
            self.blocked_reason = str(exc)
        return self

    def __exit__(self, *_exc):
        if self.started:
            try:
                self._read("cancel")
            except Blocked:
                pass  # The collector expires abandoned observation windows.

    def finish(self, media, **extra):
        need(self.started and self.blocked_reason is None,
             self.blocked_reason or "local witness collector not started")
        inputs = {"media": [{"mediaId": item["mediaId"], "scope": item["scope"]} for item in media], **extra}
        value = self._read("finish", inputs)
        opened = timestamp(value.get("openedAt"))
        closed = timestamp(value.get("closedAt"))
        need(value.get("status") == "observed" and value.get("windowClosed") is True
             and opened == self.opened_at and closed is not None and closed > opened
             and token(value.get("evidenceId")), "finalized independent witness receipt")
        self.started = False
        self.trace["witnessEvidenceId"] = value["evidenceId"]
        self.trace["witnessWindow"] = {"openedAt": opened.isoformat(), "closedAt": closed.isoformat()}
        store = value.get("storageBinding")
        need(isinstance(store, dict) and token(store.get("source")) and token(store.get("storeId"))
             and isinstance(store.get("kind"), str), "deployed storage binding witness")
        require(store["kind"] == "local" and store["storeId"] == self.request["storeId"],
                "mounted store binding differs from isolated local deployment")
        return value


def asset_rows(value, expected, witness):
    db = value.get("oracle")
    need(isinstance(db, dict) and token(db.get("source")) and db.get("readOnly") is True and db.get("coverageComplete") is True
         and isinstance(db.get("assets"), list), "independent Oracle asset-row coverage")
    rows = db["assets"]
    shape = all(isinstance(row, dict) and type(row.get("mediaId")) is int
                and type(row.get("ownerId")) is int and isinstance(row.get("key"), str)
                and "mediumKey" in row and "thumbnailKey" in row for row in rows)
    need(shape, "Oracle witness asset identity fields")
    actual = [(row["mediaId"], row.get("scope")) for row in rows]
    require(sorted(actual, key=lambda row: row[0]) == sorted(expected), "Oracle rows match uploaded media IDs and scopes")
    require(all(row["ownerId"] == witness.request["ownerId"] and row.get("status") == "ready"
                and row.get("fileName") == witness.request["fileName"] for row in rows), "Oracle row owner, state and fixture")
    require(all(row["key"].startswith("posts/" if row["scope"] == "public" else f'private/{row["scope"]}/')
                for row in rows), "Oracle row storage namespace")
    witness.trace["oracleAssetRows"] = len(rows)
    return db, {row["mediaId"]: row for row in rows}


def local_scope(witness, uploads, expected):
    value = witness.finish(uploads)
    db, _ = asset_rows(value, [(row["mediaId"], row["scope"]) for row in uploads], witness)
    sessions = db.get("sessions")
    scopes = {row["scope"] for row in uploads}
    need(db.get("sessionCoverageComplete") is True and isinstance(sessions, dict)
         and set(sessions) == scopes, "owner and trial filename session-row witness")
    for scope in scopes:
        data = sessions[scope]
        need(isinstance(data, dict) and all(count(data.get(k)) for k in ("before", "after", "inserts")),
             "local session baseline, final rows and insert observation")
        need(data["before"] == 0, "trial session marker already present")
    delta = {scope: sessions[scope]["after"] - sessions[scope]["before"] for scope in sorted(scopes)}
    inserts = sum(data["inserts"] for data in sessions.values())
    witness.trace.update(sessionRows=sum(delta.values()), sessionDeltas=delta, sessionInserts=inserts)
    require(all(n == expected["sessionRows"] for n in delta.values()) and inserts == 0,
            "local plan allocated upload sessions")
    service = value.get("service")
    need(isinstance(service, dict) and token(service.get("source")) and service.get("completeCoverageComplete") is True
         and count(service.get("completeCalls")), "full service complete-call observation")
    witness.trace["completeCalls"] = service["completeCalls"]
    require(service["completeCalls"] == expected["completeCalls"], "unexpected service complete invocation")


def local_preview_keys(witness, uploads, group_id, digest, expected):
    value = witness.finish(uploads, groupId=group_id)
    _, rows = asset_rows(value, [(row["mediaId"], row["scope"]) for row in uploads], witness)
    public_id, private_id = (item["mediaId"] for item in uploads)
    public, private = rows[public_id], rows[private_id]
    for role in ("thumb", "medium"):
        field = "thumbnailKey" if role == "thumb" else "mediumKey"
        require(public.get(field) == public["key"] + expected[role + "Suffix"], "Oracle " + role + " key")
    require(private["mediumKey"] is None and private["thumbnailKey"] is None, "private Oracle derivative columns")
    binding = value.get("binding")
    need(isinstance(binding, dict) and token(binding.get("source")) and binding.get("lockObserved") is True
         and binding.get("commitObserved") is True and type(binding.get("groupId")) is int
         and type(binding.get("mediaId")) is int, "committed group alias and locked media-ID witness")
    require(binding["groupId"] == group_id and binding["mediaId"] == public_id
            and binding.get("inputKey") == public["mediumKey"]
            and binding.get("canonicalKey") == public["key"], "group medium resolves to original media row")
    witness.trace["boundMediaId"] = binding["mediaId"]
    inventory = value.get("privateInventory")
    need(isinstance(inventory, dict) and token(inventory.get("source")) and inventory.get("coverageComplete") is True
         and count(inventory.get("baselineObjects")) and isinstance(inventory.get("objects"), list),
         "independent complete local private object inventory")
    need(inventory["baselineObjects"] == 0, "private inventory baseline includes pre-existing objects")
    require(inventory.get("kind") == "local" and inventory.get("storeId") == witness.request["storeId"]
            and inventory.get("mediaId") == private_id, "private inventory storage binding and media ID")
    objects = inventory["objects"]
    need(all(isinstance(item, dict) and isinstance(item.get("key"), str) for item in objects),
         "private physical object keys")
    originals = [item for item in objects if item["key"] == private["key"]]
    require(len(originals) == 1 and originals[0].get("sha256") == digest, "private physical original identity and bytes")
    derivative_count = len(objects) - len(originals)
    witness.trace["privateDerivativeObjects"] = derivative_count
    require(derivative_count == expected["privateDerivatives"], "unexpected private derivative objects")
