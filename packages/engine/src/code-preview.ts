import { createHmac, randomBytes } from "node:crypto";
import type { EventEmitter } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import {
  type AgentScope,
  DEV_PREVIEW,
  DEV_PREVIEW_PROTOCOL,
  type PreviewState,
  parseStreamControl,
  STREAM_CLOSE,
  type StreamHello,
} from "@agenteschat/adapters";
import { and, type Database, eq, schema } from "@agenteschat/db";
import { getAgentCached } from "./agents";
import { requireCodeSession } from "./code-sessions";
import { safeEqual } from "./crypto";
import { ConflictError, NotFoundError } from "./errors";
import { type MachineCaller, MachineRequestError } from "./machine-hub";
import { MachineOfflineError, MachinePausedError, requireComputerDriver } from "./machines";
import { closedRefusal, orgStanding } from "./standing";
import type { ClaimedStream, StreamSocket } from "./streams";

/*
 * A code project's session, previewed live (ADR 0296): its dev server runs on the agent's computer, in the session's
 * worktree, on the project's port (ADR 0294 §6). That port is only ever reached by the computer's runner: the server
 * asks it for one TCP connection at a time (`preview.dial`), carried on a data socket as a lent connection is (ADR
 * 0237), and serves the pages on an origin of their own (`CODE_PREVIEW_ORIGIN`), never the app's, so what the agent
 * wrote holds none of the app's cookies or storage. A person reaches it with a ticket this server signed, for one
 * session and one person, an hour long; their access is checked again while they use it.
 */

const { codeProjects } = schema;

/** How long a preview's ticket, and its cookie on the preview's origin, last. */
export const CODE_PREVIEW_TICKET_MS = 60 * 60_000;
/** How long one person's access to a session's preview stays checked before it is read again. */
export const CODE_PREVIEW_RECHECK_MS = 30_000;
/** The path on the preview's origin that turns a ticket into its cookie. */
export const CODE_PREVIEW_OPEN_PATH = "/__agentes_preview/open";
/** The preview origin's cookie. */
export const CODE_PREVIEW_COOKIE = "agentes_preview";

/** What a session's preview is: its dev server's port and state, and the address that shows it (null: none here). */
export interface CodePreviewView {
  state: PreviewState["state"];
  port: number;
  /** The command its computer runs (`npm run dev -- --port 5173`), when it started it. */
  command: string | null;
  /** The preview's page, with a fresh ticket; null where this server has no preview origin (`CODE_PREVIEW_ORIGIN`). */
  url: string | null;
}

export interface CodePreviewDeps {
  db: Database;
  hub: Pick<MachineCaller, "call" | "status">;
  /** The server's secret (`AGENTES_SECRET`): the tickets' key derives from it. */
  secret: string;
  /** `CODE_PREVIEW_ORIGIN`, or null. */
  origin: string | null;
  now?: () => number;
}

// ── Tickets ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Who a ticket lets see which session's preview, until when (epoch ms). */
export interface PreviewTicket {
  orgId: string;
  sessionId: string;
  userId: string;
  exp: number;
}

const ticketKey = (secret: string) => createHmac("sha256", secret).update("agentes.chat/code-preview/v1").digest();
const sign = (secret: string, body: string) => createHmac("sha256", ticketKey(secret)).update(body).digest("base64url");

export function mintPreviewTicket(secret: string, ticket: PreviewTicket): string {
  const body = Buffer.from(JSON.stringify([ticket.orgId, ticket.sessionId, ticket.userId, ticket.exp])).toString(
    "base64url",
  );
  return `${body}.${sign(secret, body)}`;
}

