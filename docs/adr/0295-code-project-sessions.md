# 0295. A code project's sessions: a worktree each, the coding CLI headless there, followed live

- Status: Proposed (being built: the second of the four steps of 0294 §Steps)
- Date: 2026-12-10
- Extends: 0294 (code projects), 0215 (code sessions and their worktrees), 0032 (computer brains), 0053 (permission
  profiles), 0044 (a mission's worktree)
- Code: db `packages/db/src/schema/code.ts` (`code_sessions.code_project_id`, `claude_session_id`),
  `code-projects.ts` (`allowed_commands`, `turn_timeout_seconds`), migration `0420_code_project_sessions.sql`; engine
  `packages/engine/src/code-projects.ts` (`openCodeProjectSession`, `listCodeProjectSessions`, `commandRuleOf`,
  `CODE_PROJECT_TURN_TIMEOUT`), `code-sessions.ts` (`CreateCodeSessionInput.project`, `CodeSessionContext.cli`,
  `rememberCodeSessionCli`), `brains/select.ts` (`keepSession`, `BrainSession.timeoutMs`/`allow`),
  `brains/claude-code.ts` (`withSessionAllow`, the turn's time limit), `executor.ts` (the run's end keeps the CLI's
  session), `code-session-stream.ts` (`followCodeSession`, `streamJsonOf`); server
  `apps/server/src/routes/app/code-sessions.ts` (`…/code-projects/{id}/sessions`, `…/code-sessions/{id}/events`),
  `code-projects.ts` (`cli`)

## Context

The second step of 0294 asks for the coding CLI (Claude Code) to run headless for a project: one turn at a time,
resuming the CLI's session, stopped past a time limit, with a short list of what it may run without asking, and its
`stream-json` events sent to the apps as they happen. A first sketch of it was a service of its own on the server
that spawns `claude -p --output-format stream-json --resume …` in the project's folder, behind a lock per folder.

Everything in that sketch already exists, and on the agent's computer rather than the server: the runner runs Claude
Code headless with `stream-json` in and out, `--resume` (else `--session-id`), turns of one session one at a time, a
silence watch that stops a hung CLI, Claude Code's own tools cut to what a brain needs and every other command through
the server's rules or a person (0032, 0053). Runs give the rest: the conversation, steering, stop, approvals, budgets,
audit and the live view. A second runner on the server would hold the files the server never holds (0294 §Consequences)
and bypass all of it. And people asked that every session of a project be a git worktree of its own, so that two
requests on one app never write the same files.

## Decision

1. **A project's session is a code session (0215) on the project's folder.** `openCodeProjectSession` opens one with
   the project's folder as its local project (`repo_dir` = `projects/<slug>`) and keeps which project it is
   (`code_sessions.code_project_id`). Its worktree is the one every session has: `.worktrees/c-<id>` on a branch of its
   own, made by `mission.worktree` from the project's folder, so it starts with the project's `CLAUDE.md` (0294 §3) and
   never writes where another session does. Who reads the project and whom its agent answers opens one; the folder must
   be `ready`, on the computer the agent uses now (409 `code_project.not_ready`, `code_project.moved`). The request is
   the conversation's first message, through the chat's own path.
2. **One turn at a time per worktree.** A run in the session's conversation is its place (0215 §3): its computer brain
   opens in the worktree; the session's one writer (0215 §15), the runner's queue of one session's turns and the run
   inbox keep its turns in line, so there is no lock of our own to keep.
3. **The CLI's session is resumed per session.** Each conversation keeps its CLI session as before (`sessionFor`); in a
   project's session it is picked up however long it waited (`keepSession`; a chat's is dropped after an hour for the
   prompt cache), and still not past its size or after its prompt changed, where a new one starts with the
   conversation in its first prompt. When a run in the session's first conversation ends, the session it ran in is kept
   on the session (`claude_session_id`) and on the project (`claude_session_id` of 0294, now its latest session's)
   by `rememberCodeSessionCli`; nothing but the server writes either.
4. **A time limit per turn, stopped on the computer.** `turn_timeout_seconds` (600 by default, 60 to 10 800) is the
   longest one Claude Code turn of the project's sessions may take: the turn's request to the computer carries it, and
   past it the hub cancels the request there, which stops the CLI and its process group, and the turn fails with
   `timeout`. The silence watch of the runner still applies inside it.
5. **Restricted tools by default, a few commands allowed per project.** A turn keeps the `work` profile (0053):
   Claude Code's own tools are `Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep` and `ToolSearch` (with a session's
   subagents and skills, 0215), edits are accepted in the worktree, reads and the build, lint and test commands of the
   profile pass, and every other command reaches the server's rules or a person; `--dangerously-skip-permissions` is
   never used. `allowed_commands` adds the project's own (`npm run build` is kept as `Bash(npm run build)`; one plain
   command, no `;`, `&`, `|`, `$`, backquotes, parentheses or redirections), sent as the turn's `permissions.allow`
   (`withSessionAllow`): only to a work turn, never to a plan or a locked one, and the runner keeps only what
   `isSafeRule` lets anyone allow.
6. **Followed live as `stream-json`.** `GET …/code-sessions/{id}/events` is a stream of server-sent events for whoever
   reads the session's conversation: each data line is one event in the shape of Claude Code's `stream-json` —
   `system`/`init` (the run, its CLI session, the worktree), `assistant` (text as it is written, `partial`, and
   `tool_use`), `user` (`tool_result`, and a command's live `tool_output`) and `result` (success, error or canceled,
   with the turn's usage). They are the events the computer already sends the server for the run (`brain:<runId>`),
   read on any replica, and the run's own end in the conversation where the computer's never came. The CLI's own tools
   come with their input and result (cut at 8 000 characters, as the runner masked them); the workspace's tools by name
   only, since their results can be data the session's readers may not hold (0190). The run going on when the stream
   opens comes first; a comment every 20 s keeps it open. Writing to the session stays posting in its conversation.

## What is left out

- **Routing between conversation and coding.** The sketch had the server pick an API model for questions and the CLI
  for code. Here who answers is already decided elsewhere: the router (0074) picks agents, and an agent thinks with
  its own brain. A project's session is a place of code, so its turns are always the CLI's; a question about the
  project asked in a channel goes to whichever agent the router picks, on its own brain. A switch inside a session
  between the two would answer with a different context than the worktree's, so it is left out until a screen asks
  for it (step 3).
- **Codex's time limit and allowed commands.** A Codex turn in a project's session works in the worktree like any
  session's, with its own profile; the time limit and allowed commands are Claude Code's for now.
- **The screens.** The cards of these events in the conversation and the dev server's page beside it are step 3.

## Consequences

- A project gets every session feature at once (diff, terminal, phones, pull requests where it has a remote, closing
  that keeps what wasn't committed), and its sessions read on the Code page like any other.
- The project's folder is the base of its sessions' branches: work merged there is what the next session starts from.
- `code_projects.claude_session_id` now says the latest session's CLI session, not one per folder.
