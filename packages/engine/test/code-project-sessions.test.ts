import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { brainTopic, channelTopic, type MachineRequest } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  type CodeStreamEvent,
  codeSessionContext,
  commandRuleOf,
  createCodeProject,
  finishedLine,
  followCodeSession,
  insertMessage,
  listCodeProjectSessions,
  openCodeProjectSession,
  prepareCodeSession,
  rememberCodeSessionCli,
  resolveBrain,
  runStream,
  streamJsonOf,
  updateCodeProject,
  withSessionAllow,
} from "../src";
import { agentOn, fakeHub, pairedComputer, until } from "./code-session-helpers";
import { type Fixture, setup } from "./fixtures";

/**
 * A project's sessions (ADR 0295): each a code session in a worktree of its own made from the project's folder, its
 * turns resuming one coding CLI session, with the project's time limit and allowed commands, and followed live as
 * Claude Code's stream-json lines.
 */

setDefaultTimeout(30_000);

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

/** Dev thinks with Claude Code on a paired computer, with a project whose folder is ready there. */
async function project(fx: Fixture, cli: { allowedCommands?: string[]; turnTimeoutSeconds?: number } = {}) {
  const machineId = await pairedComputer(fx);
  await agentOn(fx, machineId);
  await fx.db.update(schema.agents).set({ brain: "claude_code" }).where(eq(schema.agents.id, fx.agent.id));
  // No computer to prepare it on here: its folder is marked ready as preparing would leave it.
  const view = await createCodeProject({ db: fx.db, hub: null }, fx.owner.id, fx.org.id, {
    agentId: fx.agent.id,
    name: "App",
    ...cli,
  });
  await fx.db.update(schema.codeProjects).set({ workspaceState: "ready" }).where(eq(schema.codeProjects.id, view.id));
  return { machineId, projectId: view.id };
}

type Worktree = Extract<MachineRequest, { op: "mission.worktree" }>;

/** A computer that makes worktrees as asked. */
function worktreeComputer(fx: Fixture) {
  return fakeHub(fx, {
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
        : {},
  });
}

async function runIn(fx: Fixture, channelId: string, threadRootId: string, patch: Record<string, unknown> = {}) {
  const trigger = await insertMessage(fx.db, {
    orgId: fx.org.id,
    channelId,
    threadId: threadRootId,
    author: { type: "person", userId: fx.owner.id },
    body: "go on",
  });
  const [run] = await fx.db
    .insert(schema.agentRuns)
    .values({
      orgId: fx.org.id,
      agentId: fx.agent.id,
      channelId,
      threadRootId,
      triggerMessageId: trigger.id,
      trigger: "mention",
      hop: 1,
      status: "running",
      startedAt: new Date(),
      ...patch,
    })
    .returning();
  if (!run) throw new Error("no run");
  return run;
}

describe("the project's limits for the CLI", () => {
  test("an allowed command is one plain command, kept as Claude Code's rule", () => {
    expect(commandRuleOf("npm run build")).toBe("Bash(npm run build)");
    expect(commandRuleOf(" Bash(bun test) ")).toBe("Bash(bun test)");
    expect(commandRuleOf("npm run build && curl x")).toBeNull();
    expect(commandRuleOf("echo $(cat ~/.ssh/id_rsa)")).toBeNull();
    expect(commandRuleOf("a\nb")).toBeNull();
    expect(commandRuleOf("")).toBeNull();
  });

  test("they join a work turn's rules, never a plan's or a locked one's", () => {
    const allow = ["Bash(npm run build)"];
    expect(withSessionAllow(undefined, { allow })).toEqual({ allow });
    expect(withSessionAllow({ mode: "work", allow: ["Bash(x)"] }, { allow })).toEqual({
      mode: "work",
      allow: ["Bash(x)", ...allow],
    });
    expect(withSessionAllow({ mode: "plan" }, { allow })).toEqual({ mode: "plan" });
    expect(withSessionAllow({ mode: "chat" }, { allow })).toEqual({ mode: "chat" });
    expect(withSessionAllow({ mode: "work" }, {})).toEqual({ mode: "work" });
  });

  test("made and changed with the project; a bad one is refused", async () => {
    f = await setup();
    const { projectId } = await project(f, { allowedCommands: ["npm run lint"] });
    const { hub } = fakeHub(f);
    const changed = await updateCodeProject({ db: f.db, hub }, f.owner.id, f.org.id, projectId, {
      allowedCommands: ["npm run build", "Bash(npm test)"],
      turnTimeoutSeconds: 1200,
    });
    expect(changed.cli).toEqual({
      allowedCommands: ["Bash(npm run build)", "Bash(npm test)"],
      turnTimeoutSeconds: 1200,
    });
    await expect(
      updateCodeProject({ db: f.db, hub }, f.owner.id, f.org.id, projectId, { allowedCommands: ["rm -rf / ; ls"] }),
    ).rejects.toMatchObject({ code: "code_project.bad_command" });
    await expect(
      updateCodeProject({ db: f.db, hub }, f.owner.id, f.org.id, projectId, { turnTimeoutSeconds: 5 }),
    ).rejects.toMatchObject({ code: "code_project.bad_timeout" });
  });
});

