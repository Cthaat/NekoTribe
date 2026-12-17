import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'user-feedback',
  revision: 1,
  expectedSteps: 3,
  scope: 'Read-only in-app user feedback submission schema expectations; absence of ledger is allowed',
});
