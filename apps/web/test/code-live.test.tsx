import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { applyCliEvent, type CliFeed, type CodePreview, EMPTY_CLI_FEED } from "@agenteschat/client";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { CliPane, PreviewPane } from "@/components/code/CodeLive";
import { createFakeApi, seedState } from "./fake-api";
import { renderPage, screen } from "./render";

/**
 * A code project's session live (ADR 0296): the CLI's steps as the kit's tool blocks, a turn each, and the dev server's
 * page in a frame once the person starts it.
 */

afterEach(() => cleanup());

const feedOf = (...events: Record<string, unknown>[]): CliFeed =>
  events.reduce<CliFeed>((feed, e) => applyCliEvent(feed, e), EMPTY_CLI_FEED);

describe("Live work", () => {
  test("with nothing heard yet, what will show up; then a turn's text and its calls, the running one in its head", async () => {
    const empty = await renderPage(<CliPane feed={EMPTY_CLI_FEED} agentName="Ada" />, {
      api: createFakeApi(seedState()),
      org: true,
    });
    const t = empty.services.i18n.t;
    expect(screen().getByText(t("codeSessions.cli.empty", { name: "Ada" }))).toBeTruthy();
    cleanup();

    const feed = feedOf(
      { type: "system", subtype: "init", run_id: "r1", session_id: "s1" },
      { type: "assistant", run_id: "r1", message: { content: [{ type: "text", text: "Fixing the header." }] } },
      {
        type: "assistant",
        run_id: "r1",
        message: {
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "Edit",
              cli: { verb: "edit", target: "src/App.tsx" },
            },
          ],
        },
      },
      { type: "user", subtype: "tool_output", run_id: "r1", tool_use_id: "t1", text: "" },
      {
        type: "assistant",
        run_id: "r1",
        message: {
          content: [{ type: "tool_use", id: "t2", name: "Bash", cli: { verb: "run", target: "npm run build" } }],
        },
      },
    );
    await renderPage(<CliPane feed={feed} agentName="Ada" />, { api: createFakeApi(seedState()), org: true });
    const log = screen().getByRole("log", { name: t("codeSessions.cli.label", { name: "Ada" }) });
    expect(log.textContent).toContain("Fixing the header.");
    expect(log.textContent).toContain("src/App.tsx");
    expect(log.textContent).toContain("npm run build");
  });

  test("a turn that failed says so under its steps", async () => {
    const feed = feedOf(
      { type: "system", subtype: "init", run_id: "r1" },
      { type: "result", run_id: "r1", is_error: true, status: "failed" },
    );
    const view = await renderPage(<CliPane feed={feed} agentName="Ada" />, {
      api: createFakeApi(seedState()),
      org: true,
    });
    const t = view.services.i18n.t;
    fireEvent.click(screen().getByRole("button", { name: new RegExp(t("codeSessions.cli.turn", { n: 1 })) }));
    expect(screen().getByText(t("codeSessions.cli.failed"))).toBeTruthy();
  });
});

describe("Preview", () => {
  async function show(answer: CodePreview) {
    const api = createFakeApi(seedState());
    let asked = 0;
    api.code.startPreview = async () => {
      asked++;
      return answer;
    };
    let shown: CodePreview | null = null;
    const screenAsked: string[] = [];
    const view = await renderPage(
      <Holder onShowScreen={() => screenAsked.push("screen")} onChange={(p) => (shown = p)} />,
      { api, org: true },
    );
    return { t: view.services.i18n.t, asked: () => asked, shown: () => shown, screenAsked };
  }

  test("nothing runs until the person starts it; then the page in a frame on the preview's address", async () => {
    const url = "https://preview.example.com/__agentes_preview/open?t=abc";
    const { t, asked, shown } = await show({ state: "running", port: 5173, command: "npm run dev", url });
    expect(asked()).toBe(0);
    expect(document.querySelector("iframe")).toBeNull();
    fireEvent.click(screen().getByRole("button", { name: t("codeSessions.preview.start") }));
    await waitFor(() => expect(document.querySelector("iframe")).not.toBeNull());
    const frame = document.querySelector("iframe") as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toBe(url);
    expect(frame.title).toBe(t("codeSessions.preview.frame"));
    expect(frame.getAttribute("sandbox")).toContain("allow-scripts");
    expect(shown()?.port).toBe(5173);
  });

  test("on a server with no preview origin: where it runs, and the agent's screen", async () => {
    const { t, screenAsked } = await show({ state: "running", port: 5174, command: "npm run dev", url: null });
    fireEvent.click(screen().getByRole("button", { name: t("codeSessions.preview.start") }));
    await waitFor(() =>
      expect(screen().getByText(t("codeSessions.preview.elsewhere", { port: 5174, name: "Ada" }))).toBeTruthy(),
    );
    fireEvent.click(screen().getByRole("button", { name: t("codeSessions.preview.showScreen") }));
    expect(screenAsked).toEqual(["screen"]);
    expect(document.querySelector("iframe")).toBeNull();
  });
});

function Holder({ onShowScreen, onChange }: { onShowScreen: () => void; onChange: (p: CodePreview | null) => void }) {
  const [preview, setPreview] = useState<CodePreview | null>(null);
  return (
    <PreviewPane
      orgId="org-1"
      sessionId="session-1"
      agentName="Ada"
      acts={null}
      preview={preview}
      onPreview={(p) => {
        setPreview(p);
        onChange(p);
      }}
      onShowScreen={onShowScreen}
    />
  );
}
