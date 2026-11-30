# Go B2.3 normal router observation

Copy `go-routes.mjs` and `go-route-probe_test.go.txt` beside the rollout adapter. The official four-tree contract/parity gate still proves 225/233. This tool observes only the eight B2.3 draft operations on a candidate.

```text
node go-routes.mjs <candidate checkout> <authority checkout> <candidate head> <candidate tree> off
node go-routes.mjs <candidate checkout> <authority checkout> <candidate head> <candidate tree> on
```

Use Node 22 with the candidate Go toolchain and the unified batch's pre-provisioned dependencies. Set `B23_GO` only to specify the Go executable. Both checkouts must be clean and the authority must be `ba6a9d744185644160f4591028cd5d1cf609d497`. Dependency resolution is offline. Temporary files are outside both checkouts.

The probe constructs the real `LoadConfig` and `NewHandlerWithConfig` chain and sends real in-process, unauthenticated HTTP requests to its normal dispatcher. It uses the four production switches `NEKO_B23_TRANSLATION`, `NEKO_B23_POST_SUMMARY`, `NEKO_B23_CHANNEL_DIGEST`, and `NEKO_B23_KNOWLEDGE_DOCS`, absent for off and set to `1` for on. It observes the matched route handler's compiled source frame when the handler writes its HTTP response. The on mode also checks the route's 40101 gate. For off and wrong methods the probe checks that the production B2.3 handlers were absent from the response stack. It takes the eight expected method/path pairs from the pinned draft and probes other methods on those paths. It does not claim discovery of undeclared aliases elsewhere in an arbitrary handler.

Stdout is `{head,tree,mode,routes:[{method,path,handler,blob}]}`. The wrapper verifies the Git blob of each observed handler and checks that the observed head/tree match the supplied artifact. Combine off and on with the rollout adapter's separate deployment receipts and formal four-tree gate. The discovery probe does not connect to Oracle, Redis, the index or a model. The unified batch must execute it before recording the 0/8 result.
