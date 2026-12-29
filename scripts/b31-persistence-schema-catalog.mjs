import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'b31-persistence',
  revision: 4,
  expectedSteps: 18,
  relatedFeatures: { 'knowledge-index-outbox': 3, 'push-delivery': 7 },
  scope: 'Read-only B3.1 Oracle persistence schema expectations (lists, list members, post threads, notification preferences, push subscriptions, async export jobs); absence of ledger is allowed',
});
