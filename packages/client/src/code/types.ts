import type { DesignSpec } from "@agenteschat/ui/design/spec";
/**
 * Code sessions (ADR 0215): a request worked on in its own git worktree on an agent's computer, with its own
 * conversation (a thread in a channel of kind `code`: `channelId` + `rootId`). The same shapes as the server's.
 */

export type CodeWorktreeState = "preparing" | "ready" | "failed" | "removed";

/** What a session is doing now, for the list: preparing, failed, a live run, waiting on me, or idle. */
export type CodeSessionWork = "preparing" | "failed" | "working" | "waiting" | "idle";

/** A code session's plan: the items its CLI keeps (`TodoWrite`), in the mission plan's words. */
export interface CodeSessionPlan {
  items: { title: string; status: "todo" | "doing" | "done" }[];
  at: string;
}

export interface CodeSession {
  id: string;
  /** Its conversation: post there with the chat's routes, with `rootId` as the thread. */
  channelId: string;
  rootId: string;
  title: string;
  /** `owner/name`. */
  repo: string;
  branch: string | null;
  baseBranch: string | null;
  /**
   * What its worktree started from (ADR 0215 §3): the remote's default branch, as fetched just before (`remote`) or as
   * an earlier fetch left it (`remote_cached`), or the computer's checkout's branch (`checkout`). Null before the
   * worktree is ready, for a project only on the agent's computer, and from a computer that doesn't say.
   */
  baseFrom: "remote" | "remote_cached" | "checkout" | null;
  agentId: string;
  machineId: string | null;
  worktree: { state: CodeWorktreeState; error: string | null; errorCode: "github_access" | null };
  /** A project only on the agent's computer (no remote): no push, no pull request. */
  local: boolean;
  /** The code project it belongs to (ADR 0295), whose dev server its preview runs (ADR 0296); null: none. */
  codeProjectId?: string | null;
  pr: { number: number; url: string | null } | null;
  /** The last known size of the change against the base (`at` null: never read). */
  stat: { files: number; added: number; removed: number; at: string | null };
  /** The plan its CLI keeps, pinned on top of the session (the mission's boxes); null until it keeps one. */
  plan: CodeSessionPlan | null;
  work: CodeSessionWork;
  createdBy: string | null;
  createdAt: string;
  lastAt: string;
  /** The conversation it was opened from (a suggestion there, ADR 0215 §11), on the session's own read only. */
  from?: CodeSessionOrigin;
  /** Its conversations, the main one first (ADR 0215 §16), on the session's own read only. */
  conversations?: CodeConversation[];
  /** Who changes its worktree's files now (ADR 0215 §15), null: nobody; on the session's own read only. */
  writer?: CodeSessionWriter | null;
  /** The phones it shows (ADR 0215 §18), in the order they were added, on the session's own read only. */
  devices?: CodeSessionDevice[];
  /**
   * Closing it keeps what isn't committed on its computer (ADR 0215 §17): that computer is new enough. On the
   * session's own read only, for the close's words.
   */
  savesOnClose?: boolean;
}

/**
 * One conversation of a session (ADR 0215 §16): its thread's root, its number (1: the main one, then from 2 in the
 * order people added them) and what it does now: working (a live run in it), waiting (on this person), or idle.
 */
export interface CodeConversation {
  rootId: string;
  n: number;
  createdBy: string | null;
  createdAt: string;
  work: "working" | "waiting" | "idle";
  /** Its name: a person's, or the one its thread's assessment wrote; null until then (absent from an older server). */
  title?: string | null;
  /** Its first message from a person, as one short line: what to call it until it has a title. */
  firstLine?: string | null;
  /** Closed by someone: off the tabs, kept to open again from "+". */
  closed?: boolean;
}

/**
 * One command the session's agent ran (ADR 0215 §4, the overview's Commands): its CLI's own call as its run keeps it,
 * with the start of what it printed (masked), how it went and its conversation (`threadId`, its root). `id` is its
 * call's: the live events name it (`agent.step`, `agent.tool.output`).
 */
export interface CodeCommand {
  id: string;
  runId: string;
  threadId: string | null;
  command: string;
  ok: boolean;
  meta?: { passed?: number; failed?: number; exit?: number };
  output?: string;
  ms?: number;
  /** When it ended. */
  at: string;
}

