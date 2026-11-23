/**
 * The reviewer's task-thread records as acceptance reads and stands in for them. It mirrors the
 * reviewer runtime's rule (`agents/reviewer/src/review-attempts.ts`; agents are not imported
 * here): each reviewer reply carries one record, the fenced JSON block that ends it, and text
 * before it (a report's summary, a question) is never read as a record, whatever it quotes.
 */

/** A record block as the reviewer writes one: the fence, then pretty-printed JSON. */
export const fenced = (kind: string, data: unknown) =>
  ["```" + kind, JSON.stringify(data, null, 2), "```"].join("\n");

/** The record of `kind` that ends `text`, as a one-element list, or none. */
export function records(text: string, kind: string): Record<string, unknown>[] {
  const body = text.match(
    new RegExp(`(?:^|\\n)\`\`\`${kind}\\n((?:(?!\`\`\`)[^\\n]*\\n)*?)\`\`\`$`),
  )?.[1];
  if (body === undefined) return [];
  try {
    return [JSON.parse(body) as Record<string, unknown>];
  } catch {
    return [];
  }
}
