import { notFound } from "next/navigation";
import { Composer } from "@/components/composer";
import { FolderBanner } from "@/components/folder-banner";
import { AppHeader, TaskHeaderLeft } from "@/components/header";
import { HomeStart } from "@/components/home-start";
import { listConversations, getConversation, listMessages } from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { folderStatusLabel } from "@/lib/folder-status";
import { getProject, verifyProject } from "@/lib/projects";

export const dynamic = "force-dynamic";

const ROLE_COLOR: Record<string, string> = {
  macro: "#425ce1",
  mark: "#8a5cf6",
  michael: "#0e8a8a",
  martin: "#c26a1f",
  max: "#2f7d4f",
};

export default async function TaskPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = getDb();
  const conversation = getConversation(db, id);
  if (!conversation) notFound();

  let project = conversation.projectId ? getProject(db, conversation.projectId) : null;
  if (project) {
    const status = verifyProject(db, project.id) ?? project.folderStatus;
    project = { ...project, folderStatus: status };
  }
  const usable = !project || project.folderStatus === "ok";
  const messages = listMessages(db, id);
  const recent = listConversations(db, { limit: 20 });

  return (
    <>
      <AppHeader
        left={<TaskHeaderLeft conversation={conversation} project={project} />}
        recent={recent}
        currentId={conversation.id}
      />
      {project && !usable ? <FolderBanner status={project.folderStatus} /> : null}

      {messages.length === 0 ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <HomeStart
            project={project ? { id: project.id, name: project.name } : null}
            conversationId={conversation.id}
            disabled={!usable}
            disabledHint={
              usable
                ? undefined
                : `${project ? folderStatusLabel(project.folderStatus) : "项目文件夹不可用"}，恢复后才能发送`
            }
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto flex w-full max-w-[740px] flex-col gap-6 px-4 py-6 md:px-6">
              {messages.map((message) => (
                <MessageBubble key={message.id} message={message} />
              ))}
            </div>
          </div>
          <div className="shrink-0 border-t-[.5px] border-line-subtle bg-surface-base px-4 py-3 md:px-6">
            <div className="mx-auto w-full max-w-[740px]">
              <Composer
                projectId={project?.id ?? null}
                conversationId={conversation.id}
                disabled={!usable}
                disabledHint={
                  usable ? undefined : "项目文件夹不可用，暂时不能发送"
                }
                autoFocus
              />
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function MessageBubble({
  message,
}: {
  message: {
    senderType: "user" | "agent" | "system";
    senderKey: string | null;
    contentMd: string;
    createdAt: string;
  };
}) {
  if (message.senderType === "user") {
    return (
      <div className="flex justify-end animate-message">
        <div className="max-w-[85%] whitespace-pre-wrap rounded-l bg-surface-tertiary px-4 py-2.5 text-body text-ink-primary">
          {message.contentMd}
        </div>
      </div>
    );
  }

  if (message.senderType === "system") {
    return (
      <p className="text-center text-caption text-ink-tertiary">{message.contentMd}</p>
    );
  }

  const color = ROLE_COLOR[message.senderKey ?? "macro"] ?? ROLE_COLOR.macro;
  return (
    <div className="flex gap-3 animate-message">
      <span
        aria-hidden
        className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white"
        style={{ backgroundColor: color }}
      >
        {(message.senderKey ?? "A").slice(0, 1).toUpperCase()}
      </span>
      <div className="min-w-0 flex-1 whitespace-pre-wrap text-body text-ink-primary">
        {message.contentMd}
      </div>
    </div>
  );
}
