"""One init/complete pair. Imported only by the separately frozen batch."""
import base64
import hashlib
import json
import re
from urllib.parse import urljoin, urlsplit
from uuid import UUID


class Blocked(Exception):
    pass


class Mismatch(Exception):
    pass


def require(condition, name):
    if not condition:
        raise Mismatch(name)


def origin(url):
    parsed = urlsplit(url)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise Blocked("invalid isolated HTTPS origin")
    return parsed.scheme + "://" + parsed.netloc


def envelope(client, endpoint, payload, message):
    response = client.post(endpoint, data=payload, max_redirects=0, timeout=30000)
    require(response.status == 200, "HTTP status " + str(response.status))
    require({p.strip().lower() for p in response.headers.get("cache-control", "").split(",")} ==
            {"private", "no-store"}, "response cache policy")
    value = response.json()
    require(set(value) == {"code","message","data","meta"} and value["code"] == 200 and
            value["message"] == message and value["meta"] is None, "v2 success envelope")
    return value["data"]


def observe(config, pins, source, destination, sample, trace):
    from playwright.sync_api import sync_playwright
    import oracledb
    data = base64.b64decode(sample["base64"], validate=True)
    digest = hashlib.sha256(data).hexdigest()
    cfg = config["servers"]
    for name in {source, destination}:
        if cfg[name]["head"] != pins[name] or not cfg[name].get("deploymentReceipt"):
            raise Blocked("isolated deployment identity")
        if origin(cfg[name]["api"]) != cfg[name]["api"]:
            raise Blocked("API must be an isolated origin")
    if config.get("isolated") is not True or not config.get("trialOwner") or not config.get("storeId"):
        raise Blocked("isolated shared Oracle/S3, store binding and fixture owner")
    cors = origin(config["corsPage"])
    s3 = origin(config["s3Origin"])
    read_origins = {origin(s) for s in config["publicReadOrigins"]}
    if cors == s3:
        raise Blocked("cross-origin browser fixture")
    with oracledb.connect(**config["readOnlyOracle"]) as db, sync_playwright() as pw:
        db.call_timeout = 15000
        cur = db.cursor()
        # Require the witness connection and scoped SELECT access before allocating an upload.
        cur.execute("SELECT s.upload_id FROM n_media_upload_sessions s JOIN n_media_assets a "
                    "ON a.media_id=s.media_id WHERE 1=0")
        browser = pw.chromium.launch()
        page = browser.new_page()
        page.goto(config["corsPage"], timeout=20000)
        require(origin(page.url) == cors, "approved browser origin")
        def client(name):
            return pw.request.new_context(base_url=cfg[name]["api"], extra_http_headers={
                "Authorization": "Bearer " + cfg[name]["ownerToken"], "Accept":"application/json"})
        first, last = client(source), client(destination)
        trace["phase"] = "init"
        plan = envelope(first, "/api/v2/media/uploads/init", {
            "file_name":"large.png","mime_type":"image/png","file_size":len(data),
            "sha256":digest,"access_scope":"public"}, "upload initialized")
        require(plan["mode"] == "s3" and plan["part_size"] == 8388608 and
                len(plan["parts"]) == 1, "single S3 part plan")
        upload_id = plan["upload_id"]
        require(str(UUID(upload_id)) == upload_id and UUID(upload_id).version == 4, "application upload id")
        trace["uploadId"] = upload_id  # application ID only
        part = plan["parts"][0]
        require(part["part_number"] == 1 and origin(part["url"]) == s3, "authorized staging origin")
        trace["phase"] = "browser-put"
        transfer = page.evaluate("""async ([url, b64]) => {
          const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
          const r = await fetch(url, {method:'PUT', body:new Blob([bytes]), credentials:'omit',
                                      referrerPolicy:'no-referrer', redirect:'error',
                                      signal:AbortSignal.timeout(30000)});
          return [r.status,r.headers.get('etag')];
        }""", [part["url"], sample["base64"]])
        require(200 <= transfer[0] < 300 and isinstance(transfer[1],str) and
                re.fullmatch(r'"[^"\r\n]+"',transfer[1]), "browser PUT and exposed quoted ETag")
        trace["putStatus"] = transfer[0]
        path = "/api/v2/media/uploads/" + upload_id + "/complete"
        receipt = {"parts":[{"part_number":1,"etag":transfer[1]}]}
        trace["phase"] = "complete"
        asset = envelope(last, path, receipt, "media uploaded")
        trace["phase"] = "replay"
        again = envelope(last, path, receipt, "media uploaded")
        media_id = asset["media_id"]
        require(type(media_id) is int and media_id > 0 and again["media_id"] == media_id and
                asset["status"] == "ready" and asset["mime_type"] == "image/png" and
                asset["file_size"] == len(data), "ready projection and stable replay")
        trace["phase"] = "legacy-read"
        address = urljoin(cfg[destination]["api"] + "/", asset["public_url"])
        require(origin(address) in read_origins and not urlsplit(address).query, "public read origin")
        public = pw.request.new_context()
        read = public.get(address, max_redirects=0, timeout=30000)
        require(read.status == 200 and read.body() == data and
                read.headers.get("content-type","").split(";")[0].strip().lower() == "image/png",
                "legacy read status, MIME and bytes")
        trace["phase"] = "oracle-witness"
        cur.execute("""SELECT s.state,s.owner_id,s.media_id,s.store_id,
                   (SELECT COUNT(*) FROM n_media_assets a WHERE a.owner_user_id=s.owner_id
                    AND a.storage_key=:key AND a.status='ready')
                   FROM n_media_upload_sessions s JOIN n_media_assets chosen ON chosen.media_id=s.media_id
                   AND chosen.storage_key=:key AND chosen.owner_user_id=s.owner_id AND chosen.status='ready'
                   WHERE s.upload_id=:id""",
                    key=f"posts/b13/v1/{config['trialOwner']}/{media_id}/{upload_id}/original", id=upload_id)
        require(cur.fetchall() == [("complete",config["trialOwner"],media_id,config["storeId"],1)],
                "single owner-bound ready row")
        trace.update(phase="done", mediaId=media_id, readyRows=1, fixtureSha256=digest,
                     readSha256=digest, readMime="image/png", readBytes=len(data), replayMediaId=again["media_id"], corsExposedETag=True)
        browser.close()
