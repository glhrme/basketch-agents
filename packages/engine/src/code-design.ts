import {
  DESIGN_SPEC_PATH,
  type DesignSpec,
  designSpecText,
  parseDesignSpec,
  validateDesignSpec,
} from "@agenteschat/ui/design/spec";
import {
  type CodeSessionDeps,
  type CodeSessionRow,
  codeSessionOf,
  readWorktreeFile,
  requireCodeSession,
  requireSessionWriter,
  writeWorktreeFile,
} from "./code-sessions";
import { ConflictError, ValidationError } from "./errors";
import { getMessage } from "./messages";

/*
 * A code project's design (ADR 0297): the visual spec a person edits in a session's Design section, kept as
 * `.ui-canvas/current-spec.json` in the session's worktree, read and written through the same file path as the Files
 * tab (the runner's own `exec` and `write` ops, as the session's agent), and "Apply design to code": a message in the
 * session's conversation that names the file and nothing else, so the CLI reads the spec itself, on its resumed
 * session, under the project's CLAUDE.md.
 */

/** What "Apply design to code" says to the session's agent: the file, never its content. */
export const APPLY_DESIGN_TEXT =
  "Leia a especificação visual atualizada em `.ui-canvas/current-spec.json` e implemente/atualize os componentes correspondentes seguindo as regras do CLAUDE.md.";

/** Most of the file the server reads or writes (bytes). The limits of the spec keep a real one far under it. */
export const DESIGN_SPEC_MAX_BYTES = 256 * 1024;

/**
 * The spec as the worktree holds it: `ok` with the spec, `missing` (no file yet: the canvas starts from a starter),
 * `invalid` (the file is there but isn't a spec this reads: `error` says why, and a save over it needs its `rev`).
 * `rev` is the file's git blob hash, empty while it is missing: a save sends the one it started from.
 */
export interface CodeDesign {
  path: typeof DESIGN_SPEC_PATH;
  state: "ok" | "missing" | "invalid";
  spec: DesignSpec | null;
  error: string | null;
  rev: string;
}

/** Only a code project's session, with its worktree, has a design. */
async function designSession(deps: CodeSessionDeps, userId: string, orgId: string, sessionId: string) {
  const row = await requireCodeSession(deps.db, userId, orgId, sessionId);
  if (!row.codeProjectId)
    throw new ConflictError("Only a code project's session has a design", "code_design.not_project");
  if (row.worktreeState !== "ready" || !row.worktreePath)
    throw new ConflictError("The session's worktree isn't ready yet", "code_design.not_ready");
  return row;
}

async function readDesign(deps: CodeSessionDeps, row: CodeSessionRow): Promise<CodeDesign> {
  // The server names this file itself: read it even where the project's .gitignore leaves it out.
  const file = await readWorktreeFile(deps, row, DESIGN_SPEC_PATH, { evenIgnored: true });
  const base = { path: DESIGN_SPEC_PATH, rev: file.rev } as const;
  if (file.state === "missing") return { ...base, state: "missing", spec: null, error: null, rev: "" };
  if (file.state !== "ok")
    return { ...base, state: "invalid", spec: null, error: `The file can't be read here (${file.state}).` };
  if (file.truncated || file.size > DESIGN_SPEC_MAX_BYTES)
    return { ...base, state: "invalid", spec: null, error: "The file is too large to be a spec." };
  const read = parseDesignSpec(file.content);
  return read.ok
    ? { ...base, state: "ok", spec: read.spec, error: null }
    : { ...base, state: "invalid", spec: null, error: read.error };
}

/** The session's design, for whoever reads the session. */
export async function codeSessionDesign(
  deps: CodeSessionDeps,
  userId: string,
  orgId: string,
  sessionId: string,
): Promise<CodeDesign> {
  return readDesign(deps, await designSession(deps, userId, orgId, sessionId));
}

/**
 * Saves the design: checked whole (`code_design.invalid` with the reason), by whoever the session's agent answers, as
 * that agent. `rev` is what the person started from (empty for a file that wasn't there): the file holding something
 * else by now (the agent edited it meanwhile) is `code_design.changed`, unless `overwrite` says theirs wins.
 */
export async function saveCodeSessionDesign(
  deps: CodeSessionDeps,
  userId: string,
  orgId: string,
  sessionId: string,
  input: { spec: unknown; rev: string; overwrite?: boolean },
): Promise<CodeDesign> {
  const row = await designSession(deps, userId, orgId, sessionId);
  await requireSessionWriter(deps, row, userId);
  const checked = validateDesignSpec(input.spec);
  if (!checked.ok) throw new ValidationError(checked.error, "code_design.invalid");
  const data = Buffer.from(designSpecText(checked.spec), "utf8");
  if (data.byteLength > DESIGN_SPEC_MAX_BYTES)
    throw new ValidationError("The spec is too large", "code_design.invalid");
  const now = await readDesign(deps, row);
  if (now.rev !== input.rev && !input.overwrite)
    throw new ConflictError("The design changed since it was opened", "code_design.changed");
  await writeWorktreeFile(deps, row, DESIGN_SPEC_PATH, data);
  return readDesign(deps, row);
}

/**
 * "Apply design to code": once the file holds a spec this reads, posts `APPLY_DESIGN_TEXT` as the person in the
 * session's conversation (its first, or the one `rootId` names), through the chat's own path, which starts the
 * session's agent on it like any message of theirs.
 */
export async function applyCodeSessionDesign(
  deps: CodeSessionDeps & { postRequest: (channelId: string, rootId: string, text: string) => Promise<unknown> },
  userId: string,
  orgId: string,
  sessionId: string,
  input: { rootId?: string } = {},
): Promise<{ rootId: string; text: string }> {
  const row = await designSession(deps, userId, orgId, sessionId);
  await requireSessionWriter(deps, row, userId);
  let rootId = row.rootMessageId;
  if (input.rootId && input.rootId !== rootId) {
    const root = await getMessage(deps.db, orgId, input.rootId);
    if (!root || root.channelId !== row.channelId || root.threadId || codeSessionOf(root.meta)?.sessionId !== row.id)
      throw new ValidationError("Not a conversation of this session", "code_design.conversation");
    rootId = root.id;
  }
  const design = await readDesign(deps, row);
  if (design.state === "missing") throw new ConflictError("Save the design before applying it", "code_design.missing");
  if (design.state === "invalid")
    throw new ConflictError(design.error ?? "The design file isn't a spec", "code_design.invalid_file");
  await deps.postRequest(row.channelId, rootId, APPLY_DESIGN_TEXT);
  return { rootId, text: APPLY_DESIGN_TEXT };
}
