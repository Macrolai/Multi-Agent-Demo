/**
 * 阶段 2：受控并发池。
 * 限制三类并发：进程内全局、单 Run、单 Agent。默认全局 1、单 Run 2、单 Agent 1，
 * 保持 Demo 既有的串行体验；通过 ATOMS_ORCHESTRATOR_CONCURRENCY 等变量或
 * ExecuteOptions.concurrency 开启 DAG 并发。
 */
export interface ConcurrencyConfig {
  global: number;
  perRun: number;
  perAgent: number;
}

const DEFAULT_CONCURRENCY: ConcurrencyConfig = { global: 1, perRun: 2, perAgent: 1 };

function readLimit(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, 1), 8);
}

export function resolveConcurrency(
  overrides: Partial<ConcurrencyConfig> = {},
  env: Record<string, string | undefined> = process.env,
): ConcurrencyConfig {
  const global = overrides.global ?? readLimit(env.ATOMS_ORCHESTRATOR_CONCURRENCY, DEFAULT_CONCURRENCY.global);
  const perRun = Math.min(
    global,
    overrides.perRun ?? readLimit(env.ATOMS_RUN_CONCURRENCY, DEFAULT_CONCURRENCY.perRun),
  );
  const perAgent = Math.max(
    1,
    overrides.perAgent ?? readLimit(env.ATOMS_AGENT_CONCURRENCY, DEFAULT_CONCURRENCY.perAgent),
  );
  return { global, perRun, perAgent };
}

export class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  get available(): number {
    return Math.max(0, this.limit - this.active);
  }

  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active += 1;
  }

  release(): void {
    if (this.active === 0) return;
    this.active -= 1;
    const next = this.waiters.shift();
    if (next) next();
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await work();
    } finally {
      this.release();
    }
  }
}

const globalPools = new Map<number, Semaphore>();

/** 同进程内按并发上限复用同一个全局信号量；跨进程额度由数据库原子领取兜底。 */
export function globalSemaphore(limit: number): Semaphore {
  let pool = globalPools.get(limit);
  if (!pool) {
    pool = new Semaphore(limit);
    globalPools.set(limit, pool);
  }
  return pool;
}

/** 测试辅助：清理进程内全局池，避免用例间状态泄漏。 */
export function resetConcurrencyPoolsForTests(): void {
  globalPools.clear();
}