/** The ticket `token` carries when this server signed it and it hasn't expired; null otherwise. */
export function readPreviewTicket(secret: string, token: string | null | undefined, now = Date.now()) {
  if (!token || token.length > 512) return null;
  const [body = "", mac = "", extra] = token.split(".");
  if (extra !== undefined || !body || !mac || !safeEqual(mac, sign(secret, body))) return null;
  try {
    const [orgId, sessionId, userId, exp] = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as unknown[];
    if (typeof orgId !== "string" || typeof sessionId !== "string" || typeof userId !== "string") return null;
    if (typeof exp !== "number" || exp <= now) return null;
    return { orgId, sessionId, userId, exp } satisfies PreviewTicket;
  } catch {
    return null;
  }
}

/** The preview's origin for a session: its own host under a wildcard (`https://*.preview…`), else the one host. */
export function previewOriginFor(origin: string, sessionId: string): string {
  return origin.includes("://*.") ? origin.replace("://*.", `://${sessionId.toLowerCase()}.`) : origin;
}

/** The session a request's host names under a wildcard origin; null for the one host (the cookie names it). */
export function previewHostSession(origin: string, host: string): string | null | undefined {
  const wild = origin.includes("://*.");
  const base = new URL(origin.replace("://*.", "://x."));
  const suffix = wild ? base.host.slice(1) : null;
  const h = host.toLowerCase();
  if (!wild) return h === base.host.toLowerCase() ? null : undefined;
  if (!suffix || !h.endsWith(suffix.toLowerCase())) return undefined;
  const label = h.slice(0, -suffix.length);
  return /^[0-9a-f-]{36}$/.test(label) ? label : undefined;
}

// ── The session's preview ───────────────────────────────────────────────────────────────────────────────────────────

/** Where a session's preview runs: its computer, its worktree, its project's port, and who the agent is there. */
export interface PreviewTarget {
  machineId: string;
  port: number;
  cwd: string;
  agent: AgentScope;
}

/**
 * The preview of a session `userId` may run: a code project's session (`code_preview.not_project`) with its
 * worktree ready, in an open workspace, whose computer `userId` drives (it runs commands as the agent there, as a
 * terminal does) and which the agent still uses (`code_preview.moved`).
 */
export async function previewTarget(db: Database, userId: string, orgId: string, sessionId: string) {
  const row = await requireCodeSession(db, userId, orgId, sessionId);
  const closed = closedRefusal(await orgStanding(db, orgId));
  if (closed) throw closed;
  if (!row.codeProjectId) {
    throw new ConflictError("Only a code project's session has a dev server to preview", "code_preview.not_project");
  }
  const [project] = await db
    .select({ port: codeProjects.devServerPort, machineId: codeProjects.machineId })
    .from(codeProjects)
    .where(and(eq(codeProjects.id, row.codeProjectId), eq(codeProjects.orgId, orgId)))
    .limit(1);
  if (!project) throw new NotFoundError("Code project not found");
  if (row.worktreeState !== "ready" || !row.worktreePath || !row.machineId) {
    throw new ConflictError("The session's worktree isn't ready yet", "code_preview.not_ready");
  }
  const machine = await requireComputerDriver(db, userId, orgId, row.agentId);
  if (machine.id !== row.machineId) {
    throw new ConflictError("The agent works on another computer than the session's now", "code_preview.moved");
  }
  const agent = await getAgentCached(db, orgId, row.agentId);
  if (!agent) throw new NotFoundError("Agent not found");
  return {
    machineId: row.machineId,
    port: project.port,
    cwd: row.worktreePath,
    agent: { id: agent.id, handle: agent.handle },
  } satisfies PreviewTarget;
}

/**
 * Whether the person a ticket names may still see its session's preview, and where it runs: the rule that let them
 * start it (`previewTarget`), since its pages are the agent's work running as the agent.
 */
export const previewAccess = (db: Database, ticket: PreviewTicket): Promise<PreviewTarget> =>
  previewTarget(db, ticket.userId, ticket.orgId, ticket.sessionId);

