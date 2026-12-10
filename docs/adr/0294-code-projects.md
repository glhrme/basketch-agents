# 0294. Code projects: a folder on the agent's computer with the CLAUDE.md its settings write

- Status: Proposed (being built: the first of four steps, §6)
- Date: 2026-12-10
- Extends: 0215 (code sessions and their local projects), 0025 (connected computers), 0032 (computer brains), 0085
  (who edits an agent)
- Code: db `packages/db/src/schema/code-projects.ts` (`code_projects`), migration `0419_code_projects.sql`; engine
  `packages/engine/src/code-projects.ts` (`createCodeProject`, `updateCodeProject`, `archiveCodeProject`,
  `retryCodeProject`, `listCodeProjects`, `getCodeProject`, `prepareCodeProject`, `ensureCodeProjectsOn`,
  `setCodeProjectClaudeSession`), `code-project-claude-md.ts` (`renderCodeProjectClaudeMd`, `mergeClaudeMd`),
  `code-sessions.ts` (`ensureLocalProject`, shared); server `apps/server/src/routes/app/code-projects.ts`,
  `engine.ts` (the computer-online hook)

## Context

People who build an app with an agent want what a project gives them elsewhere: one place per app with the rules it
keeps between sessions (its stack, its palette, its libraries, its architecture rules), a folder the coding CLI works
in, the CLI's session to resume, and the dev server whose page shows the app as it changes. A code session (0215) is
one request in its own worktree; nothing keeps what is true of the whole app, and nothing tells the CLI those rules
except a `CLAUDE.md` someone wrote by hand.

## Decision

1. **A code project is a row and a folder.** `code_projects` (with `org_id`, of one agent, on that agent's computer
   when it was made) keeps the project's name, its folder's name (`slug`), the folder (`workspacePath`), the coding
   CLI's last session (`claudeSessionId`), the dev server's port (`devServerPort`) and its settings (`context`).
   It is called a code project in code and in the API (`/code-projects`) because tasks already have projects
   (`issue_projects`), which group tasks and have nothing on a computer.
2. **The folder is a local project's (0215).** It is `projects/<slug>` in the agent's folder on its computer,
   relative as every path the server keeps there (`repoDir`, `worktreePath`), never an absolute path: the runner
   resolves it inside the agent's folder and refuses one outside. It is made as the agent, by the same
   `ensureLocalProject` a code session on a local project uses (a git repository with a first commit), so a code
   session opened on the project's slug works in that folder and its worktrees start with the project's
   `CLAUDE.md`. `slug` is unique among the agent's open projects and never changes; closing a project leaves the
   folder on the computer, as it was.
3. **The settings write the managed part of `CLAUDE.md`.** `context` is a description, lists (stack, palette as
   name and value, libraries, architecture rules) and notes, each bounded. The server writes them between two
   markers at the top of `CLAUDE.md` at the folder's root (`renderCodeProjectClaudeMd`), and owns only that part:
   what people or the agent wrote around it stays (`mergeClaudeMd`), a file without the markers gets the part on
   top, and a setting can't write a marker. The file is read with the runner's `read`, written with `write` only when
   it changes, and committed in the project's own repository (one commit, only `CLAUDE.md`). The part's digest is
   kept (`claude_md_digest`): a change of the name or the settings marks the project `preparing` and writes it again;
   a change of the port alone doesn't.
4. **Preparing follows the computer.** Making a project answers at once (`preparing`); the folder and the file are
   made in the background. An offline or paused computer leaves it waiting, prepared when the computer says hello
   again (`ensureCodeProjectsOn`, beside `ensureCodeSessionsOn`); a refusal there is kept as `workspace_error`
   (`failed`) and Retry prepares it again. The same settings prepared twice ask nothing of the computer.
5. **Who.** Who sees the agent's details (`seesAgentDetails`) reads its projects; who edits the agent (`editsAgent`,
   0085) makes, changes and closes them, because a `CLAUDE.md` is instructions to the agent as much as its own. An
   agent needs a computer it codes on (`worksInSessions`). `claudeSessionId` is written only by the server
   (`setCodeProjectClaudeSession`), never by a client.
6. **Ports.** Each open project of a computer has its own port: the first free one from 5173 (Vite's default) to
   5999 unless one is given, held by a unique index on the computer's open projects, so two made at once can't take
   the same one.

## Steps

This record is the first of four: (1) projects, their folder and `CLAUDE.md`; (2) the coding CLI run headless in the
project's folder, one turn at a time per folder, resuming `claudeSessionId`, its events streamed to the apps; (3)
those events as cards in the conversation and the dev server's page beside it; (4) a visual canvas whose
specification the CLI applies to the code. Steps 2 to 4 get their own records or addenda: step 2 is ADR 0295, where each session of a project is a code
session in a worktree of its own, and `claudeSessionId` became its latest session's. Step 3 is ADR 0296: the cards are the session overview's Live work, and the dev server's page comes from the agent's computer through a data socket, on an origin of its own. Step 4 is ADR 0297: the spec is `.ui-canvas/current-spec.json` in the session's worktree, edited in the overview's Design section beside Preview.

## Consequences

- A project's context reaches the coding CLI the way the CLI already reads it, from its folder, with no prompt of
  ours to keep in step.
- The project shares its folder with code sessions on the same local project: the worktree model of 0215 stays the
  way several requests work on it at once.
- The server never holds a project's files; a computer that is gone takes the folder with it, and the row stays.
- No screen yet: the API comes first (step 3 draws it).
