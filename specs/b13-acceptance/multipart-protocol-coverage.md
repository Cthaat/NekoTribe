# B1.3 multipart protocol acceptance module

The authority is #169 R3 `4968b38d58bf231b8fe93e31eb4c2f7385b97d87`. The module covers eight scenario IDs for each of Nuxt, Go and Rust, for 24 existing product rows. No row was executed. All 24 remain BLOCKED until the unified batch supplies its inputs.

## Parent integration

Place `multipart_protocol.py` next to the existing `cross_read.py` and `run-b13.py`. Pin the exact module bytes alongside the other reviewed modules. Route `multipart_protocol.CASES` before the global private-site guard so the two offline rows can still attach same-run repository evidence when `site is None`. Pass the already-validated R3 vector and the same run identity and receipt path used by the parent.

```python
multipart_protocol.observe(
    site, manifest["heads"], cases[case], target, trace,
    run=run, trial=trial, authority=args.authority,
    repository_receipts=args.out / "repository.jsonl",
)
```

The module uses the parent’s `Blocked`, `require`, `origin` and `envelope` from `cross_read`. It adds no package dependencies. HTTP rows use the existing Playwright request context. Oracle witnesses use the existing `oracledb` connection configured for read-only access. The parent owns credentials, authority digests, pinned clean checkouts, repository command execution and receipt writing. The eight rows never start a repository test command on their own.

## Row coverage

| Scenario | Complete or partial observation | Evidence required to leave BLOCKED |
|---|---|---|
| `sigv4` | Independent verifier compares actual backend outputs for the public baseline and both mutations across canonical path, exact query, canonical digest and signature. Nuxt signing fixture, Go `TestMultipartSigningFixture`, and Rust `frozen_sigv4_example` provide partial assertions through the current repository groups. | Exact backend public vector export for all three variants from each pinned candidate. Existing focused/full success alone omits explicit exact fields or mutation dimensions. |
| `cross-stack-object-keys` | Compares the frozen owner/media/UUID/store inputs and every exact key, including absence of private derivatives. Checks baseline, month, filename, lease epoch and equivalent endpoint alias outputs. | Exact backend export for every axis and scope. The Nuxt content fixture and Go binding fixture are partial source evidence. |
| `zip-allowlist` | Sends the four identical frozen fixtures through init, ordinary signed PUT and complete. Declares all files as ZIP, then requires actual ZIP/OOXML/ODF MIME and a ready row, or JAR rejection and zero visible finals. | Pinned healthy S3 candidate, trial owner, read-only Oracle, approved storage read bases and disposable lifecycle receipt. |
| `verify-bytes` | Drives wrong digest, unknown magic, JAR as ZIP and malformed frozen ZIP; checks rejected state, zero ready rows and denial of public staging plus three finals. | In addition to the healthy S3 prerequisites, needs a reviewed isolated witness for wrong assembled size after valid inventory/signing. A wrong-sized PUT rejected before complete is insufficient. |
| `admission` | Drives six malformed init examples and five invalid receipts against a fresh bounded plan, checks exact v2 40001 and that no ready row is published. | Pinned healthy S3 candidate, trial owner, read-only Oracle and disposable lifecycle receipt. |
| `provider-parts` | Uploads two valid ordinary parts, submits a mismatching quoted receipt ETag, expects 40901 and zero ready rows. | Isolated provider inventory observations for wrong part length and extra part correlated to a fresh trial. |
| `store-binding` | Optional isolated local control verifies a local plan with no S3 store ID. | Matching, wrong, absent and wrong-case stored binding recovery, corrupt staging key, and scoped evidence of zero provider calls on mismatches. |
| `store-down` | Sends a valid init to a separately attested pinned candidate with unavailable S3, then requires 50301 with a null business data field, which excludes a local plan. | `storeDown[target]` plus deployment witness for intentionally unavailable S3 in isolation. |

## Private isolated site fields

- Normal HTTP uses existing `isolated`, `servers[target].{head,api,ownerToken,deploymentReceipt}`, `trialOwner`, `openSessionCleanupReceipt`, `readOnlyOracle`, `s3Origin` and `publicReadOrigins`. The cleanup/lifecycle receipt must apply to the disposable test namespace. Successful ZIP cases create test media.
- `multipartProtocol.publicReadBases` lists trusted isolated unauthenticated storage route prefixes such as `https://isolated.example.invalid/storage`. The origin must also be in `publicReadOrigins`. The driver probes keys from the scoped Oracle witness and uses the same route prefixes exposed to anonymous readers.
- `multipartProtocol.storeDown[target]` uses the same server shape plus `unavailableS3Receipt`. `multipartProtocol.storeBindingLocal[target]` uses the same shape plus `localWithoutStoreIdReceipt`. These are deployment attestations supplied by the test operator. The module never changes an endpoint, a store binding or a database row directly.
- `multipartProtocol.offline[target][case]` accepts a site-verified public export with `head`, `authority`, and `observationReceipt` identifying the exact backend exporter and its evidence. Optional `run` and `trial` must match this invocation when provided. The signing output consists of `baseline`, `changedLength`, `changedPart` synthetic signed URLs and the corresponding `*CanonicalSha256` fields from the backend. Mutations add one to the frozen content length or part number respectively. The key export includes `fixture` equal to the case’s `given`, with `output` objects keyed by `baseline`, `month`, `filename`, `leaseEpoch` and `endpointAlias`; each value is the complete backend result in the frozen `expect` shape. An exporter and observation receipt remain integration prerequisites. Never fill these from the expected vector.

Trace fields contain application upload IDs, bounded statuses, public fixture hashes and case labels. Presigned URLs, ETags, credentials, provider response bodies and Oracle connection strings are omitted.
