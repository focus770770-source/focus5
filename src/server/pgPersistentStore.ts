import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import type {
  BackupSnapshotResult,
  BackupVerificationResult,
  PersistentStateStore,
  RestoreBackupResult,
} from './persistentStore.ts';

const DEFAULT_STATE_KEY = 'primary';

export function redactPostgresUri(input: string | undefined): string {
  if (!input || typeof input !== 'string') return '';
  let sanitized = input.replace(
    /((?:postgres(?:ql)?):\/\/)([^:/\s@]+)(?::([^/\s@]*))?@/gi,
    '$1$2:***@'
  );
  sanitized = sanitized.replace(
    /([?&](?:password|token|secret|apikey|api_key|sslpassword)=)([^&\s]+)/gi,
    '$1***'
  );
  return sanitized;
}

export function parsePostgresConnectionUri(rawUri: string): {
  protocol: string;
  hostname: string;
  pathname: string;
  searchParams: URLSearchParams;
} {
  try {
    const parsed = new URL(rawUri);
    return {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      pathname: parsed.pathname,
      searchParams: parsed.searchParams,
    };
  } catch (err) {
    // Support libpq/pg Unix-socket URIs with userinfo and empty authority:
    // e.g. postgresql://user:pass@/dbname?host=/cloudsql/project:region:instance
    const emptyAuthMatch = rawUri.match(/^(postgres(?:ql)?:\/\/[^/@#?]+@)(\/.*)$/i);
    if (!emptyAuthMatch) {
      throw err;
    }
    const parsed = new URL(`${emptyAuthMatch[1]}localhost${emptyAuthMatch[2]}`);
    return {
      protocol: parsed.protocol,
      hostname: '',
      pathname: parsed.pathname,
      searchParams: parsed.searchParams,
    };
  }
}

export function isLoopbackOrSocketPgHost(hostname: string): boolean {
  if (!hostname) return true;
  const norm = hostname.trim().toLowerCase();
  return (
    norm === 'localhost' ||
    norm === '127.0.0.1' ||
    norm === '::1' ||
    norm === '[::1]' ||
    norm.startsWith('/')
  );
}

export function resolvePostgresSslConfig(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env
): false | { rejectUnauthorized: boolean; ca?: string } {
  const parsed = parsePostgresConnectionUri(connectionString);
  const host = parsed.searchParams.get('host') || parsed.hostname || '';
  const isLocal = isLoopbackOrSocketPgHost(host);
  const sslMode = (parsed.searchParams.get('sslmode') || env?.PGSSLMODE || '').trim().toLowerCase();
  const envSsl = String(env?.DATABASE_SSL || '').trim().toLowerCase();
  const ca = env?.DATABASE_SSL_CA ? String(env.DATABASE_SSL_CA).replace(/\\n/g, '\n') : undefined;

  if (!isLocal) {
    if (sslMode === 'disable' || sslMode === 'allow' || envSsl === 'false') {
      throw new Error(
        `Security error: TLS/SSL cannot be disabled for non-local PostgreSQL host "${host}" (${redactPostgresUri(connectionString)}).`
      );
    }
    if (
      envSsl === 'no-verify' ||
      String(env?.DATABASE_SSL_REJECT_UNAUTHORIZED || '').trim().toLowerCase() === 'false' ||
      sslMode === 'no-verify'
    ) {
      return ca ? { rejectUnauthorized: false, ca } : { rejectUnauthorized: false };
    }
    return ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
  }

  if (sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full' || envSsl === 'true') {
    return ca ? { rejectUnauthorized: true, ca } : { rejectUnauthorized: true };
  }

  return false;
}

export interface PostgresDatabaseHealth {
  readonly ok: boolean;
  readonly engine: 'postgresql';
  readonly mode: 'rpc' | 'table';
  readonly latencyMs: number;
  readonly migrationVersion: number | null;
  readonly revision: number;
  readonly error?: string;
}

export interface PostgresJsonDatabase<TState> extends PersistentStateStore<TState> {
  readonly engine: 'postgresql';
  restoreBackup(backupFilename: string, expectedSha256?: string): Promise<RestoreBackupResult>;
  flush(): Promise<void>;
  hasPendingWrites(): boolean;
  ping(): Promise<PostgresDatabaseHealth>;
  close(): Promise<void>;
}

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function resolveConfinedPath(baseDir: string, filename: string): string {
  const cleanName = path.basename(filename);
  if (cleanName !== filename || !cleanName || cleanName === '.' || cleanName === '..') {
    throw new Error('Invalid backup filename: path traversal is not permitted.');
  }
  const normalizedBase = path.resolve(baseDir);
  const resolved = path.resolve(normalizedBase, cleanName);
  if (!resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Backup path escapes the configured backup directory.');
  }
  return resolved;
}

function atomicWriteFile(targetPath: string, payload: string): void {
  const uniqueSuffix = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = `${targetPath}.${uniqueSuffix}.tmp`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    fs.writeSync(fd, payload, 0, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export async function createPostgresFocusDatabase<TState>(params: {
  connectionString: string;
  createInitialState: () => TState;
  stateKey?: string;
  backupDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<PostgresJsonDatabase<TState>> {
  const env = params.env ?? process.env;
  const trimmedUri = params.connectionString.trim();
  const parsed = parsePostgresConnectionUri(trimmedUri);
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(
      `Invalid DATABASE_URL protocol "${parsed.protocol}" (${redactPostgresUri(trimmedUri)}). Expected postgresql://.`
    );
  }

  const stateKey = (params.stateKey || DEFAULT_STATE_KEY).trim() || DEFAULT_STATE_KEY;
  const backupsDir = path.resolve(
    params.backupDir ?? path.resolve(process.cwd(), 'data', 'backups')
  );
  const ssl = resolvePostgresSslConfig(trimmedUri, env);

  const pool = new pg.Pool({
    connectionString: trimmedUri,
    max: Math.max(2, Math.min(20, Number(env.DATABASE_POOL_MAX) || 10)),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: Math.max(3_000, Number(env.DATABASE_CONNECT_TIMEOUT_MS) || 10_000),
    ssl,
  });
  pool.on('error', () => undefined);

  let mode: 'rpc' | 'table' = 'table';
  let state: TState;
  let revision = 0;
  let persistedRevision = 0;
  let pendingWriteCount = 0;
  let persistTail: Promise<void> = Promise.resolve();
  let txTail: Promise<void> = Promise.resolve();
  let lastPersistError: Error | null = null;
  let closed = false;

  const detectModeAndHydrate = async (): Promise<void> => {
    const client = await pool.connect();
    try {
      const fnCheck = await client.query<{ load_fn: string | null; save_fn: string | null }>(
        `SELECT
           to_regprocedure('public.runtime_app_state_load(text)')::text AS load_fn,
           to_regprocedure('public.runtime_app_state_save(text, bigint, jsonb)')::text AS save_fn`
      );
      const hasRpc = Boolean(fnCheck.rows[0]?.load_fn && fnCheck.rows[0]?.save_fn);
      let canExecRpc = false;
      if (hasRpc) {
        const privCheck = await client.query<{ can_load: boolean; can_save: boolean }>(
          `SELECT
             has_function_privilege(current_user, 'public.runtime_app_state_load(text)', 'EXECUTE') AS can_load,
             has_function_privilege(current_user, 'public.runtime_app_state_save(text, bigint, jsonb)', 'EXECUTE') AS can_save`
        );
        canExecRpc = Boolean(privCheck.rows[0]?.can_load && privCheck.rows[0]?.can_save);
      }

      if (canExecRpc) {
        mode = 'rpc';
        const res = await client.query<{
          state_revision: string | number;
          state_payload: TState;
        }>('SELECT state_revision, state_payload FROM public.runtime_app_state_load($1)', [
          stateKey,
        ]);

        if (res.rows.length > 0 && res.rows[0]?.state_payload) {
          state = res.rows[0].state_payload;
          revision = Number(res.rows[0].state_revision) || 1;
          persistedRevision = revision;
        } else {
          state = params.createInitialState();
          const saved = await client.query<{ next_revision: string | number }>(
            'SELECT next_revision FROM public.runtime_app_state_save($1, $2, $3::jsonb)',
            [stateKey, 0, JSON.stringify(state)]
          );
          revision = Number(saved.rows[0]?.next_revision) || 1;
          persistedRevision = revision;
        }
        return;
      }

      // Check if hardened RBAC schema exists without Migration 015
      const tableCheck = await client.query<{ tbl: string | null }>(
        `SELECT to_regclass('public.focus_runtime_state')::text AS tbl`
      );
      if (tableCheck.rows[0]?.tbl) {
        const tablePriv = await client.query<{ can_sel: boolean; can_ins: boolean; can_upd: boolean }>(
          `SELECT
             has_table_privilege(current_user, 'public.focus_runtime_state', 'SELECT') AS can_sel,
             has_table_privilege(current_user, 'public.focus_runtime_state', 'INSERT') AS can_ins,
             has_table_privilege(current_user, 'public.focus_runtime_state', 'UPDATE') AS can_upd`
        );
        if (!tablePriv.rows[0]?.can_sel || !tablePriv.rows[0]?.can_ins || !tablePriv.rows[0]?.can_upd) {
          throw new Error(
            'PostgreSQL schema requires Migration 015 (`runtime_app_state_load` / `runtime_app_state_save`). Run `node scripts/db/migrate.mjs` before starting in production.'
          );
        }
      } else {
        // Standard hosted PostgreSQL DATABASE_URL (owner role without bootstrap_roles.sql):
        // Create public.focus_runtime_state cleanly on first startup.
        await client.query(`
          CREATE TABLE IF NOT EXISTS public.focus_runtime_state (
            state_key TEXT PRIMARY KEY,
            revision BIGINT NOT NULL DEFAULT 1,
            payload JSONB NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
        `);
      }

      mode = 'table';
      const existing = await client.query<{ revision: string | number; payload: TState }>(
        'SELECT revision, payload FROM public.focus_runtime_state WHERE state_key = $1',
        [stateKey]
      );
      if (existing.rows.length > 0 && existing.rows[0]?.payload) {
        state = existing.rows[0].payload;
        revision = Number(existing.rows[0].revision) || 1;
        persistedRevision = revision;
      } else {
        state = params.createInitialState();
        await client.query('BEGIN');
        try {
          await client.query(
            `SELECT pg_advisory_xact_lock(hashtext('runtime_app_state:' || $1)::BIGINT)`,
            [stateKey]
          );
          const checkAgain = await client.query<{ revision: string | number; payload: TState }>(
            'SELECT revision, payload FROM public.focus_runtime_state WHERE state_key = $1 FOR UPDATE',
            [stateKey]
          );
          if (checkAgain.rows.length > 0 && checkAgain.rows[0]?.payload) {
            state = checkAgain.rows[0].payload;
            revision = Number(checkAgain.rows[0].revision) || 1;
            persistedRevision = revision;
          } else {
            await client.query(
              `INSERT INTO public.focus_runtime_state (state_key, revision, payload, updated_at)
               VALUES ($1, 1, $2::jsonb, NOW())`,
              [stateKey, JSON.stringify(state)]
            );
            revision = 1;
            persistedRevision = 1;
          }
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }
    } finally {
      client.release();
    }
  };

  try {
    await detectModeAndHydrate();
  } catch (err) {
    await pool.end().catch(() => undefined);
    const msg = err instanceof Error ? redactPostgresUri(err.message) : 'Failed to initialize PostgreSQL store.';
    throw new Error(`PostgreSQL initialization error: ${msg}`);
  }

  const persistSnapshotToPg = async (snapshot: TState): Promise<void> => {
    if (closed) {
      throw new Error('Cannot write to PostgreSQL store after shutdown.');
    }
    const serialized = JSON.stringify(snapshot);
    const client = await pool.connect();
    try {
      if (mode === 'rpc') {
        const res = await client.query<{ next_revision: string | number }>(
          'SELECT next_revision FROM public.runtime_app_state_save($1, $2, $3::jsonb)',
          [stateKey, persistedRevision, serialized]
        );
        persistedRevision = Number(res.rows[0]?.next_revision) || persistedRevision + 1;
      } else {
        await client.query('BEGIN');
        try {
          await client.query(
            `SELECT pg_advisory_xact_lock(hashtext('runtime_app_state:' || $1)::BIGINT)`,
            [stateKey]
          );
          const curRes = await client.query<{ revision: string | number }>(
            'SELECT revision FROM public.focus_runtime_state WHERE state_key = $1 FOR UPDATE',
            [stateKey]
          );
          if (curRes.rows.length === 0) {
            const nextRev = Math.max(persistedRevision + 1, 1);
            await client.query(
              `INSERT INTO public.focus_runtime_state (state_key, revision, payload, updated_at)
               VALUES ($1, $2, $3::jsonb, NOW())`,
              [stateKey, nextRev, serialized]
            );
            persistedRevision = nextRev;
          } else {
            const currentRev = Number(curRes.rows[0].revision);
            if (persistedRevision > 0 && currentRev !== persistedRevision) {
              throw new Error(
                `PostgreSQL state revision conflict: expected ${persistedRevision}, found ${currentRev}.`
              );
            }
            const nextRev = currentRev + 1;
            await client.query(
              `UPDATE public.focus_runtime_state
               SET revision = $2, payload = $3::jsonb, updated_at = NOW()
               WHERE state_key = $1`,
              [stateKey, nextRev, serialized]
            );
            persistedRevision = nextRev;
          }
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }
      lastPersistError = null;
    } catch (err) {
      const safeErr = new Error(
        err instanceof Error ? redactPostgresUri(err.message) : 'PostgreSQL write failed.'
      );
      lastPersistError = safeErr;
      throw safeErr;
    } finally {
      client.release();
    }
  };

  const enqueuePersist = (snapshot: TState): Promise<void> => {
    pendingWriteCount += 1;
    const job = persistTail.then(() => persistSnapshotToPg(snapshot));
    persistTail = job.catch(() => undefined);
    return job.finally(() => {
      pendingWriteCount = Math.max(0, pendingWriteCount - 1);
    });
  };

  const commitState = (nextState: TState): Promise<void> => {
    const snapshot = structuredClone(nextState);
    state = snapshot;
    revision += 1;
    return enqueuePersist(snapshot);
  };

  const updateSync = <TResult>(mutator: (draft: TState) => TResult): TResult => {
    const draft = structuredClone(state);
    const result = mutator(draft);
    // Keep async chain handled; errors are captured in lastPersistError and surfaced in flush()
    void commitState(draft).catch(() => undefined);
    return result;
  };

  const transact = <TResult>(
    mutator: (draft: TState) => TResult | Promise<TResult>
  ): Promise<TResult> => {
    const run = txTail.then(async () => {
      const draft = structuredClone(state);
      const result = await mutator(draft);
      await commitState(draft);
      return result;
    });
    txTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const flush = async (): Promise<void> => {
    await persistTail;
    if (lastPersistError) {
      throw lastPersistError;
    }
  };

  const ping = async (): Promise<PostgresDatabaseHealth> => {
    const started = Date.now();
    try {
      await pool.query('SELECT 1 AS ok');
      let migrationVersion: number | null = null;
      try {
        const verRes = await pool.query<{ max_ver: number | null }>(
          `SELECT CASE
             WHEN to_regclass('public.schema_migrations') IS NOT NULL
             THEN (SELECT MAX(version)::int FROM public.schema_migrations)
             ELSE NULL
           END AS max_ver`
        );
        migrationVersion = verRes.rows[0]?.max_ver ?? null;
      } catch {
        // runtime role may intentionally lack schema_migrations SELECT privilege; non-fatal
        migrationVersion = null;
      }
      return {
        ok: true,
        engine: 'postgresql',
        mode,
        latencyMs: Date.now() - started,
        migrationVersion,
        revision,
      };
    } catch (err) {
      return {
        ok: false,
        engine: 'postgresql',
        mode,
        latencyMs: Date.now() - started,
        migrationVersion: null,
        revision,
        error: err instanceof Error ? redactPostgresUri(err.message) : 'PostgreSQL health check failed.',
      };
    }
  };

  const createBackup = (label?: string): BackupSnapshotResult => {
    fs.mkdirSync(backupsDir, { recursive: true });
    const createdAt = new Date().toISOString();
    const safeLabel = (label ?? 'pg-snapshot').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'snapshot';
    const backupId = `bkp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const filename = `${backupId}-${safeLabel}.json`;
    const absolutePath = resolveConfinedPath(backupsDir, filename);
    const payload = JSON.stringify(state, null, 2);
    atomicWriteFile(absolutePath, payload);
    const sha256 = sha256Hex(payload);
    atomicWriteFile(
      resolveConfinedPath(backupsDir, `${filename}.sha256`),
      JSON.stringify({ backupId, filename, createdAt, revision, sha256 }, null, 2)
    );
    return {
      backupId,
      filename,
      absolutePath,
      createdAt,
      sizeBytes: Buffer.byteLength(payload, 'utf8'),
      sha256,
      revision,
    };
  };

  const verifyBackup = (
    backupFilename: string,
    expectedSha256?: string
  ): BackupVerificationResult => {
    try {
      const targetPath = resolveConfinedPath(backupsDir, backupFilename);
      if (!fs.existsSync(targetPath)) {
        return { valid: false, error: 'Backup file does not exist.' };
      }
      const raw = fs.readFileSync(targetPath, 'utf8');
      const actualHash = sha256Hex(raw);
      const sidecarPath = resolveConfinedPath(backupsDir, `${backupFilename}.sha256`);

      if (expectedSha256) {
        const a = Buffer.from(actualHash, 'utf8');
        const b = Buffer.from(expectedSha256.trim().toLowerCase(), 'utf8');
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          return { valid: false, sha256: actualHash, error: 'Backup SHA-256 checksum mismatch.' };
        }
      } else if (fs.existsSync(sidecarPath)) {
        const meta = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as { sha256?: string };
        if (meta.sha256) {
          const a = Buffer.from(actualHash, 'utf8');
          const b = Buffer.from(meta.sha256, 'utf8');
          if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            return {
              valid: false,
              sha256: actualHash,
              error: 'Backup file failed sidecar SHA-256 integrity verification.',
            };
          }
        }
      }

      JSON.parse(raw);
      return {
        valid: true,
        sha256: actualHash,
        sizeBytes: Buffer.byteLength(raw, 'utf8'),
      };
    } catch (err) {
      return {
        valid: false,
        error: err instanceof Error ? err.message : 'Failed to verify backup.',
      };
    }
  };

  const restoreBackup = async (
    backupFilename: string,
    expectedSha256?: string
  ): Promise<RestoreBackupResult> => {
    const check = verifyBackup(backupFilename, expectedSha256);
    if (!check.valid || !check.sha256) {
      throw new Error(check.error ?? 'Backup verification failed.');
    }
    const verifiedSha256 = check.sha256;
    const targetPath = resolveConfinedPath(backupsDir, backupFilename);
    const raw = fs.readFileSync(targetPath, 'utf8');
    const parsedState = JSON.parse(raw) as TState;

    const run = txTail.then(async (): Promise<RestoreBackupResult> => {
      // Wait for any already-queued writes before taking pre-restore backup and overwriting PG state
      await persistTail;
      createBackup('pre-restore');
      const prevState = state;
      const prevRevision = revision;
      try {
        await commitState(parsedState);
        return { restoredRevision: revision, sha256: verifiedSha256 };
      } catch (err) {
        state = prevState;
        revision = prevRevision;
        throw err;
      }
    });
    txTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const listBackups = () => {
    if (!fs.existsSync(backupsDir)) return [];
    return fs
      .readdirSync(backupsDir)
      .filter((name) => name.endsWith('.json') && !name.endsWith('.sha256'))
      .map((filename) => {
        const st = fs.statSync(resolveConfinedPath(backupsDir, filename));
        return {
          filename,
          sizeBytes: st.size,
          modifiedAt: st.mtime.toISOString(),
        };
      })
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  };

  const close = async (): Promise<void> => {
    try {
      await persistTail;
    } finally {
      closed = true;
      await pool.end();
    }
  };

  return {
    engine: 'postgresql',
    read: () => state,
    update: updateSync,
    transact,
    getRevision: () => revision,
    getFilePath: () => `postgresql://${mode}:${stateKey}`,
    createBackup,
    verifyBackup,
    restoreBackup,
    listBackups,
    flush,
    hasPendingWrites: () => pendingWriteCount > 0,
    ping,
    close,
  };
}
