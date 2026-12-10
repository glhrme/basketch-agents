import type { MachineCaller } from "@agenteschat/engine";
import {
  APPLY_DESIGN_TEXT,
  addCodeSessionDevice,
  applyCodeSessionDesign,
  archiveCodeSession,
  CODE_CONVERSATION_TITLE_MAX,
  CODE_SESSION_COMMANDS_MAX,
  CODE_SESSION_CONVERSATIONS_MAX,
  CODE_SESSION_DEVICES_MAX,
  type CodeSessionDeps,
  codeSessionCommands,
  codeSessionCommitDiff,
  codeSessionDesign,
  codeSessionDiff,
  codeSessionFile,
  codeSessionFiles,
  codeSessionGit,
  codeSessionGitLog,
  codeSessionLink,
  codeSessionTerminals,
  codeStartOptions,
  createCodeConversation,
  createCodeSession,
  endCodeSessionTerminal,
  followCodeSession,
  getCodeSession,
  keepCodeSuggestionHere,
  listCodeProjectSessions,
  listCodeSessions,
  openCodeProjectSession,
  openCodeSuggestion,
  postPersonMessage,
  removeCodeSessionDevice,
  renameCodeConversation,
  renameCodeSession,
  requireCodeSession,
  retryCodeSession,
  saveCodeSessionDesign,
  saveCodeSessionFile,
  setCodeConversationClosed,
  startCodePreview,
  stopCodePreview,
} from "@agenteschat/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { streamSSE } from "hono/streaming";
import { type AppDeps, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";

const tags = ["Code"];

/** A phone the session shows (ADR 0215 §18), with whether the reader may watch it there. */
const CodeSessionDevice = z
  .object({
    phoneId: z.uuid(),
    addedBy: z.object({ type: z.enum(["person", "agent"]), id: z.string() }).openapi({
      description: "Who put it in the session: a person, or the session's agent, which adds a phone it uses there.",
    }),
    at: z.string(),
    watch: z.boolean().openapi({
      description: "This reader may watch it here: their own permission, or the session's.",
    }),
  })
  .openapi("CodeSessionDevice");

/** Who changes the session's worktree now (ADR 0215 §15): a turn in one of its conversations, or a task. */
const CodeSessionWriter = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("conversation"),
      n: z.number().int().openapi({ description: "Its conversation: 1 for the session's main one." }),
      threadId: z.uuid().openapi({ description: "That conversation's root." }),
      waits: z
        .enum(["approval", "input"])
        .nullable()
        .openapi({ description: "The turn waits on a person: their approval, or what it asked them." }),
      runId: z.uuid(),
    }),
    z.object({
      kind: z.literal("task"),
      n: z.number().int(),
      threadId: z.uuid(),
      taskId: z.uuid(),
      title: z.string(),
      queued: z.boolean().openapi({ description: "Still waiting in the computer's line." }),
    }),
  ])
  .openapi("CodeSessionWriter");

/** One of the session's conversations (ADR 0215 §16): a thread of its own in the same worktree and branch. */
const CodeConversation = z
  .object({
    rootId: z.uuid().openapi({ description: "Its thread's root: what is sent there goes to the session's agent." }),
    n: z.number().int().openapi({ description: "1 for the session's main one, then in the order they opened." }),
    createdBy: z.string().nullable(),
    createdAt: z.string(),
    work: z.enum(["working", "waiting", "idle"]).openapi({
      description: "What it is doing now: a live run in it, something there waiting on you, or nothing.",
    }),
    title: z.string().nullable().openapi({
      description: "Its name: a person's, or the one its thread's assessment wrote. Null until it has one.",
    }),
    firstLine: z.string().nullable().openapi({
      description: "Its first message from a person, as one short line: what to call it until it has a title.",
    }),
    closed: z.boolean().openapi({ description: "Closed by someone: off the tabs, kept to open again." }),
  })
  .openapi("CodeConversation");

/** One command the session's agent ran (ADR 0215 §4): its CLI's own call, as its run keeps it. */
const CodeCommand = z
  .object({
    id: z
      .string()
      .openapi({ description: "Its call's id: the live events (`agent.step`, `agent.tool.output`) name it." }),
    runId: z.uuid(),
    threadId: z.uuid().nullable().openapi({ description: "Its conversation's root." }),
    command: z.string(),
    ok: z.boolean(),
    meta: z
      .object({
        added: z.number().int().optional(),
        removed: z.number().int().optional(),
        found: z.number().int().optional(),
        files: z.number().int().optional(),
        passed: z.number().int().optional(),
        failed: z.number().int().optional(),
        exit: z.number().int().optional(),
      })
      .optional()
      .openapi({ description: "What it came to: tests passed and failed, a failed command's exit code." }),
    output: z.string().optional().openapi({ description: "The start of what it printed, masked." }),
    ms: z.number().int().optional(),
    at: z.string().openapi({ description: "When it ended." }),
  })
  .openapi("CodeCommand");

