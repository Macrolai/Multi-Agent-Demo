import { notFound } from "next/navigation";
import { AppHeader, ProjectHeaderLeft } from "@/components/header";
import { HomeStart } from "@/components/home-start";
import { FolderBanner } from "@/components/folder-banner";
import { listConversations } from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { getProject, verifyProject } from "@/lib/projects";
import { folderStatusLabel } from "@/lib/folder-status";

export const dynamic = "force-dynamic";

export default async function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = getDb();
  const project = getProject(db, id);
  if (!project) notFound();

  const status = verifyProject(db, id) ?? project.folderStatus;
  project.folderStatus = status;
  const usable = status === "ok";
  const recent = listConversations(db, { limit: 20 });

  return (
    <>
      <AppHeader left={<ProjectHeaderLeft project={project} />} recent={recent} />
      {usable ? null : <FolderBanner project={project} />}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <HomeStart
          project={{ id: project.id, name: project.name }}
          disabled={!usable}
          disabledHint={
            usable ? undefined : `${folderStatusLabel(status)}，恢复项目文件夹后才能发送`
          }
        />
      </div>
    </>
  );
}
