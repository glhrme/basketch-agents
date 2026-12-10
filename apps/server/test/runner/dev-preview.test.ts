import { afterEach, expect, test } from "bun:test";
import type { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { isPreviewPort } from "@agenteschat/adapters/machine-protocol";
import { DevPreviews, previewCommand } from "../../runner/dev-preview";
import type { DataListener, DataSocket } from "../../runner/streams";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const STREAM = "a".repeat(43);

function folder(files: Record<string, string>, dirs: string[] = []) {
  const dir = mkdtempSync(path.join(tmpdir(), "preview-test-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  for (const d of dirs) mkdirSync(path.join(dir, d));
  return dir;
}

/** A free port among the code projects' (5173 to 5999). */
async function freePort(): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const port = 5600 + Math.floor(Math.random() * 390);
    const free = await new Promise<boolean>((resolve) => {
      const s: Server = createServer();
      (s as unknown as EventEmitter).once("error", () => resolve(false));
      s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error("no free port");
}

test("the command comes from the folder: its manager by lock file, an install while its packages are missing", () => {
  const npm = folder({ "package.json": JSON.stringify({ scripts: { dev: "vite" } }) });
  expect(previewCommand(npm, 5173)).toEqual({ install: "npm install", dev: "npm run dev -- --port 5173" });
  const pnpm = folder({ "package.json": JSON.stringify({ scripts: { dev: "vite" } }), "pnpm-lock.yaml": "" }, [
    "node_modules",
  ]);
  expect(previewCommand(pnpm, 5174)).toEqual({ install: null, dev: "pnpm run dev --port 5174" });
  const bun = folder({ "package.json": JSON.stringify({ scripts: { dev: "vite" } }), "bun.lock": "" });
  expect(previewCommand(bun, 5175).install).toBe("bun install");
  expect(() => previewCommand(folder({ "package.json": "{}" }), 5173)).toThrow(/no dev script/);
  expect(() => previewCommand(folder({}), 5173)).toThrow(/no package.json/);
});

test("only a code project's ports", () => {
  expect(isPreviewPort(5173)).toBe(true);
  expect(isPreviewPort(5999)).toBe(true);
  expect(isPreviewPort(22)).toBe(false);
  expect(isPreviewPort(6000)).toBe(false);
  expect(isPreviewPort("5173")).toBe(false);
});

test("starts the dev server once, answers it running, and carries a connection to it", async () => {
  const port = await freePort();
  const dir = folder(
    {
      "package.json": JSON.stringify({ scripts: { dev: "bun server.js" } }),
      "bun.lock": "",
      "server.js":
        "Bun.serve({ port: Number(process.env.PORT), hostname: '127.0.0.1', fetch: () => new Response('hello from the preview') });",
    },
    ["node_modules"],
  );
  const previews = new DevPreviews({ pollMs: 50 });
  cleanup.push(() => previews.stopAll());
  const checked: string[] = [];
  const first = await previews.start(dir, { op: "preview.start", cwd: "projects/app", port }, async (command) => {
    checked.push(command);
  });
  expect(first).toEqual({ state: "running", port, started: true, command: `bun run dev --port ${port}` });
  expect(checked).toEqual([`bun run dev --port ${port}`]);
  const again = await previews.start(dir, { op: "preview.start", cwd: "projects/app", port });
  expect(again.started).toBe(false);

  // A connection, as the server's fetch would make it, on an in-memory data socket.
  const got: Uint8Array[] = [];
  let listener: DataListener | null = null;
  const closed = Promise.withResolvers<void>();
  const data: DataSocket = {
    send: (bytes) => {
      if (typeof bytes !== "string") got.push(bytes);
    },
    close: () => closed.resolve(),
    bufferedAmount: 0,
    listen: (on) => {
      listener = on;
    },
  };
  await previews.dial({ op: "preview.dial", streamId: STREAM, port }, async () => data);
  (listener as DataListener | null)?.bytes(
    new TextEncoder().encode(`GET / HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`),
  );
  await closed.promise;
  expect(Buffer.concat(got).toString()).toContain("hello from the preview");

  await previews.stop({ op: "preview.stop", port });
  await expect(previews.dial({ op: "preview.dial", streamId: STREAM, port }, async () => data)).rejects.toThrow(
    /Nothing answers/,
  );
});

test("a server that exits says why, with the end of its log", async () => {
  const port = await freePort();
  const dir = folder(
    {
      "package.json": JSON.stringify({ scripts: { dev: "bun crash.js" } }),
      "bun.lock": "",
      "crash.js": "console.error('the config is broken'); process.exit(1);",
    },
    ["node_modules"],
  );
  const previews = new DevPreviews({ pollMs: 50 });
  cleanup.push(() => previews.stopAll());
  await expect(previews.start(dir, { op: "preview.start", cwd: "x", port })).rejects.toThrow(/the config is broken/);
});

test("another program on the port is not taken for the preview", async () => {
  const port = await freePort();
  const other = createServer();
  await new Promise<void>((resolve) => other.listen(port, "127.0.0.1", resolve));
  cleanup.push(() => new Promise((r) => other.close(r)));
  const dir = folder({ "package.json": JSON.stringify({ scripts: { dev: "bun x.js" } }) });
  await expect(new DevPreviews().start(dir, { op: "preview.start", cwd: "x", port })).rejects.toMatchObject({
    code: "preview_busy",
  });
});
