import { notFound } from "next/navigation";
import { Composer } from "@/components/composer";
import { FolderBanner } from "@/components/folder-banner";
import { AppHeader, TaskHeaderLeft } from "@/components/header";
import { HomeStart } from "@/components/home-start";
import { MessageList } from "@/components/message-list";
import { RunLive } from "@/components/run-live";
import { RunRetryBar } from "@/components/run-retry-bar";
import { ArtifactFailureBar } from "@/components/artifact-failure-bar";
import { ContextAudit } from "@/components/context-audit";
import {
  getConversation,
  listConversations,
  listRecentMessages,
} from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { folderStatusLabel } from "@/lib/folder-status";
import { getProject, verifyProject } from "@/lib/projects";
import { getLatestRunForConversation } from "@/lib/runs";
import { getRunContextView } from "@/lib/context";
import { listConversationArtifacts } from "@/lib/artifacts";
import {
  listMessageAttachments,
  listMessageContextMessageRefs,
  listMessageContextRefs,
} from "@/lib/attachments";

export const dynamic = "force-dynamic";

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
  const latestRun = getLatestRunForConversation(db, id);
  const active =
    latestRun?.status === "queued" ||
    latestRun?.status === "running" ||
    latestRun?.status === "waiting_input";
  const page = listRecentMessages(db, id, { limit: 10 });
  // 普通会话没有项目抽屉，但产出由服务端持久化，消息卡片仍需逐文件展示。
  const artifacts = listConversationArtifacts(db, id);
  const failedArtifacts = latestRun
    ? artifacts.filter(
        (artifact) => artifact.runId === latestRun.id && artifact.status === "failed",
      ).length
    : 0;
  const recent = listConversations(db, { limit: 20 });

  const visibleItems = active
    ? page.items.filter(
        (message) => message.senderType === "user" || message.runId !== latestRun?.id,
      )
    : page.items;
  const messageIds = visibleItems.map((message) => message.id);
  const messageAttachments = listMessageAttachments(db, messageIds);
  const messageRefs = listMessageContextRefs(db, messageIds);
  const messageMessageRefs = listMessageContextMessageRefs(db, messageIds);
  const visiblePage = {
    ...page,
    items: visibleItems.map((message) => ({
      ...message,
      attachments: messageAttachments.get(message.id) ?? [],
      contextRefs: [
        ...(messageRefs.get(message.id) ?? []),
        ...(messageMessageRefs.get(message.id) ?? []),
      ],
    })),
  };

  const disabled = !usable || active;
  const disabledHint = active
    ? latestRun?.status === "waiting_input"
      ? "等待人工审批，请在上方处理后继续"
      : "团队正在执行，可在上方停止"
    : usable
      ? undefined
      : `${project ? folderStatusLabel(project.folderStatus) : "项目文件夹不可用"}，恢复后才能发送`;
  const contextView = latestRun ? getRunContextView(db, latestRun.id) : null;

  return (
    <>
      <AppHeader
        left={<TaskHeaderLeft conversation={conversation} project={project} />}
        recent={recent}
        currentId={conversation.id}
      />
      {project && !usable ? <FolderBanner project={project} /> : null}
      {latestRun ? (
        <div className="shrink-0 border-b-[.5px] border-line-subtle bg-surface-base px-4 md:px-6">
          <div className="mx-auto w-full max-w-[740px]">
            <ContextAudit context={contextView} runStatus={latestRun.status} />
          </div>
        </div>
      ) : null}

      {visiblePage.items.length === 0 && !active ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <HomeStart
            project={project ? { id: project.id, name: project.name } : null}
            conversationId={conversation.id}
            disabled={disabled}
            disabledHint={disabledHint}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <MessageList
            key={conversation.id}
            conversationId={conversation.id}
            initial={visiblePage}
            artifacts={artifacts.map((artifact) => ({
              id: artifact.id,
              runId: artifact.runId,
              taskId: artifact.taskId,
              agentKey: artifact.agentKey,
              seq: artifact.seq,
              fileName: artifact.fileName,
              relativePath: artifact.relativePath,
              status: artifact.status,
              errorMessage: artifact.errorMessage,
              storage: artifact.storage,
              files: artifact.files,
            }))}
            footer={
              active && latestRun ? (
                <RunLive
                  runId={latestRun.id}
                  initialStatus={latestRun.status}
                  conversationId={conversation.id}
                />
              ) : null
            }
          />
          <div className="shrink-0 border-t-[.5px] border-line-subtle bg-surface-base px-4 pt-3 pb-[max(12px,env(safe-area-inset-bottom))] md:px-6 md:pb-3">
            <div className="mx-auto w-full max-w-[740px] space-y-2">
              {failedArtifacts > 0 && project ? (
                <ArtifactFailureBar projectId={project.id} count={failedArtifacts} />
              ) : null}
              {latestRun?.status === "failed" ? <RunRetryBar runId={latestRun.id} /> : null}
              <Composer
                projectId={project?.id ?? null}
                conversationId={conversation.id}
                disabled={disabled}
                disabledHint={disabledHint}
                autoFocus={!active}
              />
            </div>
          </div>
        </div>
      )}
    </>
  );
}
