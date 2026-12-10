import { type ChildProcess, spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { type Socket, connect as tcpConnect } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  DEV_PREVIEW,
  isPreviewPort,
  isStreamId,
  type MachineReplies,
  type MachineRequest,
  type PreviewState,
} from "@agenteschat/adapters/machine-protocol";
import { pipeSocket } from "./egress-share";
import { RunnerError } from "./errors";
import type { DataSocket } from "./streams";

/*
 * A code project's dev server, for its session's preview (ADR 0296). The server asks for it when a person opens the
 * preview of a session: the runner starts the folder's own `dev` script in that session's worktree, on the project's
 * port (ADR 0294 §6), as the agent (in system mode this runs in the agent's worker, as its own user), and the server
 * reaches it through `preview.dial`, one TCP connection on this computer's loopback carried on a data socket, as a
 * lent connection is (ADR 0237). The port is never opened to the network: nothing but this runner dials it.
 */

/** The package managers a folder can name by its lock file, the first found wins. */
const MANAGERS = [
  { lock: ["bun.lock", "bun.lockb"], name: "bun" },
  { lock: ["pnpm-lock.yaml"], name: "pnpm" },
  { lock: ["yarn.lock"], name: "yarn" },
] as const;

/** What a preview runs in `folder` on `port`: its install when its packages are missing, then its `dev` script. */
export function previewCommand(folder: string, port: number): { install: string | null; dev: string } {
  let scripts: Record<string, unknown> = {};
  try {
    const pkg = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")) as { scripts?: unknown };
    if (pkg.scripts && typeof pkg.scripts === "object") scripts = pkg.scripts as Record<string, unknown>;
  } catch {
    throw new RunnerError("preview_failed", "The worktree has no package.json to start a dev server from");
  }
  if (typeof scripts.dev !== "string" || !scripts.dev.trim()) {
    throw new RunnerError("preview_failed", "package.json has no dev script to start the preview with");
  }
  const manager = MANAGERS.find((m) => m.lock.some((f) => existsSync(path.join(folder, f))))?.name ?? "npm";
  const install = existsSync(path.join(folder, "node_modules")) ? null : `${manager} install`;
  // The port is a number checked by `isPreviewPort`: nothing of the request reaches the shell but it.
  const dev = manager === "npm" ? `npm run dev -- --port ${port}` : `${manager} run dev --port ${port}`;
  return { install, dev };
}

/** Whether something answers on this computer's loopback at `port` (IPv4, else IPv6: Vite may bind `::1` alone). */
export async function answers(port: number, connect = tcpConnect, ms = 1_000): Promise<Socket | null> {
  for (const host of ["127.0.0.1", "::1"]) {
    const socket = await new Promise<Socket | null>((resolve) => {
      const s = connect({ host, port });
      const timer = setTimeout(() => {
        s.destroy();
        resolve(null);
      }, ms);
      s.once("connect", () => {
        clearTimeout(timer);
        resolve(s);
      });
      s.once("error", () => {
        clearTimeout(timer);
        s.destroy();
        resolve(null);
      });
    });
    if (socket) return socket;
  }
  return null;
}

interface Running {
  cwd: string;
  command: string;
  child: ChildProcess;
  log: string;
  exited: boolean;
}

export interface DevPreviewOptions {
  /** Tests: how a command starts (default: a shell in its own process group). */
  start?: (command: string, cwd: string, env: NodeJS.ProcessEnv, log: number) => ChildProcess;
  connect?: typeof tcpConnect;
  /** Refuses a command the computer's command policy never runs (default: none). */
  check?: (command: string, cwd: string) => Promise<void>;
  limits?: Partial<Pick<typeof DEV_PREVIEW, "startMs" | "connectMs" | "open">>;
  pollMs?: number;
}

/** The dev servers this process started, by port, and the connections it carries to them. */
export class DevPreviews {
  private readonly running = new Map<number, Running>();
  private logs: string | null = null;
  private open = 0;
  private readonly limits: { startMs: number; connectMs: number; open: number };

  constructor(private readonly o: DevPreviewOptions = {}) {
    this.limits = {
      startMs: o.limits?.startMs ?? DEV_PREVIEW.startMs,
      connectMs: o.limits?.connectMs ?? DEV_PREVIEW.connectMs,
      open: o.limits?.open ?? DEV_PREVIEW.open,
    };
  }

  private logFile(port: number) {
    this.logs ??= mkdtempSync(path.join(os.tmpdir(), "agentes-preview-"));
    return path.join(this.logs, `${port}.log`);
  }

  private tail(log: string) {
    try {
      const text = readFileSync(log, "utf8");
      return text.slice(-DEV_PREVIEW.logTail).trim();
    } catch {
      return "";
    }
  }

