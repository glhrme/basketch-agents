import { afterEach, expect, test } from "bun:test";
import { CODE_PREVIEW_OPEN_PATH, mintPreviewTicket, type PreviewTicket } from "@agenteschat/engine";
import { createPreviewProxy, type PreviewSocketData } from "../src/code-preview-proxy";

/** The preview's origin (ADR 0296): tickets to cookies, then the session's dev server as if it were on localhost. */

const SECRET = "s".repeat(48);
const SESSION = "11111111-2222-3333-4444-555555555555";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

/** A dev server that says what it was asked, and echoes on its HMR socket. */
function devServer() {
  const server = Bun.serve<{ protocol: string | null }>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (req.headers.get("upgrade") === "websocket") {
        const protocol = req.headers.get("sec-websocket-protocol");
        return srv.upgrade(req, {
          data: { protocol },
          headers: protocol ? { "sec-websocket-protocol": protocol } : {},
        })
          ? undefined
          : new Response("no", { status: 400 });
      }
      return Response.json(
        { host: req.headers.get("host"), cookie: req.headers.get("cookie"), path: new URL(req.url).pathname },
        { headers: { "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'self'; img-src *" } },
      );
    },
    websocket: {
      message(ws, m) {
        ws.send(`echo ${String(m)} via ${ws.data.protocol}`);
      },
    },
  });
  cleanup.push(() => server.stop(true));
  return server;
}

function proxyFor(dev: { port?: number }, origin = "http://localhost:3001", seen: PreviewTicket[] = []) {
  const proxy = createPreviewProxy({
    db: null as never,
    config: {
      CODE_PREVIEW_ORIGIN: origin,
      AGENTES_SECRET: SECRET,
      PUBLIC_URL: "http://localhost:3000",
      EXTRA_TRUSTED_ORIGINS: undefined,
    },
    tunnels: { address: async () => `127.0.0.1:${dev.port}` },
    access: async (ticket) => {
      seen.push(ticket);
      if (ticket.userId === "gone") throw new Error("forbidden");
      return { machineId: "m1", port: 5173, cwd: ".worktrees/c-1", agent: { id: "a1", handle: "dev" } };
    },
  });
  if (!proxy) throw new Error("no proxy");
  return proxy;
}

const ticket = (userId = "u1") =>
  mintPreviewTicket(SECRET, { orgId: "o1", sessionId: SESSION, userId, exp: Date.now() + 60_000 });

test("no preview origin: nothing is served as a preview", () => {
  expect(
    createPreviewProxy({
      db: null as never,
      config: { CODE_PREVIEW_ORIGIN: undefined, AGENTES_SECRET: SECRET, PUBLIC_URL: "http://localhost:3000" },
      tunnels: { address: async () => "" },
    }),
  ).toBeNull();
});

test("a ticket becomes the origin's cookie, and the dev server sees itself asked on localhost", async () => {
  const dev = devServer();
  const proxy = proxyFor(dev);
  const server = null as unknown as Bun.Server<PreviewSocketData>;
  expect(proxy.owns(new Request("http://localhost:3001/"))).toBe(true);
  expect(proxy.owns(new Request("http://localhost:3000/"))).toBe(false);

  const open = await proxy.fetch(new Request(`http://localhost:3001${CODE_PREVIEW_OPEN_PATH}?t=${ticket()}`), server);
  expect(open?.status).toBe(302);
  expect(open?.headers.get("location")).toBe("/");
  const cookie = open?.headers.get("set-cookie") ?? "";
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("SameSite=Lax");
  const pair = cookie.split(";")[0] ?? "";

  expect((await proxy.fetch(new Request("http://localhost:3001/src/App.tsx"), server))?.status).toBe(403);
  const page = await proxy.fetch(
    new Request("http://localhost:3001/src/App.tsx", { headers: { cookie: `${pair}; theme=dark` } }),
    server,
  );
  expect(page?.status).toBe(200);
  expect(await page?.json()).toEqual({ host: "localhost:5173", cookie: "theme=dark", path: "/src/App.tsx" });
  expect(page?.headers.get("x-frame-options")).toBeNull();
  expect(page?.headers.get("content-security-policy")).toBe("img-src *; frame-ancestors http://localhost:3000");

  // A bad or expired ticket, and a person who may no longer see it, get nothing.
  const bad = await proxy.fetch(new Request(`http://localhost:3001${CODE_PREVIEW_OPEN_PATH}?t=x.y`), server);
  expect(bad?.status).toBe(403);
  const gone = `agentes_preview=${ticket("gone")}`;
  expect(
    (await proxy.fetch(new Request("http://localhost:3001/", { headers: { cookie: gone } }), server))?.status,
  ).toBe(403);
});

test("a wildcard origin serves each session on its own host only", async () => {
  const dev = devServer();
  const proxy = proxyFor(dev, "https://*.preview.example.com");
  const server = null as unknown as Bun.Server<PreviewSocketData>;
  const other = "99999999-2222-3333-4444-555555555555";
  expect(proxy.owns(new Request(`https://${SESSION}.preview.example.com/`))).toBe(true);
  const wrong = await proxy.fetch(
    new Request(`https://${other}.preview.example.com${CODE_PREVIEW_OPEN_PATH}?t=${ticket()}`),
    server,
  );
  expect(wrong?.status).toBe(403);
  const open = await proxy.fetch(
    new Request(`https://${SESSION}.preview.example.com${CODE_PREVIEW_OPEN_PATH}?t=${ticket()}`),
    server,
  );
  expect(open?.headers.get("set-cookie")).toContain("Secure; SameSite=None");
});

test("the HMR socket is carried to the dev server with its protocol", async () => {
  const dev = devServer();
  const proxy = proxyFor(dev);
  const front = Bun.serve<PreviewSocketData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => proxy.fetch(req, srv),
    websocket: proxy.websocket,
  });
  cleanup.push(() => front.stop(true));
  // The page's own socket: its host is the preview's (the proxy reads `host`).
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}/?token=abc`, {
    headers: { host: "localhost:3001", cookie: `agentes_preview=${ticket()}` },
    protocols: ["vite-hmr"],
  } as unknown as string[]);
  const got = await new Promise<string>((resolve, reject) => {
    ws.onopen = () => ws.send("ping");
    ws.onmessage = (e) => resolve(String(e.data));
    ws.onerror = () => reject(new Error("socket failed"));
    setTimeout(() => reject(new Error("no answer")), 5_000);
  });
  expect(ws.protocol).toBe("vite-hmr");
  expect(got).toBe("echo ping via vite-hmr");
  ws.close();
});
