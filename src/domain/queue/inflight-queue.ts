/**
 * Bounded-concurrency FIFO queue (from claude-local-proxy's MAX_INFLIGHT).
 *
 * Local inference is usually one GPU: extra concurrent requests do not run
 * faster, they just contend for memory and can OOM the model server. So
 * excess Anthropic-ingress requests queue instead of failing with 429 —
 * Claude Code already tolerates long waits, but treats 429 as a hard error
 * worth retrying, which would make contention worse.
 */
export class InflightQueue {
  private running = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(readonly maxInflight: number) {
    if (!Number.isInteger(maxInflight) || maxInflight < 1) {
      throw new Error(`MAX_INFLIGHT must be a positive integer, got ${maxInflight}`);
    }
  }

  get inflightCount(): number {
    return this.running;
  }

  get queuedCount(): number {
    return this.waiters.length;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= this.maxInflight) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.running += 1;
    try {
      return await fn();
    } finally {
      this.running -= 1;
      this.waiters.shift()?.();
    }
  }
}

export function maxInflightFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MAX_INFLIGHT?.trim();
  if (!raw) return 1;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`MAX_INFLIGHT must be a positive integer, got "${raw}"`);
  }
  return value;
}
