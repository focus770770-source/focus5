export type LogLevel = 'info' | 'warn' | 'error';

const SENSITIVE_KEY_PATTERN =
  /(password|secret|token|cookie|authorization|apikey|api_key|totp|recovery|signature|codehash|mfa)/i;

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.length > 500) return `${value.slice(0, 500)}...[truncated]`;
    return value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactValue(v, depth + 1);
    }
  }
  return out;
}

export function structuredLog(
  level: LogLevel,
  event: string,
  meta?: Record<string, unknown>
): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(meta ? (redactValue(meta) as Record<string, unknown>) : {}),
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export interface MaintenanceJobHandle {
  stop(): void;
  runOnce(): Promise<void>;
}

/**
 * Lightweight in-process background maintenance scheduler for single-instance
 * deployments (subscription expiration sweep, expired session/token pruning).
 * For multi-instance deployments, move execution to an external cron/queue worker.
 */
export function startMaintenanceJobs(params: {
  intervalMs: number;
  onTick: () => Promise<void> | void;
}): MaintenanceJobHandle {
  let running = false;

  const runOnce = async () => {
    if (running) return;
    running = true;
    try {
      await params.onTick();
    } catch (err) {
      structuredLog('error', 'maintenance_job_failed', {
        error: err instanceof Error ? err.message : 'Unknown maintenance error',
      });
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void runOnce();
  }, params.intervalMs);
  timer.unref?.();

  return {
    stop: () => clearInterval(timer),
    runOnce,
  };
}
