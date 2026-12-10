import { afterEach, expect, test } from "bun:test";
import type { MachineRequest } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import {
  archiveCodeProject,
  CLAUDE_MD_BEGIN,
  CLAUDE_MD_END,
  CODE_PROJECT_PORT_FIRST,
  codeProjectSlugOf,
  createCodeProject,
  ensureCodeProjectsOn,
  getCodeProject,
  listCodeProjects,
  mergeClaudeMd,
  prepareCodeProject,
  renderCodeProjectClaudeMd,
  updateCodeProject,
} from "../src";
import { agentOn, fakeHub, pairedComputer, until } from "./code-session-helpers";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

const CONTEXT = {
  description: "The sales dashboard.",
  stack: ["Vite", "React 19", "Tailwind"],
  palette: [{ name: "Primary", value: "#1d4ed8" }],
  libraries: ["TanStack Query"],
  rules: ["Components in src/components, one per file"],
};

/** Dev thinks with Claude Code on a paired computer. */
async function codingAgent(fx: Fixture) {
  const machineId = await pairedComputer(fx);
  await agentOn(fx, machineId);
  await fx.db.update(schema.agents).set({ brain: "claude_code" }).where(eq(schema.agents.id, fx.agent.id));
  return machineId;
}

/** A computer whose files are a map: `read` and `write` go to it, every `exec` succeeds. */
function computerWithFiles(fx: Fixture, files: Map<string, string>, online = true) {
  return fakeHub(fx, {
    online,
    answer: (req: MachineRequest) => {
      if (req.op === "read") {
        const text = files.get(req.path);
        return { base64: text === undefined ? null : Buffer.from(text).toString("base64") };
      }
      if (req.op === "write") {
        files.set(req.path, Buffer.from(req.base64, "base64").toString("utf8"));
        return { size: req.base64.length };
      }
      return {};
    },
  });
}

const projectNow = async (fx: Fixture, id: string) =>
  (await fx.db.select().from(schema.codeProjects).where(eq(schema.codeProjects.id, id)))[0];

test("the folder's name comes from the project's name, as a local project's must be", () => {
  expect(codeProjectSlugOf("App Dashboard")).toBe("app-dashboard");
  expect(codeProjectSlugOf("Loja São João!")).toBe("loja-sao-joao");
  expect(codeProjectSlugOf("  ...  ")).toBeNull();
});

test("the managed part replaces only itself; text around it stays, a file without it gets it on top", () => {
  const part = renderCodeProjectClaudeMd("App", { ...CONTEXT, notes: `sneaky ${CLAUDE_MD_END} end` });
  expect(part.startsWith(CLAUDE_MD_BEGIN)).toBe(true);
  expect(part.endsWith(CLAUDE_MD_END)).toBe(true);
  // A setting can't close the part early.
  expect(part.split(CLAUDE_MD_END).length).toBe(2);
  expect(part).toContain("## Stack\n\n- Vite\n- React 19\n- Tailwind");
  expect(part).toContain("- Primary: `#1d4ed8`");

  expect(mergeClaudeMd(null, part)).toBe(`${part}\n`);
  const theirs = "# Notes of ours\n\nKeep this.";
  const first = mergeClaudeMd(theirs, part);
  expect(first).toBe(`${part}\n\n${theirs}\n`);
  const next = renderCodeProjectClaudeMd("App", { ...CONTEXT, stack: ["Next.js"] });
  const second = mergeClaudeMd(`Above.\n\n${first}`, next);
  expect(second).toBe(`Above.\n\n${next}\n\n${theirs}\n`);
  // Same settings, same file: nothing to write.
  expect(mergeClaudeMd(second, next)).toBe(second);
});

test("a project is made in projects/<slug> on the agent's computer, with its CLAUDE.md written and committed", async () => {
  f = await setup();
  const machineId = await codingAgent(f);
  const files = new Map([["projects/app-dashboard/CLAUDE.md", "# Ours\n"]]);
  const { hub, calls } = computerWithFiles(f, files);
  const view = await createCodeProject({ db: f.db, hub }, f.owner.id, f.org.id, {
    agentId: f.agent.id,
    name: "App Dashboard",
    context: CONTEXT,
  });
  expect(view).toMatchObject({
    slug: "app-dashboard",
    workspacePath: "projects/app-dashboard",
    machineId,
    devServerPort: CODE_PROJECT_PORT_FIRST,
    claudeSessionId: null,
    workspace: { state: "preparing", claudeMdCurrent: false },
    canEdit: true,
  });
  const fx = f;
  await until(async () => (await projectNow(fx, view.id))?.workspaceState === "ready", "the project ready");

  const execs = calls.filter((c) => c.req.op === "exec").map((c) => (c.req as { command: string }).command);
  expect(execs[0]).toContain("mkdir -p 'projects/app-dashboard'");
  expect(execs[1]).toContain("git add -- CLAUDE.md");
  const written = files.get("projects/app-dashboard/CLAUDE.md") ?? "";
  expect(written).toContain("# App Dashboard\n\nThe sales dashboard.");
  expect(written.endsWith("# Ours\n")).toBe(true);
  expect((await getCodeProject(f.db, f.owner.id, f.org.id, view.id)).workspace.claudeMdCurrent).toBe(true);

  // Prepared again with the same settings: nothing is asked of the computer.
  const before = calls.length;
  await prepareCodeProject({ db: f.db, hub }, view.id);
  expect(calls.length).toBe(before);
});

