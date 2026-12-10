import { type CodeDesign, useApplyCodeDesign, useCodeDesign, useSaveCodeDesign } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { Button, Disclosure, Field, Input, Locked, Select, Textarea } from "@agenteschat/ui";
import {
  addDesignNode,
  DESIGN_ALIGNS,
  DESIGN_DIRECTIONS,
  DESIGN_NODE_KINDS,
  DESIGN_PARENT_KINDS,
  DESIGN_WEIGHTS,
  type DesignNode,
  type DesignNodeKind,
  type DesignSpec,
  type DesignTokenGroup,
  designOutline,
  findDesignNode,
  freshDesignId,
  moveDesignNode,
  newDesignTokenValue,
  removeDesignNode,
  resolveDesignValue,
  setDesignToken,
  starterDesignSpec,
  updateDesignNode,
  validateDesignSpec,
} from "@agenteschat/ui/design/spec";
import type { TFunction } from "i18next";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import "./code-design.css";

/*
 * Design (ADR 0297): a code project's session's visual spec, beside its Preview. The person edits the tree of
 * components (what holds what, in which order), their layout and style through the project's tokens, and the tokens
 * themselves; Save writes `.ui-canvas/current-spec.json` in the worktree as the session's agent; "Apply design to code"
 * saves what is pending, then asks the agent in the session's conversation to read that file and implement it. The
 * canvas draws the spec as boxes, words and buttons: a sketch of the hierarchy, not the app (the Preview is the app).
 */

const NONE = "";

/** What the section's head says about it (its folded line). */
export interface DesignState {
  state: CodeDesign["state"] | null;
  nodes: number;
  dirty: boolean;
}

/** Undo keeps this many steps. */
const HISTORY = 50;

