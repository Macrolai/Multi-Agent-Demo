"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Modal, ModalButton } from "@/components/modal";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm: () => Promise<string | null>;
  onClose: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  destructive = false,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setSubmitting(false);
      setError(null);
    }
  }, [open]);

  async function confirm() {
    setSubmitting(true);
    setError(null);
    const message = await onConfirm();
    setSubmitting(false);
    if (message) setError(message);
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      footer={
        <>
          <ModalButton onClick={onClose}>取消</ModalButton>
          <ModalButton
            variant={destructive ? "danger" : "primary"}
            onClick={() => void confirm()}
            disabled={submitting}
          >
            {submitting ? "处理中…" : confirmLabel}
          </ModalButton>
        </>
      }
    >
      {error ? (
        <p role="alert" className="rounded-m bg-danger-tint px-3 py-2 text-small text-danger">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}
