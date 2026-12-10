import { expect, test } from "bun:test";
import { applyCliEvent, type CliFeed, changesFiles, EMPTY_CLI_FEED, parseCliEvent } from "../src/code/cli-stream";

/** A code session's CLI live (ADR 0296): stream-json lines read into turns of text and tool cards. */

const feed = (...lines: object[]): CliFeed =>
  lines.reduce<CliFeed>((f, line) => applyCliEvent(f, parseCliEvent(JSON.stringify(line))), EMPTY_CLI_FEED);

const base = { run_id: "r1", session_id: "s1" };

test("text streams into one bubble, which the whole answer replaces", () => {
  const f = feed(
    { type: "system", subtype: "init", ...base, cwd: ".worktrees/c-1" },
    { type: "assistant", ...base, partial: true, message: { content: [{ type: "text", text: "Vou " }] } },
    { type: "assistant", ...base, partial: true, message: { content: [{ type: "text", text: "editar" }] } },
  );
  expect(f.turns[0]?.items).toEqual([{ kind: "text", text: "Vou editar", partial: true }]);
  const done = applyCliEvent(f, {
    type: "assistant",
    ...base,
    message: { content: [{ type: "text", text: "Vou editar." }] },
  });
  expect(done.turns[0]?.items).toEqual([{ kind: "text", text: "Vou editar.", partial: false }]);
});

test("a tool call is a card that runs, prints and ends with its line and result", () => {
  const f = feed(
    {
      type: "assistant",
      ...base,
      message: {
        content: [
          {
            type: "tool_use",
            id: "b1",
            name: "Bash",
            input: { command: "npm run build" },
            cli: { verb: "run", target: "npm run build" },
          },
        ],
      },
    },
    { type: "user", subtype: "tool_output", ...base, tool_use_id: "b1", stream: "stdout", text: "building…\n" },
  );
  const card = f.turns[0]?.items[0];
  expect(card).toMatchObject({
    kind: "tool",
    card: { state: "running", output: "building…\n", line: { verb: "run" } },
  });
  const ended = applyCliEvent(f, {
    type: "user",
    ...base,
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "b1",
          content: "error TS2339",
          is_error: true,
          cli: { verb: "run", target: "npm run build", meta: { exit: 1 } },
        },
      ],
    },
  });
  expect(ended.turns[0]?.items[0]).toMatchObject({
    kind: "tool",
    card: { state: "error", result: "error TS2339", line: { meta: { exit: 1 } } },
  });
});

test("the turn's end settles what still ran, and says how it went", () => {
  const f = feed(
    {
      type: "assistant",
      ...base,
      message: {
        content: [{ type: "tool_use", id: "e1", name: "Edit", cli: { verb: "edit", target: "src/App.tsx" } }],
      },
    },
    {
      type: "result",
      subtype: "canceled",
      ...base,
      is_error: true,
      status: "canceled",
      error: { code: "canceled", message: "Stopped" },
    },
  );
  expect(f.turns[0]?.ended).toMatchObject({
    ok: false,
    canceled: true,
    status: "canceled",
    error: { code: "canceled" },
  });
  expect(f.turns[0]?.items[0]).toMatchObject({ card: { state: "error" } });
});

test("an edit that went well changes the files the preview serves; a read doesn't", () => {
  const card = { id: "1", name: "Edit", line: { verb: "edit" as const }, state: "ok" as const, output: "" };
  expect(changesFiles(card)).toBe(true);
  expect(changesFiles({ ...card, line: { verb: "read" } })).toBe(false);
  expect(changesFiles({ ...card, state: "error" })).toBe(false);
});

test("lines that aren't the stream's change nothing", () => {
  expect(applyCliEvent(EMPTY_CLI_FEED, parseCliEvent("not json"))).toBe(EMPTY_CLI_FEED);
  expect(applyCliEvent(EMPTY_CLI_FEED, { type: "assistant" })).toBe(EMPTY_CLI_FEED);
});
