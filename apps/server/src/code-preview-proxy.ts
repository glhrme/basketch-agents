import type { Config } from "@agenteschat/config";
import type { Database } from "@agenteschat/db";
import {
  CODE_PREVIEW_COOKIE,
  CODE_PREVIEW_OPEN_PATH,
  CODE_PREVIEW_RECHECK_MS,
  CODE_PREVIEW_TICKET_MS,
  type PreviewTarget,
  type PreviewTicket,
  type PreviewTunnels,
  previewAccess,
  previewHostSession,
  readPreviewTicket,
} from "@agenteschat/engine";

/*
 * The preview's origin (ADR 0296): every host `CODE_PREVIEW_ORIGIN` names is served here, and only as a code
 * session's dev server, never as the app. A ticket the app's route signed (`POST …/code-sessions/{id}/preview`)
 * becomes this origin's own cookie; each request with it goes to the session's dev server through its computer
 * (`PreviewTunnels`), with the person's access checked again every 30 s. The dev server sees itself asked on
 * `localhost:<port>`, the only host a Vite or Next.js dev server answers by default, and its HMR socket is carried
 * the same way. The pages may be framed by the app's own origins alone.
 */

/** A preview's HMR socket in this process: where it goes on the dev server, and the socket there once open. */
export interface PreviewSocketData {
  kind: "preview";
  /** `ws://127.0.0.1:<tunnel>/<path>` */
  upstream: string;
  devHost: string;
  protocols: string[];
  socket: WebSocket | null;
  /** What the page sent before the dev server's socket opened. */
  early: (string | Uint8Array)[];
}

type PreviewSocket = Bun.ServerWebSocket<PreviewSocketData>;

/** Headers that belong to one hop, never passed on. */
const HOP = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "host",
  "content-length",
];

const denied = (text: string, status = 403) =>
  new Response(`${text}\n`, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'",
    },
  });

function cookieOf(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

/** The request's cookies without the preview's own: the dev server never sees the ticket. */
function cookiesWithout(header: string | null, name: string): string | null {
  const kept = (header ?? "")
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p && p.slice(0, p.indexOf("=")).trim() !== name);
  return kept.length > 0 ? kept.join("; ") : null;
}

