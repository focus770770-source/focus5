#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

export const MIGRATION_009_TARGET_TABLES = Object.freeze([
  'audit_action_catalog',
  'platform_plans',
  'subscriptions',
  'organizations',
]);

export const MIGRATION_009_TEMP_POLICY_NAME = '_deploy_009_migrator';
export const MIGRATION_ADVISORY_LOCK_NS = 'focus_rewards_schema_migrations';

/**
 * Masks comments, single-quoted strings, and dollar-quoted blocks with spaces
 * while preserving exact character indices and line numbers. This allows reliable
 * detection of top-level SQL transaction boundaries without false-positives on
 * PL/pgSQL `DO $$ BEGIN ... END $$;` blocks or SQL comments.
 */
export function maskNonTopLevelSql(sql) {
  const chars = sql.split('');
  const out = new Array(chars.length).fill(' ');
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // Line comment: -- ... \n
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i++;
      continue;
    }

    // Block comment (supports PostgreSQL nested /* ... */ comments)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          if (sql[i] === '\n') out[i] = '\n';
          i++;
        }
      }
      continue;
    }

    // Single-quoted string literal ('...' with '' escape)
    if (ch === "'") {
      i++;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i++;
          break;
        } else {
          if (sql[i] === '\n') out[i] = '\n';
          i++;
        }
      }
      continue;
    }

    // Double-quoted identifier ("..." with "" escape)
    if (ch === '"') {
      out[i++] = ch;
      while (i < len) {
        out[i] = sql[i];
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i++;
          out[i] = sql[i];
          i++;
        } else if (sql[i] === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    // Dollar-quoted literal/block: $$...$$ or $tag$...$tag$
    if (ch === '$') {
      const tagMatch = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx === -1) {
          throw new Error(`Unterminated dollar-quoted block starting at offset ${i}`);
        }
        for (let k = i; k < endIdx + tag.length; k++) {
          if (sql[k] === '\n') out[k] = '\n';
        }
        i = endIdx + tag.length;
        continue;
      }
    }

    out[i] = ch;
    i++;
  }

  return out.join('');
}

/**
 * Strips ONLY the outer file-boundary `BEGIN;` and `COMMIT;` from a migration script
 * while preserving every comment and statement of its inner logical body verbatim,
 * and rejects any nested top-level transaction control statement (`BEGIN`, `COMMIT`,
 * `ROLLBACK`, `START TRANSACTION`, `SAVEPOINT`).
 */
export function stripOuterSqlTransactionBoundaries(rawSql, label = 'migration.sql') {
  const masked = maskNonTopLevelSql(rawSql);
  const beginMatch = masked.match(/^\s*BEGIN\s*;/i);
  if (!beginMatch) {
    throw new Error(`${label}: expected outer opening "BEGIN;" transaction boundary.`);
  }

  const startOffset = beginMatch[0].length;
  const endTailMatch = masked.slice(startOffset).match(/\bCOMMIT\s*;\s*$/i);
  if (!endTailMatch) {
    throw new Error(`${label}: expected outer closing "COMMIT;" transaction boundary.`);
  }

  const endOffset = masked.length - endTailMatch[0].length;
  const innerRaw = rawSql.slice(startOffset, endOffset).trim();
  const innerMasked = masked.slice(startOffset, endOffset);

  const forbiddenTopLevel = innerMasked.match(
    /\b(BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION|SAVEPOINT|RELEASE\s+SAVEPOINT)\b/i
  );
  if (forbiddenTopLevel) {
    throw new Error(
      `${label}: forbidden nested top-level transaction control keyword "${forbiddenTopLevel[1]}" detected inside migration body.`
    );
  }

  return innerRaw;
}

/**
 * Generates the fail-closed PostgreSQL 16 atomic wrapper for Migration 009
 * WITHOUT modifying `migrations/009_subscription_integrity_alignment.sql`.
 *
 * Strategy:
 *  - Acquires transactional advisory lock + `SET LOCAL ROLE focus_migrator`
 *  - Verifies `FORCE ROW LEVEL SECURITY` stays enabled (`relrowsecurity = TRUE AND relforcerowsecurity = TRUE`)
 *  - Creates temporary `TO focus_migrator` permissive policies (`_deploy_009_migrator`) ONLY on:
 *      audit_action_catalog, platform_plans, subscriptions, organizations
 *  - Executes the unmodified inner logical body of Migration 009 in the same transaction
 *  - Drops all `_deploy_009_migrator` policies
 *  - Fails closed if ANY `_deploy_%` policy remains in `pg_policies` before `COMMIT;`
 */
