/** 引用预览：去掉 Markdown 标记并截断，完整内容仍保留在消息与 tooltip 中。 */
export function quoteExcerpt(text: string, maxChars = 90): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(plain);
  return chars.length > maxChars
    ? `${chars.slice(0, maxChars).join("")}…`
    : plain;
}
