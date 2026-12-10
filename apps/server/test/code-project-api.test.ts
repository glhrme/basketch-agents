import { afterEach, expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION, type ServerFrame } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import { browser, createTestServer, joinByInvitation, pairComputer, seedOrg, signUp, type TestServer } from "./harness";

/** The project routes of ADR 0294: made, read, changed and closed over the API, its folder on a fake runner. */

let t: TestServer | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const RUNNER = {
  hostname: "box",
  os: "linux",
  arch: "x64",
  version: "0.9.0",
  protocol: MACHINE_PROTOCOL_VERSION,
  workspace: "/srv/agentes",
};

type Request = Extract<ServerFrame, { type: "request" }>;

/** A runner whose files are a map: `read` and `write` go there, `exec` succeeds. */
function fakeRunner(server: TestServer, files: Map<string, string>) {
  const hub = server.engine.machineHub;
  const reply = (frame: unknown) => hub.message(conn, JSON.stringify(frame));
  const answer = (frame: Request) => {
    const req = frame as unknown as { op: string; path?: string; base64?: string };
    if (req.op === "exec") return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    if (req.op === "read") {
      const text = files.get(req.path ?? "");
      return { base64: text === undefined ? null : Buffer.from(text).toString("base64") };
    }
    if (req.op === "write") {
      files.set(req.path ?? "", Buffer.from(req.base64 ?? "", "base64").toString("utf8"));
      return { size: 0 };
    }
    return {};
  };
  const conn = hub.open({
    send(text: string) {
      const frame = JSON.parse(text) as ServerFrame;
      if (frame.type !== "request") return;
      setTimeout(() => void reply({ type: "result", id: frame.id, ok: true, data: answer(frame) }), 1);
    },
    close() {},
  });
  return { hello: (token: string) => reply({ type: "hello", token, ...RUNNER, exec: true }) };
}

async function until(check: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

test("a project is made, prepared on the agent's computer, changed and closed; a member reads it only", async () => {
  const server = await createTestServer({ env: { ALLOW_SIGNUP: "true" } });
  t = server;
  const owner = browser(server);
  await signUp(owner, "owner@example.com");
  const org = await seedOrg(owner);
  const bia = await joinByInvitation(server, owner, org.orgId, "bia@example.com");
  const api = (b: typeof owner) => (path: string, init?: Parameters<typeof owner>[1]) =>
    b(`/api/app/organizations/${org.orgId}${path}`, init);

  const paired = await pairComputer(server, api(owner), { ...RUNNER, exec: true }, { name: "Box" });
  await server.db
    .update(schema.agents)
    .set({ machineId: paired.machineId, brain: "claude_code" })
    .where(eq(schema.agents.id, org.agentId));
  const files = new Map<string, string>();
  await fakeRunner(server, files).hello(paired.token);

  const made = await api(owner)("/code-projects", {
    json: {
      agentId: org.agentId,
      name: "App Dashboard",
      context: { stack: ["Vite", "React"], rules: ["One component per file"] },
    },
  });
  expect(made.status).toBe(201);
  const project = (await made.json()) as { id: string; slug: string; devServerPort: number; workspacePath: string };
  expect(project).toMatchObject({
    slug: "app-dashboard",
    workspacePath: "projects/app-dashboard",
    devServerPort: 5173,
  });

  const read = async (b: typeof owner) =>
    (await (await api(b)(`/code-projects/${project.id}`)).json()) as {
      canEdit: boolean;
      workspace: { state: string; claudeMdCurrent: boolean };
    };
  await until(async () => (await read(owner)).workspace.state === "ready", "the project ready");
  expect(files.get("projects/app-dashboard/CLAUDE.md")).toContain("## Stack\n\n- Vite\n- React");

  const changed = await api(owner)(`/code-projects/${project.id}`, {
    method: "PATCH",
    json: { context: { stack: ["Next.js"] } },
  });
  expect(changed.status).toBe(200);
  await until(async () => (await read(owner)).workspace.claudeMdCurrent, "CLAUDE.md written again");
  expect(files.get("projects/app-dashboard/CLAUDE.md")).toContain("- Next.js");
  expect(files.get("projects/app-dashboard/CLAUDE.md")).not.toContain("One component per file");

  expect((await read(bia)).canEdit).toBe(false);
  const refused = await api(bia)(`/code-projects/${project.id}`, { method: "PATCH", json: { name: "Mine" } });
  expect(refused.status).toBe(403);

  const listed = (await (await api(owner)("/code-projects")).json()) as { projects: { id: string }[] };
  expect(listed.projects.map((p) => p.id)).toEqual([project.id]);
  expect((await api(owner)(`/code-projects/${project.id}`, { method: "DELETE" })).status).toBe(204);
  expect((await api(owner)(`/code-projects/${project.id}`)).status).toBe(404);
});