export function DesignPane({
  orgId,
  sessionId,
  agentName,
  acts,
  onState,
}: {
  orgId: string;
  sessionId: string;
  agentName: string;
  acts: HTMLElement | null;
  onState?: (state: DesignState) => void;
}) {
  const { t } = useTranslation();
  const read = useCodeDesign(orgId, sessionId);
  const save = useSaveCodeDesign(orgId, sessionId);
  const apply = useApplyCodeDesign(orgId, sessionId);
  // The spec being edited, the rev it started from, and the steps back.
  const [draft, setDraft] = useState<DesignSpec | null>(null);
  const [rev, setRev] = useState("");
  const [past, setPast] = useState<DesignSpec[]>([]);
  const [dirty, setDirty] = useState(false);
  const [selected, setSelected] = useState<string>("");
  const [sent, setSent] = useState(false);
  const [conflict, setConflict] = useState(false);

  const starter = () =>
    starterDesignSpec({
      title: t("codeSessions.design.starter.title"),
      lead: t("codeSessions.design.starter.lead"),
      action: t("codeSessions.design.starter.action"),
    });

  // What the worktree holds, taken while nothing is pending here.
  const data = read.data;
  useEffect(() => {
    if (!data || dirty) return;
    setRev(data.rev);
    if (data.state === "ok" && data.spec) setDraft(data.spec);
    else if (data.state === "missing") setDraft((d) => d ?? null);
  }, [data, dirty]);

  const check = useMemo(() => (draft ? validateDesignSpec(draft) : null), [draft]);
  const nodes = draft ? designOutline(draft).length : 0;
  useEffect(() => {
    onState?.({ state: data?.state ?? null, nodes, dirty });
  }, [onState, data?.state, nodes, dirty]);

  const change = (next: DesignSpec) => {
    if (!draft || next === draft) return;
    setPast((p) => [...p.slice(-(HISTORY - 1)), draft]);
    setDraft(next);
    setDirty(true);
    setSent(false);
  };
  const undo = () => {
    const last = past.at(-1);
    if (!last) return;
    setPast((p) => p.slice(0, -1));
    setDraft(last);
    setDirty(true);
  };

  const store = (overwrite = false) =>
    new Promise<boolean>((done) => {
      if (!draft || !check?.ok) return done(false);
      save.mutate(
        { spec: check.spec, rev, ...(overwrite ? { overwrite: true } : {}) },
        {
          onSuccess: (saved) => {
            setRev(saved.rev);
            setDirty(false);
            setConflict(false);
            done(true);
          },
          onError: (error) => {
            if ((error as { code?: string }).code === "code_design.changed") setConflict(true);
            done(false);
          },
        },
      );
    });
  const applyNow = async () => {
    if (dirty && !(await store())) return;
    apply.mutate(undefined, { onSuccess: () => setSent(true) });
  };
  const takeTheirs = () => {
    setDirty(false);
    setConflict(false);
    setPast([]);
    void read.refetch();
  };

  const pending = save.isPending || apply.isPending;
  const buttons = draft && acts && (
    <>
      <Button
        size="sm"
        variant="ghost"
        icon="undo"
        iconOnly
        aria-label={t("codeSessions.design.undo")}
        title={t("codeSessions.design.undo")}
        disabled={past.length === 0 || pending}
        onClick={undo}
      />
      <Button
        size="sm"
        variant="ghost"
        icon="check"
        iconOnly
        aria-label={t("codeSessions.design.save")}
        title={t("codeSessions.design.save")}
        loading={save.isPending && !apply.isPending}
        disabled={!dirty || !check?.ok}
        onClick={() => void store()}
      />
    </>
  );

  if (read.isPending) return <p className="code-empty">{t("codeSessions.design.reading")}</p>;
  if (read.error)
    return (
      <div className="code-design__note" role="alert">
        <p className="code-empty">{errorText(t, read.error)}</p>
        <Button size="sm" variant="ghost" onClick={() => void read.refetch()}>
          {t("codeSessions.design.retry")}
        </Button>
      </div>
    );

  if (!draft)
    return (
      <div className="code-design__note">
        <p className="code-empty">
          {data?.state === "invalid"
            ? t("codeSessions.design.invalid", { reason: data.error ?? "" })
            : t("codeSessions.design.intro", { name: agentName })}
        </p>
        <Button
          size="sm"
          variant="primary"
          icon="plus"
          onClick={() => {
            const spec = starter();
            setDraft(spec);
            setSelected(spec.root.id);
            setDirty(true);
          }}
        >
          {data?.state === "invalid" ? t("codeSessions.design.startOver") : t("codeSessions.design.start")}
        </Button>
      </div>
    );

  const picked = findDesignNode(draft, selected)?.node ?? draft.root;
  return (
    <div className="code-design">
      {buttons && acts && createPortal(buttons, acts)}
      <Locked when={pending}>
        <div className="code-design__body">
          <DesignTree spec={draft} selected={picked.id} onSelect={setSelected} />
          <DesignCanvas spec={draft} selected={picked.id} label={t("codeSessions.design.canvas")} />
        </div>
        <NodeInspector
          spec={draft}
          node={picked}
          onChange={change}
          onSelect={setSelected}
          isRoot={picked.id === draft.root.id}
        />
        <Disclosure summary={t("codeSessions.design.tokens.title")}>
          <TokenEditor spec={draft} onChange={change} />
        </Disclosure>
        <Field label={t("codeSessions.design.notes")}>
          <Textarea
            value={draft.notes ?? ""}
            rows={2}
            maxLength={2000}
            onChange={(e) => change({ ...draft, notes: e.target.value })}
          />
        </Field>
      </Locked>
      {check && !check.ok && (
        <p className="code-empty" role="alert">
          {t("codeSessions.design.problem", { reason: check.error })}
        </p>
      )}
      {conflict && (
        <div className="code-design__note" role="alert">
          <p className="code-empty">{t("codeSessions.design.conflict", { name: agentName })}</p>
          <span className="code-design__row">
            <Button size="sm" variant="ghost" onClick={takeTheirs}>
              {t("codeSessions.design.takeTheirs")}
            </Button>
            <Button size="sm" variant="default" loading={save.isPending} onClick={() => void store(true)}>
              {t("codeSessions.design.keepMine")}
            </Button>
          </span>
        </div>
      )}
      {(save.error || apply.error) && !conflict && (
        <p className="code-empty" role="alert">
          {errorText(t, apply.error ?? save.error)}
        </p>
      )}
      <div className="code-design__foot">
        <Button
          size="sm"
          variant="primary"
          icon="send"
          loading={apply.isPending}
          disabled={!check?.ok || save.isPending}
          onClick={() => void applyNow()}
        >
          {t("codeSessions.design.apply")}
        </Button>
        <p className="code-empty" role="status">
          {sent
            ? t("codeSessions.design.sent", { name: agentName })
            : dirty
              ? t("codeSessions.design.unsavedNote")
              : t("codeSessions.design.applyNote", { name: agentName })}
        </p>
      </div>
    </div>
  );
}

