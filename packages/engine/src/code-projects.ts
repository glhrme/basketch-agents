import { createHash } from "node:crypto";
import type { AgentScope } from "@agenteschat/adapters";
import { and, asc, type Database, eq, isNull, ne, schema } from "@agenteschat/db";
import { type Agent, getAgentCached } from "./agents";
import { editsAgent, seesAgentDetails } from "./audience";
import { CLAUDE_MD_FILE, mergeClaudeMd, renderCodeProjectClaudeMd } from "./code-project-claude-md";
import {
  type CodeSessionDeps,
  type CodeSessionView,
  createCodeSession,
  ensureLocalProject,
  LOCAL_PROJECTS_DIR,
  listCodeSessions,
  localProjectName,
  shellQuote,
  worksInSessions,
} from "./code-sessions";
import { ConflictError, ForbiddenError, isUniqueViolation, NotFoundError, ValidationError } from "./errors";
import { cutTextEnd } from "./format";
import type { MachineCaller } from "./machine-hub";
import { MachineOfflineError, MachinePausedError } from "./machines";
import { requirePermission } from "./organizations";

/*
 * Projects (ADR 0294): a folder of its own on an agent's computer, with the context its coding CLI reads there. The
 * row is the project's settings; the folder (`projects/<slug>` in the agent's folder, a git repository of its own) and
 * the managed part of its `CLAUDE.md` follow them through the computer, in the background (`prepareCodeProject`), and
 * again whenever the settings change or the computer comes back (`ensureCodeProjectsOn`). A code session on a local
 * project of the same name (ADR 0215) works in that same folder, so its worktrees start with the `CLAUDE.md` it has.
 */

const { codeProjects: projects } = schema;
type CodeProjectColor = schema.CodeProjectColor;
type CodeProjectContext = schema.CodeProjectContext;

export type CodeProjectRow = typeof projects.$inferSelect;
export const CODE_PROJECT_WORKSPACE_STATES = ["preparing", "ready", "failed"] as const;
export type CodeProjectWorkspaceState = (typeof CODE_PROJECT_WORKSPACE_STATES)[number];
export const codeProjectWorkspaceStateOf = (v: unknown): CodeProjectWorkspaceState =>
  CODE_PROJECT_WORKSPACE_STATES.includes(v as CodeProjectWorkspaceState)
    ? (v as CodeProjectWorkspaceState)
    : "preparing";

/** The dev servers' ports: Vite's own first, then the next free one on the same computer. */
export const CODE_PROJECT_PORT_FIRST = 5173;
export const CODE_PROJECT_PORT_LAST = 5999;

export const CODE_PROJECT_LIMITS = {
  name: 80,
  description: 2_000,
  notes: 8_000,
  /** Items of each list (stack, palette, libraries, rules). */
  items: 50,
  /** One item's text. */
  item: 300,
  /** Commands its sessions run without asking (ADR 0295), and one command's length. */
  commands: 30,
  command: 200,
} as const;

/** How long one turn of a project's session may run (ADR 0295): 10 minutes unless the project says otherwise. */
export const CODE_PROJECT_TURN_TIMEOUT = { default: 600, min: 60, max: 3 * 3600 } as const;

/**
 * A command a project's sessions run without asking, as Claude Code's rule (ADR 0295): `npm run build` becomes
 * `Bash(npm run build)`, a rule given as `Bash(…)` stays. One line, no rule inside it; null when it isn't one. The
 * runner checks it again (`isSafeRule`) and drops what it wouldn't let anyone allow.
 */
