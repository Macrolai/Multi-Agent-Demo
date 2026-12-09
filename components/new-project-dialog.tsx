"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ProjectSummary } from "@/lib/projects";

type FolderState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "ok"; path: string }
  | { kind: "error"; code: string; message: string }
  | { kind: "conflict"; code: string; message: string };

interface NewProjectDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (project: ProjectSummary) => void;
}

const CONFLICT_CODES = new Set(["already_bound", "marker_conflict"]);

export function NewProjectDialog({ open, onClose, onCreated }: NewProjectDialogProps) {
  const titleId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const [folderState, setFolderState] = useState<FolderState>({ kind: "idle" });
  const [nameError, setNameError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName("");
    setDescription("");
    setFolderPath("");
    setFolderState({ kind: "idle" });
    setNameError(null);
    setFormError(null);
    setSubmitting(false);
    const timer = window.setTimeout(() => nameRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open || typeof document === "undefined") return null;

  function updateFolderPath(value: string) {
    setFolderPath(value);
    setFolderState((current) => (current.kind === "checking" ? current : { kind: "idle" }));
  }

  async function checkFolder() {
    const path = folderPath.trim();
    if (!path) {
      setFolderState({ kind: "error", code: "folder_required", message: "请选择项目文件夹" });
      return;
    }
    setFolderState({ kind: "checking" });
    try {
      const response = await fetch("/api/runtime/folders/validate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const payload = await response.json();
      const data = payload?.data;
      if (data?.ok) {
        setFolderState({ kind: "ok", path: data.path });
        return;
      }
      const first = data?.errors?.[0] ?? { code: "path_not_found", message: "路径不可用" };
      setFolderState({
        kind: CONFLICT_CODES.has(first.code) ? "conflict" : "error",
        code: first.code,
        message: first.message,
      });
    } catch {
      setFolderState({ kind: "error", code: "network_error", message: "校验失败，请重试" });
    }
  }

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

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[rgba(12,12,12,.24)] p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-[560px] rounded-xl bg-surface-elevated p-6 shadow-pop animate-enter"
      >
        <h2 id={titleId} className="text-h2 text-ink-primary">
          新建项目
        </h2>
        <p className="mt-1 text-small text-ink-secondary">
          项目必须绑定一个本地文件夹，Agent 产出会写入其中。
        </p>

        <form className="mt-5 space-y-4" onSubmit={submit}>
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
              项目文件夹
            </label>
            <div className="mt-1.5 flex gap-2">
              <input
                id="project-folder"
                value={folderPath}
                onChange={(event) => updateFolderPath(event.target.value)}
                placeholder="/Users/you/Work/项目文件夹"
                spellCheck={false}
                className="h-10 min-w-0 flex-1 rounded-m bg-surface-tertiary px-3 font-mono text-small text-ink-primary shadow-rim placeholder:text-ink-tertiary focus:shadow-focus"
              />
              <button
                type="button"
                onClick={checkFolder}
                disabled={folderState.kind === "checking"}
                className="h-10 shrink-0 rounded-m bg-surface-elevated px-3 text-body-strong text-ink-primary shadow-rim transition-colors duration-120 hover:bg-hover disabled:opacity-50"
              >
                校验
              </button>
            </div>
            <FolderStateLine state={folderState} />
          </div>

          {formError ? (
            <p role="alert" className="rounded-m bg-danger-tint px-3 py-2 text-small text-danger">
              {formError}
            </p>
          ) : null}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="h-9 rounded-m px-3.5 text-body-strong text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="h-9 rounded-m bg-brand px-3.5 text-body-strong text-white transition-colors duration-120 hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              {submitting ? "创建中…" : "创建项目"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}

function FolderStateLine({ state }: { state: FolderState }) {
  if (state.kind === "idle") {
    return <p className="mt-1.5 text-caption text-ink-tertiary">尚未选择文件夹</p>;
  }
  if (state.kind === "checking") {
    return <p className="mt-1.5 text-caption text-ink-secondary">正在校验…</p>;
  }
  if (state.kind === "ok") {
    return (
      <p className="mt-1.5 flex items-center gap-1 text-caption text-success">
        <span aria-hidden>✓</span> 目录可写
        <span className="truncate font-mono text-ink-secondary" title={state.path}>
          {state.path}
        </span>
      </p>
    );
  }
  return (
    <p role="alert" className="mt-1.5 flex items-center gap-1 text-caption text-danger">
      <span aria-hidden>!</span> {state.message}
      {state.kind === "conflict" ? "，请换一个文件夹" : ""}
    </p>
  );
}