/** A computer's refusal of a preview, in the API's words. */
function previewRefusal(error: unknown): never {
  if (error instanceof MachineOfflineError || error instanceof MachinePausedError) throw error;
  if (error instanceof MachineRequestError) {
    if (error.code === "preview_failed") throw new ConflictError(error.message, "code_preview.failed");
    if (error.code === "preview_busy") throw new ConflictError(error.message, "code_preview.busy");
    if (error.code === "exec_disabled" || error.code === "not_allowed") {
      throw new ConflictError(error.message, "code_preview.commands_off");
    }
    if (error.code === "paused") throw new ConflictError(error.message, "code_preview.paused");
  }
  throw error;
}

async function reachable(deps: CodePreviewDeps, machineId: string) {
  const status = await deps.hub.status(machineId).catch(() => null);
  if (!status?.online) throw new ConflictError("The session's computer is offline", "code_preview.offline");
  if (status.protocol < DEV_PREVIEW_PROTOCOL) {
    throw new ConflictError("The session's computer needs a newer app to preview", "code_preview.runner_outdated");
  }
}

function viewOf(deps: CodePreviewDeps, userId: string, orgId: string, sessionId: string, state: PreviewState) {
  const now = (deps.now ?? Date.now)();
  const url =
    deps.origin && state.state === "running"
      ? `${previewOriginFor(deps.origin, sessionId)}${CODE_PREVIEW_OPEN_PATH}?t=${mintPreviewTicket(deps.secret, {
          orgId,
          sessionId,
          userId,
          exp: now + CODE_PREVIEW_TICKET_MS,
        })}`
      : null;
  return { state: state.state, port: state.port, command: state.command ?? null, url } satisfies CodePreviewView;
}

/**
 * Starts the session's dev server unless it runs (on its computer, which answers once its port does), and answers
 * the address that shows it. Another session of the same project that had the port gives it up.
 */
export async function startCodePreview(deps: CodePreviewDeps, userId: string, orgId: string, sessionId: string) {
  const target = await previewTarget(deps.db, userId, orgId, sessionId);
  await reachable(deps, target.machineId);
  const state = await deps.hub
    .call<"preview.start">(
      target.machineId,
      { op: "preview.start", cwd: target.cwd, port: target.port, agent: target.agent },
      { timeoutMs: DEV_PREVIEW.startMs + 15_000 },
    )
    .catch(previewRefusal);
  return viewOf(deps, userId, orgId, sessionId, state);
}

/** Stops the session's dev server, when its computer started one. */
export async function stopCodePreview(deps: CodePreviewDeps, userId: string, orgId: string, sessionId: string) {
  const target = await previewTarget(deps.db, userId, orgId, sessionId);
  await reachable(deps, target.machineId);
  const state = await deps.hub
    .call<"preview.stop">(target.machineId, { op: "preview.stop", port: target.port, agent: target.agent })
    .catch(previewRefusal);
  return viewOf(deps, userId, orgId, sessionId, state);
}

// ── Tunnels ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const PAUSE = JSON.stringify({ type: "pause" });
const RESUME = JSON.stringify({ type: "resume" });
/** Queued toward the page past this, its computer is told to stop reading until it is back under a quarter. */
const HOLD_AT = 2 * 1024 * 1024;
/** The server waits this long for a computer to dial its dev server. */
const STREAM_LIMITS_OPEN_MS = 20_000;
/** A loopback listener nobody used for this long closes. */
const IDLE_MS = 10 * 60_000;

interface Listener {
  server: Server;
  port: Promise<number>;
  open: number;
  idle: ReturnType<typeof setTimeout> | null;
}

/**
 * The server's side of the previews' connections: one listener on 127.0.0.1 per computer and port, each connection
 * to it a `preview.dial` on that computer, paired with the data socket it opens (`claim`). A `fetch` or a WebSocket
 * of this process then reaches the dev server as if it ran here. Both the request and the data socket must reach
 * this server process, as for a lent connection (ADR 0237).
 */
