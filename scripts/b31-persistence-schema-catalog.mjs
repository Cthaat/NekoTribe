import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'b31-persistence',
  revision: 1,
  expectedSteps: 13,
  scope: 'Read-only B3.1 Oracle persistence schema expectations (lists, list members, post threads, notification preferences, push subscriptions, async export jobs); absence of ledger is allowed',
});
