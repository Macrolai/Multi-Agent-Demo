"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CloseIcon } from "@/components/icons";
import { ProjectRebindDialog } from "@/components/project-rebind-dialog";
import { folderStatusLabel } from "@/lib/folder-status";
import type { FolderStatus } from "@/lib/folder-status";

interface FolderBannerProps {
  project: {
    id: string;
    name: string;
    folderPath: string;
    folderStatus: FolderStatus;
    taskCount: number;
  };
}

export function FolderBanner({ project }: FolderBannerProps) {
  const router = useRouter();
  const [dismissed, setDismissed] = useState(false);
  const [rebindOpen, setRebindOpen] = useState(false);

  useEffect(() => {
    function onVisibilityChange() {
      if (document.visibilityState !== "visible") return;
      fetch(`/api/projects/${project.id}/folder/verify`, { method: "POST" })
        .then(async (response) => {
          if (!response.ok) return;
          const payload = await response.json();
          if (payload?.data?.folder_status !== project.folderStatus) router.refresh();
        })
        .catch(() => {
          // verification is best-effort; the banner stays until the next check
        });
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [project.id, project.folderStatus, router]);

  if (dismissed) return null;

  const actionLabel =
    project.folderStatus === "unbound"
      ? "立即绑定"
      : project.folderStatus === "not_writable"
        ? "重新选择文件夹"
        : "重新绑定";

  return (
    <>
      <div
        role="status"
        className={`flex h-10 shrink-0 items-center justify-between gap-4 border-b-[.5px] border-line-subtle px-4 text-small text-ink-primary md:px-6 ${
          project.folderStatus === "not_writable" ? "bg-[rgba(183,121,31,.10)]" : "bg-danger-tint"
        }`}
      >
        <span className="min-w-0 truncate">
          项目文件夹不可用：{folderStatusLabel(project.folderStatus)}。历史仍可查看，新的任务与发送已暂时禁用。
        </span>
        <span className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setRebindOpen(true)}
            className="rounded-m px-2 py-1 text-body-strong text-danger transition-colors duration-120 hover:bg-hover"
          >
            {actionLabel}
          </button>
          <button
            type="button"
            aria-label="关闭横幅"
            onClick={() => setDismissed(true)}
            className="inline-flex h-6 w-6 items-center justify-center rounded-s text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
          >
            <CloseIcon size={14} />
          </button>
        </span>
      </div>

      <ProjectRebindDialog
        project={project}
        open={rebindOpen}
        onClose={() => setRebindOpen(false)}
        onRebound={() => {
          setRebindOpen(false);
          router.refresh();
        }}
      />
    </>
  );
}
