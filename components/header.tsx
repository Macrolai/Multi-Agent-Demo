import Link from "next/link";
import type { ReactNode } from "react";
import type { ConversationSummary } from "@/lib/conversations";
import type { ProjectSummary } from "@/lib/projects";
import { middleEllipsis, relativeTime } from "@/lib/format";
import { FolderStatusBadge } from "@/components/folder-status-badge";
import { ArtifactButton } from "@/components/artifact-button";
import { ConversationArtifactsButton } from "@/components/conversation-artifacts";
import type { ArtifactSummary } from "@/components/artifact-status-line";
import { MobileMenuButton } from "@/components/app-shell";
import { FolderIcon } from "@/components/icons";
import { RunActivityIndicator } from "@/components/run-activity";

export function AppHeader({
  left,
  recent,
  currentId = null,
}: {
  left: ReactNode;
  recent: ConversationSummary[];
  currentId?: string | null;
}) {
  return (
    <header className="sticky top-0 z-10 flex h-[52px] shrink-0 items-center justify-between gap-2 border-b-[.5px] border-line-subtle bg-[rgba(252,252,251,.86)] px-3 backdrop-blur-xl backdrop-saturate-150 md:h-14 md:gap-4 md:px-6">
      <MobileMenuButton />
      <div className="flex min-w-0 flex-1 items-center gap-2">{left}</div>
      <RecentTasks conversations={recent} currentId={currentId} />
    </header>
  );
}

export function ProjectHeaderLeft({ project }: { project: ProjectSummary }) {
  return (
    <>
      <FolderIcon className="shrink-0 text-ink-secondary" />
      <h2 className="max-w-[240px] truncate text-h3 text-ink-primary">{project.name}</h2>
      <span
        className="hidden max-w-[320px] truncate font-mono text-caption text-ink-secondary lg:inline"
        title={project.folderPath}
      >
        {middleEllipsis(project.folderPath)}
      </span>
      <FolderStatusBadge projectId={project.id} status={project.folderStatus} />
      <ArtifactButton project={project} />
    </>
  );
}

export function TaskHeaderLeft({
  conversation,
  project,
  artifacts = [],
}: {
  conversation: ConversationSummary;
  project: ProjectSummary | null;
  artifacts?: ArtifactSummary[];
}) {
  return (
    <>
      <h2 className="max-w-[320px] truncate text-h3 text-ink-primary">{conversation.title}</h2>
      <RunActivityIndicator status={conversation.latestRunStatus} />
      {project ? (
        <>
          <Link
            href={`/projects/${project.id}`}
            className="truncate text-small text-ink-secondary transition-colors duration-120 hover:text-ink-primary"
          >
            {project.name}
          </Link>
          <span
            className="hidden max-w-[320px] truncate font-mono text-caption text-ink-secondary lg:inline"
            title={project.folderPath}
          >
            {middleEllipsis(project.folderPath)}
          </span>
          <FolderStatusBadge projectId={project.id} status={project.folderStatus} />
          <ArtifactButton project={project} />
        </>
      ) : (
        <>
          <span className="rounded-full bg-surface-tertiary px-2 py-0.5 text-caption text-ink-secondary">
            普通任务
          </span>
          <ConversationArtifactsButton title={conversation.title} artifacts={artifacts} />
        </>
      )}
    </>
  );
}

function RecentTasks({
  conversations,
  currentId,
}: {
  conversations: ConversationSummary[];
  currentId: string | null;
}) {
  if (conversations.length === 0) return null;
  const current = conversations.find((item) => item.id === currentId) ?? null;

  return (
    <details className="group/recent relative shrink-0">
      <summary className="press flex h-8 max-w-[280px] cursor-pointer list-none items-center gap-1.5 rounded-m px-2 text-small font-medium text-ink-primary hover:bg-hover [&::-webkit-details-marker]:hidden">
        <span className="hidden truncate md:inline">{current?.title ?? "最近任务"}</span>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden className="md:hidden">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 4.8V8l2.2 1.3" />
        </svg>
        <svg
          aria-hidden
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          className="shrink-0 text-ink-secondary transition-transform duration-160 group-open/recent:rotate-180"
        >
          <path d="m3.5 6 4.5 4.5L12.5 6" />
        </svg>
      </summary>
      <div className="absolute right-0 top-full z-50 mt-1 max-h-[360px] w-[320px] max-w-[calc(100vw-24px)] origin-top-right animate-pop overflow-y-auto rounded-l bg-surface-elevated p-1 shadow-float ring-1 ring-line-subtle">
        {conversations.map((item) => {
          const active = item.id === currentId;
          return (
            <Link
              key={item.id}
              href={`/tasks/${item.id}`}
              aria-current={active ? "page" : undefined}
              className={`flex flex-col gap-0.5 rounded-m px-2.5 py-2 transition-colors duration-120 hover:bg-hover ${
                active ? "bg-brand-tint8 ring-1 ring-inset ring-brand-tint12" : ""
              }`}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-small font-medium text-ink-primary">
                  {item.title}
                </span>
                <RunActivityIndicator status={item.latestRunStatus} />
              </span>
              <span className="truncate text-caption text-ink-tertiary">
                {item.projectName ?? "普通任务"} · {relativeTime(item.updatedAt)}
              </span>
            </Link>
          );
        })}
      </div>
    </details>
  );
}
