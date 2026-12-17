import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'group-post-bookmarks',
  revision: 1,
  expectedSteps: 3,
  scope: 'Read-only server-side group post bookmarks schema expectations; absence of ledger is allowed',
});
