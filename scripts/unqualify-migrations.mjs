// drizzle-kit writes "public"."x" into migration SQL. Strip the schema so the same migrations
// can run into another schema via search_path (the Playwright tests use an isolated `e2e` schema).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const dir = new URL('../drizzle/', import.meta.url);
for (const name of readdirSync(dir).filter((f) => f.endsWith('.sql'))) {
  const file = new URL(name, dir);
  const before = readFileSync(file, 'utf8');
  const after = before.replaceAll('"public".', '');
  if (after !== before) writeFileSync(file, after);
}