/** The tree: each node a row, indented by its level; the chosen one marked. */
function DesignTree({
  spec,
  selected,
  onSelect,
}: {
  spec: DesignSpec;
  selected: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <ul className="code-design__tree" aria-label={t("codeSessions.design.tree")}>
      {designOutline(spec).map(({ node, depth }) => (
        <li key={node.id} className="code-design__branch" style={{ "--depth": depth } as CSSProperties}>
          <Button
            size="sm"
            variant="ghost"
            aria-current={node.id === selected || undefined}
            className="code-design__leaf"
            onClick={() => onSelect(node.id)}
          >
            {node.name}
            <span className="code-design__kind">{kindWord(t, node.kind)}</span>
          </Button>
        </li>
      ))}
    </ul>
  );
}

const kindWord = (t: TFunction, kind: DesignNodeKind) => t(`codeSessions.design.kind.${kind}`);

/** A px value or a token's, as CSS; undefined for none. */
const px = (v: string | number | undefined) => (typeof v === "number" ? `${v}px` : undefined);

/**
 * The spec drawn: frames as flex boxes, the rest as their words, in the spec's own colours and sizes (the person's
 * design, not the app's theme). Nothing in it takes a click: the tree picks a node.
 */
function DesignCanvas({ spec, selected, label }: { spec: DesignSpec; selected: string; label: string }) {
  const draw = (n: DesignNode): ReactNode => {
    const l = n.layout ?? {};
    const s = n.style ?? {};
    const color = (v: string | undefined) => resolveDesignValue(spec, "colors", v) as string | undefined;
    const extent = (v: "fill" | "hug" | number | undefined) =>
      v === "fill" ? "100%" : v === "hug" ? "fit-content" : px(v);
    const style: CSSProperties = {
      background: color(s.background),
      color: color(s.color),
      borderColor: color(s.border),
      borderStyle: s.border ? "solid" : undefined,
      borderWidth: s.border ? 1 : undefined,
      borderRadius: px(resolveDesignValue(spec, "radii", s.radius)),
      fontSize: px(resolveDesignValue(spec, "fontSizes", s.fontSize)),
      fontWeight: s.fontWeight,
      width: extent(l.width),
      height: extent(l.height),
      padding: px(resolveDesignValue(spec, "spacing", l.padding)),
    };
    const parent = DESIGN_PARENT_KINDS.includes(n.kind);
    if (parent) {
      style.display = "flex";
      style.flexDirection = l.direction ?? "column";
      style.gap = px(resolveDesignValue(spec, "spacing", l.gap));
      style.alignItems = l.align === "start" || l.align === "end" ? `flex-${l.align}` : l.align;
      style.justifyContent =
        l.justify === "between"
          ? "space-between"
          : l.justify === "start" || l.justify === "end"
            ? `flex-${l.justify}`
            : l.justify;
    }
    return (
      <div
        key={n.id}
        className="code-design__node"
        data-kind={n.kind}
        data-selected={n.id === selected || undefined}
        style={style}
      >
        {parent ? (n.children ?? []).map(draw) : (n.text ?? n.name)}
      </div>
    );
  };
  return (
    <div className="code-design__canvas" role="img" aria-label={label}>
      {draw(spec.root)}
    </div>
  );
}

