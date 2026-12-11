import type { DB } from "@/lib/db";
import { nowIso } from "@/lib/db";
import { listCompensationsForRun } from "@/lib/compensation";
import { listDecisionsForRun } from "@/lib/decisions";
import { listEscalationsForRun } from "@/lib/escalation";
import {
  evaluateRunCompletionGate,
  listEvidenceForRun,
  type EvidenceSourceLevel,
  type RunCompletionGate,
} from "@/lib/evidence";
import { getRun, listRunTasks } from "@/lib/runs";
import { readTaskRisk, maxRiskLevel, type TaskRiskAssessment } from "@/lib/risk";

/**
 * T5：单次 Run 的治理视图。
 * 一次返回风险分级、升级链、审批状态机、补偿动作与完成门禁，
 * 使其可从一次失败 Run 追溯 Task → Attempt → 风险 → 升级 → 审批 → 补偿 → 证据。
 */
export interface RunGovernanceSummary {
  runId: string;
  runStatus: string;
  risk: {
    run: {
      level: string;
      reasons: unknown[];
    };
    tasks: Array<TaskRiskAssessment & { title: string; status: string }>;
  };
  escalations: ReturnType<typeof listEscalationsForRun>;
  approvals: {
    decisions: ReturnType<typeof listDecisionsForRun>;
    counts: Record<string, number>;
  };
  compensations: ReturnType<typeof listCompensationsForRun>;
  evidence: {
    total: number;
    bySourceLevel: Record<EvidenceSourceLevel, number>;
    byKind: Record<string, number>;
  };
  gate: RunCompletionGate;
}

export function getRunGovernance(db: DB, runId: string): RunGovernanceSummary | null {
  const run = getRun(db, runId);
  if (!run) return null;
  const tasks = listRunTasks(db, runId);
  const taskRisks = tasks.map((task) => {
    const risk = readTaskRisk(db, task.id);
    return risk
      ? { ...risk, title: task.title, status: task.status }
      : {
          taskId: task.id,
          level: "low" as const,
          score: 0,
          reasons: [],
          requiresApproval: false,
          evaluatedAt: nowIso(),
          title: task.title,
          status: task.status,
        };
  });

  const decisions = listDecisionsForRun(db, runId);
  const counts: Record<string, number> = {};
  for (const decision of decisions) {
    counts[decision.status] = (counts[decision.status] ?? 0) + 1;
  }
  const effectiveRunRisk = maxRiskLevel(
    run.riskLevel,
    ...taskRisks.map((risk) => risk.level),
  );

  const evidence = listEvidenceForRun(db, runId);
  const bySourceLevel: Record<EvidenceSourceLevel, number> = {
    agent_claim: 0,
    platform_fact: 0,
    independently_verified: 0,
  };
  const byKind: Record<string, number> = {};
  for (const record of evidence) {
    bySourceLevel[record.sourceLevel] += 1;
    byKind[record.kind] = (byKind[record.kind] ?? 0) + 1;
  }

  return {
    runId,
    runStatus: run.status,
    risk: {
      run: {
        level: effectiveRunRisk,
        reasons: run.riskReasons,
      },
      tasks: taskRisks,
    },
    escalations: listEscalationsForRun(db, runId),
    approvals: { decisions, counts },
    compensations: listCompensationsForRun(db, runId),
    evidence: { total: evidence.length, bySourceLevel, byKind },
    gate: evaluateRunCompletionGate(db, runId),
  };
}
