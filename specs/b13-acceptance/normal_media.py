"""Normal product paths for the four per-stack B1.3 rows. No standalone entry point."""
import hashlib
from contextlib import ExitStack, closing
from io import BytesIO
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from uuid import uuid4

from cross_read import Blocked, envelope, origin, require

CASES = frozenset(("black-preview", "legacy-media", "local-preview-keys", "local-scope"))
BLACK_SHA = "461028f5b2c7ccef4602439c641d1c7d0d5315f48f7f89cb1ffb5dc9ed9644de"
OLD_FIELDS = ("media_id", "media_type", "file_name", "public_url", "thumbnail_url",
              "file_size", "mime_type", "width", "height", "duration", "alt_text",
              "description", "status", "created_at")
TIMEOUT = dict(timeout=30000, max_redirects=0)


def positive(value):
    return type(value) is int and value > 0


def dto(response, label):
    require(response.status == 200, f"{label} HTTP {response.status}")
    value = response.json()
    require(isinstance(value, dict) and value.get("code") == 200
            and isinstance(value.get("data"), dict), label + " v2 response")
    return value["data"]


def public_address(base, value, allowed):
    require(isinstance(value, str) and bool(value), "public URL")
    url = urljoin(base + "/", value)
    parts = urlsplit(url)
    require(not parts.query and not parts.fragment and origin(url) in allowed, "public origin/path")
    return url


def preview(asset, expected):
    variants = asset.get("variants")
    require(isinstance(variants, dict) and variants.get("thumb") == asset.get("thumbnail_url")
            and variants.get("original") == asset.get("public_url")
            and all(isinstance(variants.get(k), str) and variants[k] for k in ("thumb", "medium", "original"))
            and asset.get("blurhash") == expected, "preview URLs and exact BlurHash")
    return variants


def selected(post, media_id):
    rows = [m for m in post.get("media", []) if m.get("media_id") == media_id]
    require(len(rows) == 1, "post contains original media ID exactly once")
    return rows[0]


class Trial:
    def __init__(self, api, guest, base, allowed, owner, trace, black):
        self.api, self.guest, self.base, self.allowed = api, guest, base, allowed
        self.owner, self.trace, self.black = owner, trace, black
        self.filename = "black.png"

    def upload(self, scope, plan=False):
        path = "/api/v2/media" if scope == "public" else "/api/v2/media/private"
        if plan:
            self.trace["phase"] = "local-init-" + scope
            data = envelope(self.api, "/api/v2/media/uploads/init", {
                "file_name": self.filename, "file_size": len(self.black), "mime_type": "image/png",
                "sha256": BLACK_SHA, "access_scope": scope}, "upload initialized")
            require(data == {"mode": "local", "upload_path": path}, "local plan for " + scope)
            path = data["upload_path"]
        self.trace["phase"] = "upload-" + scope
        media = dto(self.api.post(path, multipart={
            "file": {"name": self.filename, "mimeType": "image/png", "buffer": self.black},
            "access_scope": scope}, **TIMEOUT), "ordinary upload")
        mid = media.get("media_id")
        require(positive(mid) and media.get("status") == "ready" and media.get("mime_type") == "image/png"
                and media.get("file_size") == len(self.black), "ready PNG")
        step = dict(scope=scope, path=path, mediaId=mid, init=plan)
        self.trace.setdefault("uploads", []).append(step)
        self.trace["phase"] = "read-original-" + scope
        if scope == "public":
            body = self.public(media["public_url"], "image/png")
        else:
            content = f"/api/v2/media/{mid}/content"
            require(media.get("public_url") == content and "thumbnail_url" in media
                    and media["thumbnail_url"] is None and "variants" not in media
                    and "blurhash" not in media, "private projection")
            response = self.api.get(content, **TIMEOUT)
            require(response.status == 200, "owner private read HTTP " + str(response.status))
            body = response.body()
        digest = hashlib.sha256(body).hexdigest()
        require(body == self.black, "original content readback")
        step["readSha256"] = digest
        return media

    def public(self, value, mime):
        url = public_address(self.base, value, self.allowed)
        response = self.guest.get(url, **TIMEOUT)
        require(response.status == 200 and response.headers.get("content-type", "").split(";")[0].lower()
                == mime, "anonymous public read " + mime + " HTTP " + str(response.status))
        return response.body()

    def black_preview(self, case):
        from PIL import Image
        expect = case["expect"]
        asset = self.upload("public")
        variants = preview(asset, expect["blurhash"])
        self.trace["phase"] = "decode-public-previews"
        for role in ("thumb", "medium"):
            with Image.open(BytesIO(self.public(variants[role], "image/jpeg"))) as img:
                require(img.format == "JPEG" and list(img.size) == expect[role + "Dimensions"],
                        role + " JPEG dimensions")
                img.load()
                require(all(high <= 2 for _, high in img.convert("RGB").getextrema()), role + " black content")
                self.trace[role + "Dimensions"] = list(img.size)
        self.trace["phase"] = "post-projection"
        post = envelope(self.api, "/api/v2/posts", {"content": "B13 media " + uuid4().hex,
                        "visibility": "private", "media_ids": [asset["media_id"]]}, "post created")
        pid = post.get("post_id")
        require(positive(pid), "created post ID")
        self.trace["postId"] = pid
        data = dto(self.api.get(f"/api/v2/posts/{pid}", **TIMEOUT), "post detail")
        require(data.get("post_id") == pid, "post detail identity")
        row = selected(data, asset["media_id"])
        require(preview(row, expect["blurhash"]) == variants, "persisted post and upload projections")
        self.trace.update(blurhash=row["blurhash"], projections=["upload", "post-detail"])

    def historical(self, cfg, kind):
        entry = cfg.get("historical", {}).get(kind)
        if not isinstance(entry, dict) or not entry.get("baselineReceipt"):
            raise Blocked(kind + " seeded pre-B13 baseline receipt")
        old, pid = entry.get("oldFields"), entry.get("postId")
        if not isinstance(old, dict) or not positive(pid) or not positive(old.get("media_id")) or not all(
                k in old for k in OLD_FIELDS):
            raise Blocked(kind + " recorded full legacy projection and post ID")
        post = dto(self.api.get(f"/api/v2/posts/{pid}", **TIMEOUT), "seeded post detail")
        require(post.get("post_id") == pid, "seeded post identity")
        row = selected(post, old["media_id"])
        require(all(k in row and isinstance(row[k], bool) == isinstance(old[k], bool)
                    and row[k] == old[k] for k in OLD_FIELDS),
                kind + " old fields differ from seed")
        require("variants" not in row and "blurhash" not in row, kind + " optional fields omitted together")
        if kind == "video":
            require(row["media_type"] == "video" and row["mime_type"].startswith("video/"), "seed video")
        if kind == "animatedGif":
            from PIL import Image
            require(row["mime_type"] == "image/gif", "seed GIF MIME")
            with Image.open(BytesIO(self.public(row["public_url"], "image/gif"))) as img:
                require(img.format == "GIF" and img.n_frames >= 2, "seed GIF animation")
        self.trace.setdefault("historical", {})[kind] = {"postId": pid, "mediaId": row["media_id"],
                                                        "oldFieldsCompared": len(OLD_FIELDS)}
        return row


