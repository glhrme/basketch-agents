import type { DesignSpec } from "@agenteschat/ui/design/spec";
import { enc, type Requester } from "../api/http";
import type {
  CodeCommand,
  CodeDesign,
  CodeDiff,
  CodeDiffScope,
  CodeFile,
  CodeFiles,
  CodeGit,
  CodeGitLog,
  CodePreview,
  CodeSession,
  CodeSessionLink,
  CodeStartOptions,
  CodeSuggestion,
  CodeTerminals,
  CreateCodeSessionInput,
} from "./types";

const org = (orgId: string) => `/api/app/organizations/${enc(orgId)}`;

/** Code sessions' routes (ADR 0215), `/api/app/organizations/{orgId}/code-sessions…`. */
export interface CodeApi {
  /** The sessions I take part in, most recent activity first. */
  list(orgId: string): Promise<CodeSession[]>;
  /** Where a session can start: agents on a computer and their repositories. */
  start(orgId: string): Promise<CodeStartOptions>;
  /** Opens a session: its conversation now, its worktree right after. */
  create(orgId: string, input: CreateCodeSessionInput): Promise<CodeSession>;
  get(orgId: string, sessionId: string): Promise<CodeSession>;
  rename(orgId: string, sessionId: string, title: string): Promise<CodeSession>;
  /** "Tentar de novo" on a failed worktree. */
  retry(orgId: string, sessionId: string): Promise<CodeSession>;
  /**
   * Closes it: out of the list, the worktree removed (the branch stays). What wasn't committed is kept on its computer
   * when that computer can (`savesOnClose`, ADR 0215 §17).
   */
  close(orgId: string, sessionId: string): Promise<void>;
  /** The change, read with git in the worktree (`sha`: the commit, with `scope` "commit"). */
  diff(orgId: string, sessionId: string, scope: CodeDiffScope, sha?: string): Promise<CodeDiff>;
  /** Where its git stands and the next step. */
  git(orgId: string, sessionId: string): Promise<CodeGit>;
  /** The Git tab: what isn't committed and the branch's commits. */
  gitLog(orgId: string, sessionId: string): Promise<CodeGitLog>;
  /** The Files tab's list. */
  files(orgId: string, sessionId: string): Promise<CodeFiles>;
  /** One file, read-only. */
  file(orgId: string, sessionId: string, path: string): Promise<CodeFile>;
  /** Saves a file over the one read with `rev`; a file that changed since then is refused unless `overwrite`. */
  saveFile(
    orgId: string,
    sessionId: string,
    input: { path: string; content: string; rev: string; overwrite?: boolean },
  ): Promise<CodeFile>;
  /** "Abrir sessão" on a suggestion in the chat (ADR 0215 §11): the session, started with the asker's words. */
  openSuggestion(orgId: string, messageId: string): Promise<CodeSession>;
  /** "Fazer aqui": the agent goes on in the conversation. */
  keepHere(orgId: string, messageId: string): Promise<{ suggestion: CodeSuggestion }>;
  /**
   * Adds a phone to the session (ADR 0215 §18), for its agent to work on and its people to watch: the session as it is
   * now. Refused with `code_session.devices_full`, `code_session.device_not_allowed` or `code_session.device_gone`.
   */
  addDevice(orgId: string, sessionId: string, phoneId: string): Promise<CodeSession>;
  /** Takes a phone out of the session (ADR 0215 §18); one already out stays out. The session as it is now. */
  removeDevice(orgId: string, sessionId: string, phoneId: string): Promise<CodeSession>;
  /** Its terminals on its computer and the caps they count against (ADR 0215 §4), read from the computer each time. */
  terminals(orgId: string, sessionId: string): Promise<CodeTerminals>;
  /** Closes one of its terminals: one I opened, or any of them for who opened the session and admins (ADR 0215 §4). */
  endTerminal(orgId: string, sessionId: string, terminalId: string): Promise<void>;
  /** The commands its agent ran lately, oldest first (ADR 0215 §4); the running ones come as live events. */
  commands(orgId: string, sessionId: string): Promise<{ commands: CodeCommand[] }>;
  /** New tab › Conversation (ADR 0215 §16): another conversation in the same worktree and branch, by its root. */
  newConversation(orgId: string, sessionId: string): Promise<{ rootId: string; n: number }>;
  /** Names one of its conversations (ADR 0215 §16); empty gives the name back to the thread's assessment. */
  renameConversation(orgId: string, sessionId: string, rootId: string, title: string): Promise<void>;
  /**
   * Closes one of its added conversations for everyone (ADR 0215 §16), or opens it again. `stop`: its agent at work
   * there stops first (without it, 409 `code_session.conversation_working`).
   */
  closeConversation(orgId: string, sessionId: string, rootId: string, stop?: boolean): Promise<void>;
  reopenConversation(orgId: string, sessionId: string, rootId: string): Promise<void>;
  /** A session's card in the conversation it was opened from, by its milestone notice there (ADR 0215 §19). */
  link(orgId: string, messageId: string): Promise<CodeSessionLink>;
  /**
   * A code project's session's preview (ADR 0296): its dev server started unless it runs (up to three minutes), and
   * its page with a fresh ticket. 409 `code_preview.*` says why not.
   */
  startPreview(orgId: string, sessionId: string): Promise<CodePreview>;
  /** Stops its dev server. */
  stopPreview(orgId: string, sessionId: string): Promise<CodePreview>;
  /** Its design (ADR 0297), as the worktree holds it. */
  design(orgId: string, sessionId: string): Promise<CodeDesign>;
  /** Saves it, from `rev` (409 `code_design.changed` when the agent changed it meanwhile, unless `overwrite`). */
  saveDesign(
    orgId: string,
    sessionId: string,
    body: { spec: DesignSpec; rev: string; overwrite?: boolean },
  ): Promise<CodeDesign>;
  /** "Apply design to code": asks the session's agent, in its conversation, to read the file and implement it. */
  applyDesign(orgId: string, sessionId: string, rootId?: string): Promise<{ rootId: string; text: string }>;
}

