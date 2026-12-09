"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { StatusDot } from "@/components/status-dot";
import { folderStatusLabel } from "@/lib/folder-status";
import type { FolderStatus } from "@/lib/folder-status";

/** Clickable status badge: manual folder re-verification (plan §5.5). */
export function FolderStatusBadge({
  projectId,
  status,
}: {
  projectId: string;
  status: FolderStatus;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  const verify = useCallback(async (alwaysRefresh: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/projects/${projectId}/folder/verify`, {
        method: "POST",
      });
      if (!response.ok) return;
      const payload = await response.json();
      if (alwaysRefresh || payload?.data?.folder_status !== status) router.refresh();
    } finally {
      setBusy(false);
    }
  }, [busy, projectId, router, status]);

  useEffect(() => {
    function onVisibilityChange() {
      if (document.visibilityState === "visible") void verify(false);
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [verify]);

  return (
    <button
      type="button"
      onClick={() => void verify(true)}
      disabled={busy}
      title="重新校验文件夹状态"
      aria-label="重新校验文件夹状态"
      className="flex shrink-0 items-center gap-1 rounded-m px-1 py-0.5 text-caption text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary disabled:opacity-60"
    >
      <StatusDot status={status} />
      {busy ? "校验中…" : folderStatusLabel(status)}
    </button>
  );
}