export function buildMigration009AtomicSql(raw009Sql) {
  const inner009Sql = stripOuterSqlTransactionBoundaries(
    raw009Sql,
    '009_subscription_integrity_alignment.sql'
  );

  const tableListSql = MIGRATION_009_TARGET_TABLES.map((t) => `'${t}'`).join(', ');
  const createTempPoliciesSql = MIGRATION_009_TARGET_TABLES.map(
    (tbl) => `DROP POLICY IF EXISTS ${MIGRATION_009_TEMP_POLICY_NAME} ON public.${tbl};
CREATE POLICY ${MIGRATION_009_TEMP_POLICY_NAME} ON public.${tbl}
  AS PERMISSIVE
  FOR ALL
  TO focus_migrator
  USING (CURRENT_USER = 'focus_migrator')
  WITH CHECK (CURRENT_USER = 'focus_migrator');`
  ).join('\n\n');

  const dropTempPoliciesSql = MIGRATION_009_TARGET_TABLES.map(
    (tbl) => `DROP POLICY IF EXISTS ${MIGRATION_009_TEMP_POLICY_NAME} ON public.${tbl};`
  ).join('\n');

  return `-- Atomic PostgreSQL 16 Wrapper for Unmodified Migration 009
BEGIN;

SELECT pg_advisory_xact_lock(hashtext('${MIGRATION_ADVISORY_LOCK_NS}')::BIGINT);
SET LOCAL ROLE focus_migrator;

DO $$
DECLARE
  v_missing_rls TEXT;
BEGIN
  IF CURRENT_USER <> 'focus_migrator' THEN
    RAISE EXCEPTION 'Migration 009 wrapper must execute as focus_migrator (current role: %)', CURRENT_USER;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = 8) THEN
    RAISE EXCEPTION 'Migration 008 prerequisite missing from schema_migrations before Migration 009.';
  END IF;

  SELECT string_agg(req.tbl, ', ')
  INTO v_missing_rls
  FROM unnest(ARRAY[${tableListSql}]) AS req(tbl)
  LEFT JOIN pg_class c
    ON c.relname = req.tbl
   AND c.relnamespace = 'public'::regnamespace
   AND c.relkind IN ('r', 'p')
  WHERE c.oid IS NULL
     OR c.relrowsecurity = FALSE
     OR c.relforcerowsecurity = FALSE;

  IF v_missing_rls IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 009 pre-check failed: tables missing ENABLE/FORCE ROW LEVEL SECURITY: %', v_missing_rls;
  END IF;
END $$;

${createTempPoliciesSql}

-- === BEGIN UNMODIFIED LOGICAL BODY OF 009_subscription_integrity_alignment.sql ===
${inner009Sql}
-- === END UNMODIFIED LOGICAL BODY OF 009_subscription_integrity_alignment.sql ===

${dropTempPoliciesSql}

DO $$
DECLARE
  v_leftover_deploy_policies TEXT;
BEGIN
  SELECT string_agg(schemaname || '.' || tablename || '.' || policyname, ', ')
  INTO v_leftover_deploy_policies
  FROM pg_policies
  WHERE schemaname = 'public'
    AND policyname LIKE '\\_deploy\\_%' ESCAPE '\\';

  IF v_leftover_deploy_policies IS NOT NULL THEN
    RAISE EXCEPTION 'Migration 009 post-cleanup failed: temporary deploy policies remain: %', v_leftover_deploy_policies;
  END IF;
END $$;

COMMIT;
`;
}

/**
 * Wraps a standard migration (`001`–`008`, `010`) in a single atomic transaction
 * with `pg_advisory_xact_lock` and `SET LOCAL ROLE focus_migrator`.
 */
export function buildStandardAtomicMigrationSql(rawSql, filename) {
  const innerSql = stripOuterSqlTransactionBoundaries(rawSql, filename);
  return `-- Atomic PostgreSQL 16 Wrapper for ${filename}
BEGIN;

SELECT pg_advisory_xact_lock(hashtext('${MIGRATION_ADVISORY_LOCK_NS}')::BIGINT);
SET LOCAL ROLE focus_migrator;

${innerSql}

COMMIT;
`;
}

export function discoverMigrationFiles(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d{3}_.+\.sql$/i.test(f))
    .sort((a, b) => a.localeCompare(b));

  const parsed = files.map((filename) => {
    const version = Number.parseInt(filename.slice(0, 3), 10);
    return {
      version,
      filename,
      fullPath: path.join(migrationsDir, filename),
      requires009TemporaryPolicyWrapper: version === 9,
    };
  });

  for (let i = 0; i < parsed.length; i++) {
    const expectedVersion = i + 1;
    if (parsed[i].version !== expectedVersion) {
      throw new Error(
        `Non-contiguous migration version at index ${i}: expected ${String(expectedVersion).padStart(3, '0')}, found ${parsed[i].filename}`
      );
    }
  }

  return parsed;
}