def old_browser(pw, cfg, target, pin, trial, rows):
    web = cfg.get("oldWeb") or {}
    if (not web.get("deploymentReceipt") or web.get("target") != target or web.get("apiHead") != pin
            or not web.get("build") or not web.get("origin")):
        raise Blocked("deployed pre-B13 client bound to this API and its seeded detail pages")
    base = origin(web["origin"])
    if base != web["origin"]:
        raise Blocked("old client HTTPS origin")
    from playwright.sync_api import Error
    try:
        browser = pw.chromium.launch()
    except Error as exc:
        if "Executable doesn't exist" in str(exc):
            raise Blocked("preinstalled Chromium") from None
        raise
    with closing(browser):
        ctx = browser.new_context(storage_state=web.get("storageState"))
        page = ctx.new_page()
        for kind, row in rows.items():
            spec = cfg["historical"][kind].get("oldPage") or {}
            attr = spec.get("attribute")
            if (not spec.get("path") or not spec.get("selector") or attr not in ("src", "href", "poster")
                    or spec.get("field") not in ("public_url", "thumbnail_url")):
                raise Blocked("old client visible media locator for " + kind)
            address = urljoin(base + "/", spec["path"])
            require(origin(address) == base, "old client origin")
            response = page.goto(address, wait_until="domcontentloaded", timeout=30000)
            require(response and response.ok and origin(page.url) == base, "old client detail navigation")
            element = page.locator(spec["selector"])
            element.wait_for(state="visible", timeout=15000)
            value = element.get_attribute(attr)
            require(bool(value) and urljoin(page.url, value) == public_address(
                trial.base, row[spec["field"]], trial.allowed), "old client visible media binding")
            trial.trace["historical"][kind]["oldClientRendered"] = True


