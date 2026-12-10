import { type CliLine, cliLineOf } from "../lib/cli-tools";

/*
 * A code session's coding CLI live (ADR 0296), as `GET …/code-sessions/{id}/events` sends it (ADR 0295 §6): lines in
 * the shape of Claude Code's `stream-json`, read here into turns of text and tool cards. Pure: the web's hook feeds it
 * what its `EventSource` hears.
 */

/** One call of the CLI: its line ("Editing src/App.tsx"), how it went, and what it gave back and printed. */
export interface CliCard {
  id: string;
  name: string;
  /** The CLI's own tools only; the workspace's come by name. */
  line: CliLine | null;
  input?: unknown;
  state: "running" | "ok" | "error";
  result?: string;
  /** What a command printed as it ran, its end kept. */
  output: string;
}

export type CliItem = { kind: "text"; text: string; partial: boolean } | { kind: "tool"; card: CliCard };

/** How a turn ended, as its `result` line says. */
export interface CliEnd {
  ok: boolean;
  status: string;
  canceled: boolean;
  error?: { code: string; message: string };
  usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number };
}

/** One run of the session's agent: its CLI session, what it wrote and called, in order, and its end. */
export interface CliTurn {
  runId: string;
  sessionId: string | null;
  items: CliItem[];
  ended: CliEnd | null;
}

export interface CliFeed {
  turns: CliTurn[];
}

export const EMPTY_CLI_FEED: CliFeed = { turns: [] };

/** The turns a feed keeps, the latest ones, and the end of a command's output it keeps. */
export const CLI_FEED_TURNS = 20;
export const CLI_OUTPUT_KEPT = 8_000;

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const contentOf = (event: Raw): Raw[] => {
  const content = obj(event.message)?.content;
  return Array.isArray(content) ? (content.map(obj).filter(Boolean) as Raw[]) : [];
};

/** The line `data` carries, parsed; null for one that isn't JSON. */
export function parseCliEvent(data: string): Raw | null {
  try {
    return obj(JSON.parse(data));
  } catch {
    return null;
  }
}

function withTurn(feed: CliFeed, runId: string, sessionId: string | null, change: (turn: CliTurn) => CliTurn): CliFeed {
  const at = feed.turns.findIndex((t) => t.runId === runId);
  const was: CliTurn = at >= 0 ? (feed.turns[at] as CliTurn) : { runId, sessionId, items: [], ended: null };
  const next = change({ ...was, sessionId: was.sessionId ?? sessionId });
  const turns = at >= 0 ? feed.turns.map((t, i) => (i === at ? next : t)) : [...feed.turns, next];
  return { turns: turns.slice(-CLI_FEED_TURNS) };
}

const settled = (items: CliItem[]): CliItem[] => {
  const last = items.at(-1);
  return last?.kind === "text" && last.partial ? [...items.slice(0, -1), { ...last, partial: false }] : items;
};

function withCard(items: CliItem[], id: string, change: (card: CliCard) => CliCard): CliItem[] {
  return items.map((item) =>
    item.kind === "tool" && item.card.id === id ? { kind: "tool", card: change(item.card) } : item,
  );
}

/** The feed once `event` (one parsed line) is in it. Unknown lines leave it as it was. */
export function applyCliEvent(feed: CliFeed, event: Raw | null): CliFeed {
  if (!event) return feed;
  const runId = str(event.run_id);
  if (!runId) return feed;
  const sessionId = typeof event.session_id === "string" ? event.session_id : null;
  switch (event.type) {
    case "system":
      return withTurn(feed, runId, sessionId, (t) => t);
    case "assistant":
      return withTurn(feed, runId, sessionId, (t) => {
        let items = t.items;
        for (const c of contentOf(event)) {
          if (c.type === "text") {
            const text = str(c.text);
            const last = items.at(-1);
            if (event.partial === true) {
              items =
                last?.kind === "text" && last.partial
                  ? [...items.slice(0, -1), { ...last, text: last.text + text }]
                  : [...items, { kind: "text", text, partial: true }];
            } else if (last?.kind === "text" && last.partial) {
              // The whole answer, written as it came: it takes the deltas' place.
              items = [...items.slice(0, -1), { kind: "text", text, partial: false }];
            } else if (text) items = [...items, { kind: "text", text, partial: false }];
          } else if (c.type === "tool_use") {
            const id = str(c.id);
            if (!id || items.some((i) => i.kind === "tool" && i.card.id === id)) continue;
            items = [
              ...settled(items),
              {
                kind: "tool",
                card: {
                  id,
                  name: str(c.name),
                  line: cliLineOf(c.cli),
                  ...(c.input !== undefined ? { input: c.input } : {}),
                  state: "running",
                  output: "",
                },
              },
            ];
          }
        }
        return { ...t, items };
      });
    case "user": {
      if (event.subtype === "tool_output") {
        const id = str(event.tool_use_id);
        const text = str(event.text);
        return withTurn(feed, runId, sessionId, (t) => ({
          ...t,
          items: withCard(t.items, id, (card) => ({ ...card, output: (card.output + text).slice(-CLI_OUTPUT_KEPT) })),
        }));
      }
      return withTurn(feed, runId, sessionId, (t) => {
        let items = t.items;
        for (const c of contentOf(event)) {
          if (c.type !== "tool_result") continue;
          const line = cliLineOf(c.cli);
          items = withCard(items, str(c.tool_use_id), (card) => ({
            ...card,
            state: c.is_error === true ? "error" : "ok",
            ...(typeof c.content === "string" ? { result: c.content } : {}),
            ...(line ? { line } : {}),
          }));
        }
        return { ...t, items };
      });
    }
    case "result":
      return withTurn(feed, runId, sessionId, (t) => {
        const error = obj(event.error);
        const usage = obj(event.usage);
        return {
          ...t,
          // A call still running when its turn ended never got its result: it stopped with the turn.
          items: settled(t.items).map((i) =>
            i.kind === "tool" && i.card.state === "running"
              ? { kind: "tool", card: { ...i.card, state: event.is_error === true ? "error" : "ok" } }
              : i,
          ),
          ended: {
            ok: event.is_error !== true,
            status: str(event.status) || (event.is_error === true ? "failed" : "done"),
            canceled: event.subtype === "canceled",
            ...(error ? { error: { code: str(error.code), message: str(error.message) } } : {}),
            ...(usage
              ? {
                  usage: {
                    input_tokens: Number(usage.input_tokens) || 0,
                    output_tokens: Number(usage.output_tokens) || 0,
                    ...(typeof usage.cache_read_input_tokens === "number"
                      ? { cache_read_input_tokens: usage.cache_read_input_tokens }
                      : {}),
                  },
                }
              : {}),
          },
        };
      });
    default:
      return feed;
  }
}

/** Whether a call changed files the preview serves (an edit or a write that went well): the page may reload then. */
export const changesFiles = (card: CliCard) =>
  card.state === "ok" && (card.line?.verb === "edit" || card.line?.verb === "write");