/**
 * Who changes a session's worktree's files now (ADR 0215 §15): a turn in one of its conversations (`n`, 1 for the main
 * one; `threadId`, its root), or a task on its computer. The other conversations only read until it is done.
 */
export type CodeSessionWriter =
  | {
      kind: "conversation";
      n: number;
      threadId: string;
      /** The turn waits on a person: their approval, or what it asked them. */
      waits: "approval" | "input" | null;
      runId: string;
    }
  | {
      kind: "task";
      n: number;
      threadId: string;
      taskId: string;
      title: string;
      /** Still waiting in the computer's line. */
      queued: boolean;
    };

/**
 * A phone a session shows (ADR 0215 §18), as its read gives it to this person: the apps join its name, its state and
 * its computer by `phoneId` with the workspace's devices.
 */
export interface CodeSessionDevice {
  phoneId: string;
  /** Who added it: a person, or the session's agent by using it. */
  addedBy: { type: "person" | "agent"; id: string };
  at: string;
  /** This person may watch it here: by their own permission, or by the session's consent. */
  watch: boolean;
}

/** One of a session's terminals on its computer (ADR 0215 §4), as its list gives it to this person. */
export interface CodeTerminal {
  /** What closing it takes (`endTerminal`). */
  id: string;
  /** Its number in the session: the lowest free one when it opened, kept while it lives. */
  n: number;
  /** This person opened it. */
  mine: boolean;
  /** Only on this person's own: the name their app opened it with (`keep=`), which its tab keeps. */
  keep: string | null;
  /** Who opened it; null when nothing says, or they are no longer in the workspace. */
  by: { id: string; name: string } | null;
  /** Someone has it on screen now. */
  watched: boolean;
  openedAt: string;
}

/** A session's terminals and the caps they count against (`GET …/code-sessions/{sessionId}/terminals`). */
export interface CodeTerminals {
  /**
   * The session's computer counts terminals by session and lists them, and its agent still uses that computer.
   * Otherwise everything here is empty.
   */
  supported: boolean;
  /** The session's terminals open now, and the most it may have. */
  open: number;
  max: number;
  /** Every terminal open on the computer, any agent's, and the most it takes. */
  computer: { open: number; max: number };
  /** By number. */
  terminals: CodeTerminal[];
}

/** What a session tells the conversation it was opened from, once each (ADR 0215 §19). */
export type CodeSessionMilestone = "pr_opened" | "pr_merged" | "closed";

/**
 * A session's card in the conversation it was opened from (ADR 0215 §19), for whoever reads that conversation, from
 * the milestone notice there (`GET …/code-sessions/links/{messageId}`): its state, its pull request and the size of its
 * change. `member`: this person is in the session, which is still open, so the card opens it.
 */
export interface CodeSessionLink {
  sessionId: string;
  title: string;
  repo: string;
  /** A project only on the agent's computer: no pull request. */
  local: boolean;
  agentId: string;
  /** Its pull request merged, else the session closed, else a pull request open, else still at work. */
  state: "open" | "pr" | "merged" | "closed";
  pr: { number: number; url: string | null } | null;
  stat: { files: number; added: number; removed: number; at: string | null };
  member: boolean;
}

/**
 * A session's milestone in the conversation it was opened from (ADR 0215 §19): the notice message (`meta.notice` of
 * kind `code_session`) and what its refs say. `number`: its pull request's, as the refs carry it.
 */
export interface CodeSessionNotice {
  messageId: string;
  sessionId: string;
  milestone: CodeSessionMilestone;
  title: string;
  number: string | null;
  url: string | null;
}

/** Where a session was opened from: a DM (`name` its agent's) or a channel (`name` the channel's). */
export interface CodeSessionOrigin {
  channelId: string;
  messageId: string;
  threadId: string | null;
  kind: "dm" | "channel";
  name: string;
}

/** Waiting for the person; being opened; opened as a session; kept in the chat. */
export type CodeSuggestionStatus = "pending" | "opening" | "opened" | "here";

/**
 * A code session an agent suggested in the chat (ADR 0215 §11), on its reply's `meta.codeSuggestion`: the person who
 * asked opens it (their words start it) or keeps the work in the conversation.
 */
