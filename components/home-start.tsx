"use client";

import { useState } from "react";
import { Composer } from "@/components/composer";
import { AGENTS, AGENT_HINT_ORDER, agentHintText } from "@/lib/agents";

interface HomeStartProps {
  project?: { id: string; name: string } | null;
  projects?: { id: string; name: string; folderStatus?: string }[];
  conversationId?: string | null;
  autoFocus?: boolean;
  disabled?: boolean;
  disabledHint?: string;
}

const HINT_PHRASES = AGENT_HINT_ORDER.map((key) => agentHintText(key));

export function HomeStart({
  project = null,
  projects = [],
  conversationId = null,
  autoFocus = true,
  disabled = false,
  disabledHint,
}: HomeStartProps) {
  const [draft, setDraft] = useState("");

  return (
    <div className="relative isolate mx-auto flex w-full max-w-[740px] flex-col px-4 pt-[max(48px,12vh)] md:px-6">
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
        <div className="absolute left-1/2 top-[-140px] h-[340px] w-[560px] -translate-x-1/2 rounded-full bg-[radial-gradient(closest-side,rgba(66,103,255,.10),transparent)] blur-2xl" />
        <div className="absolute right-[6%] top-[30px] h-48 w-48 rounded-full bg-[radial-gradient(closest-side,rgba(194,106,31,.06),transparent)] blur-2xl" />
      </div>

      <h1
        className="greeting animate-rise text-center text-ink-primary"
        data-testid="greeting"
        style={{ animationDelay: "40ms" }}
      >
        {project ? (
          <>
            今天想在 <span className="text-brand-text">{project.name}</span>
            {project.name.endsWith("项目") ? " " : " 项目"}做点什么
          </>
        ) : (
          "今天想做点什么"
        )}
      </h1>
      <p
        className="mt-2 animate-rise text-center text-[15px] leading-6 text-ink-secondary"
        style={{ animationDelay: "90ms" }}
      >
        描述目标，团队会分工完成
      </p>

      <div className="mt-8 animate-rise" style={{ animationDelay: "150ms" }}>
        <Composer
          projectId={project?.id ?? null}
          projects={projects}
          conversationId={conversationId}
          autoFocus={autoFocus}
          disabled={disabled}
          disabledHint={disabledHint}
          placeholderPhrases={HINT_PHRASES}
          value={draft}
          onValueChange={setDraft}
        />
      </div>

      <p className="sr-only">
        全局输入框会轮动展示各 Agent 的提示语：
        {AGENT_HINT_ORDER.map((key) => `${AGENTS[key].name} 负责${AGENTS[key].role}`).join("；")}。
      </p>
    </div>
  );
}
