"use client";

import { useEffect, useRef, useState } from "react";
import { Modal, ModalButton } from "@/components/modal";
import { showToast } from "@/components/toast";
import type { ProjectSummary } from "@/lib/projects";

interface ProjectEditDialogProps {
  project: ProjectSummary | null;
  open: boolean;
  onClose: () => void;
  onSaved: (project: ProjectSummary) => void;
}

export function ProjectEditDialog({ project, open, onClose, onSaved }: ProjectEditDialogProps) {
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !project) return;
    setName(project.name);
    setDescription(project.description ?? "");
    setNameError(null);
    setFormError(null);
    setSaving(false);
    const timer = window.setTimeout(() => nameRef.current?.focus(), 40);
    return () => window.clearTimeout(timer);
  }, [open, project]);

  if (!project) return null;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setNameError(null);
    setFormError(null);
    if (!name.trim()) {
      setNameError("请输入项目名称");
      return;
    }

    setSaving(true);
    try {
      const response = await fetch(`/api/projects/${project!.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name.trim(), description: description.trim() }),
      });
      const payload = await response.json();
      if (!response.ok) {
        if (payload?.error?.code === "duplicate_name") setNameError(payload.error.message);
        else setFormError(payload?.error?.message ?? "保存失败");
        setSaving(false);
        return;
      }
      showToast("项目已更新");
      onSaved(payload.data as ProjectSummary);
    } catch {
      setFormError("保存失败，请重试");
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="编辑项目"
      footer={
        <>
          <ModalButton onClick={onClose}>取消</ModalButton>
          <ModalButton
            type="submit"
            form="edit-project-form"
            variant="primary"
            disabled={saving || name.trim().length === 0}
          >
            {saving ? "保存中…" : "保存"}
          </ModalButton>
        </>
      }
    >
      <form id="edit-project-form" className="space-y-4" onSubmit={submit}>
        <div>
          <label htmlFor="edit-project-name" className="text-small font-medium text-ink-primary">
            项目名称
          </label>
          <input
            id="edit-project-name"
            ref={nameRef}
            value={name}
            maxLength={40}
            onChange={(event) => {
              setName(event.target.value);
              setNameError(null);
            }}
            className="mt-1.5 h-10 w-full rounded-m bg-surface-tertiary px-3 text-body text-ink-primary shadow-rim focus:shadow-focus"
          />
          {nameError ? (
            <p role="alert" className="mt-1 text-caption text-danger">
              {nameError}
            </p>
          ) : null}
        </div>
        <div>
          <label htmlFor="edit-project-description" className="text-small font-medium text-ink-primary">
            描述 <span className="font-normal text-ink-tertiary">（可选，≤200 字）</span>
          </label>
          <textarea
            id="edit-project-description"
            value={description}
            maxLength={200}
            rows={3}
            onChange={(event) => setDescription(event.target.value)}
            className="mt-1.5 w-full resize-none rounded-m bg-surface-tertiary px-3 py-2 text-body text-ink-primary shadow-rim focus:shadow-focus"
          />
        </div>
        <p className="text-caption text-ink-tertiary">
          项目文件夹：<span className="font-mono">{project.folderPath}</span>
        </p>
        {formError ? (
          <p role="alert" className="rounded-m bg-danger-tint px-3 py-2 text-small text-danger">
            {formError}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}
