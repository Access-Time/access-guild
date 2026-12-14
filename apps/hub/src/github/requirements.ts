const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const SPEC_HEADING = /^## spec[ \t]*$/i;
const SECTION_HEADING = /^##? /;

export function specSection(body: string | null): string | undefined {
  const lines = (body ?? "").replace(HTML_COMMENT, "").split(/\r?\n/);
  const start = lines.findIndex((line) => SPEC_HEADING.test(line));
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => SECTION_HEADING.test(line));
  const spec = (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
  return spec === "" ? undefined : spec;
}