const CodeSession = z
  .object({
    id: z.uuid(),
    channelId: z.uuid().openapi({ description: "The session's conversation (a channel of kind `code`)." }),
    rootId: z.uuid().openapi({ description: "Its root message: the session is that thread's replies." }),
    title: z.string(),
    repo: z.string().openapi({ description: "`owner/name`." }),
    branch: z.string().nullable(),
    baseBranch: z.string().nullable(),
    baseFrom: z.enum(["remote", "remote_cached", "checkout"]).nullable().openapi({
      description:
        "What its worktree started from (ADR 0215 §3): the remote's newest `baseBranch` (`remote`), the one last fetched from it when the remote couldn't be reached (`remote_cached`), or the checkout's own branch (`checkout`). Null while that isn't known: before the worktree is ready, on a computer older than protocol 107, for a local project.",
    }),
    agentId: z.uuid(),
    machineId: z.uuid().nullable(),
    worktree: z.object({
      state: z.enum(["preparing", "ready", "failed", "removed"]),
      error: z.string().nullable(),
      errorCode: z
        .enum(["github_access"])
        .nullable()
        .openapi({ description: "A known failure the apps say in the person's words: no GitHub access here." }),
    }),
    local: z.boolean().openapi({ description: "A project only on the agent's computer (no remote)." }),
    codeProjectId: z.uuid().nullable().openapi({
      description: "The project it was opened on (ADR 0295): its worktree is made from the project's folder.",
    }),
    claudeSessionId: z.string().nullable().openapi({
      description: "The coding CLI's session its first conversation last ran in, resumed on its next turn (ADR 0295).",
    }),
    pr: z.object({ number: z.number().int(), url: z.string().nullable() }).nullable(),
    stat: z.object({
      files: z.number().int(),
      added: z.number().int(),
      removed: z.number().int(),
      at: z.string().nullable(),
    }),
    plan: z
      .object({
        items: z.array(z.object({ title: z.string(), status: z.enum(["todo", "doing", "done"]) })),
        at: z.string(),
      })
      .nullable()
      .openapi({
        description: "The plan its CLI keeps (Claude Code's TodoWrite), pinned on top; null until it keeps one.",
      }),
    work: z.enum(["preparing", "failed", "working", "waiting", "idle"]).openapi({
      description: "What it is doing now: its worktree being prepared or failed, a live run, waiting on you, or idle.",
    }),
    createdBy: z.string().nullable(),
    createdAt: z.string(),
    lastAt: z.string(),
    from: z
      .object({
        channelId: z.uuid(),
        messageId: z.uuid(),
        threadId: z.uuid().nullable(),
        kind: z.enum(["dm", "channel"]),
        name: z.string().openapi({ description: "The agent's name for a DM, else the channel's." }),
      })
      .optional()
      .openapi({
        description: "The conversation it was opened from (a suggestion there), on the session's own read only.",
      }),
    conversations: z.array(CodeConversation).optional().openapi({
      description: "Its conversations, the main one first (ADR 0215 §16), on the session's own read only.",
    }),
    writer: CodeSessionWriter.nullable()
      .optional()
      .openapi({ description: "Who changes its files now (ADR 0215 §15), null: nobody; on its own read only." }),
    devices: z.array(CodeSessionDevice).optional().openapi({
      description:
        "The phones it shows, in the order they were added (ADR 0215 §18), on the session's own read only (never the list).",
    }),
    savesOnClose: z.boolean().optional().openapi({
      description:
        "Closing it keeps what wasn't committed on its computer (ADR 0215 §17, protocol 107), on the session's own read only.",
    }),
  })
  .openapi("CodeSession");

const SessionParams = OrgParams.extend({ sessionId: z.uuid() });
/** A session's event stream (ADR 0295) says something at least this often, so no proxy closes it as idle. */
const SSE_KEEPALIVE_MS = 20_000;
const MessageParams = OrgParams.extend({ messageId: z.uuid() });
const DeviceParams = SessionParams.extend({ phoneId: z.uuid() });
const ConversationParams = SessionParams.extend({ rootId: z.uuid() });
const TerminalParams = SessionParams.extend({
  terminalId: z
    .string()
    .min(1)
    .max(64)
    .openapi({ description: "The terminal's `id`, as the session's list gives it." }),
});

/** A code project's session's dev server and the page that shows it (ADR 0296). */
const CodePreview = z
  .object({
    state: z.enum(["running", "stopped"]),
    port: z.number().int().openapi({ description: "The project's dev server port on the agent's computer." }),
    command: z.string().nullable().openapi({ description: "What the computer runs, when it started it." }),
    url: z.string().nullable().openapi({
      description:
        "The preview's page on its own origin, with a ticket for an hour; null where the server has no `CODE_PREVIEW_ORIGIN` (the agent's screen shows it) or while it is stopped.",
    }),
  })
  .openapi("CodePreview");

