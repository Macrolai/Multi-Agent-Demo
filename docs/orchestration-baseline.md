# 编排阶段 3：SQLite 写竞争与多 Worker 压力基线

> 测量日期：2026-12-10
> 脚本：`npm run bench:pressure`（`scripts/pressure-bench.mjs` + `scripts/pressure-worker.mjs`）
> 环境：macOS darwin x64、8 CPU、Node v22.23.4、SQLite 3.54.1（better-sqlite3）、WAL + `synchronous=NORMAL` + `busy_timeout=5000`

## 方法

- **claim+complete**：父进程建库并写入 240 个 `todo` 任务；N 个独立进程同时运行 `BEGIN IMMEDIATE` 的领取事务（读取首个 todo → `UPDATE ... WHERE status='todo' AND version=?` → 写入 Attempt），随后完成事务（Attempt succeeded + Task done + 写一条 `run_event`）。每次任务间模拟 1ms 工作。这与 `lib/attempts.ts` 的 `claimTaskAttempt` / `completeTaskAttempt` 写路径一致。
- **event-write**：N 个进程各自连续写入 `run_event`（每个进程约 150/N 条），测量纯追加写吞吐与尾延迟。
- **对照**：4 个进程使用 deferred 事务（`BEGIN` 后再升级写锁）领取，观察 `SQLITE_BUSY` 行为。
- 每个进程独立打开同一个 SQLite 文件，包含进程启动开销（约 100–200ms），因此吞吐是保守下界。数字取两次运行的范围。

## 结果

### claim+complete（`BEGIN IMMEDIATE`，生产路径）

| Workers | 完成时间 | 完成速率 | BUSY | 领取 p50 | 领取 p95 | 完成写 p95 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 676–678ms | 354–355/s | 0 | 0.37ms | 0.83–0.84ms | 0.88–0.94ms |
| 2 | 593–615ms | 390–405/s | 0 | 0.09ms | 0.79–0.84ms | 4.8–5.2ms |
| 4 | 623–646ms | 372–385/s | 0 | 0.06ms | 0.56–0.60ms | 9.5–24.8ms |
| 8 | 817–1668ms | 144–294/s | 0 | 0.06ms | 0.42–0.43ms | 40.6–42.3ms |

### deferred 事务对照（4 Workers）

| 模式 | 完成速率 | BUSY 次数 | BUSY 占比 |
| --- | --- | --- | --- |
| deferred（`BEGIN` 后升级） | 511–554/s | 198–307 | 45%+ |
| immediate（生产路径） | 372–385/s | 0 | 0% |

deferred 事务在并发写入时需要把读锁升级为写锁，遇到其他写者会直接抛 `SQLITE_BUSY`；业务必须重试，且高并发下重试放大。阶段 3 已将领取/完成/租约/mailbox 的写事务统一改为 `BEGIN IMMEDIATE`，因此上表的 BUSY 为 0。

### event-write（纯追加写）

| Workers | 写入速率 | BUSY | 写 p95 |
| --- | --- | --- | --- |
| 1 | 1468–1481/s | 0 | 0.15–0.22ms |
| 2 | 1478–1545/s | 0 | 0.14–0.16ms |
| 4 | 1289–1500/s | 0 | 0.19–0.30ms |
| 8 | 1000–1059/s | 0 | 0.59–0.64ms |

## 结论与取舍

**当前阶段继续使用 SQLite（单机、WAL、IMMEDIATE 写事务、`busy_timeout`），暂不引入 PostgreSQL 或独立可靠队列。**

依据：

1. 在 1–8 个竞争 Worker、240 任务的场景下，领取 p95 始终 ≤0.9ms，没有 `SQLITE_BUSY`；完成写的 p95 从 ~1ms 增长到 ~42ms，仍远低于 Demo 的单任务秒级执行时间。
2. 纯事件追加写可维持约 1,000–1,500 条/秒，足以覆盖当前流式事件与审计需求；8 Worker 时尾延迟仍 <1ms。
3. 引入 PostgreSQL/队列会带来独立部署、连接管理、迁移与运维成本，当前规模无法证明其必要性。方案 §2/§11 的触发条件尚未满足。

**升级触发阈值（任一满足即评估）：**

- 持续 >4 个执行进程，且完成写 p95 >100ms 或 `SQLITE_BUSY` 比例 >1%；
- 需要跨实例的全局并发配额、公平调度或跨服务部署（SQLite 无法提供跨进程 `SKIP LOCKED`/advisory lock）；
- 事件/审计写入持续 >5,000 条/秒，或 `run_event` 成为主要写热点；
- 需要多租户隔离、跨区域容灾或外部 SLA。

**优先顺序**：先做事件归档与指标（本阶段已落地最小实现）以降低写放大；达到阈值时再迁移 PostgreSQL（获得 `SKIP LOCKED`、更好的并发控制与报表能力），队列仅在需要独立消费、重投与削峰时引入，而不是作为第一个升级动作。