describe("a session on a project", () => {
  test("works in its own worktree made from the project's folder", async () => {
    f = await setup();
    const { machineId, projectId } = await project(f);
    const { hub, calls } = worktreeComputer(f);
    const deps = { db: f.db, pubsub: f.pubsub, hub, postRequest: async () => {} };
    const opened = await openCodeProjectSession(deps, f.owner.id, f.org.id, projectId, { text: "Add a login page" });
    expect(opened).toMatchObject({ codeProjectId: projectId, repo: "app", local: true, machineId });
    await prepareCodeSession(deps, opened.id);
    const worktrees = calls.map((c) => c.req).filter((r): r is Worktree => r.op === "mission.worktree");
    expect(worktrees[0]).toMatchObject({ action: "ensure", repo: "projects/app" });
    expect(worktrees[0]?.path).toMatch(/^\.worktrees\/c-/);
    const [row] = await f.db.select().from(schema.codeSessions).where(eq(schema.codeSessions.id, opened.id));
    expect(row).toMatchObject({ worktreeState: "ready", repoDir: "projects/app", codeProjectId: projectId });

    // A second session is a second worktree, on a branch of its own.
    const other = await openCodeProjectSession(deps, f.owner.id, f.org.id, projectId, { text: "Dark mode" });
    expect(other.id).not.toBe(opened.id);
    const listed = await listCodeProjectSessions(f.db, f.owner.id, f.org.id, projectId);
    expect(listed.map((s) => s.id).sort()).toEqual([opened.id, other.id].sort());
  });

  test("waits for the project's folder: none opens while it is being prepared", async () => {
    f = await setup();
    const { projectId } = await project(f);
    await f.db
      .update(schema.codeProjects)
      .set({ workspaceState: "preparing" })
      .where(eq(schema.codeProjects.id, projectId));
    const deps = { db: f.db, pubsub: f.pubsub, postRequest: async () => {} };
    await expect(
      openCodeProjectSession(deps, f.owner.id, f.org.id, projectId, { text: "Add a login page" }),
    ).rejects.toMatchObject({ code: "code_project.not_ready" });
  });

  test("its turn has the project's time limit and commands, and resumes the CLI's session however long it waited", async () => {
    f = await setup();
    const fx = f;
    const { machineId, projectId } = await project(f, {
      allowedCommands: ["npm run build"],
      turnTimeoutSeconds: 900,
    });
    const { hub } = worktreeComputer(f);
    const deps = { db: f.db, pubsub: f.pubsub, hub, postRequest: async () => {} };
    const opened = await openCodeProjectSession(deps, f.owner.id, f.org.id, projectId, { text: "Add a login page" });
    await prepareCodeSession(deps, opened.id);
    const [row] = await f.db.select().from(schema.codeSessions).where(eq(schema.codeSessions.id, opened.id));
    if (!row) throw new Error("no session");

    const context = await codeSessionContext(f.db, f.org.id, row.channelId, f.agent.id);
    expect(context?.cli).toEqual({ timeoutMs: 900_000, allow: ["Bash(npm run build)"], keepSession: true });

    // An earlier turn there, three hours ago, past the hour a chat's session is kept.
    const long = new Date(Date.now() - 3 * 3600_000);
    const session = "0b5f6e1c-6d1f-4a51-9a3a-2f1e7c1d2b3a";
    const earlier = await runIn(fx, row.channelId, row.rootMessageId, {
      status: "done",
      brainSessionId: session,
      createdAt: long,
      finishedAt: long,
      updatedAt: long,
    });
    await rememberCodeSessionCli(f.db, earlier);
    const [kept] = await f.db.select().from(schema.codeSessions).where(eq(schema.codeSessions.id, opened.id));
    expect(kept?.claudeSessionId).toBe(session);
    const [proj] = await f.db.select().from(schema.codeProjects).where(eq(schema.codeProjects.id, projectId));
    expect(proj?.claudeSessionId).toBe(session);

    const [agent] = await f.db.select().from(schema.agents).where(eq(schema.agents.id, f.agent.id));
    if (!agent) throw new Error("no agent");
    const run = await runIn(fx, row.channelId, row.rootMessageId);
    const plan = await resolveBrain({ db: f.db }, agent, run, row.rootMessageId, { codeSession: context });
    expect(plan.session).toMatchObject({
      id: session,
      machineId,
      cwd: row.worktreePath,
      codeSession: true,
      timeoutMs: 900_000,
      allow: ["Bash(npm run build)"],
    });

    // A session of no project keeps a chat's hour.
    await f.db.update(schema.codeSessions).set({ codeProjectId: null }).where(eq(schema.codeSessions.id, opened.id));
    const plain = await codeSessionContext(f.db, f.org.id, row.channelId, f.agent.id);
    expect(plain?.cli).toBeUndefined();
    const next = await runIn(fx, row.channelId, row.rootMessageId);
    const fresh = await resolveBrain({ db: f.db }, agent, next, row.rootMessageId, { codeSession: plain });
    expect(fresh.session?.id).not.toBe(session);
    expect(fresh.session?.timeoutMs).toBeUndefined();
  });
});