  /** The dev server of `folder` (a real path, the session's worktree) on `port`, started unless it runs there. */
  async start(
    folder: string,
    req: Extract<MachineRequest, { op: "preview.start" }>,
    check = this.o.check,
  ): Promise<PreviewState> {
    const { port } = req;
    if (!isPreviewPort(port)) throw new RunnerError("bad_request", "A preview runs on a code project's port");
    const was = this.running.get(port);
    if (was && !was.exited && was.cwd === folder) {
      await this.waitFor(port, was);
      return { state: "running", port, started: false, command: was.command };
    }
    // Another session of the project had the port: the project previews one session at a time.
    if (was) await this.stopOne(port);
    const held = await answers(port, this.o.connect);
    if (held) {
      held.destroy();
      throw new RunnerError("preview_busy", `Another program answers on port ${port} on this computer`);
    }
    const { install, dev } = previewCommand(folder, port);
    const command = install ? `${install} && ${dev}` : dev;
    await check?.(command, folder);
    const log = this.logFile(port);
    const fd = openSync(log, "w", 0o600);
    let child: ChildProcess;
    try {
      const env = { ...process.env, PORT: String(port), BROWSER: "none", FORCE_COLOR: "0", NO_COLOR: "1" };
      child = (this.o.start ?? startShell)(command, folder, env, fd);
    } finally {
      closeSync(fd);
    }
    const run: Running = { cwd: folder, command, child, log, exited: false };
    const events = child as unknown as EventEmitter;
    events.once("exit", () => {
      run.exited = true;
      if (this.running.get(port) === run) this.running.delete(port);
    });
    events.once("error", () => {
      run.exited = true;
    });
    this.running.set(port, run);
    await this.waitFor(port, run);
    return { state: "running", port, started: true, command };
  }

  private async waitFor(port: number, run: Running) {
    const until = Date.now() + this.limits.startMs;
    for (;;) {
      if (run.exited) {
        const tail = this.tail(run.log);
        throw new RunnerError("preview_failed", `The dev server exited before it answered${tail ? `:\n${tail}` : ""}`);
      }
      const socket = await answers(port, this.o.connect, 500);
      if (socket) {
        socket.destroy();
        return;
      }
      if (Date.now() > until) {
        await this.stopOne(port);
        const tail = this.tail(run.log);
        throw new RunnerError(
          "preview_failed",
          `The dev server didn't answer on port ${port} in time${tail ? `:\n${tail}` : ""}`,
        );
      }
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 300));
    }
  }

  async stop(req: Extract<MachineRequest, { op: "preview.stop" }>): Promise<PreviewState> {
    if (!isPreviewPort(req.port)) throw new RunnerError("bad_request", "A preview runs on a code project's port");
    await this.stopOne(req.port);
    return { state: "stopped", port: req.port };
  }

  private async stopOne(port: number) {
    const run = this.running.get(port);
    if (!run) return;
    this.running.delete(port);
    if (run.exited) return;
    const exited = new Promise<void>((resolve) => (run.child as unknown as EventEmitter).once("exit", () => resolve()));
    killGroup(run.child, "SIGTERM");
    const late = setTimeout(() => killGroup(run.child, "SIGKILL"), 3_000);
    await Promise.race([exited, new Promise((r) => setTimeout(r, 4_000))]);
    clearTimeout(late);
  }

  /** Every dev server this process started, stopped (the runner is stopping). */
  async stopAll() {
    await Promise.all([...this.running.keys()].map((port) => this.stopOne(port)));
  }

  /** One connection to the dev server on `port`, carried on the data socket `dialData` opens for `streamId`. */
  async dial(
    req: Extract<MachineRequest, { op: "preview.dial" }>,
    dialData: (streamId: string) => Promise<DataSocket>,
  ): Promise<MachineReplies["preview.dial"]> {
    if (!isStreamId(req.streamId) || !isPreviewPort(req.port)) {
      throw new RunnerError("bad_request", "preview.dial takes a stream and a code project's port");
    }
    if (this.open >= this.limits.open) throw new RunnerError("no_slot", "This computer carries enough previews now");
    this.open++;
    let tcp: Socket | null = null;
    try {
      tcp = await answers(req.port, this.o.connect, this.limits.connectMs);
      if (!tcp) throw new RunnerError("not_found", `Nothing answers on port ${req.port}: start the preview first`);
      const data = await dialData(req.streamId);
      pipeSocket(tcp, data, { ended: () => void this.open-- });
      return { connected: true };
    } catch (error) {
      this.open--;
      tcp?.destroy();
      throw error;
    }
  }
}

function startShell(command: string, cwd: string, env: NodeJS.ProcessEnv, log: number): ChildProcess {
  const child = spawn(command, {
    cwd,
    env,
    shell: true,
    // Its own process group, so a stop ends the package manager and the server it started.
    detached: process.platform !== "win32",
    stdio: ["ignore", log, log],
    windowsHide: true,
  });
  child.unref();
  return child;
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals) {
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}
