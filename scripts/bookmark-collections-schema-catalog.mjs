import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'bookmark-collections',
  revision: 1,
  expectedSteps: 5,
  scope: 'Oracle metadata only. Apply bookmark collection tables, sequence, and owner/item indexes through the Nuxt migration CLI.',
});
