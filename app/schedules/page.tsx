import { AppHeader } from "@/components/header";
import { listConversations } from "@/lib/conversations";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";

export default function SchedulesPage() {
  const recent = listConversations(getDb(), { limit: 20 });
  return (
    <>
      <AppHeader
        left={<h2 className="text-h3 text-ink-primary">定时任务</h2>}
        recent={recent}
      />
      <div className="mx-auto w-full max-w-[1000px] px-4 py-8 md:px-6">
        <p className="text-body text-ink-secondary">
          定时任务会在固定周期自动触发同一套多 Agent 流程，支持直接执行与 Macro 拆解两种模式。
        </p>
        <div className="mt-6 rounded-l border-[.5px] border-line-subtle bg-surface-elevated p-10 text-center shadow-card">
          <p className="text-body-strong text-ink-primary">还没有定时任务</p>
          <p className="mt-1 text-small text-ink-secondary">
            创建定时任务的入口将在 D5 接入。
          </p>
        </div>
      </div>
    </>
  );
}