export function commandRuleOf(raw: string): string | null {
  const text = raw.trim();
  const inner = /^Bash\((.*)\)$/s.exec(text)?.[1]?.trim() ?? text;
  if (!inner || inner.length > CODE_PROJECT_LIMITS.command) return null;
  if (/[\n\r()`$;&|<>]/.test(inner)) return null;
  return `Bash(${inner})`;
}

function checkedCommands(items: string[] | undefined): string[] {
  const kept = [...new Set((items ?? []).map((c) => c.trim()).filter(Boolean))];
  if (kept.length > CODE_PROJECT_LIMITS.commands)
    throw new ValidationError("Too many allowed commands", "code_project.too_many", { field: "allowedCommands" });
  return kept.map((c) => {
    const rule = commandRuleOf(c);
    if (!rule)
      throw new ValidationError("An allowed command must be one plain command", "code_project.bad_command", {
        command: c.slice(0, 80),
      });
    return rule;
  });
}

function checkedTimeout(seconds: number) {
  if (!Number.isInteger(seconds) || seconds < CODE_PROJECT_TURN_TIMEOUT.min || seconds > CODE_PROJECT_TURN_TIMEOUT.max)
    throw new ValidationError("The time limit must be between 1 minute and 3 hours", "code_project.bad_timeout");
  return seconds;
}

/** What a failed preparation keeps of the reason. */
const ERROR_CHARS = 2_000;
/** The commit that keeps the managed `CLAUDE.md`, in the project's own repository. */
const CLAUDE_MD_COMMIT = "Update CLAUDE.md from the project settings";
/** The largest `CLAUDE.md` read back to merge into: beyond it the file is left as it is. */
const CLAUDE_MD_MAX_BYTES = 512 * 1024;

export interface CodeProjectDeps {
  db: Database;
  /** Connected computers: makes the folder and writes its `CLAUDE.md`. */
  hub?: MachineCaller | null;
  log?: { warn(message: string, data?: Record<string, unknown>): void };
}

/** The project's settings as a client sends them: any part left out is empty. */
export interface CodeProjectContextInput {
  description?: string | null;
  stack?: string[];
  palette?: CodeProjectColor[];
  libraries?: string[];
  rules?: string[];
  notes?: string | null;
}

function checkedList(field: string, items: string[] | undefined): string[] {
  const kept = (items ?? []).map((item) => item.trim()).filter(Boolean);
  if (kept.length > CODE_PROJECT_LIMITS.items)
    throw new ValidationError(`Too many items in ${field}`, "code_project.too_many", { field });
  if (kept.some((item) => item.length > CODE_PROJECT_LIMITS.item))
    throw new ValidationError(`An item in ${field} is too long`, "code_project.item_too_long", { field });
  return kept;
}

function checkedText(field: string, text: string | null | undefined, max: number) {
  const kept = (text ?? "").trim();
  if (kept.length > max) throw new ValidationError(`The ${field} is too long`, "code_project.too_long", { field });
  return kept || undefined;
}

/** The settings, checked and trimmed (ADR 0294 §3): what the row keeps and the `CLAUDE.md` is written from. */
export function codeProjectContextOf(input: CodeProjectContextInput = {}): CodeProjectContext {
  const palette = (input.palette ?? [])
    .map((c) => ({ name: c.name.trim(), value: c.value.trim() }))
    .filter((c) => c.name || c.value);
  if (palette.length > CODE_PROJECT_LIMITS.items)
    throw new ValidationError("Too many items in palette", "code_project.too_many", { field: "palette" });
  if (palette.some((c) => c.name.length > CODE_PROJECT_LIMITS.item || c.value.length > CODE_PROJECT_LIMITS.item))
    throw new ValidationError("An item in palette is too long", "code_project.item_too_long", { field: "palette" });
  const description = checkedText("description", input.description, CODE_PROJECT_LIMITS.description);
  const notes = checkedText("notes", input.notes, CODE_PROJECT_LIMITS.notes);
  return {
    ...(description ? { description } : {}),
    stack: checkedList("stack", input.stack),
    palette,
    libraries: checkedList("libraries", input.libraries),
    rules: checkedList("rules", input.rules),
    ...(notes ? { notes } : {}),
  };
}

function checkedName(raw: string) {
  const name = raw.replace(/\s+/g, " ").trim();
  if (!name) throw new ValidationError("Give the project a name", "code_project.no_name");
  if (name.length > CODE_PROJECT_LIMITS.name)
    throw new ValidationError("The name is too long", "code_project.name_too_long");
  return name;
}

/** A folder's name from the project's name ("App Dashboard" → `app-dashboard`); null when nothing is left of it. */
export function codeProjectSlugOf(name: string): string | null {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return localProjectName(slug);
}

export const codeProjectWorkspacePath = (slug: string) => `${LOCAL_PROJECTS_DIR}/${slug}`;

/** What the managed part of `CLAUDE.md` is now, as a digest: equal to the row's when the file has it. */
const digestOf = (part: string) => createHash("sha256").update(part).digest("hex");

export interface CodeProjectView {
  id: string;
  agentId: string;
  machineId: string | null;
  name: string;
  slug: string;
  /** Relative to the agent's folder on its computer. */
  workspacePath: string;
  claudeSessionId: string | null;
  devServerPort: number;
  context: CodeProjectContext;
  /** How its sessions run the coding CLI (ADR 0295): commands allowed without asking, one turn's time limit. */
  cli: { allowedCommands: string[]; turnTimeoutSeconds: number };
  workspace: {
    state: CodeProjectWorkspaceState;
    error: string | null;
    /** The managed `CLAUDE.md` matches the settings (it was written since they last changed). */
    claudeMdCurrent: boolean;
    claudeMdWrittenAt: string | null;
  };
  /** The reader may change it: who edits its agent. */
  canEdit: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

function viewOf(row: CodeProjectRow, canEdit: boolean): CodeProjectView {
  return {
    id: row.id,
    agentId: row.agentId,
    machineId: row.machineId,
    name: row.name,
    slug: row.slug,
    workspacePath: row.workspacePath,
    claudeSessionId: row.claudeSessionId,
    devServerPort: row.devServerPort,
    context: row.context,
    cli: { allowedCommands: row.allowedCommands, turnTimeoutSeconds: row.turnTimeoutSeconds },
    workspace: {
      state: codeProjectWorkspaceStateOf(row.workspaceState),
      error: row.workspaceError,
      claudeMdCurrent: row.claudeMdDigest === digestOf(renderCodeProjectClaudeMd(row.name, row.context)),
      claudeMdWrittenAt: row.claudeMdWrittenAt?.toISOString() ?? null,
    },
    canEdit,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * The agent a project is of, for `userId`: who sees the agent's details reads its projects, who edits it (its
 * instructions, ADR 0085) changes them, as its `CLAUDE.md` is instructions too. Not found for an agent they can't see.
 */
async function projectAgent(db: Database, userId: string, orgId: string, agentId: string, edit: boolean) {
  const membership = await requirePermission(db, userId, orgId, "read");
  const agent = await getAgentCached(db, orgId, agentId);
  if (!agent || agent.archivedAt || !seesAgentDetails(agent, userId, membership))
    throw new NotFoundError("Agent not found");
  const canEdit = editsAgent(agent, userId, membership);
  if (edit && !canEdit) throw new ForbiddenError("Only who edits the agent changes its projects");
  return { agent, canEdit };
}

/** An open project `userId` changes: not found for whoever can't read it, forbidden for who reads but doesn't edit. */
async function editableProject(db: Database, userId: string, orgId: string, projectId: string) {
  const row = await projectRow(db, orgId, projectId);
  const { canEdit } = await projectAgent(db, userId, orgId, row.agentId, false).catch((error) => {
    throw error instanceof NotFoundError ? new NotFoundError("Project not found") : error;
  });
  if (!canEdit) throw new ForbiddenError("Only who edits the agent changes its projects");
  return { row, canEdit };
}

async function projectRow(db: Database, orgId: string, projectId: string) {
  const [row] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.orgId, orgId), eq(projects.id, projectId), isNull(projects.archivedAt)));
  if (!row) throw new NotFoundError("Project not found");
  return row;
}

/** The ports the computer's open projects use, but `except`'s. */
async function usedPorts(db: Database, machineId: string, except?: string) {
  const rows = await db
    .select({ port: projects.devServerPort })
    .from(projects)
    .where(
      and(eq(projects.machineId, machineId), isNull(projects.archivedAt), ...(except ? [ne(projects.id, except)] : [])),
    );
  return new Set(rows.map((r) => r.port));
}

async function freePort(db: Database, machineId: string) {
  const used = await usedPorts(db, machineId);
  for (let port = CODE_PROJECT_PORT_FIRST; port <= CODE_PROJECT_PORT_LAST; port++) if (!used.has(port)) return port;
  throw new ConflictError("This computer has no free port for another dev server", "code_project.no_port");
}

function checkedPort(port: number) {
  if (!Number.isInteger(port) || port < 1024 || port > 65_535)
    throw new ValidationError("The port must be between 1024 and 65535", "code_project.bad_port");
  return port;
}

export interface CreateCodeProjectInput {
  agentId: string;
  name: string;
  /** The folder's name; from the name when left out. */
  slug?: string;
  /** The dev server's port; the computer's next free one from 5173 when left out. */
  devServerPort?: number;
  context?: CodeProjectContextInput;
  /** Commands its sessions run without asking (ADR 0295); none when left out. */
  allowedCommands?: string[];
  /** One turn's time limit in seconds (ADR 0295); 600 when left out. */
  turnTimeoutSeconds?: number;
}

/** Makes a project: its row now, its folder and `CLAUDE.md` on the agent's computer right after. */
export async function createCodeProject(
  deps: CodeProjectDeps,
  userId: string,
  orgId: string,
  input: CreateCodeProjectInput,
): Promise<CodeProjectView> {
  const { agent, canEdit } = await projectAgent(deps.db, userId, orgId, input.agentId, true);
  const name = checkedName(input.name);
  const slug = input.slug === undefined ? codeProjectSlugOf(name) : localProjectName(input.slug);
  if (!slug)
    throw new ValidationError(
      "The folder's name may have letters, digits, dots, dashes and underscores",
      "code_project.bad_slug",
    );
  const machineId = await requireComputer(deps.db, agent);
  const context = codeProjectContextOf(input.context);
  const allowedCommands = checkedCommands(input.allowedCommands);
  const turnTimeoutSeconds = checkedTimeout(input.turnTimeoutSeconds ?? CODE_PROJECT_TURN_TIMEOUT.default);
  const chosen = input.devServerPort === undefined ? null : checkedPort(input.devServerPort);
  if (chosen !== null && (await usedPorts(deps.db, machineId)).has(chosen))
    throw new ConflictError("Another project on this computer uses that port", "code_project.port_taken", {
      port: chosen,
    });
  // Two projects made at once may pick the same free port: the index refuses one, which picks again.
  for (let attempt = 0; ; attempt++) {
    const devServerPort = chosen ?? (await freePort(deps.db, machineId));
    try {
      const [row] = await deps.db
        .insert(projects)
        .values({
          orgId,
          agentId: agent.id,
          machineId,
          name,
          slug,
          workspacePath: codeProjectWorkspacePath(slug),
          devServerPort,
          context,
          allowedCommands,
          turnTimeoutSeconds,
          createdBy: userId,
        })
        .returning();
      if (!row) throw new Error("project insert returned nothing");
      prepareLater(deps, row.id);
      return viewOf(row, canEdit);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      if (await slugTaken(deps.db, orgId, agent.id, slug))
        throw new ConflictError("This agent already has a project in that folder", "code_project.slug_taken", { slug });
      if (chosen !== null || attempt >= 3)
        throw new ConflictError("Another project on this computer uses that port", "code_project.port_taken", {
          port: devServerPort,
        });
    }
  }
}

async function slugTaken(db: Database, orgId: string, agentId: string, slug: string) {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.orgId, orgId),
        eq(projects.agentId, agentId),
        eq(projects.slug, slug),
        isNull(projects.archivedAt),
      ),
    );
  return !!row;
}

/** The agent's computer, where it codes there (a computer brain allowed to run commands, as a code session needs). */
async function requireComputer(db: Database, agent: Agent) {
  if (!agent.machineId)
    throw new ValidationError("This agent has no computer", "code_project.no_computer", { agent: agent.name });
  if (!(await worksInSessions(db, agent)))
    throw new ValidationError("This agent can't code on its computer", "code_project.cannot_code", {
      agent: agent.name,
    });
  return agent.machineId;
}

/** The projects `userId` reads, of one agent or of every agent they see, by name. */
export async function listCodeProjects(
  db: Database,
  userId: string,
  orgId: string,
  options: { agentId?: string } = {},
): Promise<CodeProjectView[]> {
  const membership = await requirePermission(db, userId, orgId, "read");
  const rows = await db
    .select()
    .from(projects)
    .where(
      and(
        eq(projects.orgId, orgId),
        isNull(projects.archivedAt),
        ...(options.agentId ? [eq(projects.agentId, options.agentId)] : []),
      ),
    )
    .orderBy(asc(projects.name), asc(projects.id));
  const views: CodeProjectView[] = [];
  const rights = new Map<string, boolean | null>();
  for (const row of rows) {
    if (!rights.has(row.agentId)) {
      const agent = await getAgentCached(db, orgId, row.agentId);
      rights.set(
        row.agentId,
        agent && !agent.archivedAt && seesAgentDetails(agent, userId, membership)
          ? editsAgent(agent, userId, membership)
          : null,
      );
    }
    const canEdit = rights.get(row.agentId);
    if (canEdit !== null && canEdit !== undefined) views.push(viewOf(row, canEdit));
  }
  return views;
}

export async function getCodeProject(db: Database, userId: string, orgId: string, projectId: string) {
  const row = await projectRow(db, orgId, projectId);
  const { canEdit } = await projectAgent(db, userId, orgId, row.agentId, false).catch((error) => {
    throw error instanceof NotFoundError ? new NotFoundError("Project not found") : error;
  });
  return viewOf(row, canEdit);
}

export interface UpdateCodeProjectInput {
  name?: string;
  devServerPort?: number;
  /** The whole settings: what is left out becomes empty. */
  context?: CodeProjectContextInput;
  /** The whole list (ADR 0295); left out: as it was. */
  allowedCommands?: string[];
  turnTimeoutSeconds?: number;
}

/**
 * Changes a project's name, port or settings; a change to what its `CLAUDE.md` says writes it again. The folder's
 * name stays: the computer's folder and the code sessions on it keep theirs.
 */
export async function updateCodeProject(
  deps: CodeProjectDeps,
  userId: string,
  orgId: string,
  projectId: string,
  input: UpdateCodeProjectInput,
): Promise<CodeProjectView> {
  const { row, canEdit } = await editableProject(deps.db, userId, orgId, projectId);
  const name = input.name === undefined ? row.name : checkedName(input.name);
  const context = input.context === undefined ? row.context : codeProjectContextOf(input.context);
  const devServerPort = input.devServerPort === undefined ? row.devServerPort : checkedPort(input.devServerPort);
  const allowedCommands =
    input.allowedCommands === undefined ? row.allowedCommands : checkedCommands(input.allowedCommands);
  const turnTimeoutSeconds =
    input.turnTimeoutSeconds === undefined ? row.turnTimeoutSeconds : checkedTimeout(input.turnTimeoutSeconds);
  if (
    devServerPort !== row.devServerPort &&
    row.machineId &&
    (await usedPorts(deps.db, row.machineId, row.id)).has(devServerPort)
  )
    throw new ConflictError("Another project on this computer uses that port", "code_project.port_taken", {
      port: devServerPort,
    });
  const stale = row.claudeMdDigest !== digestOf(renderCodeProjectClaudeMd(name, context));
  let saved: CodeProjectRow | undefined;
  try {
    [saved] = await deps.db
      .update(projects)
      .set({
        name,
        context,
        devServerPort,
        allowedCommands,
        turnTimeoutSeconds,
        updatedAt: new Date(),
        ...(stale ? { workspaceState: "preparing", workspaceError: null } : {}),
      })
      .where(eq(projects.id, row.id))
      .returning();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    throw new ConflictError("Another project on this computer uses that port", "code_project.port_taken", {
      port: devServerPort,
    });
  }
  if (!saved) throw new NotFoundError("Project not found");
  if (stale) prepareLater(deps, saved.id);
  return viewOf(saved, canEdit);
}

/** Closes a project: out of the lists, its port free again. Its folder stays on the computer, as it was. */
export async function archiveCodeProject(deps: CodeProjectDeps, userId: string, orgId: string, projectId: string) {
  const { row } = await editableProject(deps.db, userId, orgId, projectId);
  await deps.db.update(projects).set({ archivedAt: new Date(), updatedAt: new Date() }).where(eq(projects.id, row.id));
}

/** Prepares it again after a failure (or to check the folder is still there). */
export async function retryCodeProject(deps: CodeProjectDeps, userId: string, orgId: string, projectId: string) {
  const { row, canEdit } = await editableProject(deps.db, userId, orgId, projectId);
  const [saved] = await deps.db
    .update(projects)
    .set({ workspaceState: "preparing", workspaceError: null, updatedAt: new Date() })
    .where(eq(projects.id, row.id))
    .returning();
  if (!saved) throw new NotFoundError("Project not found");
  prepareLater(deps, saved.id);
  return viewOf(saved, canEdit);
}

/**
 * Keeps the coding CLI's session to resume in the project's folder (ADR 0294 §5): written by the server as a turn
 * reports it, never by a client.
 */
export async function setCodeProjectClaudeSession(
  db: Database,
  orgId: string,
  projectId: string,
  sessionId: string | null,
) {
  await db
    .update(projects)
    .set({ claudeSessionId: sessionId, updatedAt: new Date() })
    .where(and(eq(projects.orgId, orgId), eq(projects.id, projectId)));
}

/* ───────── its sessions: a worktree each (ADR 0295) ───────── */

/**
 * Opens a session on a project (ADR 0295): a code session (ADR 0215) whose local project is the project's folder, so
 * it works in a worktree of its own made from there (`.worktrees/c-<id>`, on its own branch), its first conversation
 * resumes one coding CLI session, and its turns take the project's time limit and allowed commands. `text` is the
 * request, the conversation's first message. Who reads the project and whom its agent answers opens one; the project
 * must be ready on the computer its agent uses now.
 */
export async function openCodeProjectSession(
  deps: CodeSessionDeps & { postRequest: (channelId: string, rootId: string, text: string) => Promise<unknown> },
  userId: string,
  orgId: string,
  projectId: string,
  input: { text: string; title?: string },
): Promise<CodeSessionView> {
  const row = await projectRow(deps.db, orgId, projectId);
  const { agent } = await projectAgent(deps.db, userId, orgId, row.agentId, false).catch((error) => {
    throw error instanceof NotFoundError ? new NotFoundError("Project not found") : error;
  });
  if (codeProjectWorkspaceStateOf(row.workspaceState) !== "ready")
    throw new ConflictError("The project's folder isn't ready yet", "code_project.not_ready");
  if (!row.machineId || row.machineId !== agent.machineId)
    throw new ConflictError("The project's folder is on a computer its agent no longer uses", "code_project.moved");
  return createCodeSession(deps, userId, orgId, {
    agentId: agent.id,
    repo: row.slug,
    text: input.text,
    ...(input.title ? { title: input.title } : {}),
    project: { id: row.id, slug: row.slug, workspacePath: row.workspacePath },
  });
}

/** The project's open sessions `userId` takes part in, newest activity first (ADR 0295). */
export async function listCodeProjectSessions(
  db: Database,
  userId: string,
  orgId: string,
  projectId: string,
): Promise<CodeSessionView[]> {
  await getCodeProject(db, userId, orgId, projectId);
  return (await listCodeSessions(db, userId, orgId)).filter((s) => s.codeProjectId === projectId);
}

/* ───────── the folder and its CLAUDE.md, on the computer ───────── */

/** Projects being prepared in this process (a second call while one runs does nothing). */
const preparing = new Set<string>();

function prepareLater(deps: CodeProjectDeps, projectId: string) {
  void prepareCodeProject(deps, projectId).catch((error) =>
    deps.log?.warn("project prepare failed", { projectId, error: String(error) }),
  );
}

/**
 * Makes the project's folder on its computer as its agent (a git repository of its own, `ensureLocalProject`), then
 * writes the managed part of its `CLAUDE.md` from the settings and commits it there, so a code session's worktree
 * starts with it. Offline or paused: nothing changes (tried again when the computer is back, `ensureCodeProjectsOn`).
 * Idempotent: a folder whose `CLAUDE.md` already has the settings' part is left alone.
 */
export async function prepareCodeProject(deps: CodeProjectDeps, projectId: string): Promise<CodeProjectRow | null> {
  if (preparing.has(projectId)) return null;
  preparing.add(projectId);
  try {
    return await prepare(deps, projectId);
  } finally {
    preparing.delete(projectId);
  }
}

async function prepare(deps: CodeProjectDeps, projectId: string): Promise<CodeProjectRow | null> {
  const [row] = await deps.db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!row || row.archivedAt) return row ?? null;
  const part = renderCodeProjectClaudeMd(row.name, row.context);
  const digest = digestOf(part);
  if (row.workspaceState === "ready" && row.claudeMdDigest === digest) return row;
  const hub = deps.hub;
  if (!hub || !row.machineId) return row;
  const machineId = row.machineId;
  const status = await hub.status(machineId).catch(() => null);
  if (!status?.online || status.orgId !== row.orgId) return row;
  const agent = await getAgentCached(deps.db, row.orgId, row.agentId);
  if (!agent) return row;
  const scope: AgentScope = { id: agent.id, handle: agent.handle };

  const made = await ensureLocalProject(hub, machineId, row.workspacePath, scope, agent.name);
  if (made === "away") return row;
  if (made !== "ok") return fail(deps, row, made);

  const file = `${row.workspacePath}/${CLAUDE_MD_FILE}`;
  try {
    const read = await hub.call<"read">(machineId, {
      op: "read",
      path: file,
      maxBytes: CLAUDE_MD_MAX_BYTES,
      agent: scope,
    });
    const existing = read.base64 === null ? null : Buffer.from(read.base64, "base64").toString("utf8");
    const next = mergeClaudeMd(existing, part);
    if (next !== existing) {
      await hub.call<"write">(machineId, {
        op: "write",
        path: file,
        base64: Buffer.from(next, "utf8").toString("base64"),
        agent: scope,
      });
    }
    const who = `-c user.name=${shellQuote(agent.name)} -c user.email=${shellQuote(`${scope.handle}@agents.local`)}`;
    const commit = await hub.call<"exec">(machineId, {
      op: "exec",
      command:
        `cd ${shellQuote(row.workspacePath)} && git add -- ${CLAUDE_MD_FILE} && ` +
        `(git diff --cached --quiet -- ${CLAUDE_MD_FILE} || git ${who} commit -q -m ${shellQuote(CLAUDE_MD_COMMIT)} -- ${CLAUDE_MD_FILE})`,
      timeoutSeconds: 60,
      stream: false,
      agent: scope,
    });
    if (commit.exitCode !== 0) return fail(deps, row, commit.stderr.trim() || "CLAUDE.md couldn't be committed.");
  } catch (error) {
    if (error instanceof MachineOfflineError || error instanceof MachinePausedError) return row;
    return fail(deps, row, error instanceof Error ? error.message : String(error));
  }
  // Written from what the row said when this began: a change made meanwhile is written by its own preparation.
  const [saved] = await deps.db
    .update(projects)
    .set({ workspaceState: "ready", workspaceError: null, claudeMdDigest: digest, claudeMdWrittenAt: new Date() })
    .where(eq(projects.id, row.id))
    .returning();
  if (saved && digestOf(renderCodeProjectClaudeMd(saved.name, saved.context)) !== digest) prepareLater(deps, saved.id);
  return saved ?? row;
}

async function fail(deps: CodeProjectDeps, row: CodeProjectRow, error: string) {
  const [saved] = await deps.db
    .update(projects)
    .set({ workspaceState: "failed", workspaceError: cutTextEnd(error, ERROR_CHARS) })
    .where(eq(projects.id, row.id))
    .returning();
  return saved ?? row;
}

/** The computer is back: its projects that wait for it (preparing: new, or settings it hasn't written yet) go on. */
export async function ensureCodeProjectsOn(deps: CodeProjectDeps, machineId: string) {
  const rows = await deps.db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(eq(projects.machineId, machineId), isNull(projects.archivedAt), eq(projects.workspaceState, "preparing")),
    );
  for (const row of rows) await prepareCodeProject(deps, row.id);
}
