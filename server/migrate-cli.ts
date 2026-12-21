import { loadConfig } from './config.js';
import { createPool, runMigrations } from './db.js';
import { loadProjectEnvOrExit } from './env.js';

loadProjectEnvOrExit('db:migrate');

const config = loadConfig();
const pool = createPool(config);
await runMigrations(pool, config);
await pool.end();
console.log(`Migrations applied to schema "${config.dbSchema}".`);
