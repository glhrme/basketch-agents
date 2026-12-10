import {
  applyCliEvent,
  type CliCard,
  type CliFeed,
  type CliTurn,
  type CodePreview,
  EMPTY_CLI_FEED,
  parseCliEvent,
  useStartCodePreview,
  useStopCodePreview,
} from "@agenteschat/client";
import { cliMetaWords, cliVerbWord } from "@agenteschat/client/lib/cli-tools";
import { errorText } from "@agenteschat/client/lib/errors";
import { Button, Icon, ToolBlock, type ToolBlockItem, type ToolBlockLine, type ToolBlockState } from "@agenteschat/ui";
import type { TFunction } from "i18next";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { OutputView } from "@/components/LiveCode";
import { CLI_ICON } from "@/components/ToolCalls";
import "./code-live.css";

/*
 * A code project's session live (ADR 0296): its coding CLI's steps as cards, from the session's live events (`GET
 * …/code-sessions/{id}/events`, ADR 0295 §6), and the project's dev server in a frame beside the conversation.
 */

/**
 * The session's CLI as its live events tell it, a turn at a time, while `enabled`. The browser's `EventSource` comes
 * back by itself after a dropped connection; the run going on then is sent again from its start, which the feed reads
 * as the same turn.
 */
export function useCliFeed(orgId: string, sessionId: string, enabled: boolean): CliFeed {
  const [feed, setFeed] = useState<CliFeed>(EMPTY_CLI_FEED);
  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") return;
    const path = `/api/app/organizations/${encodeURIComponent(orgId)}/code-sessions/${encodeURIComponent(sessionId)}/events`;
    const source = new EventSource(path, { withCredentials: true });
    source.onmessage = (e: MessageEvent<string>) => setFeed((was) => applyCliEvent(was, parseCliEvent(e.data)));
    return () => source.close();
  }, [orgId, sessionId, enabled]);
  return feed;
}

/** The turn going on now, if one is. */
export const runningTurn = (feed: CliFeed): CliTurn | null => {
  const last = feed.turns.at(-1);
  return last && !last.ended ? last : null;
};

/** The calls the kept turns made. */
export const stepCount = (feed: CliFeed) =>
  feed.turns.reduce((n, turn) => n + turn.items.filter((i) => i.kind === "tool").length, 0);

const cardState = (card: CliCard): ToolBlockState =>
  card.state === "running" ? "run" : card.state === "error" ? "fail" : "done";

/** A call as the session's conversation draws the CLI's own (`cliBlockLine`): its verb, its target, what it gave back. */
function cardLine(t: TFunction, card: CliCard): ToolBlockLine {
  const state = cardState(card);
  const text = card.output || card.result || "";
  return {
    key: card.id,
    state,
    logo: (
      <span className="tool-logo" aria-hidden="true">
        <Icon name={card.line ? CLI_ICON[card.line.verb] : "plug"} size={14} />
      </span>
    ),
    label: card.line ? cliVerbWord(t, card.line.verb, state === "run") : card.name,
    target: card.line?.target ?? null,
    hint: card.line?.about ?? null,
    meta: cliMetaWords(t, card.line?.meta) ?? undefined,
    why: null,
    detail: text ? <OutputView output={[{ stream: state === "fail" ? "stderr" : "stdout", text }]} /> : undefined,
  };
}

/** What a card says in a closed head: its verb and what it works on. */
export const cardText = (t: TFunction, card: CliCard) => {
  const line = cardLine(t, card);
  return line.target ? `${line.label} ${line.target}` : line.label;
};

/** One turn as a block: its text as notes, its calls as lines that open on what they printed or gave back. */
function TurnBlock({ turn, n, latest }: { turn: CliTurn; n: number; latest: boolean }) {
  const { t } = useTranslation();
  const items: ToolBlockItem[] = turn.items.map((item, i) =>
    item.kind === "tool"
      ? { kind: "line", line: cardLine(t, item.card) }
      : {
          kind: "note",
          key: `text-${i}`,
          node: <p className="code-live__say">{item.text}</p>,
        },
  );
  if (turn.ended && !turn.ended.ok)
    items.push({
      kind: "note",
      key: "end",
      node: (
        <p className="code-live__end">
          {t(turn.ended.canceled ? "codeSessions.cli.stopped" : "codeSessions.cli.failed")}
        </p>
      ),
    });
  const cards = turn.items.flatMap((i) => (i.kind === "tool" ? [i.card] : []));
  const now = turn.ended ? null : cards.findLast((c) => c.state === "running");
  const head = now
    ? {
        text: cardText(t, now),
        textKey: `${now.id}-run`,
        state: "run" as const,
        count: t("chat.work.steps", { count: cards.length }),
      }
    : {
        text: t("codeSessions.cli.turn", { n }),
        ...(turn.ended && !turn.ended.ok ? { state: (turn.ended.canceled ? "stop" : "fail") as ToolBlockState } : {}),
        count: t("chat.work.steps", { count: cards.length }),
      };
  return (
    <ToolBlock
      logos={[]}
      head={head}
      items={items}
      label={t("codeSessions.cli.turn", { n })}
      // The turn going on is open, to follow; the ones before close, to keep the list short.
      defaultOpen={latest && !turn.ended}
    />
  );
}