/** The chosen node: its name, kind and words, its layout and style by the tokens, and where it goes in the tree. */
function NodeInspector({
  spec,
  node,
  isRoot,
  onChange,
  onSelect,
}: {
  spec: DesignSpec;
  node: DesignNode;
  isRoot: boolean;
  onChange: (spec: DesignSpec) => void;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const parent = DESIGN_PARENT_KINDS.includes(node.kind);
  const set = (change: Partial<Omit<DesignNode, "id" | "children">>) =>
    onChange(updateDesignNode(spec, node.id, change));
  const setLayout = (k: keyof NonNullable<DesignNode["layout"]>, v: unknown) => {
    const layout = { ...node.layout, [k]: v === NONE ? undefined : v };
    for (const key of Object.keys(layout) as (keyof typeof layout)[]) if (layout[key] === undefined) delete layout[key];
    set({ layout: Object.keys(layout).length ? layout : undefined });
  };
  const setStyle = (k: keyof NonNullable<DesignNode["style"]>, v: unknown) => {
    const style = { ...node.style, [k]: v === NONE ? undefined : v };
    for (const key of Object.keys(style) as (keyof typeof style)[]) if (style[key] === undefined) delete style[key];
    set({ style: Object.keys(style).length ? style : undefined });
  };
  const tokenOptions = (group: DesignTokenGroup) => [
    { value: NONE, label: t("codeSessions.design.none") },
    ...Object.entries(spec.tokens[group]).map(([name, value]) => ({ value: `$${name}`, label: `${name} · ${value}` })),
  ];
  const add = (kind: DesignNodeKind) => {
    const name = kindWord(t, kind);
    const id = freshDesignId(spec, name);
    const child: DesignNode = { id, name: name.replace(/\s+/g, ""), kind };
    if (!DESIGN_PARENT_KINDS.includes(kind)) child.text = name;
    onChange(addDesignNode(spec, node.id, child));
    onSelect(id);
  };
  const tokenSelect = (
    label: string,
    group: DesignTokenGroup,
    value: string | number | undefined,
    onValue: (v: string) => void,
  ) => (
    <Field label={label}>
      <Select
        size="sm"
        value={typeof value === "string" ? value : NONE}
        options={tokenOptions(group)}
        onValueChange={onValue}
      />
    </Field>
  );
  return (
    <div className="code-design__inspector">
      <div className="code-design__grid">
        <Field label={t("codeSessions.design.name")}>
          <Input value={node.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label={t("codeSessions.design.kindLabel")}>
          <Select
            size="sm"
            value={node.kind}
            options={DESIGN_NODE_KINDS.filter((k) => !isRoot || DESIGN_PARENT_KINDS.includes(k))
              .filter((k) => !node.children?.length || DESIGN_PARENT_KINDS.includes(k))
              .map((k) => ({ value: k, label: kindWord(t, k) }))}
            onValueChange={(kind) => set({ kind })}
          />
        </Field>
        {!parent && (
          <Field label={t("codeSessions.design.text")}>
            <Input value={node.text ?? ""} maxLength={500} onChange={(e) => set({ text: e.target.value })} />
          </Field>
        )}
        {parent && (
          <>
            <Field label={t("codeSessions.design.direction")}>
              <Select
                size="sm"
                value={node.layout?.direction ?? NONE}
                options={[
                  { value: NONE, label: t("codeSessions.design.none") },
                  ...DESIGN_DIRECTIONS.map((d) => ({ value: d, label: t(`codeSessions.design.directions.${d}`) })),
                ]}
                onValueChange={(v) => setLayout("direction", v)}
              />
            </Field>
            {tokenSelect(t("codeSessions.design.gap"), "spacing", node.layout?.gap, (v) => setLayout("gap", v))}
            <Field label={t("codeSessions.design.align")}>
              <Select
                size="sm"
                value={node.layout?.align ?? NONE}
                options={[
                  { value: NONE, label: t("codeSessions.design.none") },
                  ...DESIGN_ALIGNS.map((a) => ({ value: a, label: t(`codeSessions.design.aligns.${a}`) })),
                ]}
                onValueChange={(v) => setLayout("align", v)}
              />
            </Field>
          </>
        )}
        {tokenSelect(t("codeSessions.design.padding"), "spacing", node.layout?.padding, (v) => setLayout("padding", v))}
        <Field label={t("codeSessions.design.width")}>
          <Select
            size="sm"
            value={typeof node.layout?.width === "string" ? node.layout.width : NONE}
            options={[
              { value: NONE, label: t("codeSessions.design.none") },
              { value: "fill", label: t("codeSessions.design.fill") },
              { value: "hug", label: t("codeSessions.design.hug") },
            ]}
            onValueChange={(v) => setLayout("width", v)}
          />
        </Field>
        {tokenSelect(t("codeSessions.design.background"), "colors", node.style?.background, (v) =>
          setStyle("background", v),
        )}
        {tokenSelect(t("codeSessions.design.color"), "colors", node.style?.color, (v) => setStyle("color", v))}
        {tokenSelect(t("codeSessions.design.radius"), "radii", node.style?.radius, (v) => setStyle("radius", v))}
        {tokenSelect(t("codeSessions.design.fontSize"), "fontSizes", node.style?.fontSize, (v) =>
          setStyle("fontSize", v),
        )}
        <Field label={t("codeSessions.design.fontWeight")}>
          <Select
            size="sm"
            value={node.style?.fontWeight ? String(node.style.fontWeight) : NONE}
            options={[
              { value: NONE, label: t("codeSessions.design.none") },
              ...DESIGN_WEIGHTS.map((w) => ({ value: String(w), label: String(w) })),
            ]}
            onValueChange={(v) => setStyle("fontWeight", v === NONE ? NONE : Number(v))}
          />
        </Field>
      </div>
      <span className="code-design__row">
        {parent &&
          (["frame", "text", "button", "input"] as const).map((kind) => (
            <Button key={kind} size="sm" variant="ghost" icon="plus" onClick={() => add(kind)}>
              {kindWord(t, kind)}
            </Button>
          ))}
        {!isRoot && (
          <>
            <Button
              size="sm"
              variant="ghost"
              icon="arrowUp"
              iconOnly
              aria-label={t("codeSessions.design.moveUp")}
              title={t("codeSessions.design.moveUp")}
              onClick={() => onChange(moveDesignNode(spec, node.id, -1))}
            />
            <Button
              size="sm"
              variant="ghost"
              icon="arrowDown"
              iconOnly
              aria-label={t("codeSessions.design.moveDown")}
              title={t("codeSessions.design.moveDown")}
              onClick={() => onChange(moveDesignNode(spec, node.id, 1))}
            />
            <Button
              size="sm"
              variant="ghost"
              icon="trash"
              iconOnly
              aria-label={t("codeSessions.design.remove")}
              title={t("codeSessions.design.remove")}
              onClick={() => {
                const up = findDesignNode(spec, node.id)?.parent;
                onChange(removeDesignNode(spec, node.id));
                if (up) onSelect(up.id);
              }}
            />
          </>
        )}
      </span>
    </div>
  );
}

const TOKEN_GROUPS: DesignTokenGroup[] = ["colors", "spacing", "radii", "fontSizes"];

/** The tokens, by group: each a name and a value (`#rrggbb` for a colour, px for the rest); a new one at the end. */
function TokenEditor({ spec, onChange }: { spec: DesignSpec; onChange: (spec: DesignSpec) => void }) {
  const { t } = useTranslation();
  const [names, setNames] = useState<Record<DesignTokenGroup, string>>({
    colors: "",
    spacing: "",
    radii: "",
    fontSizes: "",
  });
  return (
    <div className="code-design__tokens">
      {TOKEN_GROUPS.map((group) => {
        const name = names[group].trim().toLowerCase();
        const taken = name in spec.tokens[group];
        return (
          <div key={group} className="code-design__token-group">
            <p className="code-design__group">{t(`codeSessions.design.tokens.${group}`)}</p>
            {Object.entries(spec.tokens[group]).map(([token, value]) => (
              <span key={token} className="code-design__row">
                <span className="code-design__token">{token}</span>
                <Input
                  aria-label={t("codeSessions.design.tokens.value", { name: token })}
                  value={String(value)}
                  inputMode={group === "colors" ? "text" : "numeric"}
                  onChange={(e) =>
                    onChange(
                      setDesignToken(
                        spec,
                        group,
                        token,
                        group === "colors" ? e.target.value.trim() : Number(e.target.value) || 0,
                      ),
                    )
                  }
                />
                <Button
                  size="sm"
                  variant="ghost"
                  icon="trash"
                  iconOnly
                  aria-label={t("codeSessions.design.tokens.remove", { name: token })}
                  title={t("codeSessions.design.tokens.remove", { name: token })}
                  onClick={() => onChange(setDesignToken(spec, group, token, null))}
                />
              </span>
            ))}
            <span className="code-design__row">
              <Input
                aria-label={t("codeSessions.design.tokens.newName")}
                placeholder={t("codeSessions.design.tokens.newName")}
                value={names[group]}
                maxLength={40}
                onChange={(e) => setNames((n) => ({ ...n, [group]: e.target.value }))}
              />
              <Button
                size="sm"
                variant="ghost"
                icon="plus"
                disabled={!/^[a-z][a-z0-9-]{0,39}$/.test(name) || taken}
                onClick={() => {
                  onChange(setDesignToken(spec, group, name, newDesignTokenValue(group)));
                  setNames((n) => ({ ...n, [group]: "" }));
                }}
              >
                {t("codeSessions.design.tokens.add")}
              </Button>
            </span>
          </div>
        );
      })}
    </div>
  );
}
