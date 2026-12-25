// A publish can provision the queue before gateway startup. The original SQL
// has no data effects, so a verified equivalent table can satisfy this one
// migration. Never extend that inference to arbitrary duplicate relations.
export const FOLLOWUPS_FILE = '20261125_briefing_event_followups.sql';
const REVIEWED_CHECKSUM = 'd2716467f12b2035716cd8922b829d58fe5008d5d627d0b752d7fca598199677';

const columns = {
  snapshot_id: ['uuid', true, null],
  generation_token: ['uuid', true, null],
  state: ['text', true, "'queued'::text"],
  attempt: ['integer', true, '0'],
  available_at: ['timestamp with time zone', true, 'now()'],
  updated_at: ['timestamp with time zone', true, 'now()'],
  result: ['jsonb', false, null],
};

// PostgreSQL normalizes IN lists to ANY arrays. Compare definitions, since
// a schema tool and native CREATE TABLE generate different PK and FK names.
const constraints = {
  p: 'PRIMARY KEY (snapshot_id, generation_token)',
  f: 'FOREIGN KEY (snapshot_id) REFERENCES briefings(snapshot_id) ON DELETE CASCADE',
  c: "CHECK ((state = ANY (ARRAY['queued'::text, 'running'::text, 'retry'::text, 'complete'::text, 'failed'::text, 'superseded'::text])))",
};
const duePredicate = "(state = ANY (ARRAY['queued'::text, 'running'::text, 'retry'::text]))";

function incompatible(part) {
  throw new Error(`Existing public.briefing_event_followups has incompatible ${part}. Inspect the schema before retrying.`);
}

// Called only inside the runner's advisory lock and ledger transaction.
export async function applyBriefingFollowups(client, { content, checksum }) {
  if (checksum !== REVIEWED_CHECKSUM) throw new Error('Unreviewed briefing follow-up migration checksum');
  await client.query('SET LOCAL search_path = public, pg_temp');
  const { rows: [table] } = await client.query(`
    SELECT relkind, relpersistence, relispartition FROM pg_class
    WHERE oid = to_regclass('public.briefing_event_followups')
  `);
  if (!table) {
    await client.query(content);
    return;
  }
  if (table.relkind !== 'r' || table.relpersistence !== 'p' || table.relispartition) incompatible('relation type');
  await client.query('LOCK TABLE public.briefing_event_followups IN SHARE UPDATE EXCLUSIVE MODE');
  const { rows: attrs } = await client.query(`
    SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull,
           pg_get_expr(d.adbin, d.adrelid) AS default_expr, a.attidentity, a.attgenerated
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'public.briefing_event_followups'::regclass
      AND a.attnum > 0 AND NOT a.attisdropped
  `);
  if (attrs.length !== Object.keys(columns).length) incompatible('columns');
  for (const attr of attrs) {
    const [type, required, defaultExpr] = columns[attr.attname] ?? [];
    if (attr.type !== type || attr.attnotnull !== required || attr.default_expr !== defaultExpr ||
        attr.attidentity || attr.attgenerated) incompatible(`column ${attr.attname}`);
  }

  const { rows: keys } = await client.query(`
    SELECT contype, convalidated, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE conrelid = 'public.briefing_event_followups'::regclass
      AND contype IN ('p', 'f', 'c', 'u', 'x')
  `);
  for (const key of keys) {
    if (!key.convalidated || key.definition !== constraints[key.contype]) incompatible('constraints');
  }
  // An interrupted provision may have only the columns. PostgreSQL validates
  // every existing row before adding a missing constraint. Never rewrite rows.
  for (const [kind, definition] of Object.entries(constraints)) {
    if (!keys.some(key => key.contype === kind)) {
      await client.query(`ALTER TABLE public.briefing_event_followups ADD ${definition}`);
    }
  }

  const { rows: [index] } = await client.query(`
    SELECT i.indrelid = 'public.briefing_event_followups'::regclass AS owned,
           i.indisvalid, i.indisready, i.indisunique, i.indnatts, am.amname,
           pg_get_indexdef(i.indexrelid, 1, false) AS key,
           pg_get_expr(i.indpred, i.indrelid) AS predicate
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am am ON am.oid = c.relam
    WHERE i.indexrelid = to_regclass('public.briefing_event_followups_due')
  `);
  if (!index) {
    // This checksum-pinned source ends with the single partial index statement.
    await client.query(content.slice(content.indexOf('CREATE INDEX briefing_event_followups_due')));
  } else if (!index.owned || !index.indisvalid || !index.indisready || index.indisunique ||
             index.amname !== 'btree' || index.indnatts !== 1 || index.key !== 'available_at' ||
             index.predicate !== duePredicate) {
    incompatible('due index');
  }
}
