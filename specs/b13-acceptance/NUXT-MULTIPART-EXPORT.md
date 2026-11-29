# Nuxt B1.3 public vector export

Nuxt candidate #182 is pinned to `2b48776108163c62decd0a4aedc4b1871011e65a`. The authority is #169 R3 `4968b38d58bf231b8fe93e31eb4c2f7385b97d87`. The exporter checks both clean worktrees and verifies the frozen vector bytes. Use the Nuxt worktree's already installed `esbuild`, as in its existing focused tests.

```sh
node /path/to/export_nuxt_multipart.mjs --candidate /path/to/trees/nuxt --authority /path/to/authority > nuxt-b13-public-exports.json
```

Run this command only in the unified batch. Redirect stdout to a fresh file in the batch output directory, outside both candidate worktrees. The whole JSON object is the value of `multipartProtocol.offline.nuxt` in the private site configuration. The R2 handoff pins the exporter and both comparator modules in `candidates.json`. Only the candidate pin changed in this exporter. The new candidate differs by one test fixture file, and all imported production modules and the lockfile retain their prior blobs. Feed the output into the existing comparison rows for `sigv4` and `cross-stack-object-keys`.

The SigV4 export invokes the candidate's `presignPart` three times with the public fixture inputs. An in-memory esbuild observation point captures the digest consumed by the actual candidate HMAC. The action leaves the source and signing expression unchanged. Its three signed URLs target the public synthetic hostname. The exporter does not send these URLs over the network.

The key export invokes the candidate's `storeBinding`, `uploadKeys`, `signedPlan` and `ownedPreviewKeys` with the frozen owner, media ID, upload ID and logical store. It observes actual paths for public, chat and post. It advances the time reaching the signer and supplies a different synthetic endpoint alias with the same store ID. Filename and lease epoch vary on the synthetic input row while the persisted key inputs remain fixed, which is the production helper's interface. Each output is derived from the candidate functions, including the absence of private derivatives.

The tool uses fixture credentials only and does not read deployment credentials or change either checkout. The consumer checks actual outputs against the frozen expected values. Repository test status is tracked separately from these two rows.
