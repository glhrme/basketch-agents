# 0296. A code project's session live: the CLI's steps as cards and the dev server's page beside the conversation

- Status: Proposed (being built: the third of the four steps of 0294 §Steps)
- Date: 2026-12-10
- Extends: 0294 (code projects), 0295 (their sessions and the CLI's live events), 0215 (code sessions and their
  overview), 0237 (a computer's internet lent through a data socket), 0058 (data sockets), 0019 (isolated origins)
- Code: protocol `packages/adapters/src/machine-protocol.ts` (`DEV_PREVIEW_PROTOCOL` 109, `DEV_PREVIEW`,
  `preview.start`/`preview.stop`/`preview.dial`); runner `apps/server/runner/dev-preview.ts` (`DevPreviews`,
  `previewCommand`), `handlers.ts`; engine `packages/engine/src/code-preview.ts` (`previewTarget`, `startCodePreview`,
  `stopCodePreview`, `mintPreviewTicket`, `createPreviewTunnels`), `code-session-stream.ts` (`cli` on `tool_use` and
  `tool_result`); server `apps/server/src/code-preview-proxy.ts` (`createPreviewProxy`), `routes/app/code-sessions.ts`
  (`POST`/`DELETE …/code-sessions/{id}/preview`), `realtime/ws.ts`, `app.ts` (`frame-src`); config
  `CODE_PREVIEW_ORIGIN`; client `packages/client/src/code/cli-stream.ts` (`applyCliEvent`); web
  `apps/web/src/components/code/CodeLive.tsx` (`useCliFeed`, `CliPane`, `PreviewPane`) in the overview's sections
  (`layout.ts`: `preview`, `cli`)

## Context

The third step of 0294 asks for two screens: the coding CLI's `tool_use` and `tool_result` as cards that fold ("Editing
src/App.tsx", "Running npm run build") with how each went and the assistant's text as it is written, read from the
events of 0295 §6; and a pane beside the conversation with the project's dev server live, started if it isn't running,
updated by the dev server's hot reload as the CLI edits. The first sketch had the server run `npm run dev -- --port
5173` and the pane frame `http://localhost:5173`.

Neither half of that sketch fits as written. The dev server has to run where the files are, on the agent's computer
(0294 §Consequences), and `localhost` in a person's browser is their own machine, not the agent's. Until now nothing let
a person's browser reach a port on an agent's computer: the worktree's server was seen only on the agent's screen. A
page an agent's dev server serves is also code the agent wrote, so it must never run on the app's own origin, where
it would act as the person who opened it.

## Decision

1. **The cards are the overview's "Live work" section.** In a code project's session the overview (0215 §4, the pane
   beside the conversation) leads with two sections, open by default: Preview and Live work. Live work reads
   `GET …/code-sessions/{id}/events` with the browser's `EventSource` and folds it into turns (`applyCliEvent`): one
   kit `ToolBlock` per turn, its text as notes, each call a line with its verb, target and what it came to, opening on
   what it printed or gave back, the running one in the block's head; a turn that failed or stopped says so. The
   server now sends each CLI tool's line (`cli`, from `cliToolSummary`, the one the conversation's trail draws) with
   `tool_use` and `tool_result`, so the apps word a call the same way everywhere. The conversation's own reply keeps
   its tool block as before: Live work is the turn by turn view beside it.
2. **The dev server runs on the agent's computer, from the session's worktree, when a person asks.** "Start preview"
   is `POST …/code-sessions/{id}/preview`: the runner (protocol 109, `preview.start`, the agent's op: in system mode the
   agent's own user runs it) reads the worktree's `package.json`, installs first when `node_modules` is missing (the
   package manager by its lockfile), runs its `dev` script with the project's port (`npm run dev -- --port <port>`,
   `PORT` and `BROWSER=none` set) and answers once the port does, or with the end of its log when it fails. A server
   already running there for the same worktree is kept; one from another worktree of the project is stopped first (the
   port is the project's, 0294); a program of someone else's on the port is a 409 (`code_preview.busy`). It needs the
   computer's Commands switch, and the command policy's `never` still refuses it; the person's click is the approval,
   as opening a terminal is. `DELETE` stops it, and the runner stops them all when it stops.
3. **Who may start or watch.** A reader of the session who drives the agent's computer (`requireComputerDriver`, as
   for a terminal), only for a code project's session whose worktree is ready, on the computer the agent uses now
   (`code_preview.moved` otherwise), in an open workspace. The same check runs again every 30 s while the page is
   watched.
4. **The port comes through a data socket, as the lent internet does (0237).** The server asks the computer to dial
   the dev server's loopback port (`preview.dial`, root's op: the data socket needs the machine token) and gets the
   bytes on a data socket the stream broker hands over (`createPreviewTunnels`). A loopback listener per computer and
   port, in the server process, gives Bun's own `fetch` and `WebSocket` a place to reach it; it closes after ten idle
   minutes. Only ports in `DEV_PREVIEW.ports` are dialled, at most 128 at once per computer.
5. **On an origin of its own.** `CODE_PREVIEW_ORIGIN` names it (for example `https://preview.example.com`, or
   `https://*.preview.example.com` for a host per session); it must differ from the app's origins, which the config
   refuses. The start answers an address there with a ticket (HMAC of the server's secret, an hour) that
   `/__agentes_preview/open` turns into an HttpOnly cookie for that origin alone; every request after it is checked
   against the ticket's session and person (rule 3). The proxy asks the dev server as `localhost:<port>` (what Vite
   accepts), relays hot reload's WebSocket, strips the cookie before the dev server sees it, and answers with
   `frame-ancestors` set to the app's origins; the app's `frame-src` adds the preview origin. The frame's `sandbox`
   lets the page run as it would in a tab, on its own origin, never the app's.
6. **Without a preview origin** the server still starts the dev server, and the pane says where it runs and opens the
   agent's screen, where the agent's browser shows it.

## What is left out

- **Several replicas.** Both sockets, the person's and the computer's, must reach the same server process, as for
  0237; a deployment of several replicas routes the preview origin to one, or waits for the broker to relay across them.
- **A dev server per session.** The port is the project's, so two sessions of one project preview one at a time.
- **The phone.** The pane needs a wide screen; the phone shows the agent's screen as before.
- **The visual canvas** is step 4 (ADR 0297: the overview's Design section).

## Consequences

- A person sees an agent's app as it is built without a tunnel of their own, and nothing on the agent's computer
  listens beyond loopback.
- The dev server's page can't reach the app's cookies or API: it lives on another origin, behind a ticket per person
  and session.
- The overview shows Live work and Preview only in a code project's session; other sessions keep their sections.
