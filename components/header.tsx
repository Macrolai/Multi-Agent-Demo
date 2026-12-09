import Link from "next/link";
import type { ReactNode } from "react";
import type { ConversationSummary } from "@/lib/conversations";
import type { ProjectSummary } from "@/lib/projects";
import type { FolderStatus } from "@/lib/folder-status";
import { folderStatusLabel } from "@/lib/folder-status";
import { middleEllipsis, relativeTime } from "@/lib/format";
import { StatusDot } from "@/components/status-dot";
import { FolderIcon } from "@/components/icons";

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
    <header className="sticky top-0 z-10 flex h-14 shrink-0 items-center justify-between gap-4 border-b-[.5px] border-line-subtle bg-surface-base/95 px-4 backdrop-blur md:px-6">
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
      <FolderBadge status={project.folderStatus} />
    </>
  );
}

export function TaskHeaderLeft({
  conversation,
  project,
}: {
  conversation: ConversationSummary;
  project: ProjectSummary | null;
}) {
  return (
    <>
      <h2 className="max-w-[320px] truncate text-h3 text-ink-primary">{conversation.title}</h2>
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
          <FolderBadge status={project.folderStatus} />
        </>
      ) : (
        <span className="rounded-full bg-surface-tertiary px-2 py-0.5 text-caption text-ink-secondary">
          普通任务
        </span>
      )}
    </>
  );
}

export function FolderBadge({ status }: { status: FolderStatus }) {
  return (
    <span className="flex shrink-0 items-center gap-1 text-caption text-ink-secondary">
      <StatusDot status={status} />
      {folderStatusLabel(status)}
    </span>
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
    <details className="group/recent relative hidden shrink-0 md:block">
      <summary className="flex h-8 max-w-[280px] cursor-pointer list-none items-center gap-1.5 rounded-m px-2 text-small font-medium text-ink-primary transition-colors duration-120 hover:bg-hover [&::-webkit-details-marker]:hidden">
        <span className="truncate">{current?.title ?? "最近任务"}</span>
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
      <div className="absolute right-0 top-full z-50 mt-1 max-h-[360px] w-[320px] overflow-y-auto rounded-l bg-surface-elevated p-1 shadow-pop">
        {conversations.map((item) => {
          const active = item.id === currentId;
          return (
            <Link
              key={item.id}
              href={`/tasks/${item.id}`}
              aria-current={active ? "page" : undefined}
              className={`flex flex-col gap-0.5 rounded-m px-2.5 py-2 transition-colors duration-120 hover:bg-hover ${
                active ? "bg-brand-tint8" : ""
              }`}
            >
              <span className="truncate text-small font-medium text-ink-primary">{item.title}</span>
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
