"use client";

import { useState } from "react";
import { ArtifactDrawer } from "@/components/artifact-drawer";

export function ArtifactButton({
  project,
}: {
  project: { id: string; name: string; folderPath: string };
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="press h-7 shrink-0 rounded-m bg-surface-elevated px-2.5 text-caption font-medium text-ink-primary shadow-rim hover:bg-hover"
      >
        产出
      </button>
      <ArtifactDrawer project={project} open={open} onClose={() => setOpen(false)} />
    </>
  );
}
