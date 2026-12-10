import {
  archiveCodeProject,
  CODE_PROJECT_LIMITS,
  CODE_PROJECT_PORT_FIRST,
  CODE_PROJECT_TURN_TIMEOUT,
  type CodeProjectDeps,
  createCodeProject,
  getCodeProject,
  listCodeProjects,
  retryCodeProject,
  updateCodeProject,
} from "@agenteschat/engine";
import { createRoute, z } from "@hono/zod-openapi";
import { type AppDeps, createAppRouter, errors, json, OrgParams, requireSession, security } from "./context";

const tags = ["Code"];

const Item = z.string().max(CODE_PROJECT_LIMITS.item);
const Items = z.array(Item).max(CODE_PROJECT_LIMITS.items);
const Color = z
  .object({ name: z.string().max(CODE_PROJECT_LIMITS.item), value: z.string().max(CODE_PROJECT_LIMITS.item) })
  .openapi("CodeProjectColor");

/** The settings its `CLAUDE.md` is written from (ADR 0294 §3). */
const CodeProjectContext = z
  .object({
    description: z.string().max(CODE_PROJECT_LIMITS.description).optional(),
    stack: Items.openapi({ description: "Languages, frameworks and tools: `Bun`, `React 19`, `Tailwind`." }),
    palette: z.array(Color).max(CODE_PROJECT_LIMITS.items).openapi({ description: "The colors: a name and a value." }),
    libraries: Items,
    rules: Items.openapi({ description: "Architecture rules and conventions, one per item." }),
    notes: z.string().max(CODE_PROJECT_LIMITS.notes).optional().openapi({ description: "Anything else, in Markdown." }),
  })
  .openapi("CodeProjectContext");

const CodeProjectContextInput = z.object({
  description: z.string().max(CODE_PROJECT_LIMITS.description).nullable().optional(),
  stack: Items.optional(),
  palette: z.array(Color).max(CODE_PROJECT_LIMITS.items).optional(),
  libraries: Items.optional(),
  rules: Items.optional(),
  notes: z.string().max(CODE_PROJECT_LIMITS.notes).nullable().optional(),
});

