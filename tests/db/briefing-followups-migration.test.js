// Exercise the real runner and PostgreSQL catalog in a disposable database.
// No connection or query reaches the application database.
import { afterAll, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let db, migrationsDir, original, log;
const previousUrl = process.env.DATABASE_URL;
const filename = '20261125_briefing_event_followups.sql';
const billing = '20261125_stripe_billing.sql';
const query = async (sql, values) => values ? db.query(sql, values) : (await db.exec(sql)).at(-1);
jest.unstable_mockModule('pg', () => ({ default: { Client: class {
  async connect() {}
  async end() {}
  query = query;
} } }));
const { runMigrations } = await import('../../server/db/run-migrations.js');
const run = () => runMigrations({ migrationsDir });
const receipt = async () => (await db.query('SELECT checksum FROM schema_migrations WHERE filename = $1', [filename])).rows;
const queue = async () => (await db.query('SELECT * FROM briefing_event_followups')).rows;

beforeAll(async () => {
  process.env.DATABASE_URL = 'postgres://localhost/isolated_fixture';
  log = jest.spyOn(console, 'log').mockImplementation(() => {});
  db = new PGlite();
  await db.waitReady;
  migrationsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'followups-migrations-'));
  for (const file of [filename, billing]) {
    await fs.copyFile(new URL('../../migrations/' + file, import.meta.url), path.join(migrationsDir, file));
  }
  original = await fs.readFile(path.join(migrationsDir, filename), 'utf8');
}, 30000);