/** A session's terminals on its computer and the caps they count against (ADR 0215 §4). */
const CodeTerminals = z
  .object({
    supported: z.boolean().openapi({
      description:
        "Its computer counts terminals by session and lists them (protocol 107), and its agent still uses that computer. False: everything else here is empty.",
    }),
    open: z.number().int().openapi({ description: "The session's terminals open now." }),
    max: z.number().int().openapi({ description: "The most the session may have open." }),
    computer: z.object({ open: z.number().int(), max: z.number().int() }).openapi({
      description: "Every terminal open on the computer, any agent's, and the most it takes.",
    }),
    terminals: z.array(
      z.object({
        id: z.string().openapi({ description: "What closing it takes." }),
        n: z.number().int().openapi({ description: "Its number in the session, kept while it lives." }),
        mine: z.boolean().openapi({ description: "You opened it." }),
        keep: z.string().nullable().openapi({ description: "Only on your own: the name your app opened it with." }),
        by: z
          .object({ id: z.string(), name: z.string() })
          .nullable()
          .openapi({ description: "Who opened it; null when nothing says, or they left the workspace." }),
        watched: z.boolean().openapi({ description: "Someone has it on screen now." }),
        openedAt: z.string(),
      }),
    ),
  })
  .openapi("CodeTerminals");

/** A code session as a milestone notice in the conversation it came from shows it (ADR 0215 §11). */
const CodeSessionLink = z
  .object({
    sessionId: z.uuid(),
    title: z.string(),
    repo: z.string(),
    local: z.boolean(),
    agentId: z.uuid(),
    state: z.enum(["open", "pr", "merged", "closed"]).openapi({
      description: "`pr`: its pull request is open; `merged`: that pull request was merged; `closed`: it was closed.",
    }),
    pr: z.object({ number: z.number().int(), url: z.string().nullable() }).nullable(),
    stat: z.object({
      files: z.number().int(),
      added: z.number().int(),
      removed: z.number().int(),
      at: z.string().nullable(),
    }),
    member: z
      .boolean()
      .openapi({ description: "You take part in the session and it is still open, so its link opens it." }),
  })
  .openapi("CodeSessionLink");

const CodeSuggestion = z
  .object({
    id: z.string(),
    agentId: z.uuid(),
    repo: z.string(),
    title: z.string(),
    request: z.string().openapi({ description: "The person's words the session starts with." }),
    requestMessageId: z.uuid(),
    askerId: z.string().openapi({ description: "The person who asked: the one who decides." }),
    status: z.enum(["pending", "opening", "opened", "here"]),
    sessionId: z.uuid().optional(),
    by: z.string().optional(),
    at: z.string().optional(),
  })
  .openapi("CodeSuggestion");

const CodeDiff = z
  .object({
    scope: z.enum(["base", "uncommitted", "commit"]),
    base: z.object({ branch: z.string().nullable(), sha: z.string().nullable() }),
    files: z.array(
      z.object({
        path: z.string(),
        patch: z.string(),
        added: z.number().int(),
        removed: z.number().int(),
        untracked: z.boolean().optional(),
      }),
    ),
    added: z.number().int(),
    removed: z.number().int(),
    truncated: z.boolean(),
  })
  .openapi("CodeDiff");

const CodeGit = z
  .object({
    uncommitted: z.number().int(),
    ahead: z.number().int(),
    upstream: z.boolean(),
    local: z.boolean(),
    pr: z.object({ number: z.number().int(), url: z.string().nullable() }).nullable(),
    next: z.enum(["commit", "push", "pr", "merge"]).nullable(),
  })
  .openapi("CodeGit");

const ChangeStatus = z.enum(["modified", "added", "deleted", "renamed", "untracked"]);

const CodeGitLog = z
  .object({
    branch: z.string().nullable(),
    base: z.object({ branch: z.string().nullable(), sha: z.string().nullable() }),
    changes: z.array(
      z.object({
        path: z.string(),
        from: z.string().optional().openapi({ description: "Where a renamed file was." }),
        status: ChangeStatus,
        added: z.number().int().nullable(),
        removed: z.number().int().nullable(),
      }),
    ),
    changesMore: z.boolean(),
    commits: z.array(
      z.object({
        sha: z.string(),
        short: z.string(),
        subject: z.string(),
        author: z.string(),
        at: z.string(),
        files: z.number().int(),
        added: z.number().int(),
        removed: z.number().int(),
      }),
    ),
    more: z.boolean().openapi({ description: "More commits than listed." }),
  })
  .openapi("CodeGitLog");

const CodeFiles = z
  .object({
    paths: z.array(z.string()),
    truncated: z.boolean(),
    changes: z.array(z.object({ path: z.string(), status: ChangeStatus })),
  })
  .openapi("CodeFiles");

