import { AppHeader } from "@/components/header";
import { HomeStart } from "@/components/home-start";
import { listConversations } from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { listProjects } from "@/lib/projects";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const db = getDb();
  const recent = listConversations(db, { limit: 20 });
  const projects = listProjects(db).map((project) => ({
    id: project.id,
    name: project.name,
    folderStatus: project.folderStatus,
  }));
  return (
    <>
      <AppHeader left={null} recent={recent} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <HomeStart projects={projects} />
      </div>
    </>
  );
}
