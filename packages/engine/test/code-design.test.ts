import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import type { MachineRequest } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  addDesignNode,
  DESIGN_SPEC_PATH,
  designSpecText,
  moveDesignNode,
  removeDesignNode,
  starterDesignSpec,
  updateDesignNode,
  validateDesignSpec,
} from "@agenteschat/ui/design/spec";
import {
  APPLY_DESIGN_TEXT,
  applyCodeSessionDesign,
  codeSessionDesign,
  createCodeProject,
  openCodeProjectSession,
  prepareCodeSession,
  saveCodeSessionDesign,
} from "../src";
import { agentOn, fakeHub, pairedComputer } from "./code-session-helpers";
import { type Fixture, setup } from "./fixtures";

/**
 * A code project's design (ADR 0297): the spec checked the same everywhere, kept as `.ui-canvas/current-spec.json` in
 * the session's worktree through the agent's own file ops, and "Apply design to code" naming the file, never its body.
 */

setDefaultTimeout(30_000);

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

const words = { title: "Preços", lead: "Planos", action: "Assinar" };

describe("the spec", () => {
  test("a starter spec is valid and comes back the same", () => {
    const spec = starterDesignSpec(words);
    expect(validateDesignSpec(spec)).toEqual({ ok: true, spec });
  });

  test("an unknown version, a missing token, a duplicate id or a child of a text are refused", () => {
    const spec = starterDesignSpec(words);
    expect(validateDesignSpec({ ...spec, version: 2 }).ok).toBe(false);
    const gone = updateDesignNode(spec, "title", { style: { color: "$nope" } });
    expect(validateDesignSpec(gone)).toMatchObject({ ok: false, error: expect.stringContaining("nope") });
    const twice = {
      ...spec,
      root: { ...spec.root, children: [...(spec.root.children ?? []), spec.root.children?.[0]] },
    };
    expect(validateDesignSpec(twice)).toMatchObject({ ok: false, error: expect.stringContaining("title") });
    const nested = {
      ...spec,
      root: {
        ...spec.root,
        children: [{ id: "t", name: "T", kind: "text", children: [{ id: "x", name: "X", kind: "text" }] }],
      },
    };
    expect(validateDesignSpec(nested).ok).toBe(false);
    expect(validateDesignSpec({ ...spec, tokens: { ...spec.tokens, colors: { primary: "red" } } }).ok).toBe(false);
  });

  test("fields it doesn't know are dropped", () => {
    const spec = starterDesignSpec(words);
    const check = validateDesignSpec({ ...spec, extra: 1, root: { ...spec.root, onClick: "alert(1)" } });
    expect(check.ok && "extra" in check.spec).toBe(false);
    expect(check.ok && "onClick" in check.spec.root).toBe(false);
  });

  test("edits add, move and remove nodes without touching the rest", () => {
    const spec = starterDesignSpec(words);
    const added = addDesignNode(spec, "page", { id: "card", name: "Card", kind: "frame" });
    expect(added.root.children?.map((c) => c.id)).toEqual(["title", "lead", "action", "card"]);
    expect(addDesignNode(spec, "title", { id: "x", name: "X", kind: "text" })).toBe(spec);
    const moved = moveDesignNode(added, "card", -1);
    expect(moved.root.children?.map((c) => c.id)).toEqual(["title", "lead", "card", "action"]);
    expect(removeDesignNode(moved, "card").root.children?.map((c) => c.id)).toEqual(["title", "lead", "action"]);
    expect(removeDesignNode(spec, "page")).toBe(spec);
  });
});

/** A fake worktree: the file ops the server sends, answered from a map of files. */
function worktreeAnswer(files: Map<string, string>) {
  const rev = (text: string) => createHash("sha1").update(text).digest("hex");
  return (req: MachineRequest) => {
    if (req.op === "write") {
      const path = String(req.path).replace(/^\.worktrees\/c-[^/]+\//, "");
      files.set(path, Buffer.from(String(req.base64), "base64").toString("utf8"));
      return { size: 0 };
    }
    if (req.op === "exec") {
      const command = String(req.command);
      const path = /p='([^']+)'/.exec(command)?.[1] ?? "";
      const text = files.get(path);
      const stdout = text === undefined ? "missing\n" : `ok ${Buffer.byteLength(text)} ${rev(text)}\n${text}`;
      return { exitCode: 0, stdout, stderr: "", timedOut: false };
    }
    return {};
  };
}