def observe(site, pins, case, target, trace, *, run=None, trial=None):
    from playwright.sync_api import sync_playwright
    case_id = case["id"]
    cfg = (site or {}).get("normalMedia", {}).get(target, {})
    if (case_id not in CASES or target not in ("nuxt", "go", "rust") or not site
            or site.get("isolated") is not True or not positive(site.get("trialOwner"))
            or not cfg.get("deploymentReceipt") or cfg.get("head") != pins[target]
            or cfg.get("provider") != "local" or not cfg.get("api") or not cfg.get("ownerToken")):
        raise Blocked("dedicated isolated local deployment, head, owner or case")
    base = origin(cfg["api"])
    origins = cfg.get("publicReadOrigins", site.get("publicReadOrigins"))
    if base != cfg["api"] or not origins:
        raise Blocked("local API origin and public read origins")
    allowed = {origin(s) for s in origins}
    black = Path(__file__).with_name("black.png").read_bytes()
    if hashlib.sha256(black).hexdigest() != BLACK_SHA:
        raise Blocked("pinned black.png fixture")
    with sync_playwright() as pw, ExitStack() as observation:
        headers = {"Authorization": "Bearer " + cfg["ownerToken"], "Accept": "application/json"}
        witness = None
        if case_id in ("local-scope", "local-preview-keys"):
            from normal_media_witness import Witness, local_preview_keys, local_scope
            witness = Witness(cfg, target, case_id, site["trialOwner"], trace, run, trial)
            headers["X-Neko-B13-Trial"] = witness.mark
        api = pw.request.new_context(base_url=base, extra_http_headers=headers)
        guest = pw.request.new_context()
        try:
            response = api.get("/api/v2/users/me", **TIMEOUT)
            if response.status in (401, 403):
                raise Blocked("valid dedicated owner session")
            me = dto(response, "fixture identity")
            if me.get("user_id") != site["trialOwner"]:
                raise Blocked("dedicated account mismatch")
            probe = Trial(api, guest, base, allowed, site["trialOwner"], trace, black)
            if witness is not None:
                observation.enter_context(witness)
                probe.filename = witness.request["fileName"]
            trace.update(phase=case_id, fixtureSha256=BLACK_SHA)
            if case_id == "black-preview":
                probe.black_preview(case)
            elif case_id == "legacy-media":
                rows, missing = {}, []
                for kind in ("legacy", "video", "animatedGif"):
                    try:
                        rows[kind] = probe.historical(cfg, kind)
                    except Blocked as exc:
                        missing.append(str(exc))
                if rows:
                    try:
                        old_browser(pw, cfg, target, pins[target], probe, rows)
                    except Blocked as exc:
                        missing.append(str(exc))
                if missing:
                    raise Blocked(", ".join(missing))
            elif case_id == "local-scope":
                for scope in case["given"]["scope"]:
                    probe.upload(scope, plan=True)
                require([row["path"] for row in trace["uploads"]] == case["expect"]["paths"],
                        "scope paths differ from authority")
                trace["phase"] = "local-scope-witness"
                local_scope(witness, trace["uploads"], case["expect"])
            else:
                asset = probe.upload("public")
                variants = asset.get("variants")
                require(isinstance(variants, dict), "fresh public variants")
                original = public_address(base, asset["public_url"], allowed)
                for role in ("thumb", "medium"):
                    variant = public_address(base, variants.get(role), allowed)
                    require(urlsplit(variant).path == urlsplit(original).path + case["expect"][role + "Suffix"],
                            role + " suffix on actual original path")
                    probe.public(variant, "image/jpeg")
                trace["publicSuffixes"] = True
                trace["phase"] = "bind-medium-alias"
                group = envelope(api, "/api/v2/groups", {"name": "B13 " + uuid4().hex[:12],
                                 "privacy": "private", "avatar_url": variants["medium"]}, "group created")
                gid = group.get("group_id")
                require(positive(gid), "group ID")
                trace["groupId"] = gid
                read = dto(api.get(f"/api/v2/groups/{gid}", **TIMEOUT), "group detail")
                require(read.get("group_id") == gid and (read.get("owner") or {}).get("user_id") == probe.owner
                        and public_address(base, read.get("avatar_url"), allowed) == original,
                        "medium binds canonical original on group read")
                trace["canonicalOriginalRead"] = True
                probe.upload("post")
                row = probe.historical(cfg, "legacy")
                if not row["thumbnail_url"]:
                    raise Blocked("historical seeded recorded thumbnail URL")
                thumb = public_address(base, row["thumbnail_url"], allowed)
                response = guest.get(thumb, **TIMEOUT)
                require(response.status == 200 and bool(response.body()), "historical thumbnail readable")
                trace["historicalThumbnailRead"] = True
                trace["phase"] = "local-preview-keys-witness"
                local_preview_keys(witness, trace["uploads"], gid, BLACK_SHA, case["expect"])
            trace["phase"] = "done"
        finally:
            guest.dispose()
            api.dispose()
