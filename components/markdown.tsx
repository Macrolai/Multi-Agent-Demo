import type { ReactNode } from "react";

function inline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const token = match[0];
    if (token.startsWith("**")) {
      nodes.push(<strong key={`${keyPrefix}-b-${index}`}>{token.slice(2, -2)}</strong>);
    } else {
      nodes.push(
        <code key={`${keyPrefix}-c-${index}`} className="rounded-xs bg-surface-tertiary px-1 font-mono text-code">
          {token.slice(1, -1)}
        </code>,
      );
    }
    last = match.index + token.length;
    index += 1;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/** Minimal Markdown for agent output: headings, lists, quotes and paragraphs. */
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

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith("## ")) {
      flush();
      blocks.push(
        <h3 key={`h3-${key++}`} className="text-h3 text-ink-primary">
          {inline(line.slice(3), `h3-${key}`)}
        </h3>,
      );
      continue;
    }
    if (line.startsWith("### ")) {
      flush();
      blocks.push(
        <h4 key={`h4-${key++}`} className="text-body-strong text-ink-primary">
          {inline(line.slice(4), `h4-${key}`)}
        </h4>,
      );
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