export interface CodeSuggestion {
  id: string;
  agentId: string;
  /** `owner/name` on GitHub, or a project's name on the agent's computer. */
  repo: string;
  title: string;
  /** The person's words the session starts with ("Ver o pedido"). */
  request: string;
  requestMessageId: string;
  /** The person who asked: the one who decides. */
  askerId: string;
  status: CodeSuggestionStatus;
  sessionId?: string;
  /** Who decided, and when. */
  by?: string;
  at?: string;
}

/** Where a session can start: the agents that think on a computer, each with the repositories it may use. */
export interface CodeStartOptions {
  agents: { agentId: string; repos: string[]; any: boolean }[];
}

export interface CreateCodeSessionInput {
  agentId: string;
  repo: string;
  text: string;
}

/** Since the base (committed or not), only what isn't committed, or one commit (`sha`). */
export type CodeDiffScope = "base" | "uncommitted" | "commit";

export interface CodeDiffFile {
  path: string;
  /** Its unified patch; empty when the whole diff was too large to send. */
  patch: string;
  added: number;
  removed: number;
  untracked?: boolean;
}

export interface CodeDiff {
  scope: CodeDiffScope;
  base: { branch: string | null; sha: string | null };
  files: CodeDiffFile[];
  added: number;
  removed: number;
  truncated: boolean;
}

/** The step the header's git button offers next. */
export type CodeGitStep = "commit" | "push" | "pr" | "merge";

export interface CodeGit {
  uncommitted: number;
  ahead: number;
  upstream: boolean;
  /** A local project: Commit, then Merge into its base branch on the computer. */
  local: boolean;
  pr: { number: number; url: string | null } | null;
  next: CodeGitStep | null;
}

/** What `git status` says of a path not committed: changed, new (added, or not tracked yet), deleted or renamed. */
export type CodeChangeStatus = "modified" | "added" | "deleted" | "renamed" | "untracked";

export interface CodeChange {
  path: string;
  /** Where a renamed file was. */
  from?: string;
  status: CodeChangeStatus;
  /** Its lines against HEAD; null for a binary file (or a new one past those counted). */
  added: number | null;
  removed: number | null;
}

export interface CodeCommit {
  sha: string;
  short: string;
  subject: string;
  author: string;
  /** When it was authored (ISO). */
  at: string;
  files: number;
  added: number;
  removed: number;
}

/** The Git tab: what isn't committed, and the branch's commits since its base (the newest first). */
export interface CodeGitLog {
  branch: string | null;
  base: { branch: string | null; sha: string | null };
  changes: CodeChange[];
  changesMore: boolean;
  commits: CodeCommit[];
  /** More commits than listed. */
  more: boolean;
}

/** The Files tab: the worktree's files git doesn't ignore, and which of them changed. */
export interface CodeFiles {
  paths: string[];
  truncated: boolean;
  changes: { path: string; status: CodeChangeStatus }[];
}

/**
 * A file read-only, or why not: `binary`, `missing` (gone, or a folder), `ignored` (git ignores it), `secret` (a
 * `.env` file), `outside` (a link out of the worktree).
 */
export type CodeFileState = "ok" | "binary" | "missing" | "ignored" | "secret" | "outside";

export interface CodeFile {
  path: string;
  state: CodeFileState;
  content: string;
  /** In bytes. */
  size: number;
  /** Only its start came. */
  truncated: boolean;
  /** What it holds, as git names it: a save sends the one it started from. Empty unless `ok`. */
  rev: string;
}

/**
 * A code project's session's preview (ADR 0296): its dev server on the agent's computer (the project's port) and the
 * page that shows it, on the server's preview origin with a ticket for an hour. `url` null: this server has no preview
 * origin, and the agent's screen shows the dev server instead.
 */
export interface CodePreview {
  state: "running" | "stopped";
  port: number;
  command: string | null;
  url: string | null;
}

/**
 * A code project's session's design (ADR 0297): `.ui-canvas/current-spec.json` in its worktree. `missing`: no file yet;
 * `invalid`: a file this doesn't read (`error` says why). `rev` is the file's git blob hash, empty while it is missing:
 * a save sends the one it started from.
 */
export interface CodeDesign {
  path: ".ui-canvas/current-spec.json";
  state: "ok" | "missing" | "invalid";
  spec: DesignSpec | null;
  error: string | null;
  rev: string;
}
