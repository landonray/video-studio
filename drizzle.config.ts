import { defineConfig } from 'drizzle-kit';
import { assertProjectDatabase, readProjectEnv } from './server/env';

// Only this project's .env counts, never an inherited DATABASE_URL, and only Video
// Studio's own database is accepted. (`generate` doesn't connect, so it works without a .env.)
const fileEnv = readProjectEnv();
if (fileEnv.DATABASE_URL) assertProjectDatabase(fileEnv.DATABASE_URL, fileEnv);

export default defineConfig({
  dialect: 'postgresql',
  schema: './shared/schema.ts',
  out: './drizzle',
  dbCredentials: { url: fileEnv.DATABASE_URL ?? '' },
});