export function createPreviewProxy(deps: {
  db: Database;
  config: Pick<Config, "CODE_PREVIEW_ORIGIN" | "AGENTES_SECRET" | "PUBLIC_URL" | "EXTRA_TRUSTED_ORIGINS">;
  tunnels: Pick<PreviewTunnels, "address">;
  /** Tests: who may see a ticket's preview (default: `previewAccess`). */
  access?: (ticket: PreviewTicket) => Promise<PreviewTarget>;
  now?: () => number;
}) {
  const origin = deps.config.CODE_PREVIEW_ORIGIN;
  if (!origin) return null;
  const now = deps.now ?? Date.now;
  const secure = origin.startsWith("https:");
  const framers = [deps.config.PUBLIC_URL, ...(deps.config.EXTRA_TRUSTED_ORIGINS ?? [])]
    .map((o) => new URL(o).origin)
    .join(" ");
  const access = deps.access ?? ((ticket: PreviewTicket) => previewAccess(deps.db, ticket));
  const checked = new Map<string, { at: number; target: Promise<PreviewTarget> }>();

  const hostOf = (req: Request) => req.headers.get("host") ?? new URL(req.url).host;

  /** Whose preview a request is and where it goes, or why not. */
  async function targetOf(req: Request, hostSession: string | null): Promise<PreviewTarget | Response> {
    const token = cookieOf(req.headers.get("cookie"), CODE_PREVIEW_COOKIE);
    const ticket = readPreviewTicket(deps.config.AGENTES_SECRET, token, now());
    if (!token || !ticket) return denied("This preview's link expired: open it again from its session.");
    if (hostSession && ticket.sessionId !== hostSession) return denied("This preview belongs to another session.");
    let hit = checked.get(token);
    if (!hit || now() - hit.at > CODE_PREVIEW_RECHECK_MS) {
      hit = { at: now(), target: access(ticket) };
      checked.set(token, hit);
      if (checked.size > 1000)
        for (const [k, v] of checked) if (now() - v.at > CODE_PREVIEW_RECHECK_MS) checked.delete(k);
    }
    try {
      return await hit.target;
    } catch {
      checked.delete(token);
      return denied("You can't see this preview now.");
    }
  }

  return {
    /** Whether this request is the preview's: its host is one `CODE_PREVIEW_ORIGIN` names. */
    owns(req: Request) {
      return previewHostSession(origin, hostOf(req)) !== undefined;
    },

    async fetch(req: Request, server: Bun.Server<PreviewSocketData>): Promise<Response | undefined> {
      const url = new URL(req.url);
      const hostSession = previewHostSession(origin, hostOf(req)) ?? null;
      if (url.pathname === CODE_PREVIEW_OPEN_PATH) {
        const token = url.searchParams.get("t");
        const ticket = readPreviewTicket(deps.config.AGENTES_SECRET, token, now());
        if (!token || !ticket || (hostSession && ticket.sessionId !== hostSession)) {
          return denied("This preview's link expired: open it again from its session.");
        }
        const maxAge = Math.max(1, Math.floor((Math.min(ticket.exp, now() + CODE_PREVIEW_TICKET_MS) - now()) / 1000));
        // SameSite=None only over https, where it may be: the app's frame is another origin of the same site.
        const cookie = `${CODE_PREVIEW_COOKIE}=${token}; Path=/; HttpOnly; Max-Age=${maxAge}; ${secure ? "Secure; SameSite=None" : "SameSite=Lax"}`;
        return new Response(null, {
          status: 302,
          headers: {
            location: "/",
            "set-cookie": cookie,
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          },
        });
      }
      const target = await targetOf(req, hostSession);
      if (target instanceof Response) return target;
      const address = await deps.tunnels.address(target.machineId, target.port);
      const devHost = `localhost:${target.port}`;
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const protocols = (req.headers.get("sec-websocket-protocol") ?? "")
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean);
        const data: PreviewSocketData = {
          kind: "preview",
          upstream: `ws://${address}${url.pathname}${url.search}`,
          devHost,
          protocols,
          socket: null,
          early: [],
        };
        const headers = protocols[0] ? { "sec-websocket-protocol": protocols[0] } : undefined;
        return server.upgrade(req, { data, ...(headers ? { headers } : {}) })
          ? undefined
          : denied("WebSocket upgrade failed", 400);
      }
      const headers = new Headers(req.headers);
      for (const h of HOP) headers.delete(h);
      const cookies = cookiesWithout(req.headers.get("cookie"), CODE_PREVIEW_COOKIE);
      if (cookies) headers.set("cookie", cookies);
      else headers.delete("cookie");
      headers.set("host", devHost);
      // Bun's fetch would unpack a compressed answer and leave its header: ask for none.
      headers.set("accept-encoding", "identity");
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : req.body;
      let answer: Response;
      try {
        answer = await fetch(`http://${address}${url.pathname}${url.search}`, {
          method: req.method,
          headers,
          ...(body ? { body, duplex: "half" } : {}),
          redirect: "manual",
        } as RequestInit);
      } catch {
        return denied("The dev server didn't answer: start the preview again from its session.", 502);
      }
      const out = new Headers(answer.headers);
      for (const h of ["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length"]) {
        out.delete(h);
      }
      out.delete("x-frame-options");
      // The dev server's own policy stays, but who may frame it is the app alone.
      const policy = (out.get("content-security-policy") ?? "")
        .split(";")
        .map((d) => d.trim())
        .filter((d) => d && !/^frame-ancestors\b/i.test(d));
      out.set("content-security-policy", [...policy, `frame-ancestors ${framers}`].join("; "));
      const location = out.get("location");
      if (location?.startsWith(`http://${devHost}`))
        out.set("location", location.slice(`http://${devHost}`.length) || "/");
      return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: out });
    },

    websocket: {
      open(ws: PreviewSocket) {
        const d = ws.data;
        const upstream = new WebSocket(d.upstream, {
          headers: { host: d.devHost, origin: `http://${d.devHost}` },
          ...(d.protocols.length > 0 ? { protocols: d.protocols } : {}),
        } as unknown as string[]);
        upstream.binaryType = "arraybuffer";
        d.socket = upstream;
        upstream.onopen = () => {
          for (const m of d.early.splice(0)) upstream.send(m);
        };
        upstream.onmessage = (e) => {
          if (ws.readyState !== 1) return;
          ws.send(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
        };
        upstream.onclose = (e) => {
          if (ws.readyState === 1) ws.close(e.code >= 3000 && e.code < 5000 ? e.code : 1000, e.reason.slice(0, 120));
        };
        upstream.onerror = () => {
          if (ws.readyState === 1) ws.close(1011, "the dev server closed");
        };
      },
      message(ws: PreviewSocket, raw: string | Buffer) {
        const d = ws.data;
        const m = typeof raw === "string" ? raw : new Uint8Array(raw);
        if (d.socket?.readyState === 1) d.socket.send(m);
        else if (d.early.length < 64) d.early.push(m);
      },
      close(ws: PreviewSocket) {
        const s = ws.data.socket;
        if (s && (s.readyState === 0 || s.readyState === 1)) s.close();
      },
    },
  };
}

export type PreviewProxy = NonNullable<ReturnType<typeof createPreviewProxy>>;