const CodeFile = z
  .object({
    path: z.string(),
    state: z.enum(["ok", "binary", "missing", "ignored", "secret", "outside"]),
    content: z.string(),
    size: z.number().int(),
    truncated: z.boolean(),
    rev: z
      .string()
      .openapi({ description: "What it holds, as git's blob hash: a save sends the one it started from." }),
  })
  .openapi("CodeFile");

const CodeDesign = z
  .object({
    path: z.literal(".ui-canvas/current-spec.json"),
    state: z.enum(["ok", "missing", "invalid"]),
    spec: z
      .record(z.string(), z.unknown())
      .nullable()
      .openapi({ description: "The spec (`version` 1, `@agenteschat/ui/design/spec`), when the file holds one." }),
    error: z.string().nullable().openapi({ description: "Why the file isn't a spec this reads." }),
    rev: z.string().openapi({ description: "The file's git blob hash, empty while it is missing." }),
  })
  .openapi("CodeDesign");

/**
 * Code sessions (ADR 0215): a request worked on in its own git worktree on the agent's computer, with its own
 * conversation. The conversation itself goes through the chat's routes (`…/channels/{channelId}/messages` with the
 * root as the thread); these routes open, list, rename and close sessions, open more conversations in them (§16), add
 * and take out their phones (§18), list and close their terminals (§4), read git in their worktree, and read the
 * session a milestone notice in another conversation names (§11).
 */
/** No computers on this server (tests, a worker): every computer reads offline. */
const unreachableHub: Pick<MachineCaller, "call" | "status"> = {
  status: async () => null,
  call: (() => Promise.reject(new Error("No computers here"))) as MachineCaller["call"],
};