describe("followed live as stream-json", () => {
  test("the CLI's own calls carry their line, in the worktree's paths, and what they came to (ADR 0296)", () => {
    const run = runStream("r1", "s1", ".worktrees/c-1");
    const started = streamJsonOf(run, {
      type: "tool_started",
      id: "e1",
      name: "Edit",
      input: { file_path: ".worktrees/c-1/src/App.tsx", old_string: "a", new_string: "a\nb" },
    });
    expect(started).toMatchObject({
      message: { content: [{ type: "tool_use", cli: { verb: "edit", target: "src/App.tsx" } }] },
    });
    const ended = streamJsonOf(run, {
      type: "tool_call",
      id: "e1",
      name: "Edit",
      input: {},
      executed: { content: "The file was updated" },
    });
    expect(ended).toMatchObject({
      message: { content: [{ type: "tool_result", is_error: false, cli: { verb: "edit", meta: { added: 1 } } }] },
    });
    streamJsonOf(run, { type: "tool_started", id: "b1", name: "Bash", input: { command: "npm run build" } });
    const failed = streamJsonOf(run, {
      type: "tool_call",
      id: "b1",
      name: "Bash",
      input: { command: "npm run build" },
      executed: { content: "Exit code 1\nerror TS2339", isError: true },
    });
    expect(failed).toMatchObject({
      message: { content: [{ type: "tool_result", is_error: true, cli: { verb: "run", target: "npm run build" } }] },
    });
    // The workspace's own tools have no line: nothing of their input goes out.
    const ours = streamJsonOf(run, { type: "tool_started", id: "t9", name: "search_messages", input: { q: "x" } });
    expect(JSON.stringify(ours)).not.toContain("cli");
  });

  test("a run's brain events as Claude Code's lines; ours by name only", () => {
    const run = runStream("r1", "s1");
    expect(streamJsonOf(run, { type: "text_delta", text: "Hi" })).toEqual({
      type: "assistant",
      run_id: "r1",
      session_id: "s1",
      partial: true,
      message: { content: [{ type: "text", text: "Hi" }] },
    });
    expect(
      streamJsonOf(run, { type: "tool_started", id: "t1", name: "Edit", input: { file_path: "src/App.tsx" } }),
    ).toMatchObject({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "src/App.tsx" } }] },
    });
    expect(
      streamJsonOf(run, { type: "tool_call", id: "t1", name: "Edit", input: {}, executed: { content: "ok" } }),
    ).toMatchObject({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false }] },
    });
    // One of the workspace's tools: its input and result stay on the server.
    const ours = streamJsonOf(run, { type: "tool_started", id: "t2", name: "search_messages", input: { q: "x" } });
    expect(ours).toMatchObject({ message: { content: [{ type: "tool_use", name: "search_messages" }] } });
    expect(JSON.stringify(ours)).not.toContain('"q"');
    const result = streamJsonOf(run, {
      type: "tool_call",
      id: "t2",
      name: "search_messages",
      input: {},
      executed: { content: "secret", isError: true },
    });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(streamJsonOf(run, { type: "usage", input: 10, output: 5, source: "plan" })).toBeNull();
    expect(streamJsonOf(run, { type: "done", text: "Done.", session: { id: "s2" } })).toEqual({
      type: "result",
      subtype: "success",
      run_id: "r1",
      session_id: "s2",
      is_error: false,
      status: "done",
      result: "Done.",
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    // Its end already told: the run's own end adds nothing.
    expect(finishedLine(run, { status: "done" })).toBeNull();
    const stopped = runStream("r2");
    expect(finishedLine(stopped, { status: "waiting_approval" })).toBeNull();
    expect(finishedLine(stopped, { status: "canceled", errorCode: "run.canceled", error: "Stopped" })).toMatchObject({
      type: "result",
      subtype: "canceled",
      is_error: true,
    });
  });

  test("whoever reads the session follows its agent's run from its start to its end", async () => {
    f = await setup();
    const { machineId, projectId } = await project(f);
    const { hub } = worktreeComputer(f);
    const deps = { db: f.db, pubsub: f.pubsub, hub, postRequest: async () => {} };
    const opened = await openCodeProjectSession(deps, f.owner.id, f.org.id, projectId, { text: "Add a login page" });
    const [row] = await f.db.select().from(schema.codeSessions).where(eq(schema.codeSessions.id, opened.id));
    if (!row) throw new Error("no session");
    const run = await runIn(f, row.channelId, row.rootMessageId, { brainSessionId: "s-9" });

    const lines: CodeStreamEvent[] = [];
    const stop = new AbortController();
    const following = followCodeSession(
      { db: f.db, pubsub: f.pubsub },
      f.owner.id,
      f.org.id,
      opened.id,
      (e) => lines.push(e),
      stop.signal,
    );
    const fx = f;
    // The run going on now is followed from the start.
    await until(() => lines.length > 0, "the run's first line");
    expect(lines[0]).toMatchObject({ type: "system", subtype: "init", run_id: run.id, session_id: "s-9" });
    const brain = (event: unknown) =>
      fx.pubsub.publish(brainTopic(run.id), { type: "brain.event", machineId, event } as never);
    await brain({ type: "tool_started", id: "t1", name: "Bash", input: { command: "npm run build" } });
    await brain({ type: "tool_call", id: "t1", name: "Bash", input: {}, executed: { content: "built" } });
    // Another computer never speaks for it.
    await fx.pubsub.publish(brainTopic(run.id), {
      type: "brain.event",
      machineId: "00000000-0000-0000-0000-000000000000",
      event: { type: "text_delta", text: "nope" },
    } as never);
    await fx.pubsub.publish(channelTopic(row.channelId), {
      type: "run.finished",
      channelId: row.channelId,
      threadId: row.rootMessageId,
      agentId: fx.agent.id,
      runId: run.id,
      status: "failed",
      error: "timeout",
      errorCode: "run.failed",
    } as never);
    await until(() => lines.some((l) => l.type === "result"), "the run's end");
    stop.abort();
    await following;
    expect(lines.map((l) => l.type)).toEqual(["system", "assistant", "user", "result"]);
    expect(lines[3]).toMatchObject({ subtype: "error", is_error: true, status: "failed" });
    expect(JSON.stringify(lines)).not.toContain("nope");
  });

  test("someone outside the session's conversation follows nothing", async () => {
    f = await setup();
    const { projectId } = await project(f);
    const deps = { db: f.db, pubsub: f.pubsub, postRequest: async () => {} };
    const opened = await openCodeProjectSession(deps, f.owner.id, f.org.id, projectId, { text: "Add a login page" });
    const { addMember } = await import("./fixtures");
    const member = await addMember(f.db, f.org.id, "member");
    await expect(
      followCodeSession(
        { db: f.db, pubsub: f.pubsub },
        member.id,
        f.org.id,
        opened.id,
        () => {},
        new AbortController().signal,
      ),
    ).rejects.toBeDefined();
  });
});