const CodeProject = z
  .object({
    id: z.uuid(),
    agentId: z.uuid().openapi({ description: "Who works in it: its folder is in this agent's folder." }),
    machineId: z.uuid().nullable(),
    name: z.string(),
    slug: z.string().openapi({ description: "The folder's name; it never changes." }),
    workspacePath: z
      .string()
      .openapi({ description: "The folder, relative to the agent's folder: `projects/<slug>`." }),
    claudeSessionId: z.string().nullable().openapi({
      description: "The coding CLI's last session in the folder, resumed on its next turn. Null before the first.",
    }),
    devServerPort: z.number().int(),
    context: CodeProjectContext,
    cli: z
      .object({
        allowedCommands: z.array(z.string()).openapi({
          description:
            "Commands its sessions run without asking anyone, as Claude Code's rules (`Bash(npm run build)`).",
        }),
        turnTimeoutSeconds: z.number().int().openapi({
          description: "The longest one turn of its sessions runs before it is stopped on the computer.",
        }),
      })
      .openapi({ description: "How its sessions run the coding CLI (ADR 0295)." }),
    workspace: z.object({
      state: z.enum(["preparing", "ready", "failed"]).openapi({
        description: "`ready`: the folder is on the computer and its `CLAUDE.md` has the settings.",
      }),
      error: z.string().nullable(),
      claudeMdCurrent: z.boolean(),
      claudeMdWrittenAt: z.string().nullable(),
    }),
    canEdit: z.boolean().openapi({ description: "The reader may change it: who edits its agent." }),
    createdBy: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .openapi("CodeProject");

const ProjectParams = OrgParams.extend({ projectId: z.uuid() });
const AllowedCommands = z
  .array(
    z
      .string()
      .min(1)
      .max(CODE_PROJECT_LIMITS.command + 6),
  )
  .max(CODE_PROJECT_LIMITS.commands)
  .openapi({
    description:
      "Commands its sessions run without asking (ADR 0295), each one plain command (`npm run build`) or its rule (`Bash(npm run build)`); the whole list.",
  });
const TurnTimeout = z
  .number()
  .int()
  .min(CODE_PROJECT_TURN_TIMEOUT.min)
  .max(CODE_PROJECT_TURN_TIMEOUT.max)
  .openapi({ description: `One turn's time limit, in seconds (${CODE_PROJECT_TURN_TIMEOUT.default} by default).` });
const Port = z.number().int().min(1024).max(65_535);

export function codeProjectRoutes(deps: AppDeps) {
  const { db } = deps;
  const app = createAppRouter(deps);
  app.use("/organizations/*", requireSession(deps.auth));
  const projectDeps = (): CodeProjectDeps => ({
    db,
    hub: deps.extras?.sandbox?.machines?.hub ?? null,
    ...(deps.log ? { log: deps.log } : {}),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-projects",
      tags,
      security,
      summary: "The projects of the agents I see, by name",
      request: { params: OrgParams, query: z.object({ agentId: z.uuid().optional() }) },
      responses: { 200: json(z.object({ projects: z.array(CodeProject) })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const { agentId } = c.req.valid("query");
      return c.json({ projects: await listCodeProjects(db, c.get("user").id, orgId, agentId ? { agentId } : {}) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-projects",
      tags,
      security,
      summary: "Makes a project: its row now, its folder and CLAUDE.md on the agent's computer right after",
      description: `Who edits the agent. The folder is \`projects/<slug>\` in the agent's folder, a git repository of its own; the dev server's port is the computer's next free one from ${CODE_PROJECT_PORT_FIRST} unless given.`,
      request: {
        params: OrgParams,
        body: {
          content: {
            "application/json": {
              schema: z.object({
                agentId: z.uuid(),
                name: z.string().min(1).max(CODE_PROJECT_LIMITS.name),
                slug: z.string().min(1).max(64).optional().openapi({
                  description:
                    "The folder's name (letters, digits, dots, dashes, underscores); from the name if left out.",
                }),
                devServerPort: Port.optional(),
                context: CodeProjectContextInput.optional(),
                allowedCommands: AllowedCommands.optional(),
                turnTimeoutSeconds: TurnTimeout.optional(),
              }),
            },
          },
        },
      },
      responses: { 201: json(CodeProject), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const input = c.req.valid("json");
      const project = await createCodeProject(projectDeps(), c.get("user").id, orgId, {
        agentId: input.agentId,
        name: input.name,
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        ...(input.devServerPort !== undefined ? { devServerPort: input.devServerPort } : {}),
        ...(input.context ? { context: input.context } : {}),
        ...(input.allowedCommands ? { allowedCommands: input.allowedCommands } : {}),
        ...(input.turnTimeoutSeconds !== undefined ? { turnTimeoutSeconds: input.turnTimeoutSeconds } : {}),
      });
      return c.json(project, 201);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/code-projects/{projectId}",
      tags,
      security,
      summary: "One project",
      request: { params: ProjectParams },
      responses: { 200: json(CodeProject), ...errors },
    }),
    async (c) => {
      const { orgId, projectId } = c.req.valid("param");
      return c.json(await getCodeProject(db, c.get("user").id, orgId, projectId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "patch",
      path: "/organizations/{orgId}/code-projects/{projectId}",
      tags,
      security,
      summary: "Changes a project's name, port or settings; its CLAUDE.md is written again when what it says changes",
      description: "`context` is the whole settings: a part left out becomes empty. The folder's name never changes.",
      request: {
        params: ProjectParams,
        body: {
          content: {
            "application/json": {
              schema: z.object({
                name: z.string().min(1).max(CODE_PROJECT_LIMITS.name).optional(),
                devServerPort: Port.optional(),
                context: CodeProjectContextInput.optional(),
                allowedCommands: AllowedCommands.optional(),
                turnTimeoutSeconds: TurnTimeout.optional(),
              }),
            },
          },
        },
      },
      responses: { 200: json(CodeProject), ...errors },
    }),
    async (c) => {
      const { orgId, projectId } = c.req.valid("param");
      const input = c.req.valid("json");
      const project = await updateCodeProject(projectDeps(), c.get("user").id, orgId, projectId, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.devServerPort !== undefined ? { devServerPort: input.devServerPort } : {}),
        ...(input.context ? { context: input.context } : {}),
        ...(input.allowedCommands ? { allowedCommands: input.allowedCommands } : {}),
        ...(input.turnTimeoutSeconds !== undefined ? { turnTimeoutSeconds: input.turnTimeoutSeconds } : {}),
      });
      return c.json(project, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/code-projects/{projectId}/retry",
      tags,
      security,
      summary: "Prepares the project's folder and CLAUDE.md again, after a failure",
      request: { params: ProjectParams },
      responses: { 200: json(CodeProject), ...errors },
    }),
    async (c) => {
      const { orgId, projectId } = c.req.valid("param");
      return c.json(await retryCodeProject(projectDeps(), c.get("user").id, orgId, projectId), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/code-projects/{projectId}",
      tags,
      security,
      summary: "Closes a project: out of the lists, its port free again; its folder stays on the computer",
      request: { params: ProjectParams },
      responses: { 204: { description: "Closed" }, ...errors },
    }),
    async (c) => {
      const { orgId, projectId } = c.req.valid("param");
      await archiveCodeProject(projectDeps(), c.get("user").id, orgId, projectId);
      return c.body(null, 204);
    },
  );

  return app;
}
