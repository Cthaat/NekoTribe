"""mitmdump addon for one isolated UI device. Records no headers, URLs or raw frames."""
import asyncio
import json
import os
import re
import time
from pathlib import Path
from urllib.parse import urlsplit

FIELDS = ("notifications_unread", "dm_unread", "channel_unread", "mentions_unread",
          "group_invites_pending", "moderation_pending")
SUMMARY = "/api/v2/sync/unread-summary"


class DeviceWire:
    def running(self):
        self.root = Path(os.environ["B12_UI_WIRE_DIR"])
        cfg = json.loads((self.root / "origins.json").read_text())
        # Map exact scheme/host/port (ws -> http) to isolated backend alias.
        self.origins = cfg["origins"]
        self.ws_paths = set(cfg["wsPaths"])
        self.connections = {}
        self.task = asyncio.create_task(self.control_loop())
        self.event("ready")

    def event(self, kind, **extra):
        with (self.root / "wire.jsonl").open("a", encoding="utf-8") as f:
            print(json.dumps(dict(kind=kind, ms=time.time_ns() // 1_000_000, **extra)), file=f)

    def match(self, flow):
        url = urlsplit(flow.request.pretty_url)
        return self.origins.get(url.scheme + "://" + url.netloc), url.path

    def request(self, flow):
        backend, path = self.match(flow)
        if path == SUMMARY and flow.request.method == "GET":
            self.event("get", backend=backend or "unexpected", flow=flow.id)
        if backend and path in self.ws_paths and (self.root / "disconnect").exists():
            flow.kill()

    async def response(self, flow):
        backend, path = self.match(flow)
        if backend and path == "/api/v2/notifications" and flow.request.method == "GET":
            self.event("mailbox", backend=backend, status=flow.response.status_code)
        if not backend or path != SUMMARY or flow.request.method != "GET":
            return
        status = flow.response.status_code
        counts = stamp = None
        if status == 200:
            try:
                data = json.loads(flow.response.content)["data"]
                values = [data[key] for key in FIELDS]
                if all(type(x) is int and x >= 0 for x in values):
                    counts = values
                raw = data.get("updated_at")
                if isinstance(raw, str) and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", raw):
                    stamp = raw
            except (TypeError, KeyError, ValueError):
                pass
        item = dict(backend=backend, flow=flow.id, status=status, counts=counts, stamp=stamp)
        if (self.root / "hold").exists():
            self.event("held", **item)
            while (self.root / "hold").exists():
                await asyncio.sleep(.025)
        self.event("response", **item)

    def websocket_start(self, flow):
        backend, path = self.match(flow)
        if backend and path in self.ws_paths:
            self.connections[flow.id] = flow
            self.event("open", flow=flow.id, backend=backend)

    def websocket_end(self, flow):
        if self.connections.pop(flow.id, None) is not None:
            self.event("close", flow=flow.id, backend=self.match(flow)[0])

    def websocket_message(self, flow):
        if flow.id not in self.connections:
            return
        message = flow.websocket.messages[-1]
        if message.from_client:
            return
        try:
            data = json.loads(message.content)
            if data.get("type") == "unread_summary_invalidated":
                self.event("hint", flow=flow.id, backend=self.match(flow)[0])
            if data.get("type") == "system_notification" and data.get("data", {}).get("code") == "realtime_status":
                if data["data"].get("remote_events") == "connected":
                    self.event("connected", flow=flow.id, backend=self.match(flow)[0])
        except (ValueError, AttributeError, TypeError):
            pass

    async def control_loop(self):
        while True:
            (self.root / "capture.alive").touch()
            await asyncio.sleep(.5)

    def done(self):
        if hasattr(self, "task"):
            self.task.cancel()


addons = [DeviceWire()]
