"""Use an existing W3C browser or Appium UiAutomator2 session. No internal app calls."""
import json
import os
import re
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET


class Blocked(Exception):
    pass


class Different(Exception):
    pass


def wait(fn, label, timeout=8):
    stop = time.monotonic() + timeout
    while True:
        result = fn()
        if result:
            return result
        if time.monotonic() >= stop:
            raise Different(label)
        time.sleep(.08)


WEB_LABELS = ["Unread notifications", "Direct messages", "Channel messages", "Unread mentions",
              "Pending group invites", "Pending moderation cases"]
MOBILE_LABELS = ["Alerts", "Direct", "Group channels", "Mentions",
                 "Pending group invitations", "Pending moderation cases"]
ELEMENT = "element-6066-11e4-a52e-4f54-a204-4f735466cecf"


class Surface:
    def __init__(self, kind, cfg):
        self.kind = kind
        self.cfg = cfg
        self.url = cfg["sessionUrl"].rstrip("/")
        self.labels = WEB_LABELS if kind == "web" else MOBILE_LABELS

    def command(self, method, path, body=None):
        req = urllib.request.Request(self.url + path, method=method,
                                     data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=12) as r:
                return json.load(r)["value"]
        except (OSError, ValueError, KeyError) as exc:
            # WebDriver error bodies and endpoint URLs can contain private input.
            raise Blocked("device session or WebDriver command unavailable: " + path.split("/")[-1]) from exc

    def js(self, script, *args):
        return self.command("POST", "/execute/sync", {"script": script, "args": args})

    def elements(self, locator):
        using, value = locator
        return self.command("POST", "/elements", {"using": using, "value": value})

    def visible(self, locator):
        return [item[ELEMENT] for item in self.elements(locator)
                if self.command("GET", "/element/" + item[ELEMENT] + "/displayed")]

    def action(self, name):
        steps = self.cfg.get("actions", {}).get(name)
        if steps is None and name in ("loginA", "loginB"):
            account = name[-1]
            if self.kind == "web":
                user = ["css selector", "input[autocomplete=username]"]
                password = ["css selector", "input[autocomplete=current-password]"]
                submit = ["css selector", "form button[type=submit]"]
            else:
                user = ["xpath", "(//android.widget.EditText)[1]"]
                password = ["xpath", "//android.widget.EditText[@password='true']"]
                submit = ["xpath", "//*[@clickable='true' and @content-desc='Sign in']"]
            steps = [["typeEnv", user, "B12_LOGIN_" + account],
                     ["typeEnv", password, "B12_PASSWORD_" + account], ["click", submit]]
        if steps is None and name == "openPanel":
            if self.kind == "web":
                return  # Mail renders the summary inline.
            steps = [["click", ["accessibility id", "Unread summary"]]]
        if not steps:
            raise Blocked("missing normal UI steps: " + name)
        for step in steps:
            op, *args = step
            if op == "clickIfVisible":
                if not self.visible(args[0]):
                    continue
                op = "click"
            el = wait(lambda: self.visible(args[0]), "normal control missing: " + name)
            if len(el) != 1:
                raise Blocked("ambiguous UI control: " + name)
            endpoint = "/element/" + el[0]
            if op == "click":
                self.command("POST", endpoint + "/click", {})
            elif op == "typeEnv":
                value = os.environ.get(args[1])
                if not value:
                    raise Blocked("missing isolated login input")
                self.command("POST", endpoint + "/clear", {})
                self.command("POST", endpoint + "/value", {"text": value})
            elif op != "visible":
                raise Blocked("unsupported normal control action")

    def foreground_cycle(self):
        if self.kind == "web":
            original = self.command("GET", "/window")
            other = self.command("POST", "/window/new", {"type": "tab"})["handle"]
            self.command("POST", "/window", {"handle": other})
            if self.command("GET", "/window") != other:
                raise Blocked("temporary device tab did not take focus")
            self.command("DELETE", "/window")
            self.command("POST", "/window", {"handle": original})
            states = self.js("return window.__b12Vis || []")
            if "hidden" not in states or states[-1:] != ["visible"]:
                raise Blocked("device did not deliver hidden then visible")
        else:
            self.js("mobile: pressKey", {"keycode": 3})
            app = self.cfg["appId"]
            wait(lambda: self.js("mobile: queryAppState", {"appId": app}) in (2, 3),
                 "application did not background")
            self.js("mobile: activateApp", {"appId": app})
            wait(lambda: self.js("mobile: queryAppState", {"appId": app}) == 4,
                 "application did not foreground")

    def arm_visibility(self):
        if self.kind == "web":
            self.js("""window.__b12Vis=[];
                if (!window.__b12VisHook) {
                  document.addEventListener('visibilitychange', () => window.__b12Vis.push(document.visibilityState));
                  window.__b12VisHook=true;
                }""")

    def sample(self):
        """None for absent, six integers for present, partial/duplicate rows never count as absent."""
        if self.kind == "web":
            if not self.js("return /^\\/user\\/[^/]+\\/notifications\\/?$/.test(location.pathname)"):
                raise Blocked("normal Web inbox is not open")
            rows = self.js("""
                const visible = el => el.checkVisibility ? el.checkVisibility() : !!el.getClientRects().length;
                const dl = [...document.querySelectorAll('dl[aria-label="Unread and pending"]')].filter(visible);
                return dl.flatMap(el => [...el.children].filter(visible).map(row => [
                    row.querySelector('dt')?.innerText.trim(), row.querySelector('dd')?.innerText.trim()
                ]));
            """)
        else:
            root = ET.fromstring(self.command("GET", "/source"))
            rows = []
            # Flutter normally merges title and trailing Badge into one ListTile semantics node.
            # Use the smallest common ancestor for splits, accepting only one label and one value.
            def visit(node):
                if node.get("displayed") == "false":
                    return [], []
                tokens = []
                found = []
                for child in node:
                    child_tokens, child_found = visit(child)
                    tokens.extend(child_tokens)
                    found.extend(child_found)
                for attr in ("content-desc", "text"):
                    value = node.get(attr, "").strip()
                    if value:
                        tokens.extend(s.strip() for s in re.split(r"[\n,]", value) if s.strip())
                labels = [v for v in tokens if v in self.labels]
                nums = [v for v in tokens if re.fullmatch(r"[0-9]+", v)]
                if not found and len(labels) == 1 and len(nums) == 1:
                    found.append([labels[0], nums[0]])
                return tokens, found
            # Avoid counting unrelated notifications behind the sheet. UI selectors must
            # anchor the sheet by its heading; no title means no sheet is being observed.
            title = any("Unread summary" in (n.get("text"), n.get("content-desc"))
                        for n in root.iter() if n.get("displayed") != "false" and n.get("clickable") != "true")
            if not title:
                raise Blocked("native summary sheet heading is not observable")
            if title:
                tokens, rows = visit(root)
                # A visible category with no paired value is a partial display.
                # A destination in loading state has no category tiles at all.
                if any(label in tokens for label in self.labels[2:]) and not rows:
                    raise Different("visible category without a recognized badge")
        if not rows:
            return None
        labels = [row[0] for row in rows]
        if len(rows) != 6 or set(labels) != set(self.labels):
            raise Different("incomplete or duplicate visible summary rows")
        values = dict(rows)
        if any(not isinstance(values[k], str) or not re.fullmatch(r"[0-9]+", values[k]) for k in self.labels):
            raise Different("non-numeric badge")
        return [int(values[k]) for k in self.labels]
