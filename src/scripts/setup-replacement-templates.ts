import 'dotenv/config';
import { createDatabase } from '../db/client.js';
import { templateVersions } from '../db/schema/index.js';
import { loadConfig } from '../config/env.js';
import { replacementEmailTemplates } from '../modules/replacement-fulfillment/notifications.js';
const config = loadConfig();
if (!config.DATABASE_URL) throw new Error('DATABASE_URL is required.');
const handle = createDatabase(config.DATABASE_URL);
try {
  await handle.db.insert(templateVersions).values(replacementEmailTemplates).onConflictDoNothing();
  console.log('Replacement template versions are installed. Existing templates were not modified.');
} finally {
  await handle.close();
}
