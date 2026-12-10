import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { MACHINE_PROTOCOL_VERSION, type MachineRequest } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  CODE_PREVIEW_OPEN_PATH,
  createCodeProject,
  createPreviewTunnels,
  MachineRequestError,
  mintPreviewTicket,
  openCodeProjectSession,
  prepareCodeSession,
  previewHostSession,
  previewOriginFor,
  readPreviewTicket,
  startCodePreview,
  stopCodePreview,
} from "../src";
import type { StreamSocket } from "../src/streams";
import { agentOn, fakeHub, pairedComputer } from "./code-session-helpers";
import { addMember, type Fixture, setup } from "./fixtures";

/**
 * A code project's session previewed live (ADR 0296): its dev server started on its computer in its worktree, on
 * the project's port, reached through the computer's connections only, on an origin of its own with a signed ticket.
 */

setDefaultTimeout(30_000);

const SECRET = "x".repeat(48);
let f: Fixture | undefined;
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
  await f?.close();
  f = undefined;
});

describe("tickets and origins", () => {
  const ticket = { orgId: "o1", sessionId: "11111111-2222-3333-4444-555555555555", userId: "u1", exp: 2_000 };

  test("a ticket is read back only as signed, and only until it expires", () => {
    const token = mintPreviewTicket(SECRET, ticket);
    expect(readPreviewTicket(SECRET, token, 1_000)).toEqual(ticket);
    expect(readPreviewTicket(SECRET, token, 2_000)).toBeNull();
    expect(readPreviewTicket("y".repeat(48), token, 1_000)).toBeNull();
    const [body, mac] = token.split(".");
    const other = Buffer.from(JSON.stringify(["o1", ticket.sessionId, "u2", 2_000])).toString("base64url");
    expect(readPreviewTicket(SECRET, `${other}.${mac}`, 1_000)).toBeNull();
    expect(readPreviewTicket(SECRET, `${body}.${mac}.x`, 1_000)).toBeNull();
    expect(readPreviewTicket(SECRET, null)).toBeNull();
  });

  test("a wildcard origin gives each session its own host; one host names none", () => {
    const id = ticket.sessionId;
    expect(previewOriginFor("https://*.preview.example.com", id)).toBe(`https://${id}.preview.example.com`);
    expect(previewHostSession("https://*.preview.example.com", `${id}.preview.example.com`)).toBe(id);
    expect(previewHostSession("https://*.preview.example.com", "evil.preview.example.com")).toBeUndefined();
    expect(previewHostSession("https://*.preview.example.com", "chat.example.com")).toBeUndefined();
    expect(previewOriginFor("http://localhost:3001", id)).toBe("http://localhost:3001");
    expect(previewHostSession("http://localhost:3001", "localhost:3001")).toBeNull();
    expect(previewHostSession("http://localhost:3001", "localhost:3000")).toBeUndefined();
  });
});

/** A project session of Dev's on a paired computer, its worktree ready; the computer answers as `answer` says. */
async function projectSession(fx: Fixture, answer: (req: MachineRequest) => unknown, protocol?: number) {
  const machineId = await pairedComputer(fx);
  await agentOn(fx, machineId);
  await fx.db.update(schema.agents).set({ brain: "claude_code" }).where(eq(schema.agents.id, fx.agent.id));
  const project = await createCodeProject({ db: fx.db, hub: null }, fx.owner.id, fx.org.id, {
    agentId: fx.agent.id,
    name: "App",
  });
  await fx.db
    .update(schema.codeProjects)
    .set({ workspaceState: "ready" })
    .where(eq(schema.codeProjects.id, project.id));
  const computer = fakeHub(fx, {
    ...(protocol ? { protocol } : {}),
    answer: (req) =>
      req.op === "mission.worktree"
        ? {
            path: req.path,
            branch: req.branch,
            baseBranch: "main",
            baseSha: "0123456789abcdef0123456789abcdef01234567",
            created: true,
            dirty: false,
            setupCommand: null,
            copied: [],
          }
        : (answer(req) as never),
  });
  const deps = { db: fx.db, pubsub: fx.pubsub, hub: computer.hub, postRequest: async () => {} };
  const session = await openCodeProjectSession(deps, fx.owner.id, fx.org.id, project.id, { text: "A landing page" });
  await prepareCodeSession(deps, session.id);
  return { ...computer, machineId, session, port: project.devServerPort };
}

