import type { ContextSectionKind, RunContextView } from "@/lib/context";

const SECTION_LABEL: Record<ContextSectionKind, string> = {
  quote: "引用回复",
  explicit_refs: "显式引用",
  message_refs: "消息引用",
  attachments: "附件",
  history: "会话历史",
  history_summary: "历史摘要",
};

const ACTIVE_STATUS = new Set(["queued", "running"]);

const SOURCE_LABEL: Record<string, string> = {
  send_snapshot: "发送时快照",
  message_snapshot: "发送时快照",
  run_snapshot: "重试快照",
  live: "实时重建",
  legacy: "旧数据",
  preview: "发送前预览",
};

export function ContextAudit({
  context,
  runStatus,
}: {
  context: RunContextView | null;
  runStatus: string;
}) {
  if (!context) {
    return (
      <div className="flex flex-wrap items-center gap-2 py-2 text-caption text-ink-tertiary">
        <span className="font-medium text-ink-secondary">上下文</span>
        <span>
          {ACTIVE_STATUS.has(runStatus)
            ? "执行时生成，完成后可在此审计"
            : "该 Run 没有上下文快照（旧数据）"}
        </span>
      </div>
    );
  }

  const warningCount = context.warnings.filter(
    (warning) => warning.severity === "warning",
  ).length;
  const sectionSummary = context.sections
    .filter((section) => section.usedChars > 0)
    .map((section) => SECTION_LABEL[section.kind] ?? section.label)
    .join("、");

  return (
    <details className="group/context py-1" data-context-version={context.version}>
      <summary className="flex cursor-pointer list-none items-center gap-2 py-1 text-caption text-ink-secondary [&::-webkit-details-marker]:hidden">
        <span className="font-medium text-ink-primary">上下文</span>
        <span className="tabular-nums">
          {context.usedChars.toLocaleString()} / {context.budgetChars.toLocaleString()} 字符
        </span>
        <span>· {context.sections.length} 段</span>
        {context.truncated ? <span className="text-warn">· 已截断</span> : null}
        {warningCount > 0 ? (
          <span className="rounded-full bg-danger-tint px-1.5 text-danger">
            {warningCount} 条警告
          </span>
        ) : null}
        {sectionSummary ? (
          <span className="hidden truncate text-ink-tertiary md:inline">· {sectionSummary}</span>
        ) : null}
        <svg
          aria-hidden
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          className="ml-auto shrink-0 transition-transform duration-160 group-open/context:rotate-180"
        >
          <path d="m3.5 6 4.5 4.5L12.5 6" />
        </svg>
      </summary>

      <div className="mb-1 max-h-[260px] space-y-2 overflow-y-auto rounded-m bg-surface-secondary px-3 py-2 text-caption text-ink-secondary">
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-ink-tertiary">
          <span>版本 v{context.version}</span>
          <span>来源：{SOURCE_LABEL[context.source] ?? context.source}</span>
          <span>
            预算 {context.budgetChars.toLocaleString()} / 使用{" "}
            {context.usedChars.toLocaleString()} 字符
          </span>
          {context.sourceMessageId ? (
            <span className="font-mono">{context.sourceMessageId}</span>
          ) : null}
        </div>

        {context.sections.length === 0 ? (
          <p>本次 Run 没有附件或显式引用。</p>
        ) : (
          <ul className="space-y-1.5">
            {context.sections.map((section) => (
              <li key={section.kind} className="rounded-r-s border-l-2 border-line-subtle pl-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-ink-primary">
                    {SECTION_LABEL[section.kind] ?? section.label}
                  </span>
                  <span className="tabular-nums">
                    {section.usedChars.toLocaleString()} /{" "}
                    {section.originalChars.toLocaleString()} 字符
                  </span>
                  {section.truncated ? <span className="text-warn">已截断</span> : null}
                  {typeof section.meta?.compressedCount === "number" ? (
                    <span className="rounded-full bg-brand-tint8 px-1.5 text-brand-text">
                      已压缩 {String(section.meta.compressedCount)} 条
                    </span>
                  ) : null}
                </div>
                {section.meta ? (
                  <details className="mt-1 text-ink-tertiary">
                    <summary className="cursor-pointer select-none">
                      {section.kind === "history_summary" ? "摘要元数据" : "段元数据"}
                    </summary>
                    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 font-mono text-[11px]">
                      {Object.entries(section.meta).map(([key, value]) => (
                        <div key={key} className="contents">
                          <dt>{key}</dt>
                          <dd className="truncate">{String(value)}</dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                ) : null}
                {section.preview ? (
                  <p className="mt-0.5 line-clamp-2 break-words text-ink-tertiary">
                    {section.preview}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {context.warnings.length > 0 ? (
          <ul className="space-y-1 border-t-[.5px] border-line-subtle pt-1.5">
            {context.warnings.map((warning, index) => (
              <li
                key={`${warning.code}-${index}`}
                className={warning.severity === "warning" ? "text-danger" : "text-ink-tertiary"}
              >
                <span className="font-mono text-[11px]">{warning.code}</span>
                <span className="ml-1.5">{warning.message}</span>
              </li>
            ))}
          </ul>
        ) : null}

        <details className="border-t-[.5px] border-line-subtle pt-1.5">
          <summary className="cursor-pointer select-none font-medium text-ink-primary">
            完整上下文
          </summary>
          <pre className="mt-1 max-h-[220px] overflow-auto whitespace-pre-wrap break-words rounded-m bg-surface-base p-2 font-mono text-[11px] leading-5 text-ink-secondary">
            {context.text || "（空）"}
          </pre>
        </details>
      </div>
    </details>
  );
}
