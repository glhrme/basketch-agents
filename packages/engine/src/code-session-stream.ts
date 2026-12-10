import { brainTopic, channelTopic, type PubSub, parseBrainEvent, type WireBrainEvent } from "@agenteschat/adapters";
import { and, type Database, eq, inArray, schema } from "@agenteschat/db";
import { type CliToolSummary, cliToolSummary } from "./cli-tools";
import { type CodeSessionRow, requireCodeSession } from "./code-sessions";
import { cutTextEnd } from "./format";

/*
 * A code session's turns as Claude Code's own `stream-json` lines (ADR 0295): what its coding CLI does in the
 * session's worktree, for an app that follows it live (`GET …/code-sessions/{id}/events`, server-sent events). Nothing
 * here runs anything: the runs are the session's own (ADR 0215), and this only reads what their computer already sends
 * the server (`brain:<runId>`, ADR 0032) and how each ends (the conversation's `agent.run` and `run.finished`).
 */

/** The CLI's own tools: their input and result are the worktree's, so they go out whole (cut). Ours go by name only. */
export const CLI_OWN_TOOLS = new Set([
  "Bash",
  "Read",
  "Edit",
  "MultiEdit",
  "Write",
  "Glob",
  "Grep",
  "LS",
  "NotebookEdit",
  "TodoWrite",
  "ToolSearch",
  "Agent",
  "Task",
  "Skill",
  "Workflow",
]);

/** The most of one text (a tool's input, result or output, the final answer) an event carries. */
export const STREAM_TEXT_MAX = 8_000;

type Content =
  | { type: "text"; text: string }
  /** `cli` (ADR 0296): the call as the apps' line says it ("Editing src/App.tsx"), for the CLI's own tools. */
  | { type: "tool_use"; id: string; name: string; input?: unknown; cli?: CliToolSummary }
  /** `cli` (ADR 0296): the line again with what the call came to ("+2 −1", "exit 1"). */
  | { type: "tool_result"; tool_use_id: string; content?: string; is_error: boolean; cli?: CliToolSummary };

/** One line, in the shape of Claude Code's `stream-json` (`system`, `assistant`, `user`, `result`), with its run. */
export type CodeStreamEvent =
  | { type: "system"; subtype: "init"; run_id: string; session_id: string | null; cwd: string | null }
  | { type: "assistant"; run_id: string; session_id: string | null; partial?: true; message: { content: Content[] } }
  | {
      type: "user";
      run_id: string;
      session_id: string | null;
      message: { content: Content[] };
    }
  | {
      type: "user";
      subtype: "tool_output";
      run_id: string;
      session_id: string | null;
      tool_use_id: string;
      stream: "stdout" | "stderr";
      text: string;
    }
  | {
      type: "result";
      subtype: "success" | "error" | "canceled";
      run_id: string;
      session_id: string | null;
      is_error: boolean;
      /** The run's status as it ended (`done`, `failed`, `canceled`, or waiting on a person or its computer). */
      status: string;
      result?: string;
      error?: { code: string; message: string };
      usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number };
    };

const cut = (text: string) => cutTextEnd(text, STREAM_TEXT_MAX);

const inputOf = (input: unknown) => {
  if (input === undefined) return undefined;
  const text = JSON.stringify(input) ?? "";
  return text.length <= STREAM_TEXT_MAX ? input : { truncated: cut(text) };
};

/** What one run's events look like as lines: the tools by their call, so a result says whose it is. */
export interface RunStream {
  runId: string;
  sessionId: string | null;
  /** Tool calls by id: their names, so their results and output know whether they are the CLI's own. */
  tools: Map<string, string>;
  /** The CLI's own calls' input by id, for their result's line. */
  inputs: Map<string, unknown>;
  /** The worktree, relative to the agent's folder: the lines name paths inside it. */
  cwd: string;
  usage?: Extract<WireBrainEvent, { type: "usage" }>;
  /** It ended (`done`/`error` seen): `run.finished` adds nothing then. */
  ended: boolean;
}