afterAll(async () => {
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  log.mockRestore();
  await db.close();
  await fs.rm(migrationsDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.exec(`
    DROP SCHEMA public CASCADE;
    CREATE SCHEMA public;
    CREATE TABLE snapshots(snapshot_id uuid PRIMARY KEY);
    CREATE TABLE briefings(snapshot_id uuid PRIMARY KEY);
    CREATE TABLE driver_profiles(id uuid PRIMARY KEY);
    CREATE TABLE schema_migrations(filename text PRIMARY KEY, checksum text NOT NULL, baseline boolean DEFAULT false);
    INSERT INTO schema_migrations(filename,checksum) VALUES ('earlier.sql','fixture');
    INSERT INTO briefings VALUES (gen_random_uuid());
  `);
});

async function preprovision() {
  await db.exec(original);
  await db.exec(`
    INSERT INTO briefing_event_followups(snapshot_id,generation_token,state,attempt,result)
    SELECT snapshot_id, gen_random_uuid(), 'retry', 2, '{"fixture":true}' FROM briefings;
  `);
}

test('a missing queue runs the original SQL and the next boot skips both migrations', async () => {
  expect((await run()).applied).toEqual([filename, billing]);
  expect(await receipt()).toEqual([{ checksum: createHash('sha256').update(original).digest('hex') }]);
  expect(await queue()).toEqual([]);
  expect(await run()).toEqual({ applied: [], baselined: [], skipped: 2 });
});

test('publish with pre-existing Drizzle keys keeps every queued value, records once and proceeds to billing', async () => {
  await preprovision();
  await db.exec(`
    ALTER TABLE briefing_event_followups RENAME CONSTRAINT briefing_event_followups_pkey TO custom_pk;
    ALTER TABLE briefing_event_followups RENAME CONSTRAINT briefing_event_followups_snapshot_id_fkey TO custom_fk;
  `);
  const before = await queue();
  await expect(db.exec(original)).rejects.toMatchObject({ code: '42P07' });
  expect((await run()).applied).toEqual([filename, billing]);
  expect(await receipt()).toEqual([{ checksum: createHash('sha256').update(original).digest('hex') }]);
  expect((await db.query("SELECT to_regclass('billing_subscriptions') IS NOT NULL AS present")).rows[0].present).toBe(true);
  expect((await run()).skipped).toBe(2);
  expect(await queue()).toEqual(before);
});

test('an interrupted provision restores missing constraints and the partial index without replacing rows', async () => {
  await preprovision();
  const before = await queue();
  await db.exec(`
    DROP INDEX briefing_event_followups_due;
    ALTER TABLE briefing_event_followups DROP CONSTRAINT briefing_event_followups_pkey,
      DROP CONSTRAINT briefing_event_followups_snapshot_id_fkey, DROP CONSTRAINT briefing_event_followups_state_check;
  `);
  await run();
  expect(await queue()).toEqual(before);
  const { rows } = await db.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'briefing_event_followups_due'");
  expect(rows[0].indexdef).toMatch(/available_at.*WHERE.*queued.*running.*retry/);
  await expect(db.exec("UPDATE briefing_event_followups SET state='invalid'")).rejects.toMatchObject({ code: '23514' });
  await expect(db.exec('INSERT INTO briefing_event_followups SELECT * FROM briefing_event_followups')).rejects.toMatchObject({ code: '23505' });
  await db.exec('DELETE FROM briefings');
  expect(await queue()).toEqual([]);
});

test.each([
  ['wrong object', 'ALTER TABLE briefing_event_followups RENAME TO old_queue; CREATE VIEW briefing_event_followups AS SELECT * FROM old_queue'],
  ['wrong column type', 'ALTER TABLE briefing_event_followups ALTER COLUMN attempt TYPE bigint'],
  ['wrong default', 'ALTER TABLE briefing_event_followups ALTER COLUMN attempt SET DEFAULT 99'],
  ['wrong primary key', 'ALTER TABLE briefing_event_followups DROP CONSTRAINT briefing_event_followups_pkey, ADD PRIMARY KEY(snapshot_id)'],
  ['wrong foreign key', 'ALTER TABLE briefing_event_followups DROP CONSTRAINT briefing_event_followups_snapshot_id_fkey, ADD FOREIGN KEY(snapshot_id) REFERENCES briefings(snapshot_id)'],
  ['wrong state check', "ALTER TABLE briefing_event_followups DROP CONSTRAINT briefing_event_followups_state_check, ADD CHECK (state <> 'bad')"],
  ['wrong index', 'DROP INDEX briefing_event_followups_due; CREATE INDEX briefing_event_followups_due ON briefing_event_followups(available_at)'],
  ['unrelated index', 'DROP INDEX briefing_event_followups_due; CREATE INDEX briefing_event_followups_due ON briefings(snapshot_id)'],
])('refuses to record a %s as a successful migration', async (_kind, sql) => {
  await preprovision();
  await db.exec(sql);
  await expect(run()).rejects.toThrow(/20261125_briefing_event_followups.sql failed: .*incompatible/);
  expect(await receipt()).toEqual([]);
});

test('a failed ledger insert rolls back repairs and allows a clean retry', async () => {
  await preprovision();
  const before = await queue();
  await db.exec(`
    DROP INDEX briefing_event_followups_due;
    ALTER TABLE schema_migrations ADD CONSTRAINT fail_receipt CHECK (filename = 'earlier.sql');
  `);
  await expect(run()).rejects.toThrow('fail_receipt');
  expect(await receipt()).toEqual([]);
  expect((await db.query("SELECT to_regclass('briefing_event_followups_due') AS idx")).rows[0].idx).toBeNull();
  await db.exec('ALTER TABLE schema_migrations DROP CONSTRAINT fail_receipt');
  expect((await run()).applied).toEqual([filename, billing]);
  expect(await queue()).toEqual(before);
});

test('incompatible data prevents a missing check from being added and is never rewritten', async () => {
  await preprovision();
  await db.exec(`
    ALTER TABLE briefing_event_followups DROP CONSTRAINT briefing_event_followups_state_check;
    UPDATE briefing_event_followups SET state = 'unexpected';
  `);
  const before = await queue();
  await expect(run()).rejects.toMatchObject({ cause: { code: '23514' } });
  expect(await queue()).toEqual(before);
  expect(await receipt()).toEqual([]);
});

test('the recovery cannot stand in for a different SQL file with the same name', async () => {
  await preprovision();
  const file = path.join(migrationsDir, filename);
  try {
    await fs.writeFile(file, original + '\nSELECT 1;\n');
    await expect(run()).rejects.toThrow('Unreviewed briefing follow-up migration checksum');
    expect(await receipt()).toEqual([]);
  } finally {
    await fs.writeFile(file, original);
  }
});