export function createCodeApi(request: Requester): CodeApi {
  const one = (orgId: string, sessionId: string) => `${org(orgId)}/code-sessions/${enc(sessionId)}`;
  return {
    list: async (orgId) => (await request<{ sessions: CodeSession[] }>(`${org(orgId)}/code-sessions`)).sessions,
    start: (orgId) => request<CodeStartOptions>(`${org(orgId)}/code-sessions/start`),
    create: (orgId, input) => request<CodeSession>(`${org(orgId)}/code-sessions`, { json: input }),
    get: (orgId, sessionId) => request<CodeSession>(one(orgId, sessionId)),
    rename: (orgId, sessionId, title) =>
      request<CodeSession>(one(orgId, sessionId), { method: "PATCH", json: { title } }),
    retry: (orgId, sessionId) => request<CodeSession>(`${one(orgId, sessionId)}/retry`, { json: {} }),
    close: (orgId, sessionId) => request<void>(one(orgId, sessionId), { method: "DELETE" }),
    diff: (orgId, sessionId, scope, sha) =>
      request<CodeDiff>(`${one(orgId, sessionId)}/diff`, { query: sha ? { scope, sha } : { scope } }),
    git: (orgId, sessionId) => request<CodeGit>(`${one(orgId, sessionId)}/git`),
    gitLog: (orgId, sessionId) => request<CodeGitLog>(`${one(orgId, sessionId)}/git/log`),
    files: (orgId, sessionId) => request<CodeFiles>(`${one(orgId, sessionId)}/files`),
    file: (orgId, sessionId, path) => request<CodeFile>(`${one(orgId, sessionId)}/file`, { query: { path } }),
    saveFile: (orgId, sessionId, input) =>
      request<CodeFile>(`${one(orgId, sessionId)}/file`, { method: "PUT", json: input }),
    openSuggestion: (orgId, messageId) =>
      request<CodeSession>(`${org(orgId)}/code-sessions/suggestions/${enc(messageId)}/open`, { json: {} }),
    keepHere: (orgId, messageId) =>
      request<{ suggestion: CodeSuggestion }>(`${org(orgId)}/code-sessions/suggestions/${enc(messageId)}/here`, {
        json: {},
      }),
    addDevice: (orgId, sessionId, phoneId) =>
      request<CodeSession>(`${one(orgId, sessionId)}/devices`, { json: { phoneId } }),
    removeDevice: (orgId, sessionId, phoneId) =>
      request<CodeSession>(`${one(orgId, sessionId)}/devices/${enc(phoneId)}`, { method: "DELETE" }),
    terminals: (orgId, sessionId) => request<CodeTerminals>(`${one(orgId, sessionId)}/terminals`),
    endTerminal: (orgId, sessionId, terminalId) =>
      request<void>(`${one(orgId, sessionId)}/terminals/${enc(terminalId)}`, { method: "DELETE" }),
    commands: (orgId, sessionId) => request<{ commands: CodeCommand[] }>(`${one(orgId, sessionId)}/commands`),
    newConversation: (orgId, sessionId) =>
      request<{ rootId: string; n: number }>(`${one(orgId, sessionId)}/conversations`, { json: {} }),
    renameConversation: (orgId, sessionId, rootId, title) =>
      request<void>(`${one(orgId, sessionId)}/conversations/${enc(rootId)}`, { method: "PATCH", json: { title } }),
    closeConversation: (orgId, sessionId, rootId, stop) =>
      request<void>(`${one(orgId, sessionId)}/conversations/${enc(rootId)}/close`, { json: stop ? { stop } : {} }),
    reopenConversation: (orgId, sessionId, rootId) =>
      request<void>(`${one(orgId, sessionId)}/conversations/${enc(rootId)}/open`, { json: {} }),
    link: (orgId, messageId) => request<CodeSessionLink>(`${org(orgId)}/code-sessions/links/${enc(messageId)}`),
    startPreview: (orgId, sessionId) => request<CodePreview>(`${one(orgId, sessionId)}/preview`, { json: {} }),
    stopPreview: (orgId, sessionId) => request<CodePreview>(`${one(orgId, sessionId)}/preview`, { method: "DELETE" }),
    design: (orgId, sessionId) => request<CodeDesign>(`${one(orgId, sessionId)}/design`),
    saveDesign: (orgId, sessionId, body) =>
      request<CodeDesign>(`${one(orgId, sessionId)}/design`, { method: "PUT", json: body }),
    applyDesign: (orgId, sessionId, rootId) =>
      request<{ rootId: string; text: string }>(`${one(orgId, sessionId)}/design/apply`, {
        json: rootId ? { rootId } : {},
      }),
  };
}
