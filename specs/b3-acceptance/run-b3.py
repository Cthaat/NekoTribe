#!/usr/bin/env python3
"""B3-R1 offline manifest validator and live cross-backend probe runner."""
import argparse
import hashlib
import json
import pathlib
import sys
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
CANDIDATES = ROOT / "candidates.json"

OG_SAMPLE_PAYLOAD = {
    "description": "Public post description for OG meta preview.",
    "id": "101",
    "image": "https://cdn.nekotribe.example/media/post-101.png",
    "siteName": "NekoTribe",
    "title": "Hello NekoTribe Public Post",
    "type": "post",
    "updatedAt": "2026-12-01T00:00:00Z",
    "url": "https://nekotribe.example/posts/101",
}


def compute_etag(payload: dict, backend: str, epoch: str = "b32v1") -> str:
    canonical = json.dumps(payload, separators=(",", ":"), ensure_ascii=False, sort_keys=True)
    hex16 = hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]
    return f'"{backend}-{epoch}-{hex16}"'


def run_plan() -> int:
    data = json.loads(CANDIDATES.read_text(encoding="utf-8"))
    for key in ("b23Fixes", "b31", "b32", "b33"):
        if key not in data:
            raise AssertionError(f"Missing section in candidates.json: {key}")
    etags = {b: compute_etag(OG_SAMPLE_PAYLOAD, b) for b in ("nuxt", "go", "rust")}
    assert len(set(etags.values())) == 3, "Backend ETags must be distinct"
    print(json.dumps({"ok": True, "mode": "plan", "expectedPost101Etags": etags}, ensure_ascii=False))
    return 0


def http_get(url: str, headers: dict | None = None):
    req = urllib.request.Request(url, method="GET", headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers), exc.read()


def run_execute(urls: dict[str, str]) -> int:
    results = {}
    etags = {b: compute_etag(OG_SAMPLE_PAYLOAD, b) for b in urls}
    for backend, base in urls.items():
        base = base.rstrip("/")
        st, hdrs, _ = http_get(f"{base}/api/v2/public/og-meta?type=post&id=101")
        etag_hdr = hdrs.get("ETag") or hdrs.get("etag")
        assert st == 200 and etag_hdr == etags[backend], f"{backend} 200/ETag mismatch: {st} {etag_hdr}"
        st304, _, _ = http_get(
            f"{base}/api/v2/public/og-meta?type=post&id=101",
            {"If-None-Match": etags[backend]},
        )
        assert st304 == 304, f"{backend} expected 304 on own ETag, got {st304}"
        other = next(v for k, v in etags.items() if k != backend)
        st_cross, _, _ = http_get(
            f"{base}/api/v2/public/og-meta?type=post&id=101",
            {"If-None-Match": other},
        )
        assert st_cross == 200, f"{backend} cross-backend ETag must miss with 200, got {st_cross}"
        st_auth, hdrs_auth, _ = http_get(
            f"{base}/api/v2/public/og-meta?type=post&id=101",
            {"Authorization": "Bearer probe", "If-None-Match": etags[backend]},
        )
        cc_auth = (hdrs_auth.get("Cache-Control") or hdrs_auth.get("cache-control") or "").lower()
        assert st_auth == 200 and "no-store" in cc_auth and "private" in cc_auth, (
            f"{backend} auth override failed: {st_auth} {cc_auth}"
        )
        st_priv, _, _ = http_get(f"{base}/api/v2/public/og-meta?type=post&id=private-999")
        assert st_priv == 404, f"{backend} private post leaked: {st_priv}"
        results[backend] = "ok"
    if "nuxt" in urls:
        v1_url = urls["nuxt"].rstrip("/") + "/api/v1/users/me"
        st_v1, hdrs_v1, _ = http_get(v1_url)
        cc_v1 = (hdrs_v1.get("Cache-Control") or hdrs_v1.get("cache-control") or "").lower()
        assert st_v1 == 410 and "no-store" in cc_v1, f"v1 retirement probe failed: {st_v1} {cc_v1}"
        results["nuxt_v1_retired"] = 410
    print(json.dumps({"ok": True, "mode": "execute", "results": results}, ensure_ascii=False))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--nuxt-url")
    parser.add_argument("--go-url")
    parser.add_argument("--rust-url")
    args = parser.parse_args()
    if args.execute:
        urls = {k: v for k, v in (("nuxt", args.nuxt_url), ("go", args.go_url), ("rust", args.rust_url)) if v}
        if not urls:
            print("Provide at least --nuxt-url, --go-url, or --rust-url", file=sys.stderr)
            return 2
        return run_execute(urls)
    return run_plan()


if __name__ == "__main__":
    sys.exit(main())
