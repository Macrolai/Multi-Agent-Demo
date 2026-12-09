"use client";

import { useEffect, useState } from "react";
import { FolderPickerButton } from "@/components/folder-picker-button";
import { FolderStateLine } from "@/components/folder-state-line";
import { Modal, ModalButton } from "@/components/modal";
import { showToast } from "@/components/toast";
import type { MigrationSummary, ProjectSummary } from "@/lib/projects";
import { useFolderValidation } from "@/lib/use-folder-validation";

interface ProjectRebindDialogProps {
  project: Pick<ProjectSummary, "id" | "name" | "folderPath"> | null;
  open: boolean;
  onClose: () => void;
  onRebound: (project: ProjectSummary) => void;
}

export function ProjectRebindDialog({
  project,
  open,
  onClose,
  onRebound,
}: ProjectRebindDialogProps) {
  const [folderPath, setFolderPath] = useState("");
  const [migrate, setMigrate] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const { state, reset, check } = useFolderValidation();

  useEffect(() => {
    if (!open) return;
    setFolderPath("");
    setMigrate(true);
    setError(null);
    setSubmitting(false);
    reset();
  }, [open, reset]);

  if (!project) return null;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (state.kind !== "ok") {
      setError("请先选择并校验新的文件夹");
      return;
    }
    setSubmitting(true);
    try {
      const response = await fetch(`/api/projects/${project!.id}/folder/rebind`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ folder_path: state.path, migrate }),
      });
      const payload = await response.json();
      if (!response.ok) {
        setError(payload?.error?.message ?? "重新绑定失败");
        setSubmitting(false);
        return;
      }
      const migration = payload.data.migration as MigrationSummary | null;
      if (payload.data.warning) showToast(payload.data.warning);
      else if (migration && (migration.copied > 0 || migration.conflicts > 0)) {
        showToast(`已迁移 ${migration.copied} 个产出，${migration.conflicts} 个冲突文件已另存`);
      } else {
        showToast("已重新绑定项目文件夹");
      }
      onRebound(payload.data.project as ProjectSummary);
    } catch {
      setError("重新绑定失败，请重试");
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="重新绑定文件夹"
      description="旧文件夹中的文件不会被删除；新的 Agent 产出会写入新文件夹。"
      footer={
        <>
          <ModalButton onClick={onClose}>取消</ModalButton>
          <ModalButton
            type="submit"
            form="rebind-project-form"
            variant="primary"
            disabled={submitting || state.kind !== "ok"}
          >
            {submitting ? "绑定中…" : "确认重新绑定"}
          </ModalButton>
        </>
      }
    >
      <form id="rebind-project-form" className="space-y-4" onSubmit={submit}>
        <p className="text-caption text-ink-tertiary">
          当前文件夹：<span className="break-all font-mono">{project.folderPath}</span>
        </p>
        <div>
          <label htmlFor="rebind-folder" className="text-small font-medium text-ink-primary">
            新文件夹
          </label>
          <div className="mt-1.5 flex gap-2">
            <input
              id="rebind-folder"
              value={folderPath}
              onChange={(event) => {
                setFolderPath(event.target.value);
                reset();
              }}
              placeholder="/Users/you/Work/新文件夹"
              spellCheck={false}
              className="h-10 min-w-0 flex-1 rounded-m bg-surface-tertiary px-3 font-mono text-small text-ink-primary shadow-rim placeholder:text-ink-tertiary focus:shadow-focus"
            />
            <FolderPickerButton
              onPicked={(picked) => {
                setFolderPath(picked);
                void check(picked);
              }}
            />
            <button
              type="button"
              onClick={() => void check(folderPath)}
              disabled={state.kind === "checking"}
              className="h-10 shrink-0 rounded-m bg-surface-elevated px-3 text-body-strong text-ink-primary shadow-rim transition-colors duration-120 hover:bg-hover disabled:opacity-50"
            >
              校验
            </button>
          </div>
          <FolderStateLine state={state} />
        </div>
        <label className="flex items-start gap-2 text-small text-ink-primary">
          <input
            type="checkbox"
            checked={migrate}
            onChange={(event) => setMigrate(event.target.checked)}
            className="mt-0.5 h-4 w-4 rounded-xs accent-[color:var(--brand)]"
          />
          <span>
            迁移已有产出到新文件夹
            <span className="block text-caption text-ink-tertiary">
              目标已存在且内容不同时会另存为 conflict 文件，旧文件夹保持原样。
            </span>
          </span>
        </label>
        {error ? (
          <p role="alert" className="rounded-m bg-danger-tint px-3 py-2 text-small text-danger">
            {error}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}
