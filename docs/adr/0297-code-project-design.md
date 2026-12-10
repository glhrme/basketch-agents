# 0297. A code project's design: a visual spec in the session's worktree, applied to the code by its coding CLI

- Status: Proposed (being built: the last of the four steps of 0294 §Steps)
- Date: 2026-12-10
- Extends: 0294 (code projects), 0295 (their sessions), 0296 (the overview's Preview and Live work), 0215 (code
  sessions, their Files tab and their conversation)
- Code: the spec `packages/ui/src/design/spec.ts` (`@agenteschat/ui/design/spec`: `DesignSpec`, `DESIGN_SPEC_VERSION`,
  `validateDesignSpec`, `parseDesignSpec`, `designSpecText`, the pure edits); engine
  `packages/engine/src/code-design.ts` (`codeSessionDesign`, `saveCodeSessionDesign`, `applyCodeSessionDesign`,
  `APPLY_DESIGN_TEXT`), `code-sessions.ts` (`readWorktreeFile`, `writeWorktreeFile`, `requireSessionWriter`); server
  `apps/server/src/routes/app/code-sessions.ts` (`GET`/`PUT …/code-sessions/{id}/design`, `POST …/design/apply`);
  client `packages/client/src/code/*` (`useCodeDesign`, `useSaveCodeDesign`, `useApplyCodeDesign`); web
  `apps/web/src/components/code/CodeDesign.tsx` (`DesignPane`) as the overview's `design` section (`layout.ts`)

## Context

The fourth step of 0294 asks for a visual editor beside the preview, in the spirit of design tools such as pen.dev:
a person edits the screen's component hierarchy, layout tokens and styles; the editor keeps that state as
`.ui-canvas/current-spec.json` in the project; and a button "Apply design to code" sends the coding CLI only a
reference to that file, with the words: "Leia a especificação visual atualizada em `.ui-canvas/current-spec.json` e
implemente/atualize os componentes correspondentes seguindo as regras do CLAUDE.md." The sketch put the file at the
project's root and had the panel switch between the preview and the editor.

Since 0295 a project's work happens in a session's worktree, not in the project's folder, and since 0296 the preview
is a section of the session's overview, so both the file's place and the editor's place follow from those.

## Decision

1. **The spec is one versioned shape, checked by one function.** `DesignSpec` (`version: 1`): `tokens` in four groups
   (colours as `#rrggbb`, spacing, corner radii and font sizes in px, named in lowercase with hyphens), a `root` node
   (a frame or a component) and its tree of nodes (`id` stable across edits, `name` as code would call the component,
   `kind` one of frame, text, button, input, image, component, its words, a `layout` of direction, gap, padding,
   alignment and size, and a `style` of colours, radius, font size and weight), and the person's `notes` to the agent.
   A value is a token's reference (`$primary`) or a literal. `validateDesignSpec` checks it whole (unknown version,
   a reference to a token that isn't there, two nodes with one id, children under a text, past 400 nodes or 16
   levels) and gives it back with only the fields it knows, so the file never holds what the canvas can't show. The
   server and the apps share it (`@agenteschat/ui/design/spec`, React-free like the widgets' spec, 0135). A new shape
   is a new version, read beside the old one.
2. **The file lives in the session's worktree**, at `.ui-canvas/current-spec.json`, written as two-space JSON so its
   diff reads line by line, and committed with the session's branch like any file. It is read and written the way the
   Files tab reads and writes (0215): the runner's own `exec` and `write` ops, as the session's agent, never through a
   link out of the worktree, never into `.git`. Since the server names this path itself it reads the file even where
   the project's `.gitignore` leaves it out. Only a code project's session has a design (`code_design.not_project`),
   once its worktree is ready.
3. **Saving is optimistic, as a file's save is.** `PUT …/design` takes the spec and the `rev` it was read with (the
   file's git blob hash, empty for a file that wasn't there); the file holding something else by now, because the
   agent edited it meanwhile, is `code_design.changed`, and the person chooses the file's version or keeps theirs
   (`overwrite`). A spec that doesn't check is a 400 with its reason and never reaches the file. Whoever the session's
   agent answers may save, as for a file (they could ask the agent for the same change); whoever reads the session
   reads it.
4. **"Apply design to code" is a message, by the existing path.** `POST …/design/apply` checks that the file holds a
   spec this reads (`code_design.missing`, `code_design.invalid_file`), then posts `APPLY_DESIGN_TEXT`, exactly the
   words above, as the person in the session's conversation, through the chat's own post (`postPersonMessage`), which
   starts the session's agent on its resumed CLI session in the worktree (0295) and shows its turn in Live work
   (0296). The message names the file and nothing of its content: the CLI reads it itself, under the project's
   `CLAUDE.md`. The web saves pending changes first, then applies.
5. **The editor is the overview's Design section, beside Preview.** A code project's session's overview has three
   sections of its own: Preview, Design and Live work, in that order (`PROJECT_SECTIONS`). Design is folded until the
   person opens it, and like every section it can be moved, folded and resized next to the preview, so both can be
   seen at once instead of one replacing the other. It holds the tree of components (pick, add a frame, text, button or
   field, move, remove), a canvas that draws the spec with its own colours and sizes (a sketch of the hierarchy; the
   Preview is the app), the chosen node's fields with layout and style picked from the tokens, the tokens themselves,
   the notes, undo, save, and Apply. Its folded line says "unsaved" while changes wait, else how many components the
   spec has; a section with unsaved changes stays mounted while folded.

## What is left out

- **Dragging on the canvas and free positions.** The tree orders the nodes and layout is flex: a spec says what holds
  what, not coordinates. The canvas takes no clicks.
- **Reading the code back into a spec.** The spec goes one way, to the code; the agent may edit the file, and the save
  conflict of rule 3 catches that.
- **Another conversation of the session.** Apply posts in the session's first conversation unless the call names
  another (`rootId`); the web uses the first.
- **The phone.** The section needs a wide screen, like the preview (0296).

## Consequences

- The design is a file of the branch: it travels with the session's commits and its pull request, and the agent sees
  it with its own tools.
- Applying costs one turn of the session's agent, like any message; nothing is sent to a model by the editor.
- A spec the canvas writes is always one the server accepts, and one the server accepts is always one the canvas
  draws.
