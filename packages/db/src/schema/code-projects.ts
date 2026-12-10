import { sql } from "drizzle-orm";
import { foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents";
import { users } from "./auth";
import { machines } from "./machines";
import { organizations } from "./tenancy";

/** A color of the project's palette, as its `CLAUDE.md` lists it (ADR 0294 §3). */
export interface CodeProjectColor {
  name: string;
  value: string;
}

/**
 * What a project says about itself (ADR 0294 §3): the settings people edit, written into the managed part of the
 * `CLAUDE.md` at the root of its folder. Checked in code (`codeProjectContextOf`).
 */
export interface CodeProjectContext {
  description?: string;
  stack: string[];
  palette: CodeProjectColor[];
  libraries: string[];
  rules: string[];
  notes?: string;
}

/**
 * A project (ADR 0294): a folder of its own on an agent's computer, `projects/<slug>` in the agent's folder (the same
 * place a code session's local project lives, ADR 0215), with the context its coding CLI reads there (`CLAUDE.md`),
 * the CLI's last session to resume and the port its dev server serves on.
 */
export const codeProjects = pgTable(
  "code_projects",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    orgId: uuid()
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Who works in it: its folder is in this agent's folder on its computer. */
    agentId: uuid().notNull(),
    /** The computer the folder is on (the agent's when the project was made). */
    machineId: uuid().references(() => machines.id, { onDelete: "set null" }),
    name: text().notNull(),
    /** The folder's name, unique among the agent's open projects (`localProjectName`'s rule). */
    slug: text().notNull(),
    /** The folder, relative to the agent's folder: `projects/<slug>`. */
    workspacePath: text().notNull(),
    /** The coding CLI's last session in the folder, resumed on the next turn (`--resume`); null before the first. */
    claudeSessionId: text(),
    /** The port its dev server serves on, unique among the open projects of its computer. */
    devServerPort: integer().notNull(),
    context: jsonb().$type<CodeProjectContext>().notNull(),
    /**
     * Commands its sessions' turns run without asking anyone (ADR 0295), as Claude Code's rules (`Bash(npm run build)`),
     * beside the ones every work turn has; the runner keeps only safe ones. Empty: nothing more.
     */
    allowedCommands: text().array().notNull().default(sql`'{}'::text[]`),
    /** The longest one turn of its sessions may run (ADR 0295): past it the turn is stopped on the computer. */
    turnTimeoutSeconds: integer().notNull().default(600),
    /** `preparing | ready | failed`; validated in code. `ready`: the folder and its `CLAUDE.md` match `context`. */
    workspaceState: text().notNull().default("preparing"),
    /** Why preparing failed (the last lines). */
    workspaceError: text(),
    /** The managed part of `CLAUDE.md` as last written (its digest): a change of `context` writes it again. */
    claudeMdDigest: text(),
    claudeMdWrittenAt: timestamp({ withTimezone: true }),
    createdBy: text().references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** Closed by a person: out of the lists; its folder stays on the computer. */
    archivedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.agentId], foreignColumns: [agents.orgId, agents.id] }).onDelete("cascade"),
    uniqueIndex("code_projects_agent_slug_open").on(t.orgId, t.agentId, t.slug).where(sql`${t.archivedAt} is null`),
    uniqueIndex("code_projects_machine_port_open").on(t.machineId, t.devServerPort).where(sql`${t.archivedAt} is null`),
    index().on(t.orgId, t.agentId),
  ],
);
