# B1.3 multipart protocol acceptance module

The authority is #169 R3 `4968b38d58bf231b8fe93e31eb4c2f7385b97d87`. The module covers eight scenario IDs for each of Nuxt, Go and Rust, for 24 existing product rows. No row was executed. All 24 remain BLOCKED until the unified batch supplies its inputs.

## Parent integration

Place `multipart_protocol.py` and `multipart_protocol_witness.py` next to the existing `cross_read.py` and `run-b13.py`. Pin both Python files in the parent module list. Route `multipart_protocol.CASES` before the global private-site guard so the two offline rows can still attach same-run repository evidence when `site is None`. Pass the already-validated R3 vector and the same run identity and receipt path used by the parent.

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
| `verify-bytes` | Drives wrong digest, unknown magic, JAR as ZIP and malformed frozen ZIP. Accepts a fifth observed variant only after valid inventory and a staged body read with a different length. | Healthy S3 prerequisites and an independent HTTP/Oracle/provider/edge receipt for the fifth variant. A PUT rejection before complete cannot establish this variant. |
| `admission` | Drives six malformed init examples and five invalid receipts against a fresh bounded plan, checks exact v2 40001 and that no ready row is published. | Pinned healthy S3 candidate, trial owner, read-only Oracle and disposable lifecycle receipt. |
| `provider-parts` | Drives an ordinary ETag mismatch, then checks individually observed wrong provider length and extra part. | Isolated provider inventory observations for both additional variants, including the matching submitted ETags, correct plan sizes, request identity and zero ready rows. |
| `store-binding` | Validates matching, wrong, absent and wrong-case store ID, corrupt staging and local control as six separate product requests. | Isolated deployment receipts for all six, covering complete provider egress around each request and persisted Oracle identities. |
| `store-down` | Sends a valid init to a separately attested pinned candidate with unavailable S3, then requires 50301 with a null business data field, which excludes a local plan. | `storeDown[target]` plus deployment witness for intentionally unavailable S3 in isolation. |

## Private isolated site fields

- Normal HTTP uses existing `isolated`, `servers[target].{head,api,ownerToken,deploymentReceipt}`, `trialOwner`, `openSessionCleanupReceipt`, `readOnlyOracle`, `s3Origin` and `publicReadOrigins`. The cleanup/lifecycle receipt must apply to the disposable test namespace. Successful ZIP cases create test media.
- `multipartProtocol.publicReadBases` lists trusted isolated unauthenticated storage route prefixes such as `https://isolated.example.invalid/storage`. The origin must also be in `publicReadOrigins`. The driver probes keys from the scoped Oracle witness and uses the same route prefixes exposed to anonymous readers.
- `multipartProtocol.storeDown[target]` uses the same server shape plus `unavailableS3Receipt`. `multipartProtocol.faultWitness[target]` is the isolated operator-owned producer described below. The module never changes an endpoint, a store binding or a database row directly.
- `multipartProtocol.offline[target][case]` accepts a site-verified public export with `head`, `authority`, and `observationReceipt` identifying the exact backend exporter and its evidence. Optional `run` and `trial` must match this invocation when provided. The signing output consists of `baseline`, `changedLength`, `changedPart` synthetic signed URLs and the corresponding `*CanonicalSha256` fields from the backend. Mutations add one to the frozen content length or part number respectively. The key export includes `fixture` equal to the case’s `given`, with `output` objects keyed by `baseline`, `month`, `filename`, `leaseEpoch` and `endpointAlias`; each value is the complete backend result in the frozen `expect` shape. An exporter and observation receipt remain integration prerequisites. Never fill these from the expected vector.

Trace fields contain application upload IDs, bounded statuses, public fixture hashes and case labels. Presigned URLs, ETags, credentials, provider response bodies and Oracle connection strings are omitted.

## Request-scoped fault receipts

The deployment operator provides one trusted absolute local `executable` per stack with its `sha256`. The module passes a JSON request on stdin, invokes it without a shell, and requires a bounded JSON response. The command exercises only the selected run and trial on prepared isolated fixtures. The parent script performs no fault intervention. The collector holds private site access locally and returns only bounded observations. No collector or site has been supplied in this handoff.

Configure `multipartProtocol.faultWitness[target]` with:

- `executable`, `sha256`, `siteBinding`, and `bindings` mapping `http`, `oracle`, `provider` and, for assembled bytes, `edge` to opaque source identifiers.
- `deploymentReceipts[case]` maps **every** requested variant to the opaque receipt for the isolated deployment at the requested stack/head. The operator must check both the fixed SHA and actual deployed configuration. The existing `trialOwner` and disposable cleanup receipt are required.

The stdin object contains protocol `b13-multipart-observation/1`, `authority`, `run`, `trial`, `case`, `target`, `head`, `ownerId`, `siteBinding`, an ordered `variants` list, `deploymentReceipts` and `requestedAt`. The collector echoes these unchanged, adds `status=observed`, and returns one ordered `observations` entry per variant. A missing or partial collection may instead return `status=blocked` to preserve the row as BLOCKED.