describe("a session's preview", () => {
  test("starts the dev server in the session's worktree on the project's port, with a ticket for its page", async () => {
    f = await setup();
    const fx = f;
    const { hub, calls, session, port, machineId } = await projectSession(fx, (req) =>
      req.op === "preview.start" || req.op === "preview.stop"
        ? {
            state: req.op === "preview.start" ? "running" : "stopped",
            port: req.port,
            started: true,
            command: "npm run dev",
          }
        : {},
    );
    const deps = { db: fx.db, hub, secret: SECRET, origin: "https://*.preview.example.com", now: () => 1_000 };
    const view = await startCodePreview(deps, fx.owner.id, fx.org.id, session.id);
    const start = calls.find((c) => c.req.op === "preview.start");
    expect(start?.machineId).toBe(machineId);
    expect(start?.req).toMatchObject({ op: "preview.start", port, agent: { id: fx.agent.id } });
    expect((start?.req as { cwd?: string } | undefined)?.cwd).toMatch(/^\.worktrees\/c-/);
    expect(view).toMatchObject({ state: "running", port, command: "npm run dev" });
    const url = new URL(view.url ?? "");
    expect(url.origin).toBe(`https://${session.id}.preview.example.com`);
    expect(url.pathname).toBe(CODE_PREVIEW_OPEN_PATH);
    expect(readPreviewTicket(SECRET, url.searchParams.get("t"), 2_000)).toMatchObject({
      orgId: fx.org.id,
      sessionId: session.id,
      userId: fx.owner.id,
    });

    // Without a preview origin the server still starts it: the agent's screen shows it.
    expect((await startCodePreview({ ...deps, origin: null }, fx.owner.id, fx.org.id, session.id)).url).toBeNull();
    expect(await stopCodePreview(deps, fx.owner.id, fx.org.id, session.id)).toMatchObject({
      state: "stopped",
      url: null,
    });
  });

  test("says why it didn't start, and asks no older computer", async () => {
    f = await setup();
    const fx = f;
    const failing = await projectSession(fx, (req) => {
      if (req.op === "preview.start") throw new MachineRequestError("preview_failed", "package.json has no dev script");
      return {};
    });
    const deps = { db: fx.db, hub: failing.hub, secret: SECRET, origin: null };
    await expect(startCodePreview(deps, fx.owner.id, fx.org.id, failing.session.id)).rejects.toMatchObject({
      code: "code_preview.failed",
      message: "package.json has no dev script",
    });
    failing.state.protocol = MACHINE_PROTOCOL_VERSION - 1;
    const before = failing.calls.length;
    await expect(startCodePreview(deps, fx.owner.id, fx.org.id, failing.session.id)).rejects.toMatchObject({
      code: "code_preview.runner_outdated",
    });
    expect(failing.calls.length).toBe(before);
  });

  test("is only a code project's session's, for who drives its computer", async () => {
    f = await setup();
    const fx = f;
    const { hub, session, calls } = await projectSession(fx, () => ({}));
    const [row] = await fx.db.select().from(schema.codeSessions).where(eq(schema.codeSessions.id, session.id));
    const projectId = row?.codeProjectId ?? null;
    const deps = { db: fx.db, hub, secret: SECRET, origin: null };
    await fx.db.update(schema.codeSessions).set({ codeProjectId: null }).where(eq(schema.codeSessions.id, session.id));
    await expect(startCodePreview(deps, fx.owner.id, fx.org.id, session.id)).rejects.toMatchObject({
      code: "code_preview.not_project",
    });
    // A member who doesn't read the session's conversation, or drive the computer, starts nothing there.
    await fx.db
      .update(schema.codeSessions)
      .set({ codeProjectId: projectId })
      .where(eq(schema.codeSessions.id, session.id));
    const member = await addMember(fx.db, fx.org.id, "member");
    await expect(startCodePreview(deps, member.id, fx.org.id, session.id)).rejects.toBeDefined();
    expect(calls.some((c) => c.req.op === "preview.start")).toBe(false);
  });
});

describe("tunnels", () => {
  test("a fetch of this process reaches the dev server through the computer's connection", async () => {
    // The dev server, on "the computer": here, a TCP server that answers one page.
    const dev: Server = createServer((s) => {
      s.on("data", () => {
        s.end("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello");
      });
    });
    await new Promise<void>((resolve) => dev.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise((r) => dev.close(r)));
    const devPort = (dev.address() as { port: number }).port;

    const dials: MachineRequest[] = [];
    // The runner: it dials the dev server, then its data socket reaches the server (`claim`), then it answers.
    const tunnels = createPreviewTunnels({
      hub: {
        call: (async (_machineId: string, req: MachineRequest) => {
          dials.push(req);
          if (req.op !== "preview.dial") throw new Error("unexpected");
          const { connect } = await import("node:net");
          const tcp = connect({ host: "127.0.0.1", port: devPort });
          await new Promise((r) => tcp.once("connect", r));
          const socket: StreamSocket = {
            send: (data) => {
              if (typeof data !== "string") tcp.write(data);
            },
            close: () => tcp.destroy(),
            buffered: () => 0,
          };
          const claimed = tunnels.claim({ type: "stream.hello", token: "t", streamId: req.streamId }, "m1", socket);
          expect(claimed).not.toBeNull();
          tcp.on("data", (b: Buffer) => claimed?.data(new Uint8Array(b)));
          tcp.on("close", () => claimed?.closed());
          return { connected: true };
        }) as never,
      },
    });
    cleanup.push(() => tunnels.close());
    // Another computer's data socket for the same stream is no one's.
    const address = await tunnels.address("m1", 5173);
    const res = await fetch(`http://${address}/`, { headers: { connection: "close" } });
    expect(await res.text()).toBe("hello");
    expect(dials[0]).toMatchObject({ op: "preview.dial", port: 5173 });
    expect(tunnels.claim({ type: "stream.hello", token: "t", streamId: "nope" }, "m1", {} as StreamSocket)).toBeNull();
  });
});
