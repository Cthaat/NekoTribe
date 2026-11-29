"""Verify a fully redacted Gitleaks JSON report against immutable Git objects."""
import base64
import collections
import hashlib
import hmac
import json
import re
import subprocess
import sys
import tempfile
from functools import lru_cache
from pathlib import Path

repo, report = sys.argv[1:]
src = "9adf2cba12f92847eabfd83844dcda587a0e210a"
head = "d08f1b52134c3a3ac952f01196e3cc1c981a5830"
merge = "3558207c8aef61019c27f69e08cc8aeb9797db29"
prefix = "contract-releases/547f05c11a14f0a4bdce4985f20672a84e591db469ac44b3da21a98faabb37ac/"
def require(ok, msg):
    if not ok:
        raise SystemExit(msg)
@lru_cache(None)
def git(*args):
    return subprocess.check_output(["git", "-C", repo, *args])
def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=")
def digest_set(values):
    return hashlib.sha256(b"".join(x.encode()+b"\n" for x in sorted(values))).hexdigest()
def read(path):
    return git("show", src+":"+path)
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    for name in ("schema.mjs", "schema-definition.mjs"):
        (root/name).write_bytes(read("server/database/"+name))
    plan = json.loads(subprocess.check_output(["node","--input-type=module","-e",
        "import {planSchema} from './schema.mjs'; console.log(JSON.stringify(planSchema()))"], cwd=root))
checks = {s["id"]:s["checksum"] for g in plan for s in g["steps"]}
fixtures = json.loads(read("specifications/scenarios/auth-tokens.json"))
generator = read("scripts/generate-auth-token-vectors.mjs")
require(b"Only public synthetic keys and identities" in generator, "missing fixture provenance")
keys = [k.encode() for k in fixtures["keys"].values()]
require(all(k in generator for k in keys), "fixture keys differ from generator")
keys += re.findall(rb"sign\(claims, 'HS256', '([^']+)'\)", generator)
tokens = {c["token"]:c["id"] for c in fixtures["cases"]}
valid = next(t for t,n in tokens.items() if n=="access-hs256")
revocation = "specifications/scenarios/auth-session-revocation.json"
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    (root/"scripts").mkdir()
    (root/"specifications/scenarios").mkdir(parents=True)
    gen = "scripts/generate-session-revocation-vectors.mjs"
    (root/gen).write_bytes(read(gen))
    token_file = "specifications/scenarios/auth-tokens.json"
    (root/token_file).write_bytes(read(token_file))
    subprocess.run(["node", str(root/gen)], check=True)
    require((root/revocation).read_bytes()==read(revocation), "revocation generation mismatch")
def public_jwt(token):
    case = tokens.get(token)
    if not case:
        return False
    payload, signature = token.rsplit(".",1)
    alg = json.loads(base64.urlsafe_b64decode(payload.split(".")[0]+"==="))["alg"]
    if case=="tampered-signature":
        return token==valid[:-3]+"xxx" and public_jwt(valid) and b"valid.slice(0, -3)" in generator
    hash_fn = {"HS256":"sha256","HS384":"sha384","HS512":"sha512"}.get(alg)
    return (alg=="none" and not signature and case=="algorithm-none") or (hash_fn and any(
        b64(hmac.digest(k,payload.encode(),hash_fn))==signature.encode() for k in keys))
reviewed = set(git("show",merge+":.gitleaksignore").decode().splitlines())
require(git("rev-parse",merge+":.gitleaksignore").decode().strip()=="a0ce85a7ebdd69ccfc0013bd810c5e55b0bb74d7","ignore blob mismatch")
rows = json.loads(Path(report).read_bytes())
sets = collections.defaultdict(set)
for r in rows:
    fp = r["Fingerprint"]
    file, rule, line = r["File"], r["RuleID"], r["StartLine"]
    require(r["Secret"]=="REDACTED" and r["Commit"]==head and file.startswith(prefix)
            and line==r["EndLine"] and fp==f"{head}:{file}:{rule}:{line}", "report scope mismatch")
    require(fp not in sets["all"], "duplicate fingerprint")
    sets["all"].add(fp)
    p = file[len(prefix):]
    original = read(p)
    require(original==git("show",merge+":"+file), "source byte drift: "+p)
    raw = original.splitlines()[line-1]
    # 8.30.1 reports columns in the added Git patch line (including its '+' prefix).
    patch_line = b"+" + raw + b"\n"
    a,b = r["StartColumn"]-1,r["EndColumn"]-1
    require(0<=a<b<=len(patch_line), "invalid coordinates: "+fp)
    span = patch_line[a:b]
    kind = "unclassified"
    if p.endswith("-schema-catalog.json") and rule=="generic-api-key":
        m = re.fullmatch(rb'\s*"([^"]+)": "([a-f0-9]{64})",?',raw)
        if m:
            step,value=(x.decode() for x in m.groups())
            if m[2] in span and checks.get(step)==json.loads(original)["migrationChecksums"].get(step)==value:
                kind="migration"
    elif p.endswith("/global-search.json") and rule=="generic-api-key":
        given=json.loads(raw.strip().rstrip(b","))["given"]
        part=b64(given["payloadUtf8"].encode())
        token=part+b"."+b64(hmac.digest(bytes(range(32)),part,"sha256"))
        if token==given["token"].encode() and token in span:
            kind="cursor"
    elif p.split("/")[-1] in ("auth-tokens.json","auth-session-revocation.json") and rule=="jwt":
        matches = re.findall(rb'eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*',span)
        if len(matches)==1 and public_jwt(matches[0].decode()):
            kind="jwt"
        elif p==revocation and span==valid.replace(".", "%2E").encode() and public_jwt(valid):
            kind="jwt"
    sets[kind].add(fp)
    sets["staged_current_list" if fp in reviewed else "staged_outside_list"].add(fp)
for name in ("all","migration","cursor","jwt","unclassified","staged_current_list","staged_outside_list"):
    print(name,len(sets[name]),digest_set(sets[name]))
for fp in sorted(sets["unclassified"]):
    print("unclassified_location",fp)
require(len(rows)==191 and not sets["unclassified"],"audit requires review")
