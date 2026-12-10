import type { schema } from "@agenteschat/db";

type CodeProjectContext = schema.CodeProjectContext;

/*
 * The project's part of the `CLAUDE.md` at the root of its folder (ADR 0294 §4). The server owns only what lies
 * between the two markers: written from the project's settings each time they change, while whatever people or the
 * agent wrote around it stays as it was. A file without the markers gets the part on top, above what it had.
 */

export const CLAUDE_MD_FILE = "CLAUDE.md";
export const CLAUDE_MD_BEGIN = "<!-- project-settings:begin (written from the project's settings: edit them there) -->";
export const CLAUDE_MD_END = "<!-- project-settings:end -->";
/** Any of our markers, whatever follows `begin` (an older wording keeps working). */
const MARKER = /<!--\s*project-settings:(begin|end)\b[^>]*-->/gi;

/** A setting's text as one Markdown line or paragraph: no marker of ours, no runs of blank lines, no edge spaces. */
function clean(text: string, oneLine: boolean) {
  const kept = text.replace(MARKER, "").replace(/\r\n?/g, "\n");
  return (oneLine ? kept.replace(/\s+/g, " ") : kept.replace(/\n{3,}/g, "\n\n")).trim();
}

function list(title: string, items: string[]) {
  const lines = items.map((item) => clean(item, true)).filter(Boolean);
  return lines.length ? [`## ${title}`, "", ...lines.map((line) => `- ${line}`)] : [];
}

/** The managed part, markers included, from the project's name and settings. Same input, same text. */
export function renderCodeProjectClaudeMd(name: string, context: CodeProjectContext): string {
  const description = clean(context.description ?? "", false);
  const notes = clean(context.notes ?? "", false);
  const palette = context.palette
    .map((c) => ({ name: clean(c.name, true), value: clean(c.value, true) }))
    .filter((c) => c.name || c.value)
    .map((c) => (c.name && c.value ? `${c.name}: \`${c.value.replace(/`/g, "")}\`` : c.name || c.value));
  const sections = [
    list("Stack", context.stack),
    list("Palette", palette),
    list("Libraries", context.libraries),
    list("Architecture rules", context.rules),
    notes ? ["## Notes", "", notes] : [],
  ].filter((s) => s.length);
  const body = [`# ${clean(name, true) || "Project"}`, ...(description ? ["", description] : [])];
  for (const section of sections) body.push("", ...section);
  return [CLAUDE_MD_BEGIN, ...body, CLAUDE_MD_END].join("\n");
}

/**
 * The file with `part` in place of the managed part it had: between the first `begin` and the `end` after it. A file
 * with no such pair gets `part` on top (a lone marker is dropped, so the next write finds one pair). Ends in one
 * newline.
 */
export function mergeClaudeMd(existing: string | null, part: string): string {
  const text = (existing ?? "").replace(/\r\n?/g, "\n");
  const markers = [...text.matchAll(MARKER)];
  const begin = markers.find((m) => m[1]?.toLowerCase() === "begin");
  const end = begin
    ? markers.find((m) => m[1]?.toLowerCase() === "end" && (m.index ?? 0) > (begin.index ?? 0))
    : undefined;
  if (begin && end) {
    const before = text.slice(0, begin.index);
    const after = text.slice((end.index ?? 0) + end[0].length);
    return `${before}${part}${after}`.replace(/\n*$/, "\n");
  }
  const rest = text.replace(MARKER, "").trim();
  return rest ? `${part}\n\n${rest}\n` : `${part}\n`;
}