/** Live work: the session's turns, oldest first, the list kept at its end while it is there. */
export function CliPane({ feed, agentName }: { feed: CliFeed; agentName: string }) {
  const { t } = useTranslation();
  const list = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  // Read as one string: a new word, a new step or an end scrolls, nothing else.
  const size = feed.turns
    .map(
      (turn) =>
        `${turn.items.length}:${turn.items.at(-1)?.kind === "text" ? JSON.stringify(turn.items.at(-1)).length : 0}:${turn.ended ? 1 : 0}`,
    )
    .join(",");
  useLayoutEffect(() => {
    const el = list.current;
    if (size && el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [size]);
  if (feed.turns.length === 0) return <p className="code-empty">{t("codeSessions.cli.empty", { name: agentName })}</p>;
  return (
    <div
      ref={list}
      className="code-live"
      role="log"
      aria-label={t("codeSessions.cli.label", { name: agentName })}
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {feed.turns.map((turn, i) => (
        <TurnBlock key={turn.runId} turn={turn} n={i + 1} latest={i === feed.turns.length - 1} />
      ))}
    </div>
  );
}

/**
 * Preview: the project's dev server, started from the session's worktree only when this person asks (a click is their
 * approval to run its dev script there), shown in a frame on the preview's own origin. Its address carries a ticket
 * good for an hour: Reload asks for a fresh one. A server with no preview origin starts it all the same, and its page is
 * on the agent's screen.
 */
export function PreviewPane({
  orgId,
  sessionId,
  agentName,
  acts,
  preview,
  onPreview,
  onShowScreen,
}: {
  orgId: string;
  sessionId: string;
  agentName: string;
  acts: HTMLElement | null;
  preview: CodePreview | null;
  onPreview: (preview: CodePreview | null) => void;
  onShowScreen: () => void;
}) {
  const { t } = useTranslation();
  const start = useStartCodePreview(orgId, sessionId);
  const stop = useStopCodePreview(orgId, sessionId);
  // A new frame for each address: the same address loads again too.
  const [shown, setShown] = useState(0);
  const running = preview?.state === "running" ? preview : null;

  const begin = () =>
    start.mutate(undefined, {
      onSuccess: (p) => {
        onPreview(p);
        setShown((n) => n + 1);
      },
    });
  const end = () => stop.mutate(undefined, { onSuccess: () => onPreview(null) });

  const buttons = running && acts && (
    <>
      <Button
        size="sm"
        variant="ghost"
        icon="refresh"
        iconOnly
        aria-label={t("codeSessions.preview.reload")}
        title={t("codeSessions.preview.reload")}
        loading={start.isPending}
        onClick={begin}
      />
      {running.url && (
        <Button
          size="sm"
          variant="ghost"
          icon="external"
          iconOnly
          aria-label={t("codeSessions.preview.openTab")}
          title={t("codeSessions.preview.openTab")}
          onClick={() => window.open(running.url ?? "", "_blank", "noopener,noreferrer")}
        />
      )}
      <Button
        size="sm"
        variant="ghost"
        icon="stop"
        iconOnly
        aria-label={t("codeSessions.preview.stop")}
        title={t("codeSessions.preview.stop")}
        loading={stop.isPending}
        onClick={end}
      />
    </>
  );

  const failed = start.error ?? stop.error;
  return (
    <div className="code-preview">
      {buttons && acts && createPortal(buttons, acts)}
      {running?.url ? (
        <iframe
          key={shown}
          className="code-preview__frame"
          src={running.url}
          title={t("codeSessions.preview.frame")}
          // Its own origin keeps it away from the app; these let a dev server's page work as it would in a tab.
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
          referrerPolicy="no-referrer"
        />
      ) : running ? (
        <div className="code-preview__note">
          <p className="code-empty">{t("codeSessions.preview.elsewhere", { port: running.port, name: agentName })}</p>
          <Button size="sm" variant="default" onClick={onShowScreen}>
            {t("codeSessions.preview.showScreen")}
          </Button>
        </div>
      ) : (
        <div className="code-preview__note">
          <p className="code-empty">{t("codeSessions.preview.intro", { name: agentName })}</p>
          <Button size="sm" variant="primary" icon="play" loading={start.isPending} onClick={begin}>
            {start.isPending ? t("codeSessions.preview.starting") : t("codeSessions.preview.start")}
          </Button>
        </div>
      )}
      {failed && (
        <div className="code-preview__note" role="alert">
          <p className="code-empty">{errorText(t, failed)}</p>
          {start.error && !start.isPending && (
            <Button size="sm" variant="ghost" onClick={begin}>
              {t("codeSessions.preview.retry")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
