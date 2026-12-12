"use client";

import type { ReactNode } from "react";
import { copyText } from "@/lib/clipboard";
import { showToast } from "@/components/toast";

const LANGUAGE_LABELS: Record<string, string> = {
  md: "Markdown",
  markdown: "Markdown",
  sh: "Shell",
  shell: "Shell",
  bash: "Shell",
  zsh: "Shell",
  console: "Shell",
  json: "JSON",
  ts: "TypeScript",
  tsx: "TypeScript",
  js: "JavaScript",
  jsx: "JavaScript",
  py: "Python",
  python: "Python",
  sql: "SQL",
  yml: "YAML",
  yaml: "YAML",
  html: "HTML",
  css: "CSS",
};

function languageLabel(language: string): string {
  if (!language) return "代码";
  return LANGUAGE_LABELS[language.toLowerCase()] ?? language;
}

function safeHref(url: string): string | null {
  return /^(https?:\/\/|mailto:)/i.test(url) ? url : null;
}

const INLINE_PATTERN =
  /(\*\*[^*\n]+\*\*|~~[^~\n]+~~|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)|\*[^*\n]+\*)/g;

function inline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let index = 0;
  let match: RegExpExecArray | null;
  INLINE_PATTERN.lastIndex = 0;
  while ((match = INLINE_PATTERN.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${index}`;
    if (token.startsWith("**")) {
      nodes.push(<strong key={`${key}-b`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("~~")) {
      nodes.push(<del key={`${key}-s`}>{token.slice(2, -2)}</del>);
    } else if (token.startsWith("`")) {
      nodes.push(
        <code
          key={`${key}-c`}
          className="rounded-xs bg-surface-tertiary px-1 font-mono text-code"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("[")) {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      const href = link ? safeHref(link[2]) : null;
      if (link && href) {
        nodes.push(
          <a
            key={`${key}-a`}
            href={href}
            target="_blank"
            rel="noreferrer noopener"
            className="text-brand-text underline decoration-brand-tint30 underline-offset-2 hover:decoration-brand-text"
          >
            {link[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("*")) {
      nodes.push(<em key={`${key}-i`}>{token.slice(1, -1)}</em>);
    } else {
      nodes.push(token);
    }
    last = match.index + token.length;
    index += 1;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

async function copyCode(code: string): Promise<void> {
  const ok = await copyText(code);
  showToast(ok ? "已复制代码" : "复制失败，请手动选择文本");
}

function CodeBlock({ code, language }: { code: string; language: string }) {
  const label = languageLabel(language);
  return (
    <div className="overflow-hidden rounded-m border-[.5px] border-line-subtle bg-surface-tertiary">
      <div className="flex items-center justify-between gap-2 border-b border-line-subtle px-2.5 py-1">
        <span className="truncate text-caption text-ink-secondary">{label}</span>
        <button
          type="button"
          aria-label="复制代码"
          title={`复制 ${label}`}
          onClick={() => void copyCode(code)}
          className="press shrink-0 rounded-xs px-1.5 py-0.5 text-caption text-ink-tertiary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
        >
          复制
        </button>
      </div>
      <pre className="overflow-x-auto p-2.5 font-mono text-code leading-5 text-ink-primary">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function splitTableRow(row: string): string[] {
  const trimmed = row.trim();
  const inner = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const end = inner.endsWith("|") ? inner.slice(0, -1) : inner;
  return end.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  if (!line.includes("|")) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function isTableRow(line: string): boolean {
  return line.trim().includes("|");
}

/** Minimal Markdown for agent output: headings, lists, quotes, tables and fenced code. */
export function Markdown({ text }: { text: string }) {
  const lines = text.split("\n");
  const blocks: ReactNode[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let paragraph: string[] = [];
  let key = 0;

  function flush() {
    if (paragraph.length > 0) {
      const content = paragraph.join(" ");
      blocks.push(
        <p key={`p-${key++}`} className="text-body text-ink-primary">
          {inline(content, `p-${key}`)}
        </p>,
      );
      paragraph = [];
    }
    if (list) {
      const Tag = list.ordered ? "ol" : "ul";
      blocks.push(
        <Tag
          key={`l-${key++}`}
          className={`ml-4 space-y-1 text-body text-ink-primary ${list.ordered ? "list-decimal" : "list-disc"}`}
        >
          {list.items.map((item, index) => (
            <li key={`${index}-${item.slice(0, 8)}`}>{inline(item, `li-${key}-${index}`)}</li>
          ))}
        </Tag>,
      );
      list = null;
    }
  }

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const line = raw.trimEnd();
    const trimmed = line.trim();

    // Fenced code block: ```lang … ```; an unclosed fence (streaming) still renders.
    if (trimmed.startsWith("```")) {
      flush();
      const language = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      let cursor = index + 1;
      while (cursor < lines.length && !lines[cursor].trimStart().startsWith("```")) {
        codeLines.push(lines[cursor]);
        cursor += 1;
      }
      blocks.push(
        <CodeBlock key={`code-${key++}`} code={codeLines.join("\n")} language={language} />,
      );
      index = cursor;
      continue;
    }

    if (!trimmed) {
      flush();
      continue;
    }

    // Markdown table: header row followed by a separator row.
    if (isTableRow(line) && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
      flush();
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      let cursor = index + 2;
      while (cursor < lines.length && isTableRow(lines[cursor])) {
        rows.push(splitTableRow(lines[cursor]));
        cursor += 1;
      }
      const tableKey = `table-${key++}`;
      blocks.push(
        <div key={tableKey} className="overflow-x-auto rounded-m border-[.5px] border-line-subtle">
          <table className="w-full border-collapse text-small text-ink-primary">
            <thead>
              <tr className="bg-surface-secondary">
                {headers.map((header, cellIndex) => (
                  <th
                    key={`${tableKey}-h-${cellIndex}`}
                    className="border-b border-line-subtle px-2.5 py-1.5 text-left font-medium"
                  >
                    {inline(header, `${tableKey}-h-${cellIndex}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={`${tableKey}-r-${rowIndex}`}>
                  {headers.map((_, cellIndex) => (
                    <td
                      key={`${tableKey}-r-${rowIndex}-${cellIndex}`}
                      className="border-b border-line-subtle px-2.5 py-1.5 align-top last:border-b-0"
                    >
                      {inline(row[cellIndex] ?? "", `${tableKey}-r-${rowIndex}-${cellIndex}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      index = cursor - 1;
      continue;
    }

    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      flush();
      blocks.push(<hr key={`hr-${key++}`} className="border-line-subtle" />);
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = heading[1].length;
      const content = inline(heading[2], `h-${key}`);
      if (level === 1) {
        blocks.push(
          <h2 key={`h2-${key++}`} className="text-h2 text-ink-primary">
            {content}
          </h2>,
        );
      } else if (level === 2) {
        blocks.push(
          <h3 key={`h3-${key++}`} className="text-h3 text-ink-primary">
            {content}
          </h3>,
        );
      } else if (level === 3) {
        blocks.push(
          <h4 key={`h4-${key++}`} className="text-body-strong text-ink-primary">
            {content}
          </h4>,
        );
      } else {
        blocks.push(
          <h5 key={`h5-${key++}`} className="text-body-strong text-ink-primary">
            {content}
          </h5>,
        );
      }
      continue;
    }

    if (line.startsWith("> ")) {
      flush();
      blocks.push(
        <blockquote
          key={`q-${key++}`}
          className="border-l-2 border-brand-tint12 pl-3 text-small text-ink-secondary"
        >
          {inline(line.slice(2), `q-${key}`)}
        </blockquote>,
      );
      continue;
    }

    const ordered = line.match(/^\d+\.\s+(.*)$/);
    if (ordered) {
      if (!list || !list.ordered) {
        flush();
        list = { ordered: true, items: [] };
      }
      list.items.push(ordered[1]);
      continue;
    }
    const bullet = line.match(/^[-*]\s+(.*)$/);
    if (bullet) {
      if (!list || list.ordered) {
        flush();
        list = { ordered: false, items: [] };
      }
      list.items.push(bullet[1]);
      continue;
    }
    paragraph.push(line);
  }
  flush();

  return <div className="space-y-2.5">{blocks}</div>;
}
