const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const SPEC_HEADING = /^## spec[ \t]*$/i;
const SECTION_HEADING = /^##? /;
const CODE_FENCE = /^ {0,3}(`{3,}|~{3,})/;

export function specSection(body: string | null): string | undefined {
  const lines = (body ?? "").replace(HTML_COMMENT, "").split(/\r?\n/);
  const start = lines.findIndex((line) => SPEC_HEADING.test(line));
  if (start === -1) return undefined;
  const rest = lines.slice(start + 1);
  const end = sectionEnd(rest);
  const spec = (end === -1 ? rest : rest.slice(0, end)).join("\n").trim();
  return spec === "" ? undefined : spec;
}

function sectionEnd(lines: readonly string[]): number {
  let openFence: string | undefined;
  for (const [index, line] of lines.entries()) {
    const fence = CODE_FENCE.exec(line)?.[1];
    if (openFence === undefined) {
      if (fence !== undefined) openFence = fence;
      else if (SECTION_HEADING.test(line)) return index;
    } else if (closesFence(openFence, fence, line)) {
      openFence = undefined;
    }
  }
  return -1;
}

const closesFence = (open: string, fence: string | undefined, line: string) =>
  fence !== undefined &&
  fence[0] === open[0] &&
  fence.length >= open.length &&
  line.trim() === fence;
