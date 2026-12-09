"use client";

import { useEffect, useRef, useState } from "react";
import { FolderPickerButton } from "@/components/folder-picker-button";
import { FolderStateLine } from "@/components/folder-state-line";
import { Modal, ModalButton } from "@/components/modal";
import { useFolderValidation } from "@/lib/use-folder-validation";
import type { ProjectSummary } from "@/lib/projects";

interface NewProjectDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (project: ProjectSummary) => void;
}

export function NewProjectDialog({ open, onClose, onCreated }: NewProjectDialogProps) {
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const { state: folderState, reset: resetFolder, check } = useFolderValidation();
  const [nameError, setNameError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName("");
    setDescription("");
    setFolderPath("");
    resetFolder();
    setNameError(null);
    setFormError(null);
    setSubmitting(false);
    const timer = window.setTimeout(() => nameRef.current?.focus(), 40);
    return () => window.clearTimeout(timer);
  }, [open, resetFolder]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setNameError(null);
    setFormError(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setNameError("请输入项目名称");
      nameRef.current?.focus();
      return;
    }
    if (folderState.kind !== "ok") {
      setFormError("请先选择并校验项目文件夹");
      return;
    }

    setSubmitting(true);
    try {
      const response = await fetch("/api/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: trimmedName,
          description: description.trim(),
          folder_path: folderState.path,
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        const code = payload?.error?.code;
        const message = payload?.error?.message ?? "创建项目失败";
        if (code === "duplicate_name") setNameError(message);
        else setFormError(message);
        setSubmitting(false);
        return;
      }
      onCreated(payload.data as ProjectSummary);
    } catch {
      setFormError("创建项目失败，请重试");
      setSubmitting(false);
    }
  }

  const canSubmit = name.trim().length > 0 && folderState.kind === "ok" && !submitting;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="新建项目"
      description="项目必须绑定一个本地文件夹，Agent 产出会写入其中。"
      footer={
        <>
          <ModalButton onClick={onClose}>取消</ModalButton>
          <ModalButton
            type="submit"
            form="new-project-form"
            variant="primary"
            disabled={!canSubmit}
          >
            {submitting ? "创建中…" : "创建项目"}
          </ModalButton>
        </>
      }
    >
      <form id="new-project-form" className="space-y-4" onSubmit={submit}>
        <div>
          <label htmlFor="project-name" className="text-small font-medium text-ink-primary">
            项目名称
          </label>
          <input
            id="project-name"
            ref={nameRef}
            value={name}
            maxLength={40}
            onChange={(event) => {
              setName(event.target.value);
              setNameError(null);
            }}
            placeholder="例如：官网改版"
            className="mt-1.5 h-10 w-full rounded-m bg-surface-tertiary px-3 text-body text-ink-primary shadow-rim placeholder:text-ink-tertiary focus:shadow-focus"
          />
          {nameError ? (
            <p role="alert" className="mt-1 text-caption text-danger">
              {nameError}
            </p>
          ) : null}
        </div>

        <div>
          <label htmlFor="project-description" className="text-small font-medium text-ink-primary">
            描述 <span className="font-normal text-ink-tertiary">（可选，≤200 字）</span>
          </label>
          <textarea
            id="project-description"
            value={description}
            maxLength={200}
            rows={2}
            onChange={(event) => setDescription(event.target.value)}
            placeholder="这个项目要完成什么？"
            className="mt-1.5 w-full resize-none rounded-m bg-surface-tertiary px-3 py-2 text-body text-ink-primary shadow-rim placeholder:text-ink-tertiary focus:shadow-focus"
          />
        </div>

        <div>
          <label htmlFor="project-folder" className="text-small font-medium text-ink-primary">
            本地文件夹 <span className="text-danger">*</span>
          </label>
          <div className="mt-1.5 flex gap-2">
            <input
              id="project-folder"
              value={folderPath}
              onChange={(event) => {
                setFolderPath(event.target.value);
                resetFolder();
              }}
              placeholder="/Users/you/Work/项目文件夹"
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
              disabled={folderState.kind === "checking"}
              className="h-10 shrink-0 rounded-m bg-surface-elevated px-3 text-body-strong text-ink-primary shadow-rim transition-colors duration-120 hover:bg-hover disabled:opacity-50"
            >
              校验
            </button>
          </div>
          <FolderStateLine state={folderState} />
          <p className="mt-2 text-caption text-ink-tertiary">
            产出规则：Mark / Michael / Martin / Max 的输出、Macro 的计划与汇总都会写入该文件夹。
          </p>
        </div>

        {formError ? (
          <p role="alert" className="rounded-m bg-danger-tint px-3 py-2 text-small text-danger">
            {formError}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}
