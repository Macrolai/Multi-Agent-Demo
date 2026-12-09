"use client";

import { useState } from "react";
import { Composer } from "@/components/composer";

interface HomeStartProps {
  project?: { id: string; name: string } | null;
  conversationId?: string | null;
  autoFocus?: boolean;
  disabled?: boolean;
  disabledHint?: string;
}

const EXAMPLES = ["帮我做一份登录页改版方案", "拆解一下这个需求需要哪些工作"];

export function HomeStart({
  project = null,
  conversationId = null,
  autoFocus = true,
  disabled = false,
  disabledHint,
}: HomeStartProps) {
  const [draft, setDraft] = useState("");

  return (
    <div className="mx-auto flex w-full max-w-[740px] flex-col px-4 pt-[max(48px,12vh)] md:px-6 animate-enter">
      <h1 className="greeting text-center text-ink-primary" data-testid="greeting">
        {project ? (
          <>
            今天想在 <span className="text-brand-text">{project.name}</span>
            {project.name.endsWith("项目") ? " " : " 项目"}做点什么
          </>
        ) : (
          "今天想做点什么"
        )}
      </h1>
      <p className="mt-2 text-center text-[15px] leading-6 text-ink-secondary">
        描述目标，团队会分工完成
      </p>

      <div className="mt-8">
        <Composer
          projectId={project?.id ?? null}
          conversationId={conversationId}
          autoFocus={autoFocus}
          disabled={disabled}
          disabledHint={disabledHint}
          value={draft}
          onValueChange={setDraft}
        />
      </div>

      {!project ? (
        <div className="mt-5 flex flex-col items-start gap-1.5">
          <span className="text-caption text-ink-tertiary">试试：</span>
          {EXAMPLES.map((example) => (
            <button
              key={example}
              type="button"
              onClick={() => setDraft(example)}
              className="text-small text-ink-secondary underline-offset-4 transition-colors duration-120 hover:text-ink-primary hover:underline"
            >
              {example}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