Each observation carries `run, trial, case, target, head, ownerId, siteBinding, variant, deploymentReceipt, requestId, requestStartedAt, requestFinishedAt, evidenceId, witnesses, data`. Identifiers use 1–128 ASCII letters, digits, dots, underscores, colons or hyphens with a letter or digit first. Times are ISO-8601 with time zone. All request windows are within the actual invocation and each request ID is unique. Witnesses independently echo the correlated keys, associate an `auditId` and the configured `sourceBinding`, and declare `coverageComplete=true` with `openedAt` and `closedAt` covering the request. Oracle declares `readOnly=true`, provider declares `scope=request-provider-egress`, and edge uses `scope=trial-public-visibility`. Audit IDs are unique across these witnesses.

Each `data.http` has observed `method`, `path`, `status`, `code`; add observed `mediaId` for positive binding replay or `plan` for local. `data.readyIds` is the actual deduplicated query result scoped to the reserved asset and owner. All complete variants carry `data.session` with `mediaId, uploadId, ownerId, receiptSha256, requestReceiptSha256`. These bind the prepared receipt and actual complete request without exporting ETags. The complete witnesses also echo `uploadId, mediaId, receiptSha256`. Each variant uses an independent fresh reserved media ID and UUID.

| Case and exact variants | Additional observations |
|---|---|
| `verify-bytes` → `wrong-assembled-size` | `session.expectedBytes`; provider `calls, inventoryMatched, assembledByteCheckReached, declaredBytes, observedAssembledBytes, assembledKey`; Oracle `oracleState`; edge `visibilityCheckedKeys` containing the canonical stage and all three prospective finals and `visibleKeys` containing any reachable keys. Supply the mismatch from the assembled read, after the valid submitted inventory. |
| `provider-parts` → `wrong-part-length`, `extra-part` | `session.expectedBytes`; provider `calls, listPartsObserved, listedKey, submittedParts, plannedBytes, firstTwoETagsMatch, listedParts`, with list entries `{partNumber,bytes}`. Capture the real provider inventory and keep credentials, ETags and provider upload IDs local. |
| `store-binding` → `matching`, `wrong-store`, `missing-store`, `wrong-case`, `wrong-staging`, `local` | Observe `data.configuredStore` on the pinned server and `provider.calls` across the full request, including failed attempts. For complete, read `session.persistedStore` and `session.stagingKey` independently from Oracle. The matching control must publish its reserved asset. Local replaces session fields with `data.sessionRows` and the observed plan. A mismatch must observe zero provider calls. |

Missing identity, window or observer coverage is BLOCKED. An observed result inconsistent with the frozen contract is FAIL. Data values and receipts come from real product requests, read-only queries and isolated provider observations.

## Public offline exporter ownership

The paths below are actual implementation entry points in the current pinned candidates. All exporters still need a reproducible in-batch invocation and the output shape above. Generic test group results remain partial evidence.

| Stack and owner | SigV4 entry and missing export | Object key entry and missing export |
|---|---|---|
| Nuxt · original Nuxt session `4403434a-3c0a-4b9c-b92e-8d345d9b642f` | `server/storage/providers/s3-request.ts::presignPart` through the existing esbuild harness `node --test tests/media-multipart-signing.test.mjs`. Export three signed URLs and the three actual canonical digest values, while keeping the public fixture credentials isolated to the fixture. | `server/storage/multipart-s3.ts::uploadKeys` and `server/storage/variant-keys.ts::ownedPreviewKeys` through `tests/media-multipart-content.test.mjs`. Export exact frozen owner/media/store/UUID case, all keys across the four invariance axes plus baseline, and explicit absent private derivatives. |
| Go · original session `7e18092a-9d52-4efe-b3c9-540c7d960cb2` | `internal/server/multipart_provider.go::(*s3Storage).signedPart` via existing `TestMultipartSigningFixture`. Export complete query, canonical digest and part-number mutation in addition to baseline and length mutation. | `internal/server/multipart_init.go::uploadSession.stem/finalKey/validStore`, publication keys in `multipart_objects.go` and current `TestMultipartBindingMatchesAllPersistentIDs`. Export all exact paths/scopes and each invariance axis. |
| Rust · original session `3e954b0b-2dcb-4241-b488-eaf92da24080` | `src/storage/s3/multipart.rs::S3Storage::part_url` via `frozen_sigv4_example` in `cargo test --locked`. Export complete canonical query and digest for baseline and both mutations. | `src/media/direct_upload.rs::Namespace::new` and `src/media/preview.rs::variant_keys`. Add a crate-local exporter for all exact keys/scopes and axis outputs. |

The contract owner `033ec4d3-88b0-4eb6-b581-f34a7fbe11d4` pins these producer outputs or their recipes in the one batch. Each backend owner supplies the corresponding actual implementation outputs. The isolated test operator supplies fault and witness capability for live rows.