export const runStream = (runId: string, sessionId: string | null = null, cwd = ""): RunStream => ({
  runId,
  sessionId,
  tools: new Map(),
  inputs: new Map(),
  cwd,
  ended: false,
});

/** A brain event of the run as a line, or null for what has none (steering, notes, plan limits, files, stalls). */
export function streamJsonOf(run: RunStream, event: WireBrainEvent): CodeStreamEvent | null {
  const base = { run_id: run.runId, session_id: run.sessionId };
  switch (event.type) {
    case "text_delta":
      return { type: "assistant", ...base, partial: true, message: { content: [{ type: "text", text: event.text }] } };
    case "answer":
      return { type: "assistant", ...base, message: { content: [{ type: "text", text: cut(event.text) }] } };
    case "tool_started": {
      if (run.tools.has(event.id)) return null;
      run.tools.set(event.id, event.name);
      const own = CLI_OWN_TOOLS.has(event.name);
      if (own) run.inputs.set(event.id, event.input);
      return {
        type: "assistant",
        ...base,
        message: {
          content: [
            {
              type: "tool_use",
              id: event.id,
              name: event.name,
              ...(own
                ? { input: inputOf(event.input), cli: cliToolSummary(event.name, event.input, null, run.cwd) }
                : {}),
            },
          ],
        },
      };
    }
    case "tool_call": {
      // A call the computer ran: its start if none was told, then its result.
      const name = run.tools.get(event.id) ?? event.name;
      const own = CLI_OWN_TOOLS.has(name);
      if (!event.executed) return null;
      const result = { content: event.executed.content, isError: event.executed.isError === true };
      const cli = own ? cliToolSummary(name, run.inputs.get(event.id) ?? event.input, result, run.cwd) : null;
      run.inputs.delete(event.id);
      return {
        type: "user",
        ...base,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: event.id,
              ...(own ? { content: cut(event.executed.content) } : {}),
              is_error: event.executed.isError === true,
              ...(cli ? { cli } : {}),
            },
          ],
        },
      };
    }
    case "tool_output": {
      const name = run.tools.get(event.id);
      if (!name || !CLI_OWN_TOOLS.has(name)) return null;
      return {
        type: "user",
        subtype: "tool_output",
        ...base,
        tool_use_id: event.id,
        stream: event.stream,
        text: cut(event.text),
      };
    }
    case "usage":
      run.usage = event;
      return null;
    case "done":
      run.ended = true;
      if (event.session?.id) run.sessionId = event.session.id;
      return {
        type: "result",
        subtype: "success",
        ...base,
        session_id: run.sessionId,
        is_error: false,
        status: "done",
        result: cut(event.text),
        ...usageOf(run),
      };
    case "error":
      run.ended = true;
      return {
        type: "result",
        subtype: event.code === "canceled" ? "canceled" : "error",
        ...base,
        is_error: true,
        status: event.code === "canceled" ? "canceled" : "failed",
        error: { code: event.code, message: cut(event.message) },
        ...usageOf(run),
      };
    default:
      return null;
  }
}

function usageOf(run: RunStream): Pick<Extract<CodeStreamEvent, { type: "result" }>, "usage"> {
  const u = run.usage;
  if (!u) return {};
  return {
    usage: {
      input_tokens: u.input,
      output_tokens: u.output,
      ...(u.cacheRead !== undefined ? { cache_read_input_tokens: u.cacheRead } : {}),
    },
  };
}

/** How a run's end reads when its computer's own end never came (a stop before the turn, a failure on our side). */
export function finishedLine(
  run: RunStream,
  finished: { status: string; error?: string; errorCode?: string },
): CodeStreamEvent | null {
  if (run.ended) return null;
  // Waiting on a person or its computer: not an end, the run goes on later.
  if (finished.status === "waiting_approval" || finished.status === "waiting_input") return null;
  run.ended = true;
  const ok = finished.status === "done";
  return {
    type: "result",
    subtype: ok ? "success" : finished.status === "canceled" ? "canceled" : "error",
    run_id: run.runId,
    session_id: run.sessionId,
    is_error: !ok,
    status: finished.status,
    ...(!ok && (finished.errorCode || finished.error)
      ? { error: { code: finished.errorCode ?? "run_failed", message: cut(finished.error ?? "") } }
      : {}),
    ...usageOf(run),
  };
}