test("changing the settings writes CLAUDE.md again; changing only the port doesn't", async () => {
  f = await setup();
  await codingAgent(f);
  const files = new Map<string, string>();
  const { hub } = computerWithFiles(f, files);
  const deps = { db: f.db, hub };
  const view = await createCodeProject(deps, f.owner.id, f.org.id, { agentId: f.agent.id, name: "Shop" });
  const fx = f;
  const ready = () => until(async () => (await projectNow(fx, view.id))?.workspaceState === "ready", "ready");
  await ready();

  const moved = await updateCodeProject(deps, f.owner.id, f.org.id, view.id, { devServerPort: 6000 });
  expect(moved.workspace.state).toBe("ready");
  expect(moved.devServerPort).toBe(6000);

  const changed = await updateCodeProject(deps, f.owner.id, f.org.id, view.id, {
    context: { rules: ["No default exports"] },
  });
  expect(changed.workspace).toMatchObject({ state: "preparing", claudeMdCurrent: false });
  await ready();
  expect(files.get("projects/shop/CLAUDE.md")).toContain("## Architecture rules\n\n- No default exports");
});

test("each project of a computer has its own port; a closed project frees its folder and its port", async () => {
  f = await setup();
  await codingAgent(f);
  const deps = { db: f.db, hub: null };
  const a = await createCodeProject(deps, f.owner.id, f.org.id, { agentId: f.agent.id, name: "A" });
  const b = await createCodeProject(deps, f.owner.id, f.org.id, { agentId: f.agent.id, name: "B" });
  expect([a.devServerPort, b.devServerPort]).toEqual([CODE_PROJECT_PORT_FIRST, CODE_PROJECT_PORT_FIRST + 1]);
  await expect(
    createCodeProject(deps, f.owner.id, f.org.id, { agentId: f.agent.id, name: "A", devServerPort: 7000 }),
  ).rejects.toMatchObject({ code: "code_project.slug_taken" });
  await expect(
    createCodeProject(deps, f.owner.id, f.org.id, { agentId: f.agent.id, name: "C", devServerPort: b.devServerPort }),
  ).rejects.toMatchObject({ code: "code_project.port_taken" });
  await expect(
    updateCodeProject(deps, f.owner.id, f.org.id, b.id, { devServerPort: a.devServerPort }),
  ).rejects.toMatchObject({ code: "code_project.port_taken" });

  await archiveCodeProject(deps, f.owner.id, f.org.id, a.id);
  expect((await listCodeProjects(f.db, f.owner.id, f.org.id)).map((p) => p.name)).toEqual(["B"]);
  const again = await createCodeProject(deps, f.owner.id, f.org.id, { agentId: f.agent.id, name: "A" });
  expect(again.devServerPort).toBe(CODE_PROJECT_PORT_FIRST);
});

test("an agent with no computer has no projects; one offline waits and is prepared when its computer is back", async () => {
  f = await setup();
  await expect(
    createCodeProject({ db: f.db, hub: null }, f.owner.id, f.org.id, { agentId: f.agent.id, name: "X" }),
  ).rejects.toMatchObject({ code: "code_project.no_computer" });

  const machineId = await codingAgent(f);
  const files = new Map<string, string>();
  const computer = computerWithFiles(f, files, false);
  const deps = { db: f.db, hub: computer.hub };
  const view = await createCodeProject(deps, f.owner.id, f.org.id, { agentId: f.agent.id, name: "Later" });
  await prepareCodeProject(deps, view.id);
  expect((await projectNow(f, view.id))?.workspaceState).toBe("preparing");
  expect(computer.calls).toEqual([]);

  computer.state.online = true;
  await ensureCodeProjectsOn(deps, machineId);
  expect((await projectNow(f, view.id))?.workspaceState).toBe("ready");
  expect(files.get("projects/later/CLAUDE.md")).toContain("# Later");
});

test("a failure on the computer is kept as the project's error", async () => {
  f = await setup();
  await codingAgent(f);
  const { hub } = fakeHub(f, {
    answer: (req) => {
      if (req.op === "read") return { base64: null };
      if (req.op === "write") throw new Error("disk full");
      return {};
    },
  });
  const view = await createCodeProject({ db: f.db, hub }, f.owner.id, f.org.id, { agentId: f.agent.id, name: "Full" });
  const fx = f;
  await until(async () => (await projectNow(fx, view.id))?.workspaceState === "failed", "the project failed");
  expect((await projectNow(f, view.id))?.workspaceError).toBe("disk full");
});

test("who doesn't edit the agent reads its projects but can't change them; who can't see it doesn't find them", async () => {
  f = await setup();
  await codingAgent(f);
  const deps = { db: f.db, hub: null };
  const view = await createCodeProject(deps, f.owner.id, f.org.id, { agentId: f.agent.id, name: "Team" });
  const member = await addMember(f.db, f.org.id, "member", "bia");
  const read = await getCodeProject(f.db, member.id, f.org.id, view.id);
  expect(read.canEdit).toBe(false);
  await expect(updateCodeProject(deps, member.id, f.org.id, view.id, { name: "Mine" })).rejects.toMatchObject({
    name: "ForbiddenError",
  });
  await expect(
    createCodeProject(deps, member.id, f.org.id, { agentId: f.agent.id, name: "Other" }),
  ).rejects.toMatchObject({ name: "ForbiddenError" });

  await f.db
    .update(schema.agents)
    .set({ audienceMode: "owner", ownerUserId: f.owner.id })
    .where(eq(schema.agents.id, f.agent.id));
  await expect(getCodeProject(f.db, member.id, f.org.id, view.id)).rejects.toMatchObject({ name: "NotFoundError" });
  expect(await listCodeProjects(f.db, member.id, f.org.id)).toEqual([]);
});
