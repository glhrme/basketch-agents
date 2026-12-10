import type { CodeSession, DesktopStatus, PhoneDevice } from "@agenteschat/client";
import { type StatusLook, statusLook, statusPill } from "@agenteschat/client/lib/devices";
import type { TFunction } from "i18next";

/**
 * Each overview section's one line (ADR 0215 §4): what it holds, read at a glance while it is folded ("+12 −3 in 4
 * files", "on · Ada is using it"). A state word takes its color as text (`tone`), never a pill. With little room
 * (`tight`) a line keeps only its state word. The screens' lines also read in their hidden text alternative.
 */

/** How a state word reads: well, needs someone, or off and away. */
export type SummaryTone = "ok" | "warn" | "faint";

export interface SummaryPart {
  text: string;
  tone?: SummaryTone;
}

/** A section's line: whole (for a label, the hidden screen line), and in parts, a state word with its tone. */
export interface Summary {
  text: string;
  parts: SummaryPart[];
}

/** How much room the line has: all of it, or (`tight`) its state word only. */
export interface SummaryRoom {
  tight?: boolean;
}

const SEP = " · ";
/** Where a translated line puts its state word, to give the word its own tone. */
const WORD = "\u0001";

function summary(parts: SummaryPart[]): Summary | null {
  const kept = parts.filter((p) => p.text.length > 0);
  return kept.length ? { text: kept.map((p) => p.text).join(""), parts: kept } : null;
}

/** `text`, which has `WORD` where its state word goes, in parts around `word`. */
function around(text: string, word: SummaryPart): SummaryPart[] {
  const at = text.indexOf(WORD);
  if (at < 0) return [{ text }];
  return [{ text: text.slice(0, at) }, word, { text: text.slice(at + WORD.length) }];
}

/** Changes: the change's size against the base, its pull request; or the worktree still being made. */
export function changesSummary(
  t: TFunction,
  session: Pick<CodeSession, "worktree" | "stat" | "pr">,
  room: SummaryRoom = {},
): Summary | null {
  if (session.worktree.state === "preparing") return summary([{ text: t("codeSessions.state.preparing") }]);
  if (session.worktree.state === "failed") return summary([{ text: t("codeSessions.state.failed"), tone: "warn" }]);
  const { stat } = session;
  // Never read yet: nothing to say.
  if (!stat.at) return null;
  if (stat.files === 0) return summary([{ text: t("codeSessions.summary.noChanges") }]);
  if (room.tight) return summary([{ text: `+${stat.added} −${stat.removed}` }]);
  const parts: SummaryPart[] = [
    { text: t("codeSessions.summary.changes", { count: stat.files, added: stat.added, removed: stat.removed }) },
  ];
  if (session.pr) parts.push({ text: SEP + t("codeSessions.state.pr", { number: session.pr.number }) });
  return summary(parts);
}

/**
 * The computer: on, offline or paused (the agent or the workspace held), then who uses it (a person in control, else
 * the agent at work) and how many people watch; or that the agent works on another computer than the session's.
 */
export function computerSummary(
  t: TFunction,
  v: {
    status: DesktopStatus | null | undefined;
    /** The session's agent is working now. */
    working: boolean;
    agentName: string;
    /** Whoever is in control (`status.controllerUserId`), by name. */
    controller: string | null;
    /** The agent is on another computer than the session's. */
    elsewhere: boolean;
  },
  room: SummaryRoom = {},
): Summary | null {
  if (v.elsewhere) return summary([{ text: t("codeSessions.summary.elsewhere"), tone: "faint" }]);
  const s = v.status;
  if (!s) return null;
  const word: SummaryPart = s.held
    ? { text: t("codeSessions.summary.paused"), tone: "faint" }
    : !s.available && (s.reason === "offline" || s.reason === "no_computer")
      ? { text: t("codeSessions.summary.offline"), tone: "faint" }
      : { text: t("codeSessions.summary.on"), tone: "ok" };
  if (room.tight) return summary([word]);
  const parts = [word];
  if (s.controllerUserId && v.controller)
    parts.push({ text: SEP + t("codeSessions.summary.personControls", { name: v.controller }) });
  else if (v.working && word.tone === "ok")
    parts.push({ text: SEP + t("codeSessions.summary.agentUses", { name: v.agentName }) });
  if (s.viewers > 0) parts.push({ text: SEP + t("codeSessions.summary.watching", { count: s.viewers }) });
  return summary(parts);
}