async function projectSession(fx: Fixture, files: Map<string, string>) {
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
  const answer = worktreeAnswer(files);
  const computer = fakeHub(fx, {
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
  // The file guard's reads (`p='…'`) answer from the map; every other exec (git setup) is the fake's.
  const hub: typeof computer.hub = {
    ...computer.hub,
    call: (async (machineId: string, req: MachineRequest, o?: unknown) => {
      if (req.op !== "exec" || !String(req.command).startsWith("p="))
        return computer.hub.call(machineId, req, o as never);
      computer.calls.push({ machineId, req });
      return answer(req);
    }) as typeof computer.hub.call,
  };
  const posted: { channelId: string; rootId: string; text: string }[] = [];
  const deps = {
    db: fx.db,
    pubsub: fx.pubsub,
    hub,
    postRequest: async (channelId: string, rootId: string, text: string) => {
      posted.push({ channelId, rootId, text });
    },
  };
  const session = await openCodeProjectSession(deps, fx.owner.id, fx.org.id, project.id, { text: "A pricing page" });
  await prepareCodeSession(deps, session.id);
  posted.length = 0;
  return { deps, session, posted, calls: computer.calls };
}

describe("a session's design", () => {
  test("missing at first, saved into the worktree as the agent, then read back", async () => {
    f = await setup();
    const files = new Map<string, string>();
    const { deps, session, calls } = await projectSession(f, files);
    const first = await codeSessionDesign(deps, f.owner.id, f.org.id, session.id);
    expect(first).toMatchObject({ state: "missing", spec: null, rev: "", path: DESIGN_SPEC_PATH });
    const spec = starterDesignSpec(words);
    const saved = await saveCodeSessionDesign(deps, f.owner.id, f.org.id, session.id, { spec, rev: "" });
    expect(saved.state).toBe("ok");
    expect(saved.spec).toEqual(spec);
    expect(files.get(DESIGN_SPEC_PATH)).toBe(designSpecText(spec));
    const write = calls.find((c) => c.req.op === "write")?.req as { path?: string; agent?: { id: string } };
    expect(write.path).toMatch(/^\.worktrees\/c-[^/]+\/\.ui-canvas\/current-spec\.json$/);
    expect(write.agent?.id).toBe(f.agent.id);
  });

  test("a save from a stale rev is refused unless it overwrites; an invalid spec never reaches the file", async () => {
    f = await setup();
    const files = new Map<string, string>();
    const { deps, session } = await projectSession(f, files);
    const spec = starterDesignSpec(words);
    const saved = await saveCodeSessionDesign(deps, f.owner.id, f.org.id, session.id, { spec, rev: "" });
    files.set(DESIGN_SPEC_PATH, designSpecText(updateDesignNode(spec, "title", { text: "Edited by the agent" })));
    const mine = updateDesignNode(spec, "lead", { text: "Mine" });
    expect(
      saveCodeSessionDesign(deps, f.owner.id, f.org.id, session.id, { spec: mine, rev: saved.rev }),
    ).rejects.toMatchObject({ code: "code_design.changed" });
    const forced = await saveCodeSessionDesign(deps, f.owner.id, f.org.id, session.id, {
      spec: mine,
      rev: saved.rev,
      overwrite: true,
    });
    expect(forced.spec).toEqual(mine);
    const before = files.get(DESIGN_SPEC_PATH);
    expect(
      saveCodeSessionDesign(deps, f.owner.id, f.org.id, session.id, {
        spec: { ...mine, version: 9 },
        rev: forced.rev,
      }),
    ).rejects.toMatchObject({ code: "code_design.invalid" });
    expect(files.get(DESIGN_SPEC_PATH)).toBe(before);
  });

  test("a file that isn't a spec reads as invalid, with why", async () => {
    f = await setup();
    const files = new Map<string, string>([[DESIGN_SPEC_PATH, "{not json"]]);
    const { deps, session } = await projectSession(f, files);
    const read = await codeSessionDesign(deps, f.owner.id, f.org.id, session.id);
    expect(read).toMatchObject({ state: "invalid", spec: null });
    expect(read.error).toContain("JSON");
    expect(read.rev).not.toBe("");
  });

  test("Apply posts only the file's name in the session's conversation, once a spec is saved", async () => {
    f = await setup();
    const files = new Map<string, string>();
    const { deps, session, posted } = await projectSession(f, files);
    expect(applyCodeSessionDesign(deps, f.owner.id, f.org.id, session.id)).rejects.toMatchObject({
      code: "code_design.missing",
    });
    await saveCodeSessionDesign(deps, f.owner.id, f.org.id, session.id, { spec: starterDesignSpec(words), rev: "" });
    const applied = await applyCodeSessionDesign(deps, f.owner.id, f.org.id, session.id);
    expect(applied.text).toBe(APPLY_DESIGN_TEXT);
    expect(posted).toEqual([{ channelId: session.channelId, rootId: session.rootId, text: APPLY_DESIGN_TEXT }]);
    expect(APPLY_DESIGN_TEXT).toContain(".ui-canvas/current-spec.json");
    expect(APPLY_DESIGN_TEXT).not.toContain("Preços");
    expect(
      applyCodeSessionDesign(deps, f.owner.id, f.org.id, session.id, { rootId: crypto.randomUUID() }),
    ).rejects.toMatchObject({ code: "code_design.conversation" });
  });

  test("a session outside a code project has no design", async () => {
    f = await setup();
    const files = new Map<string, string>();
    const { deps, session } = await projectSession(f, files);
    await f.db.update(schema.codeSessions).set({ codeProjectId: null }).where(eq(schema.codeSessions.id, session.id));
    expect(codeSessionDesign(deps, f.owner.id, f.org.id, session.id)).rejects.toMatchObject({
      code: "code_design.not_project",
    });
  });
});
