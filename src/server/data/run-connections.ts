import type { Clock } from "../core/system.js";

export interface OpenConnection<T> {
  readonly handle: T;
  close(): Promise<void>;
}

interface Entry {
  readonly connection: Promise<OpenConnection<unknown>>;
  lastUsed: number;
}

const IDLE_MS = 5 * 60_000;
const SWEEP_MS = 60_000;

/**
 * One connection per data source per run, reused by every tool call in that run and closed when the run ends or
 * after 5 idle minutes. Saves a connect (often 50–300 ms with TLS) on every query and keeps load on your
 * databases low. Connections are never shared between runs.
 */
export class RunConnections {
  private readonly entries = new Map<string, Entry>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(private readonly clock: Clock) {
    this.sweeper = setInterval(() => void this.closeIdle(), SWEEP_MS);
    this.sweeper.unref();
  }

  async use<T>(runId: string, sourceKey: string, open: () => Promise<OpenConnection<T>>): Promise<T> {
    const key = `${runId}|${sourceKey}`;
    let entry = this.entries.get(key);
    if (!entry) {
      const connection: Promise<OpenConnection<unknown>> = open();
      entry = { connection, lastUsed: this.clock.now().getTime() };
      this.entries.set(key, entry);
      // A failed connect must not be cached: the next call tries again.
      connection.catch(() => this.entries.delete(key));
    }
    entry.lastUsed = this.clock.now().getTime();
    return (await entry.connection).handle as T;
  }

  /** Called when a run ends. */
  async releaseRun(runId: string): Promise<void> {
    const prefix = `${runId}|`;
    await Promise.all(
      [...this.entries.keys()].filter((key) => key.startsWith(prefix)).map((key) => this.closeEntry(key)),
    );
  }

  async closeAll(): Promise<void> {
    clearInterval(this.sweeper);
    await Promise.all([...this.entries.keys()].map((key) => this.closeEntry(key)));
  }

  private async closeIdle(): Promise<void> {
    const cutoff = this.clock.now().getTime() - IDLE_MS;
    await Promise.all(
      [...this.entries.entries()].filter(([, e]) => e.lastUsed < cutoff).map(([key]) => this.closeEntry(key)),
    );
  }

  private async closeEntry(key: string): Promise<void> {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry) return;
    const connection = await entry.connection.catch(() => null);
    await connection?.close().catch(() => undefined);
  }
}
