import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'chat-threads',
  revision: 1,
  expectedSteps: 2,
  scope: 'Read-only metadata for the optional channel thread root and roster index.',
});
syncSchemaCatalog({
  featureId: 'call-history',
  revision: 2,
  expectedSteps: 6,
  scope: 'Read-only metadata for terminal participant call history, replay suppression and retention indexes.',
});
