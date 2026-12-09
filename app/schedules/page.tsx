import { AppHeader } from "@/components/header";
import { SchedulesView } from "@/components/schedules-view";
import { listConversations } from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { listProjects } from "@/lib/projects";
import { listSchedules } from "@/lib/schedules";

export const dynamic = "force-dynamic";

export default function SchedulesPage() {
  const db = getDb();
  const recent = listConversations(db, { limit: 20 });
  const schedules = listSchedules(db);
  const projects = listProjects(db).map((project) => ({
    id: project.id,
    name: project.name,
    folderStatus: project.folderStatus,
  }));

  return (
    <>
      <AppHeader
        left={<h2 className="text-h3 text-ink-primary">定时任务</h2>}
        recent={recent}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <SchedulesView initial={schedules} projects={projects} />
      </div>
    </>
  );
}