export function buildMigrationExecutionPlan(migrationsDir = DEFAULT_MIGRATIONS_DIR, maxVersion = Infinity) {
  const discovered = discoverMigrationFiles(migrationsDir).filter((m) => m.version <= maxVersion);
  return discovered.map((entry) => {
    const rawSql = fs.readFileSync(entry.fullPath, 'utf8');
    const executableSql = entry.requires009TemporaryPolicyWrapper
      ? buildMigration009AtomicSql(rawSql)
      : buildStandardAtomicMigrationSql(rawSql, entry.filename);

    return {
      ...entry,
      executableSql,
    };
  });
}

async function main() {
  const args = process.argv.slice(2);
  const dryRunPlan = args.includes('--plan') || args.includes('--verify-only');
  const print009 = args.includes('--print-009-wrapper');
  const targetArg = args.find((a) => a.startsWith('--target='));
  const maxVersion = targetArg ? Number.parseInt(targetArg.split('=')[1], 10) : Infinity;

  if (Number.isNaN(maxVersion)) {
    throw new Error(`Invalid --target argument: ${targetArg}`);
  }

  const plan = buildMigrationExecutionPlan(DEFAULT_MIGRATIONS_DIR, maxVersion);

  if (print009) {
    const m009 = plan.find((m) => m.version === 9);
    if (!m009) {
      throw new Error('Migration 009 not found in planned sequence.');
    }
    process.stdout.write(m009.executableSql);
    return;
  }

  if (dryRunPlan) {
    const summary = plan.map((m) => ({
      version: m.version,
      filename: m.filename,
      mode: m.requires009TemporaryPolicyWrapper
        ? 'atomic_temp_focus_migrator_policy_wrapper'
        : 'atomic_standard_transaction',
      bytes: Buffer.byteLength(m.executableSql, 'utf8'),
    }));
    process.stdout.write(`${JSON.stringify({ ok: true, mode: 'plan-only', migrations: summary }, null, 2)}\n`);
    return;
  }

  const connectionString = process.env.DATABASE_URL_MIGRATOR || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      'Missing DATABASE_URL_MIGRATOR (preferred) or DATABASE_URL environment variable for live migration execution.'
    );
  }

  const pool = new pg.Pool({ connectionString, max: 1 });
  const client = await pool.connect();

  try {
    // Assume focus_migrator up front so schema_migrations SELECT passes FORCE RLS
    await client.query('SET ROLE focus_migrator;');

    const roleCheck = await client.query(
      `SELECT CURRENT_USER AS current_user,
              (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = 'focus_migrator') AS unsafe_attrs`
    );
    const currentUser = roleCheck.rows[0]?.current_user;
    if (currentUser !== 'focus_migrator') {
      throw new Error(`Connected migration role must assume focus_migrator; got ${currentUser}`);
    }
    if (roleCheck.rows[0]?.unsafe_attrs) {
      throw new Error('Security check failed: focus_migrator must remain NOSUPERUSER NOBYPASSRLS.');
    }

    const appliedVersions = new Set();
    const tblCheck = await client.query(`SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`);
    if (tblCheck.rows[0]?.exists) {
      const existing = await client.query(`SELECT version FROM public.schema_migrations ORDER BY version ASC`);
      for (const row of existing.rows) {
        appliedVersions.add(Number(row.version));
      }
    }

    for (const step of plan) {
      if (appliedVersions.has(step.version)) {
        process.stdout.write(`[skip] Migration ${step.version} (${step.filename}) already recorded.\n`);
        continue;
      }

      process.stdout.write(
        `[apply] Migration ${step.version} (${step.filename})${
          step.requires009TemporaryPolicyWrapper ? ' [atomic _deploy_009_migrator wrapper]' : ''
        }...\n`
      );
      try {
        await client.query(step.executableSql);
      } catch (err) {
        await client.query('ROLLBACK;').catch(() => {});
        throw new Error(`Migration ${step.filename} failed and rolled back cleanly: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Final safety assertion on the connection before exit
    const leftover = await client.query(
      `SELECT schemaname || '.' || tablename || '.' || policyname AS fq_policy
       FROM pg_policies
       WHERE schemaname = 'public' AND policyname LIKE '\\_deploy\\_%' ESCAPE '\\'`
    );
    if (leftover.rows.length > 0) {
      throw new Error(
        `Unexpected temporary _deploy_* policies present after migration run: ${leftover.rows.map((r) => r.fq_policy).join(', ')}`
      );
    }

    process.stdout.write('[done] All planned migrations verified and applied atomically.\n');
  } finally {
    client.release();
    await pool.end();
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
