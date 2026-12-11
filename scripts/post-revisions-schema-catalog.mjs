import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'post-revisions',
  revision: 1,
  expectedSteps: 3,
  scope: 'Read-only metadata for the post revision sequence, history table and retention index.'
});