const LIVE = ["queued", "running"] as const;

/**
 * Follows a session for `userId` (who reads its conversation) until `signal` aborts: each run of its own agent there,
 * the one going on now first, as lines through `emit`. Resolves once aborted; throws as `requireCodeSession` does
 * before anything is emitted.
 */
export async function followCodeSession(
  deps: { db: Database; pubsub: PubSub },
  userId: string,
  orgId: string,
  sessionId: string,
  emit: (event: CodeStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const row: CodeSessionRow = await requireCodeSession(deps.db, userId, orgId, sessionId);
  /** Each followed run: its lines in order, each waiting for the one before (the first for the run's session id). */
  const runs = new Map<string, { stream: RunStream; off: () => void; line: Promise<void> }>();
  const sessionOf = async (runId: string) => {
    const [r] = await deps.db
      .select({ session: schema.agentRuns.brainSessionId })
      .from(schema.agentRuns)
      .where(and(eq(schema.agentRuns.orgId, orgId), eq(schema.agentRuns.id, runId)))
      .limit(1);
    return r?.session ?? null;
  };
  const attach = (runId: string) => {
    if (runs.has(runId) || signal.aborted) return;
    const stream = runStream(runId, null, row.worktreePath ?? "");
    const followed = {
      stream,
      off: () => {},
      line: sessionOf(runId)
        .catch(() => null)
        .then((session) => {
          stream.sessionId ??= session;
          emit({ type: "system", subtype: "init", run_id: runId, session_id: stream.sessionId, cwd: row.worktreePath });
        }),
    };
    followed.off = deps.pubsub.subscribe(brainTopic(runId), (e) => {
      if (e.type !== "brain.event" || e.machineId !== row.machineId) return;
      const event = parseBrainEvent(e.event);
      if (!event) return;
      followed.line = followed.line
        .then(() => {
          const out = streamJsonOf(stream, event);
          if (out) emit(out);
        })
        .catch(() => {});
    });
    runs.set(runId, followed);
  };
  const detach = (runId: string, finished: { status: string; error?: string; errorCode?: string }) => {
    const run = runs.get(runId);
    if (!run) return;
    run.off();
    runs.delete(runId);
    void run.line.then(() => {
      const out = finishedLine(run.stream, finished);
      if (out) emit(out);
    });
  };
  const offChannel = deps.pubsub.subscribe(channelTopic(row.channelId), (e) => {
    const ev = e as unknown as {
      type: string;
      agentId?: string;
      runId?: string | null;
      status?: string;
      error?: string;
      errorCode?: string;
    };
    if (ev.agentId !== row.agentId || !ev.runId) return;
    if (ev.type === "agent.thinking" || (ev.type === "agent.run" && ev.status === "running")) attach(ev.runId);
    else if (ev.type === "run.finished")
      detach(ev.runId, {
        status: ev.status ?? "failed",
        ...(ev.error ? { error: ev.error } : {}),
        ...(ev.errorCode ? { errorCode: ev.errorCode } : {}),
      });
  });
  try {
    const live = await deps.db
      .select({ id: schema.agentRuns.id })
      .from(schema.agentRuns)
      .where(
        and(
          eq(schema.agentRuns.orgId, orgId),
          eq(schema.agentRuns.channelId, row.channelId),
          eq(schema.agentRuns.agentId, row.agentId),
          inArray(schema.agentRuns.status, [...LIVE]),
        ),
      );
    for (const r of live) attach(r.id);
    if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
  } finally {
    offChannel();
    for (const run of runs.values()) run.off();
    runs.clear();
  }
}