/** A phone's state word's tone: ready is well, waiting on someone asks, off or away is faint; the rest plain. */
const PHONE_TONE: Partial<Record<StatusLook, SummaryTone>> = {
  ready: "ok",
  needs: "warn",
  offline: "faint",
  paused: "faint",
  unsupported: "faint",
};

/** A phone: the computer it is on and its state, in the devices' own words. */
export function phoneSummary(t: TFunction, phone: PhoneDevice, host: string, room: SummaryRoom = {}): Summary | null {
  const word: SummaryPart = { text: statusPill(t, phone.status), tone: PHONE_TONE[statusLook(phone.status)] };
  if (room.tight) return summary([word]);
  return summary(around(t("codeSessions.summary.phone", { host, status: WORD }), word));
}

/** Files: how many, once its list was read on this page; nothing before. */
export function filesSummary(t: TFunction, count: number | null | undefined, language: string): Summary | null {
  if (count === null || count === undefined) return null;
  return summary([{ text: t("codeSessions.files.count", { count, formatted: count.toLocaleString(language) }) }]);
}

/** Commands: the one running now (its state word, then the command), else how many ran; nothing before the first. */
export function commandsSummary(
  t: TFunction,
  v: { running: string | null; count: number },
  room: SummaryRoom = {},
): Summary | null {
  if (v.running) {
    const word: SummaryPart = { text: t("codeSessions.summary.running"), tone: "ok" };
    return summary(room.tight ? [word] : [word, { text: SEP + v.running }]);
  }
  if (room.tight || v.count === 0) return null;
  return summary([{ text: t("codeSessions.commands.count", { count: v.count }) }]);
}

/** Terminal: what opening it does, until it is opened in the session; then its name and that it is open. */
export function terminalSummary(
  t: TFunction,
  v: { open: boolean; name: string | null },
  room: SummaryRoom = {},
): Summary | null {
  if (!v.open) return room.tight ? null : summary([{ text: t("codeSessions.summary.terminalClosed") }]);
  if (room.tight || !v.name) return summary([{ text: t("codeSessions.summary.open") }]);
  return summary([{ text: t("codeSessions.summary.terminalOpen", { name: v.name }) }]);
}

/**
 * A screen's text alternative (the body's hidden description): whose screen, its state as its line says it, and the
 * agent's last step on it, when there is one.
 */
export function screenAlt(t: TFunction, name: string, state: string, step?: string | null): string {
  const line = t("codeSessions.screen.alt", { name, state });
  // Two sentences side by side as each language joins them (no space in Japanese and Chinese).
  return step ? t("common.joinSentences", { a: line, b: t("codeSessions.screen.altStep", { step }) }) : line;
}

/** Live work (ADR 0296): what the agent does now while a turn runs; once idle, how many steps the kept turns took. */
export function cliSummary(
  t: TFunction,
  v: { now: string | null; working: boolean; steps: number },
  room: SummaryRoom = {},
): Summary | null {
  if (v.working) {
    const word: SummaryPart = { text: t("codeSessions.cli.working"), tone: "ok" };
    return summary(room.tight || !v.now ? [word] : [word, { text: SEP + v.now }]);
  }
  if (room.tight || v.steps === 0) return null;
  return summary([{ text: t("codeSessions.cli.steps", { count: v.steps }) }]);
}

/** Preview (ADR 0296): whether the dev server runs, and on which port. */
export function previewSummary(t: TFunction, v: { port: number } | null, room: SummaryRoom = {}): Summary | null {
  if (!v) return room.tight ? null : summary([{ text: t("codeSessions.preview.off"), tone: "faint" }]);
  const word: SummaryPart = { text: t("codeSessions.preview.on"), tone: "ok" };
  return summary(room.tight ? [word] : [word, { text: SEP + t("codeSessions.preview.port", { port: v.port }) }]);
}

/** Design (ADR 0297): unsaved changes, or how many parts the saved spec has, or none yet. */
export function designSummary(
  t: TFunction,
  v: { state: "ok" | "missing" | "invalid" | null; nodes: number; dirty: boolean },
  room: SummaryRoom = {},
): Summary | null {
  if (v.dirty) return summary([{ text: t("codeSessions.design.unsaved"), tone: "warn" }]);
  if (v.state === "invalid") return summary([{ text: t("codeSessions.design.invalidWord"), tone: "warn" }]);
  if (v.state !== "ok") return room.tight ? null : summary([{ text: t("codeSessions.design.none"), tone: "faint" }]);
  return room.tight ? null : summary([{ text: t("codeSessions.design.nodes", { count: v.nodes }) }]);
}
