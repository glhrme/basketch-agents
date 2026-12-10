import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { CodeDesign } from "@agenteschat/client";
import { type DesignSpec, validateDesignSpec } from "@agenteschat/ui/design/spec";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { DesignPane } from "@/components/code/CodeDesign";
import { createFakeApi, seedState } from "./fake-api";
import { renderPage, screen } from "./render";

/**
 * A code project's session's Design (ADR 0297): a spec started from the starter, edited in the tree and the fields,
 * saved into the worktree from the rev it was read with, and applied: the agent asked to read the file.
 */

afterEach(() => cleanup());

function designApi() {
  const api = createFakeApi(seedState());
  const saves: { spec: DesignSpec; rev: string; overwrite?: boolean }[] = [];
  const applied: (string | undefined)[] = [];
  let file: CodeDesign = { path: ".ui-canvas/current-spec.json", state: "missing", spec: null, error: null, rev: "" };
  api.code.design = async () => file;
  api.code.saveDesign = async (_org, _session, body) => {
    saves.push(body);
    file = { ...file, state: "ok", spec: body.spec, rev: `rev-${saves.length}` };
    return file;
  };
  api.code.applyDesign = async (_org, _session, rootId) => {
    applied.push(rootId);
    return { rootId: rootId ?? "root", text: "" };
  };
  return { api, saves, applied };
}

describe("Design", () => {
  test("starts from the starter, adds a node, and Apply saves first, then asks the agent", async () => {
    const { api, saves, applied } = designApi();
    const view = await renderPage(<DesignPane orgId="org" sessionId="s1" agentName="Ada" acts={null} />, {
      api,
      org: true,
    });
    const t = view.services.i18n.t;
    const start = await waitFor(() => screen().getByRole("button", { name: t("codeSessions.design.start") }));
    fireEvent.click(start);
    expect(screen().getByRole("list", { name: t("codeSessions.design.tree") })).toBeTruthy();
    expect(screen().getByRole("img", { name: t("codeSessions.design.canvas") })).toBeTruthy();
    // The root is chosen: a frame takes a new button.
    fireEvent.click(screen().getByRole("button", { name: t("codeSessions.design.kind.button") }));
    fireEvent.click(screen().getByRole("button", { name: t("codeSessions.design.apply") }));
    await waitFor(() => expect(applied).toHaveLength(1));
    expect(saves).toHaveLength(1);
    expect(saves[0]?.rev).toBe("");
    const spec = saves[0]?.spec as DesignSpec;
    expect(validateDesignSpec(spec).ok).toBe(true);
    expect(spec.root.children?.map((c) => c.kind)).toEqual(["text", "text", "button", "button"]);
    await waitFor(() => expect(screen().getByText(t("codeSessions.design.sent", { name: "Ada" }))).toBeTruthy());
  });

  test("a file that isn't a spec says why and offers a new one", async () => {
    const { api } = designApi();
    api.code.design = async () => ({
      path: ".ui-canvas/current-spec.json",
      state: "invalid",
      spec: null,
      error: "The file isn't JSON.",
      rev: "abc",
    });
    const view = await renderPage(<DesignPane orgId="org" sessionId="s1" agentName="Ada" acts={null} />, {
      api,
      org: true,
    });
    const t = view.services.i18n.t;
    await waitFor(() =>
      expect(screen().getByText(t("codeSessions.design.invalid", { reason: "The file isn't JSON." }))).toBeTruthy(),
    );
    expect(screen().getByRole("button", { name: t("codeSessions.design.startOver") })).toBeTruthy();
  });
});
