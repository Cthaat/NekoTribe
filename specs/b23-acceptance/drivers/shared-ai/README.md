# B2.3 shared AI observation adapter

Install the three .mjs files and this README under `specs/b23-acceptance/drivers/shared-ai`. Register `driver.mjs` with runtime `node` (Node 22+) for the four `shared-ai` cases. It reads one `b23-observation/1` envelope and returns only the corresponding sanitized evidence. The four groups use 3, 6, 3 and 3 trials respectively. The frozen handoff is 8326e3b91bcfa0adbd1c10a1b53649ed781dbea3, with #222 authority ba6a9d744185644160f4591028cd5d1cf609d497.

## Private isolated configuration

`B23_SITE_FILE` supplies the standard deployment, site and source bindings. Add `sharedAI.endpoints[alias]` with `origin`, `backend`, `head`, `tree`, `receipt` and `instanceReceipt`. Each origin must already be verified as an isolated candidate. Put write-once leases in `sharedAI.leaseDir` and use separate protected absolute `sharedAI.witnessDirs[source]`. Configure `sharedAI.controller.{executable,sha256}` for the approved fixed deployment-side fixture controller. Its commands are not shell strings.

Use `sharedAI.fixtures[case][target]` with `disposable:true`, a unique `lease`, `producer` and (ordered quota only) `consumer` aliases, disposable `actors[name].{userId,tokenEnv}` with the reused transport's B12-prefixed environment references, and `steps[name]`. Each step supplies an `actor`, an `operation` (`translation`, `summary`, `digest`, `legacy`, `knowledge`), a synthetic `body` and a matching `resource` except for translation. Use `stream:true` for summary-sse and `consumer:true` for a consumer-side operation. Loopback supplies each step's authorized synthetic `fixtureId` and `success.expectedTranslation`. Step labels and source-specific raw fact predicates are in `measurements.mjs`.

The controller receives JSON stdin with the binding, lease, phase and operation (`step`, generated `requestId`, backend, instance proof, fixture ID). Its stdout confirms `run`, `trial`, `step`, `requestId`, `lease`, `phase`, `ready:true`. Arm the specific trial before the normal API call. The `await-inflight` cancellation phase must witness receipt by the synthetic provider before the client closes. Settle waits for the evidence interval to complete. For outer-reject and inner-reject also report `rejectingRetryAfter` and `outerAdmission.{limit,remaining,reset}` from the protected admission and rejecting bucket observations. Release tears down scoped controls without replaying a request. Never reissue a lost quota reservation. Record both actual concurrent requests against the same actor and isolated Redis.

Each witness writes its own `<run>.<trial>.json` after observation. It supplies `source,binding,siteBinding,run,trial,case,target,authority,migration,vectorSha256,heads,deploymentReceipts,complete,receipt,startedAt,finishedAt,facts`. Non-artifact facts are records keyed by actual `step` and `requestId`; artifact facts are build/digest comparisons. Admission and quota receipts require audited Redis commands, counters and lost-reply coverage. Audit receipts require actual process log summaries and sampled metric deltas, including zero eligible entries and the reviewed error URL templates. Deployment receipts prove the approved identity and group, purpose, scope and change timing. Model receipts combine actual isolated receiver records and independent egress windows. Oracle and index witnesses observe the real service operations. Never put secrets, prompts, actor/resource IDs or raw replies in returned evidence.

## Synthetic receiver

Where the site has no equivalent approved responder, run `node loopback-receiver.mjs` in each isolated candidate's localhost network namespace. Set `B23_LOOPBACK_PLAN` to an absolute private plan with `isolated:true`, the fixed `corpus` path and `corpusSha256`, `rawReceipt` path, optional `port`, and `cases` rows containing unique synthetic `marker`, `mode` and `fixtureId`. Modes reuse the existing transport corpus response for success, exercise provider throttle, malformed body, oversized body and cancellation. The responder verifies the provider path and captures bounded request size, payload SHA-256 and transport completion or peer close. The site must correlate marker hashes to the correct authenticated app requests and verify the independent destination and isolation evidence. This receiver does not stand in for Oracle, Redis, the index, firewall evidence or the controller.

## Independent dependencies and coverage

| Dependency relative to the checkout | SHA-256 |
| --- | --- |
| specs/b22-acceptance/drivers/shared/backend-io.mjs | 8996eeac82e0d204aad6ddc22853765901491dd5dad30a44e53f5d66c3901866 |
| tests/helpers/loopback-listener.mjs | 1f89659406607484d7f74a63021e839764c0a835d33974618808d84e2a12e92f |
| specifications/scenarios/ai-inference-transport.json | 1c2b490b6e680227e9ecbc94ad16cb4649de09805bb0523de2128176efb0df75 |

| Case | Actual product operation and independent evidence |
| --- | --- |
| ai-provider-authority | Approved, denied and revoked normal requests. Deployment metadata, model and index egress, live Oracle reads, audit tool absence and phase ordering are separate. |
| ai-quota-atomic-parity | JSON/SSE, empty summary, digest, translation cache miss/hit, legacy call, concurrent producer/consumer, distinct rejection layers and one lost reply. Redis and provider witnesses are independent of HTTP. |
| ai-audit-cancel-error | Real failed/eligible calls and client cancellation, plus sanitized nested error URLs. Raw audit/metrics, candidate builds and timing evidence come from three independent sources. |
| ai-loopback-without-public-network | Five calls to the product endpoint with native success/failure/cancellation. Exact fixture capture, firewall policy, Oracle, Redis and index existence require their own witnesses. |

A missing controller, protected collector, real Redis/Oracle/index, phase or an unproved zero leaves the corresponding observation absent. A witnessed mismatch returns false. No service or test was run in preparing this adapter.
