"""Measure the R2 init limits; the only PUT is the 4 MiB last part at the ceiling."""
from urllib.parse import parse_qs, urlsplit
from cross_read import Blocked, origin, require


def observe(site, heads, stack, case, trace):
    from playwright.sync_api import sync_playwright
    server = site["servers"][stack]
    if (site.get("isolated") is not True or server["head"] != heads[stack] or
        not server.get("deploymentReceipt") or not site.get("openSessionCleanupReceipt") or
        origin(server["api"]) != server["api"]):
        raise Blocked("isolated deployment and abandoned MPU lifecycle receipt required")
    bucket_origin = origin(site["s3Origin"])
    expected = case["expect"]
    trace["sizes"] = []
    with sync_playwright() as pw:
        api = pw.request.new_context(base_url=server["api"], extra_http_headers={
            "Authorization":"Bearer " + server["ownerToken"], "Accept":"application/json"})
        storage = pw.request.new_context()
        for size, status, count in zip(case["given"]["sizes"], expected["status"], expected["partCounts"], strict=True):
            # Only init/last-part acceptance is under test; this session never calls complete.
            trace["phase"] = "init"
            response = api.post("/api/v2/media/uploads/init", data={"file_name":"boundary.png",
                "mime_type":"image/png","file_size":size,"sha256":"0"*64,"access_scope":"public"},
                max_redirects=0, timeout=30000)
            record = {"size":size, "status":response.status}
            trace["sizes"].append(record)
            require(response.status == status, "init status at " + str(size))
            body = response.json()
            if status == 400:
                # v2 errors carry the business code inside the transport data envelope.
                require(body.get("data", {}).get("code") == 40001, "init error code")
                continue
            require(body.get("code") == 200 and body.get("message") == "upload initialized" and
                    "meta" in body and body["meta"] is None, "init envelope")
            plan = body["data"]
            parts = plan["parts"]
            require(plan["mode"] == "s3" and plan["part_size"] == 8388608 and len(parts) == count,
                    "part count/size")
            record.update(parts=count,uploadId=plan["upload_id"])
            for n, part in enumerate(parts, 1):
                q = parse_qs(urlsplit(part["url"]).query)
                require(part["part_number"] == n and origin(part["url"]) == bucket_origin and
                        q.get("partNumber") == [str(n)] and
                        q.get("X-Amz-SignedHeaders") == ["content-length;host"], "signed part sequence")
            if size == 524288000:
                trace["phase"] = "last-part"
                length = expected["lastPartBytesAtMax"]
                result = storage.put(parts[-1]["url"], data=bytes(length), max_redirects=0, timeout=60000)
                require(200 <= result.status < 300 and bool(result.headers.get("etag")), "last part PUT")
                record.update(lastPartBytes=length,lastPartStatus=result.status)
        trace["phase"] = "done"