export function createPreviewTunnels(deps: {
  hub: Pick<MachineCaller, "call">;
  log?: { warn(message: string, data?: Record<string, unknown>): void };
}) {
  const listeners = new Map<string, Listener>();
  /** A dial waiting for its data socket: the connection it carries, by stream id. */
  const pending = new Map<string, { machineId: string; client: Socket; paired: (socket: StreamSocket) => void }>();

  const settleIdle = (key: string, l: Listener) => {
    if (l.idle) clearTimeout(l.idle);
    l.idle = null;
    if (l.open > 0) return;
    l.idle = setTimeout(() => {
      listeners.delete(key);
      l.server.close();
    }, IDLE_MS);
    l.idle.unref?.();
  };

  const carry = (key: string, l: Listener, machineId: string, port: number, client: Socket) => {
    l.open++;
    settleIdle(key, l);
    let early: Buffer[] = [];
    let sock: StreamSocket | null = null;
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      client.destroy();
      try {
        sock?.close(STREAM_CLOSE.normal, "");
      } catch {}
      l.open--;
      settleIdle(key, l);
    };
    client.on("error", end);
    client.on("close", end);
    client.on("data", (bytes: Buffer) => {
      if (sock) sock.send(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      else early.push(bytes);
    });
    const streamId = randomBytes(32).toString("base64url");
    pending.set(streamId, {
      machineId,
      client,
      paired: (socket) => {
        sock = socket;
        for (const b of early) socket.send(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
        early = [];
      },
    });
    deps.hub
      .call<"preview.dial">(machineId, { op: "preview.dial", streamId, port }, { timeoutMs: STREAM_LIMITS_OPEN_MS })
      .catch((error: unknown) => {
        deps.log?.warn("preview dial failed", { machineId, port, error: String(error) });
        end();
      })
      .finally(() => {
        pending.delete(streamId);
        if (!sock) end();
      });
  };

  const listen = (machineId: string, port: number): Promise<number> => {
    const key = `${machineId}:${port}`;
    const had = listeners.get(key);
    if (had) {
      settleIdle(key, had);
      return had.port;
    }
    const l: Listener = { server: null as unknown as Server, port: Promise.resolve(0), open: 0, idle: null };
    l.server = createServer((client: Socket) => carry(key, l, machineId, port, client));
    l.port = new Promise<number>((resolve, reject) => {
      (l.server as unknown as EventEmitter).once("error", reject);
      l.server.listen(0, "127.0.0.1", () => resolve((l.server.address() as { port: number }).port));
      // The tunnels never keep a process up on their own.
      l.server.unref();
    });
    l.port.catch(() => listeners.delete(key));
    listeners.set(key, l);
    settleIdle(key, l);
    return l.port;
  };

  return {
    /** The loopback address in this process that reaches the dev server on `machineId`'s `port`. */
    async address(machineId: string, port: number) {
      return `127.0.0.1:${await listen(machineId, port)}`;
    },
    /** `StreamBrokerDeps.claim`: the data socket a `preview.dial` opened. Null: none of ours. */
    claim(hello: StreamHello, machineId: string, socket: StreamSocket): ClaimedStream | null {
      const wait = pending.get(hello.streamId);
      if (!wait || wait.machineId !== machineId) return null;
      pending.delete(hello.streamId);
      const { client } = wait;
      let held = false;
      wait.paired(socket);
      return {
        data(data) {
          if (typeof data === "string") {
            const control = parseStreamControl(data);
            if (control?.type === "pause") client.pause();
            if (control?.type === "resume") client.resume();
            return;
          }
          client.write(data);
          if (!held && client.writableLength > HOLD_AT) {
            held = true;
            socket.send(PAUSE);
            client.once("drain", () => {
              held = false;
              socket.send(RESUME);
            });
          }
        },
        closed() {
          client.destroy();
        },
      };
    },
    close() {
      for (const l of listeners.values()) {
        if (l.idle) clearTimeout(l.idle);
        l.server.close();
      }
      listeners.clear();
    },
  };
}

export type PreviewTunnels = ReturnType<typeof createPreviewTunnels>;
