import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import { config } from '../config';

const here = path.dirname(fileURLToPath(import.meta.url));
const dbDir = path.resolve(here, '../../../db');

/**
 * reset   : drop everything, apply db/schema.sql (+ seed). Fresh install, used by the tests.
 * upgrade : apply db/migrations/*.sql in name order to an EXISTING database, keeping its data (Evaluation 4).
 * schemaFile / seedFile: apply another schema (tests use db/history/*-e3.sql to rebuild an Evaluation 3 database).
 */
export async function migrate(opts: {
  reset?: boolean; seed?: boolean; upgrade?: boolean; url?: string; schemaFile?: string; seedFile?: string;
} = {}): Promise<void> {
  const client = new pg.Client({ connectionString: opts.url ?? config.adminUrl });
  await client.connect();
  try {
    if (opts.upgrade) {
      for (const f of readdirSync(path.join(dbDir, 'migrations')).filter((n) => n.endsWith('.sql')).sort()) {
        await client.query(readFileSync(path.join(dbDir, 'migrations', f), 'utf8'));
      }
      return;
    }
    if (opts.reset) {
      await client.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    }
    await client.query(readFileSync(path.join(dbDir, opts.schemaFile ?? 'schema.sql'), 'utf8'));
    if (opts.seed ?? true) {
      await client.query(readFileSync(path.join(dbDir, opts.seedFile ?? 'seed.sql'), 'utf8'));
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const reset = process.argv.includes('--reset');
  const upgrade = process.argv.includes('--upgrade');
  migrate({ reset, upgrade })
    .then(() => console.log(upgrade ? 'Migrations applied; existing data kept.' : reset ? 'Schema reset and seeded.' : 'Schema applied and seeded.'))
    .catch((e) => { console.error(e); process.exit(1); });
}
