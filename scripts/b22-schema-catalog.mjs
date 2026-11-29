import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'chat-threads',
  revision: 1,
  expectedSteps: 2,
  scope: 'Read-only metadata for the optional channel thread root and roster index.',
});
syncSchemaCatalog({
  featureId: 'call-history',
  revision: 1,
  expectedSteps: 4,
  scope: 'Read-only metadata for terminal participant call history and retention indexes.',
});