export function codeSessionRoutes(deps: AppDeps) {
  const { db, adapters } = deps;
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const sessions = (): CodeSessionDeps => ({
    db,
    pubsub: adapters.pubsub,
    hub: deps.extras?.sandbox?.machines?.hub ?? null,
    git: deps.extras?.sandbox?.git ?? null,
    ...(deps.log ? { log: deps.log } : {}),
  });
  // A session opened by `userId`: its request goes in as their own message, through the chat's path.
  const openingAs = (userId: string, orgId: string) => ({
    ...sessions(),
    postRequest: (channelId: string, rootId: string, text: string) =>
      postPersonMessage(
        {
          db,
          pubsub: adapters.pubsub,
          judge: deps.extras?.context?.judge,
          talker: deps.extras?.talker,
          gifs: adapters.gifs,
        },
        userId,
        orgId,
        channelId,
        { body: text, threadId: rootId },
      ),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions",
      tags,
      security,
      summary: "The code sessions I take part in, most recent activity first",
      request: { params: OrgParams },
      responses: { 200: json(z.object({ sessions: z.array(CodeSession) })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json({ sessions: await listCodeSessions(db, c.get("user").id, orgId) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/start",
      tags,
      security,
      summary: "Where a session can start: the agents that think on a computer, with the repositories each may use",
      request: { params: OrgParams },
      responses: {
        200: json(
          z.object({
            agents: z.array(
              z.object({
                agentId: z.uuid(),
                repos: z.array(z.string()),
                any: z.boolean().openapi({ description: "Its list allows repositories it doesn't name." }),
              }),
            ),
          }),
        ),
        ...errors,
      },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      return c.json(await codeStartOptions(db, c.get("user").id, orgId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-sessions",
      tags,
      security,
      summary: "Opens a code session: its conversation now, its worktree on the agent's computer right after",
      request: {
        params: OrgParams,
        body: {
          content: {
            "application/json": {
              schema: z.object({
                agentId: z.uuid(),
                repo: z
                  .string()
                  .min(1)
                  .max(200)
                  .openapi({ description: "`owner/name` on GitHub, or a name for a project on the agent's computer." }),
                text: z.string().min(1).max(20_000).openapi({ description: "The request: the first message." }),
              }),
            },
          },
        },
      },
      responses: { 201: json(CodeSession), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const user = c.get("user");
      const session = await createCodeSession(openingAs(user.id, orgId), user.id, orgId, c.req.valid("json"));
      deps.wakeWorkers?.();
      return c.json(session, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-sessions/suggestions/{messageId}/open",
      tags,
      security,
      summary: "Opens the session an agent suggested in the chat (ADR 0215 §11): only the person who asked",
      description:
        "The session starts with the asker's own words and the suggestion's title, and remembers the conversation it came from. The reply's card says it was opened (`code.suggestion`).",
      request: { params: MessageParams },
      responses: { 201: json(CodeSession), ...errors },
    }),
    async (c) => {
      const { orgId, messageId } = c.req.valid("param");
      const user = c.get("user");
      const session = await openCodeSuggestion(openingAs(user.id, orgId), user.id, orgId, messageId);
      deps.wakeWorkers?.();
      return c.json(session, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-sessions/suggestions/{messageId}/here",
      tags,
      security,
      summary: "Keeps a suggested session's work in the chat: the agent is told to go on there",
      request: { params: MessageParams },
      responses: { 200: json(z.object({ suggestion: CodeSuggestion })), ...errors },
    }),
    async (c) => {
      const { orgId, messageId } = c.req.valid("param");
      const suggestion = await keepCodeSuggestionHere(
        { db, pubsub: adapters.pubsub },
        c.get("user").id,
        orgId,
        messageId,
      );
      deps.wakeWorkers?.();
      return c.json({ suggestion }, 200);
    },
  );

  // Before `/code-sessions/{sessionId}`: `links` is not a session's id.
  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/links/{messageId}",
      tags,
      security,
      summary: "The code session a milestone notice names, as it stands now (ADR 0215 §11)",
      description:
        "A notice the session's agent left in the conversation the session was opened from: its pull request opened or merged, or the session closed. For whoever reads that conversation; 404 for anyone else, and for any other message.",
      request: { params: MessageParams },
      responses: { 200: json(CodeSessionLink), ...errors },
    }),
    async (c) => {
      const { orgId, messageId } = c.req.valid("param");
      return c.json(await codeSessionLink(db, c.get("user").id, orgId, messageId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/{sessionId}",
      tags,
      security,
      summary: "One code session",
      description:
        "Besides what the list gives: where it was opened from, its conversations, who changes its files now, its phones, and whether closing it keeps what wasn't committed.",
      request: { params: SessionParams },
      responses: { 200: json(CodeSession), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(await getCodeSession(db, c.get("user").id, orgId, sessionId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/code-sessions/{sessionId}",
      tags,
      security,
      summary: "Renames a code session",
      request: {
        params: SessionParams,
        body: { content: { "application/json": { schema: z.object({ title: z.string().min(1).max(120) }) } } },
      },
      responses: { 200: json(CodeSession), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      const { title } = c.req.valid("json");
      return c.json(await renameCodeSession(sessions(), c.get("user").id, orgId, sessionId, title), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/retry",
      tags,
      security,
      summary: "Prepares a failed session's worktree again",
      request: { params: SessionParams },
      responses: { 200: json(CodeSession), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      const session = await retryCodeSession(sessions(), c.get("user").id, orgId, sessionId);
      deps.wakeWorkers?.();
      return c.json(session, 200);
    },
  );

  /**
   * Answers once the session is out of everyone's list; its work ends in the background (`closeCodeSessionWork`), and
   * its worktree leaves the computer with what wasn't committed kept there (ADR 0215 §17).
   */
  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/code-sessions/{sessionId}",
      tags,
      security,
      summary: "Closes a code session: out of the list at once, its worktree removed from the computer after",
      description:
        "Its runs and tasks stop, then its worktree leaves the computer with what wasn't committed kept there (ADR 0215 §17): one commit outside the branch, never pushed, on a computer at protocol 107 or later; when that can't be kept, the worktree stays. The branch stays. Who opened it, or an admin.",
      request: { params: SessionParams },
      responses: { 204: { description: "Closed" }, ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      await archiveCodeSession(sessions(), c.get("user").id, orgId, sessionId);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/diff",
      tags,
      security,
      summary:
        "The session's change, read with git in its worktree: since its base, only what isn't committed, or one commit",
      request: {
        params: SessionParams,
        query: z.object({
          scope: z.enum(["base", "uncommitted", "commit"]).default("base"),
          sha: z
            .string()
            .regex(/^[0-9a-f]{7,40}$/)
            .optional()
            .openapi({ description: "The commit, with `scope=commit`." }),
        }),
      },
      responses: { 200: json(CodeDiff), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      const { scope, sha } = c.req.valid("query");
      const user = c.get("user").id;
      if (scope === "commit")
        return c.json(await codeSessionCommitDiff(sessions(), user, orgId, sessionId, sha ?? ""), 200);
      return c.json(await codeSessionDiff(sessions(), user, orgId, sessionId, scope), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/git/log",
      tags,
      security,
      summary: "The Git tab: what isn't committed, and the branch's commits since the session's base",
      request: { params: SessionParams },
      responses: { 200: json(CodeGitLog), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(await codeSessionGitLog(sessions(), c.get("user").id, orgId, sessionId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/files",
      tags,
      security,
      summary: "The Files tab: the worktree's files git doesn't ignore, and which of them changed",
      request: { params: SessionParams },
      responses: { 200: json(CodeFiles), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(await codeSessionFiles(sessions(), c.get("user").id, orgId, sessionId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/file",
      tags,
      security,
      summary: "One file of the worktree (never one git ignores, a `.env` file or a link out of it)",
      request: {
        params: SessionParams,
        query: z.object({ path: z.string().min(1).max(1024).openapi({ description: "Relative to the worktree." }) }),
      },
      responses: { 200: json(CodeFile), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      const { path } = c.req.valid("query");
      return c.json(await codeSessionFile(sessions(), c.get("user").id, orgId, sessionId, path), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/file",
      tags,
      security,
      summary:
        "Saves one file of the worktree, as its agent (409 `code_session.file_changed` when it changed since `rev`)",
      request: {
        params: SessionParams,
        body: {
          content: {
            "application/json": {
              schema: z.object({
                path: z.string().min(1).max(1024).openapi({ description: "Relative to the worktree." }),
                content: z.string().max(600_000),
                rev: z.string().max(64).openapi({ description: "The `rev` the file was read with." }),
                overwrite: z.boolean().optional().openapi({ description: "Save even if it changed since `rev`." }),
              }),
            },
          },
        },
      },
      responses: { 200: json(CodeFile), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(
        await saveCodeSessionFile(sessions(), c.get("user").id, orgId, sessionId, c.req.valid("json")),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/git",
      tags,
      security,
      summary: "Where the session's git stands, and the next step its button offers",
      request: { params: SessionParams },
      responses: { 200: json(CodeGit), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(await codeSessionGit(sessions(), c.get("user").id, orgId, sessionId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/commands",
      tags,
      security,
      summary: "The commands the session's agent ran lately, oldest first (ADR 0215 §4)",
      description: `Its CLI's own commands in every conversation of the session, the newest ${CODE_SESSION_COMMANDS_MAX}, each with the start of what it printed (masked). The ones running now come as live events in the session's conversation.`,
      request: { params: SessionParams },
      responses: { 200: json(z.object({ commands: z.array(CodeCommand) })), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(await codeSessionCommands(sessions().db, c.get("user").id, orgId, sessionId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/conversations",
      tags,
      security,
      summary: "Opens another conversation in the session (ADR 0215 §16), in the same worktree and branch",
      description: `Numbered from 2, with a root never shown: what is sent in its thread goes to the session's agent. Whoever may post in the session, once its worktree is ready (409 \`code_session.not_ready\`); at most ${CODE_SESSION_CONVERSATIONS_MAX} (409 \`code_session.too_many_conversations\`, with \`max\`).`,
      request: { params: SessionParams },
      responses: { 201: json(z.object({ rootId: z.uuid(), n: z.number().int() })), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(await createCodeConversation(sessions(), c.get("user").id, orgId, sessionId), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/conversations/{rootId}",
      tags,
      security,
      summary: "Names one of the session's conversations (ADR 0215 §16)",
      description: `Its thread's title, a person's: the thread's assessment never writes over it, and an empty one gives it the name again. Whoever may post in the session; at most ${CODE_CONVERSATION_TITLE_MAX} characters (400 \`thread.title_too_long\`).`,
      request: {
        params: ConversationParams,
        body: { content: { "application/json": { schema: z.object({ title: z.string().max(400) }) } } },
      },
      responses: { 204: { description: "Named" }, ...errors },
    }),
    async (c) => {
      const { orgId, sessionId, rootId } = c.req.valid("param");
      const { title } = c.req.valid("json");
      await renameCodeConversation(sessions(), c.get("user").id, orgId, sessionId, rootId, title);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/conversations/{rootId}/close",
      tags,
      security,
      summary: "Closes one of the session's added conversations (ADR 0215 §16)",
      description:
        "Off the tabs for everyone, its messages kept; a person's reply there opens it again. The main one closes with the session (409 `code_session.main_conversation`). With its agent at work there, 409 `code_session.conversation_working` unless `stop` stops that work first. Whoever may post in the session.",
      request: {
        params: ConversationParams,
        body: {
          required: false,
          content: { "application/json": { schema: z.object({ stop: z.boolean().optional() }) } },
        },
      },
      responses: { 204: { description: "Closed" }, ...errors },
    }),
    async (c) => {
      const { orgId, sessionId, rootId } = c.req.valid("param");
      const body = (await c.req.json().catch(() => ({}))) as { stop?: unknown };
      await setCodeConversationClosed(sessions(), c.get("user").id, orgId, sessionId, rootId, true, {
        stop: body.stop === true,
      });
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/conversations/{rootId}/open",
      tags,
      security,
      summary: "Opens a closed conversation of the session again (ADR 0215 §16)",
      request: { params: ConversationParams },
      responses: { 204: { description: "Open" }, ...errors },
    }),
    async (c) => {
      const { orgId, sessionId, rootId } = c.req.valid("param");
      await setCodeConversationClosed(sessions(), c.get("user").id, orgId, sessionId, rootId, false);
      return c.body(null, 204);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/devices",
      tags,
      security,
      summary: "Adds a phone to the session (ADR 0215 §18), for its agent to work on and its people to watch",
      description: `For someone the session's agent answers, with the phone theirs to use or allowed for the session already (403 \`code_session.device_not_allowed\`); a phone no longer in the workspace is 404 \`code_session.device_gone\`. Added by its owner, it is allowed for the session too while the session is open. At most ${CODE_SESSION_DEVICES_MAX} phones (409 \`code_session.devices_full\`, with \`max\`).`,
      request: {
        params: SessionParams,
        body: { content: { "application/json": { schema: z.object({ phoneId: z.uuid() }) } } },
      },
      responses: { 200: json(CodeSession), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      const { phoneId } = c.req.valid("json");
      return c.json(await addCodeSessionDevice(sessions(), c.get("user").id, orgId, sessionId, phoneId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/devices/{phoneId}",
      tags,
      security,
      summary: "Takes a phone out of the session: its agent doesn't add it back by using it (ADR 0215 §18)",
      description:
        "Taken out by its owner, the session's permission for it ends too, whether the session still shows it or not. Idempotent: a phone it doesn't show stays out.",
      request: { params: DeviceParams },
      responses: { 200: json(CodeSession), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId, phoneId } = c.req.valid("param");
      return c.json(await removeCodeSessionDevice(sessions(), c.get("user").id, orgId, sessionId, phoneId), 200);
    },
  );

  // ADR 0296: the session's preview, on its own origin.
  const previews = () => ({
    db,
    hub: deps.extras?.sandbox?.machines?.hub ?? unreachableHub,
    secret: deps.config.AGENTES_SECRET,
    origin: deps.config.CODE_PREVIEW_ORIGIN ?? null,
  });

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/preview",
      tags,
      security,
      summary: "Starts the session's dev server, unless it runs, and answers the page that shows it (ADR 0296)",
      description:
        "A code project's session (409 `code_preview.not_project`), for a reader who may drive its agent's computer: the computer runs the worktree's own `dev` script on the project's port as the agent (its packages installed first when they are missing) and answers once the port does, up to three minutes. Another session of the project that had the port gives it up. 409 `code_preview.failed` (with why and the end of its log), `code_preview.busy` (another program holds the port), `code_preview.commands_off`, `code_preview.not_ready`, `code_preview.moved`, `code_preview.offline`, `code_preview.runner_outdated`. Asked again, it answers a fresh ticket.",
      request: { params: SessionParams },
      responses: { 200: json(CodePreview), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(await startCodePreview(previews(), c.get("user").id, orgId, sessionId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/preview",
      tags,
      security,
      summary: "Stops the session's dev server, when its computer started one (ADR 0296)",
      description: "Who may start it. Idempotent: a stopped one stays stopped.",
      request: { params: SessionParams },
      responses: { 200: json(CodePreview), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(await stopCodePreview(previews(), c.get("user").id, orgId, sessionId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/design",
      tags,
      security,
      summary: "The session's design: `.ui-canvas/current-spec.json` in its worktree (ADR 0297)",
      description:
        "A code project's session (409 `code_design.not_project`) whose worktree is ready (`code_design.not_ready`), for whoever reads it.",
      request: { params: SessionParams },
      responses: { 200: json(CodeDesign), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(await codeSessionDesign(sessions(), c.get("user").id, orgId, sessionId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/design",
      tags,
      security,
      summary: "Saves the session's design into its worktree, as its agent (ADR 0297)",
      description:
        "Checked whole (400 `code_design.invalid` with the reason). 409 `code_design.changed` when the file changed since `rev`, unless `overwrite`.",
      request: {
        params: SessionParams,
        body: {
          content: {
            "application/json": {
              schema: z.object({
                spec: z.record(z.string(), z.unknown()),
                rev: z.string().max(64).openapi({ description: "The `rev` it was read with: empty for a new file." }),
                overwrite: z.boolean().optional(),
              }),
            },
          },
        },
      },
      responses: { 200: json(CodeDesign), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(
        await saveCodeSessionDesign(sessions(), c.get("user").id, orgId, sessionId, c.req.valid("json")),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/design/apply",
      tags,
      security,
      summary: "Apply design to code: asks the session's agent to read the spec file and implement it (ADR 0297)",
      description: `Posts, as the person, in the session's conversation (the first, or \`rootId\`'s): "${APPLY_DESIGN_TEXT}" The file, never its content. 409 \`code_design.missing\` before a save, \`code_design.invalid_file\` when the file isn't a spec.`,
      request: {
        params: SessionParams,
        body: {
          content: { "application/json": { schema: z.object({ rootId: z.uuid().optional() }) } },
          required: false,
        },
      },
      responses: { 200: json(z.object({ rootId: z.string(), text: z.string() })), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      const userId = c.get("user").id;
      const body = (await c.req.json().catch(() => ({}))) as { rootId?: unknown };
      const rootId = typeof body.rootId === "string" && /^[0-9a-f-]{36}$/i.test(body.rootId) ? body.rootId : undefined;
      return c.json(
        await applyCodeSessionDesign(openingAs(userId, orgId), userId, orgId, sessionId, rootId ? { rootId } : {}),
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/terminals",
      tags,
      security,
      summary: "The session's terminals (ADR 0215 §4): who opened each, and the caps they count against",
      description:
        "For a reader of the session who may drive its agent's computer. `supported: false` where that computer can't list them (older than protocol 107) or the agent no longer uses it; 409 `code_session.offline` while it can't be reached.",
      request: { params: SessionParams },
      responses: { 200: json(CodeTerminals), ...errors },
    }),
    async (c) => {
      const { orgId, sessionId } = c.req.valid("param");
      return c.json(await codeSessionTerminals(sessions(), c.get("user").id, orgId, sessionId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/terminals/{terminalId}",
      tags,
      security,
      summary: "Closes one of the session's terminals: its shell, and whatever shows it",
      description:
        "Who opened it, who opened the session, or an admin (403 `code_session.terminal_not_yours`); 404 `code_session.terminal_gone` when it isn't open; 409 `code_session.offline` while the computer can't be reached.",
      request: { params: TerminalParams },
      responses: { 204: { description: "Closed" }, ...errors },
    }),
    async (c) => {
      const { orgId, sessionId, terminalId } = c.req.valid("param");
      await endCodeSessionTerminal(sessions(), c.get("user").id, orgId, sessionId, terminalId);
      return c.body(null, 204);
    },
  );

  /* A project's sessions (ADR 0295): each its own worktree made from the project's folder. */
  const ProjectParams = OrgParams.extend({ projectId: z.uuid() });

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-projects/{projectId}/sessions",
      tags,
      security,
      summary: "The project's open sessions I take part in, most recent activity first",
      request: { params: ProjectParams },
      responses: { 200: json(z.object({ sessions: z.array(CodeSession) })), ...errors },
    }),
    async (c) => {
      const { orgId, projectId } = c.req.valid("param");
      return c.json({ sessions: await listCodeProjectSessions(db, c.get("user").id, orgId, projectId) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-projects/{projectId}/sessions",
      tags,
      security,
      summary:
        "Opens a session on a project: its conversation now, its own worktree from the project's folder right after",
      description:
        "Who reads the project and whom its agent answers. The worktree is `.worktrees/c-<id>` on a branch of its own, made from the project's folder; its turns resume one coding CLI session and take the project's time limit and allowed commands. 409 `code_project.not_ready` while the folder is being prepared, `code_project.moved` when the agent uses another computer now.",
      request: {
        params: ProjectParams,
        body: {
          content: {
            "application/json": {
              schema: z.object({
                text: z.string().min(1).max(20_000).openapi({ description: "The request: the first message." }),
                title: z.string().min(1).max(120).optional(),
              }),
            },
          },
        },
      },
      responses: { 201: json(CodeSession), ...errors },
    }),
    async (c) => {
      const { orgId, projectId } = c.req.valid("param");
      const user = c.get("user");
      const input = c.req.valid("json");
      const session = await openCodeProjectSession(openingAs(user.id, orgId), user.id, orgId, projectId, {
        text: input.text,
        ...(input.title ? { title: input.title } : {}),
      });
      deps.wakeWorkers?.();
      return c.json(session, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-sessions/{sessionId}/events",
      tags,
      security,
      summary: "The session's coding CLI live, as Claude Code's stream-json lines (server-sent events)",
      description:
        "Whoever reads the session's conversation. Each event is one JSON line in the shape of Claude Code's `stream-json`: `system` (`init`, with the run and the CLI's session), `assistant` (text as it is written, `partial`, and `tool_use`), `user` (`tool_result`, and a command's live `tool_output`) and `result` (how the turn ended). The CLI's own tools come with their input and result; the workspace's tools by name only. The run going on when it opens comes first; a comment every 20 s keeps the connection open. To write to the session, post in its conversation.",
      request: { params: SessionParams },
      responses: {
        200: { description: "Server-sent events", content: { "text/event-stream": { schema: z.string() } } },
        ...errors,
      },
    }),
    // biome-ignore lint/suspicious/noExplicitAny: an event stream is not one of the route's JSON answers.
    (async (c: any) => {
      const { orgId, sessionId } = c.req.valid("param");
      const userId = c.get("user").id as string;
      // Checked before the stream opens: a session they can't read answers 404/403 like any other read.
      await requireCodeSession(db, userId, orgId, sessionId);
      return streamSSE(c, async (stream) => {
        const stop = new AbortController();
        const queue: string[] = [];
        let wake: (() => void) | null = null;
        stream.onAbort(() => {
          stop.abort();
          wake?.();
        });
        const following = followCodeSession(
          { db, pubsub: adapters.pubsub },
          userId,
          orgId,
          sessionId,
          (event) => {
            queue.push(JSON.stringify(event));
            wake?.();
          },
          stop.signal,
        ).catch(() => {
          stop.abort();
          wake?.();
        });
        while (!stop.signal.aborted) {
          const line = queue.shift();
          if (line !== undefined) {
            await stream.writeSSE({ data: line });
            continue;
          }
          const quiet = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(true), SSE_KEEPALIVE_MS);
            wake = () => {
              clearTimeout(timer);
              resolve(false);
            };
          });
          wake = null;
          if (quiet && !stop.signal.aborted) await stream.write(": keep-alive\n\n");
        }
        await following;
      });
    }) as never,
  );

  return app;
}
