/**
 * A code project's design (ADR 0297), without React: the visual spec a person edits in a session's Design section and
 * the session's coding CLI reads from `.ui-canvas/current-spec.json` in its worktree. One shape, checked the same way
 * by the server (before it writes the file and before "Apply design to code") and the apps (as the person edits), plus
 * the pure edits the canvas makes. Versioned: a spec says `version`, and a reader refuses a version it doesn't know.
 */

/** The spec's file, relative to the worktree. */
export const DESIGN_SPEC_PATH = ".ui-canvas/current-spec.json";

/** The version this code writes and reads. A new shape gets a new number and a reader for the old one. */
export const DESIGN_SPEC_VERSION = 1;

/** What a node draws: a box that holds others, a line of text, a button, a text field, a picture, a named component. */
export const DESIGN_NODE_KINDS = ["frame", "text", "button", "input", "image", "component"] as const;
export type DesignNodeKind = (typeof DESIGN_NODE_KINDS)[number];

/** The kinds that hold children. */
export const DESIGN_PARENT_KINDS: readonly DesignNodeKind[] = ["frame", "component"];

/** The groups of tokens: colours (`#rrggbb`), and spacing, radii and font sizes (px). */
export const DESIGN_TOKEN_GROUPS = ["colors", "spacing", "radii", "fontSizes"] as const;
export type DesignTokenGroup = (typeof DESIGN_TOKEN_GROUPS)[number];

export const DESIGN_LIMITS = {
  /** Nodes in the whole tree, root included. */
  nodes: 400,
  /** Levels under the root. */
  depth: 16,
  /** Tokens in one group. */
  tokens: 48,
  name: 60,
  text: 500,
  notes: 2000,
  /** The largest px value (a width, a gap, a font size). */
  px: 4096,
} as const;

export const DESIGN_DIRECTIONS = ["row", "column"] as const;
export const DESIGN_ALIGNS = ["start", "center", "end", "stretch"] as const;
export const DESIGN_JUSTIFIES = ["start", "center", "end", "between"] as const;
export const DESIGN_WEIGHTS = [400, 500, 600, 700] as const;

/** A token's name: what code would call it (`primary`, `space-2`). */
const TOKEN_NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** A node's id: stable across edits, so the CLI can match a node to the component it made. */
const NODE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HEX = /^#[0-9a-f]{6}$/;

/** A token's reference: `$name`, looked up in the group the field reads. */
export type TokenRef = `$${string}`;
/** A colour: a token's reference or `#rrggbb`. */
export type DesignColor = TokenRef | `#${string}`;
/** A size: a token's reference or px. */
export type DesignSize = TokenRef | number;

export interface DesignLayout {
  direction?: (typeof DESIGN_DIRECTIONS)[number];
  gap?: DesignSize;
  padding?: DesignSize;
  align?: (typeof DESIGN_ALIGNS)[number];
  justify?: (typeof DESIGN_JUSTIFIES)[number];
  /** `fill` the parent, `hug` what it holds, or px. */
  width?: "fill" | "hug" | number;
  height?: "fill" | "hug" | number;
}

export interface DesignStyle {
  background?: DesignColor;
  color?: DesignColor;
  border?: DesignColor;
  radius?: DesignSize;
  fontSize?: DesignSize;
  fontWeight?: (typeof DESIGN_WEIGHTS)[number];
}

export interface DesignNode {
  id: string;
  /** The component's name in code (`Header`, `PriceCard`). */
  name: string;
  kind: DesignNodeKind;
  /** A text's words, a button's label, a field's placeholder, a picture's description. */
  text?: string;
  layout?: DesignLayout;
  style?: DesignStyle;
  children?: DesignNode[];
}

export type DesignTokens = Record<DesignTokenGroup, Record<string, string | number>>;

export interface DesignSpec {
  version: typeof DESIGN_SPEC_VERSION;
  tokens: DesignTokens;
  root: DesignNode;
  /** What the person wants the CLI to know beyond the tree ("match the header of the home page"). */
  notes?: string;
}

export type DesignCheck = { ok: true; spec: DesignSpec } | { ok: false; error: string };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const has = (o: Record<string, unknown>, k: string) => o[k] !== undefined && o[k] !== null;
const pxOk = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= DESIGN_LIMITS.px;
const oneOf = <T>(list: readonly T[], v: unknown): v is T => list.includes(v as T);

/** A spec to start from: a page with a title, a line and a button, on a few tokens. The words are the app's. */
export function starterDesignSpec(
  words: { title: string; lead: string; action: string } = { title: "Title", lead: "", action: "OK" },
): DesignSpec {
  return {
    version: DESIGN_SPEC_VERSION,
    tokens: {
      colors: { primary: "#3b5bdb", surface: "#ffffff", text: "#1f2328", muted: "#6b7280" },
      spacing: { "space-1": 4, "space-2": 8, "space-3": 16, "space-4": 24 },
      radii: { small: 4, medium: 8 },
      fontSizes: { body: 15, title: 24 },
    },
    root: {
      id: "page",
      name: "Page",
      kind: "frame",
      layout: { direction: "column", gap: "$space-3", padding: "$space-4", width: "fill" },
      style: { background: "$surface", color: "$text" },
      children: [
        { id: "title", name: "Title", kind: "text", text: words.title, style: { fontSize: "$title", fontWeight: 700 } },
        { id: "lead", name: "Lead", kind: "text", text: words.lead, style: { color: "$muted" } },
        {
          id: "action",
          name: "PrimaryButton",
          kind: "button",
          text: words.action,
          style: { background: "$primary", color: "$surface", radius: "$medium" },
        },
      ],
    },
  };
}

/**
 * Checks a spec as read from the file or sent by an app, and gives it back with only the fields it knows (anything
 * else is dropped, so the file holds nothing the canvas can't show). The error names the first problem, in words a
 * person or the CLI can act on.
 */
export function validateDesignSpec(raw: unknown): DesignCheck {
  if (!isObject(raw)) return { ok: false, error: "The spec must be an object with a `version`." };
  if (raw.version !== DESIGN_SPEC_VERSION)
    return { ok: false, error: `Unknown version: this reads version ${DESIGN_SPEC_VERSION}.` };
  if (!isObject(raw.tokens)) return { ok: false, error: "`tokens` holds colors, spacing, radii and fontSizes." };
  const tokens = {} as DesignTokens;
  for (const group of DESIGN_TOKEN_GROUPS) {
    const given = raw.tokens[group] ?? {};
    if (!isObject(given)) return { ok: false, error: `\`tokens.${group}\` must be an object of names.` };
    const entries = Object.entries(given);
    if (entries.length > DESIGN_LIMITS.tokens)
      return { ok: false, error: `\`tokens.${group}\` holds at most ${DESIGN_LIMITS.tokens} tokens.` };
    const out: Record<string, string | number> = {};
    for (const [name, value] of entries) {
      if (!TOKEN_NAME.test(name))
        return { ok: false, error: `Token \`${name}\`: a name is lowercase letters, digits and hyphens.` };
      if (group === "colors") {
        if (typeof value !== "string" || !HEX.test(value.toLowerCase()))
          return { ok: false, error: `Colour \`${name}\` must be #rrggbb.` };
        out[name] = value.toLowerCase();
      } else {
        if (!pxOk(value)) return { ok: false, error: `Token \`${name}\` must be px, 0 to ${DESIGN_LIMITS.px}.` };
        out[name] = value;
      }
    }
    tokens[group] = out;
  }
  const ids = new Set<string>();
  let count = 0;
  const color = (v: unknown, where: string): DesignColor | string => {
    if (typeof v === "string" && v.startsWith("$")) {
      if (!(v.slice(1) in tokens.colors)) return `${where}: no colour token \`${v.slice(1)}\`.`;
      return v as TokenRef;
    }
    if (typeof v === "string" && HEX.test(v.toLowerCase())) return v.toLowerCase() as DesignColor;
    return `${where} must be #rrggbb or a colour token as $name.`;
  };
  const size = (v: unknown, group: DesignTokenGroup, where: string): { ok: DesignSize } | { error: string } => {
    if (typeof v === "string" && v.startsWith("$")) {
      if (!(v.slice(1) in tokens[group])) return { error: `${where}: no ${group} token \`${v.slice(1)}\`.` };
      return { ok: v as TokenRef };
    }
    if (pxOk(v)) return { ok: v };
    return { error: `${where} must be px or a ${group} token as $name.` };
  };
  const extent = (v: unknown, where: string): { ok: "fill" | "hug" | number } | { error: string } =>
    v === "fill" || v === "hug" || pxOk(v) ? { ok: v } : { error: `${where} is "fill", "hug" or px.` };

  const node = (v: unknown, depth: number): DesignNode | string => {
    if (++count > DESIGN_LIMITS.nodes) return `The tree holds at most ${DESIGN_LIMITS.nodes} nodes.`;
    if (depth > DESIGN_LIMITS.depth) return `The tree is at most ${DESIGN_LIMITS.depth} levels deep.`;
    if (!isObject(v)) return "A node is an object with an `id`, a `name` and a `kind`.";
    const { id, name, kind } = v;
    if (typeof id !== "string" || !NODE_ID.test(id)) return "A node's `id` is lowercase letters, digits and hyphens.";
    if (ids.has(id)) return `Two nodes have the id \`${id}\`.`;
    ids.add(id);
    if (typeof name !== "string" || !name.trim() || name.length > DESIGN_LIMITS.name)
      return `Node \`${id}\` needs a \`name\` of at most ${DESIGN_LIMITS.name} characters.`;
    if (!oneOf(DESIGN_NODE_KINDS, kind)) return `Node \`${id}\`: kind is one of ${DESIGN_NODE_KINDS.join(", ")}.`;
    const out: DesignNode = { id, name: name.trim(), kind };
    if (has(v, "text")) {
      if (typeof v.text !== "string" || v.text.length > DESIGN_LIMITS.text)
        return `Node \`${id}\`: text is at most ${DESIGN_LIMITS.text} characters.`;
      out.text = v.text;
    }
    if (has(v, "layout")) {
      const l = v.layout;
      if (!isObject(l)) return `Node \`${id}\`: layout must be an object.`;
      const layout: DesignLayout = {};
      if (has(l, "direction")) {
        if (!oneOf(DESIGN_DIRECTIONS, l.direction)) return `Node \`${id}\`: direction is row or column.`;
        layout.direction = l.direction;
      }
      if (has(l, "align")) {
        if (!oneOf(DESIGN_ALIGNS, l.align)) return `Node \`${id}\`: align is ${DESIGN_ALIGNS.join(", ")}.`;
        layout.align = l.align;
      }
      if (has(l, "justify")) {
        if (!oneOf(DESIGN_JUSTIFIES, l.justify)) return `Node \`${id}\`: justify is ${DESIGN_JUSTIFIES.join(", ")}.`;
        layout.justify = l.justify;
      }
      for (const k of ["gap", "padding"] as const) {
        if (!has(l, k)) continue;
        const r = size(l[k], "spacing", `Node \`${id}\`: ${k}`);
        if ("error" in r) return r.error;
        layout[k] = r.ok;
      }
      for (const k of ["width", "height"] as const) {
        if (!has(l, k)) continue;
        const r = extent(l[k], `Node \`${id}\`: ${k}`);
        if ("error" in r) return r.error;
        layout[k] = r.ok;
      }
      if (Object.keys(layout).length) out.layout = layout;
    }
    if (has(v, "style")) {
      const s = v.style;
      if (!isObject(s)) return `Node \`${id}\`: style must be an object.`;
      const style: DesignStyle = {};
      for (const k of ["background", "color", "border"] as const) {
        if (!has(s, k)) continue;
        const r = color(s[k], `Node \`${id}\`: ${k}`);
        if (!r.startsWith("$") && !r.startsWith("#")) return r;
        style[k] = r as DesignColor;
      }
      if (has(s, "radius")) {
        const r = size(s.radius, "radii", `Node \`${id}\`: radius`);
        if ("error" in r) return r.error;
        style.radius = r.ok;
      }
      if (has(s, "fontSize")) {
        const r = size(s.fontSize, "fontSizes", `Node \`${id}\`: fontSize`);
        if ("error" in r) return r.error;
        style.fontSize = r.ok;
      }
      if (has(s, "fontWeight")) {
        if (!oneOf(DESIGN_WEIGHTS, s.fontWeight)) return `Node \`${id}\`: fontWeight is ${DESIGN_WEIGHTS.join(", ")}.`;
        style.fontWeight = s.fontWeight;
      }
      if (Object.keys(style).length) out.style = style;
    }
    if (has(v, "children")) {
      if (!Array.isArray(v.children)) return `Node \`${id}\`: children is a list.`;
      if (v.children.length && !DESIGN_PARENT_KINDS.includes(kind))
        return `Node \`${id}\`: only a frame or a component holds children.`;
      const children: DesignNode[] = [];
      for (const child of v.children) {
        const c = node(child, depth + 1);
        if (typeof c === "string") return c;
        children.push(c);
      }
      if (children.length) out.children = children;
    }
    return out;
  };
  const root = node(raw.root, 0);
  if (typeof root === "string") return { ok: false, error: root };
  if (!DESIGN_PARENT_KINDS.includes(root.kind)) return { ok: false, error: "The root is a frame or a component." };
  const spec: DesignSpec = { version: DESIGN_SPEC_VERSION, tokens, root };
  if (has(raw, "notes")) {
    if (typeof raw.notes !== "string" || raw.notes.length > DESIGN_LIMITS.notes)
      return { ok: false, error: `\`notes\` is at most ${DESIGN_LIMITS.notes} characters.` };
    if (raw.notes.trim()) spec.notes = raw.notes;
  }
  return { ok: true, spec };
}

/** The file's text: two-space JSON with a final newline, so a diff of it reads line by line. */
export const designSpecText = (spec: DesignSpec) => `${JSON.stringify(spec, null, 2)}\n`;

/** Reads the file's text: the spec, or why not. */
export function parseDesignSpec(text: string): DesignCheck {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "The file isn't JSON." };
  }
  return validateDesignSpec(raw);
}

// ── Edits ───────────────────────────────────────────────────────────────────────────────────────────────────────────
// Pure: each gives a new spec (or the same one when nothing applies), so the canvas keeps an undo list for free.

/** The node with `id`, and its parent (null for the root). */
export function findDesignNode(spec: DesignSpec, id: string): { node: DesignNode; parent: DesignNode | null } | null {
  const walk = (n: DesignNode, parent: DesignNode | null): { node: DesignNode; parent: DesignNode | null } | null => {
    if (n.id === id) return { node: n, parent };
    for (const c of n.children ?? []) {
      const found = walk(c, n);
      if (found) return found;
    }
    return null;
  };
  return walk(spec.root, null);
}

const mapTree = (n: DesignNode, f: (n: DesignNode) => DesignNode): DesignNode => {
  const next = f(n);
  return next.children ? { ...next, children: next.children.map((c) => mapTree(c, f)) } : next;
};

/** Every node, depth first, with its level (the root's is 0). */
export function designOutline(spec: DesignSpec): { node: DesignNode; depth: number }[] {
  const out: { node: DesignNode; depth: number }[] = [];
  const walk = (n: DesignNode, depth: number) => {
    out.push({ node: n, depth });
    for (const c of n.children ?? []) walk(c, depth + 1);
  };
  walk(spec.root, 0);
  return out;
}

/** An id no node has, from a name (`PriceCard` → `price-card`, then `price-card-2`). */
export function freshDesignId(spec: DesignSpec, name: string): string {
  const base =
    name
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "node";
  const taken = new Set(designOutline(spec).map((e) => e.node.id));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

/** Changes one node's own fields (never its id or children). */
export function updateDesignNode(
  spec: DesignSpec,
  id: string,
  change: Partial<Omit<DesignNode, "id" | "children">>,
): DesignSpec {
  if (!findDesignNode(spec, id)) return spec;
  return { ...spec, root: mapTree(spec.root, (n) => (n.id === id ? { ...n, ...change } : n)) };
}

/** Adds `child` at the end of `parentId`'s children (a frame or component only). */
export function addDesignNode(spec: DesignSpec, parentId: string, child: DesignNode): DesignSpec {
  const parent = findDesignNode(spec, parentId)?.node;
  if (!parent || !DESIGN_PARENT_KINDS.includes(parent.kind) || findDesignNode(spec, child.id)) return spec;
  return {
    ...spec,
    root: mapTree(spec.root, (n) => (n.id === parentId ? { ...n, children: [...(n.children ?? []), child] } : n)),
  };
}

/** Takes a node and what it holds out of the tree (never the root). */
export function removeDesignNode(spec: DesignSpec, id: string): DesignSpec {
  if (spec.root.id === id || !findDesignNode(spec, id)) return spec;
  return {
    ...spec,
    root: mapTree(spec.root, (n) => {
      if (!n.children?.some((c) => c.id === id)) return n;
      const children = n.children.filter((c) => c.id !== id);
      const { children: _gone, ...rest } = n;
      return children.length ? { ...n, children } : rest;
    }),
  };
}

/** Moves a node one place up (-1) or down (1) among its siblings. */
export function moveDesignNode(spec: DesignSpec, id: string, by: -1 | 1): DesignSpec {
  const parent = findDesignNode(spec, id)?.parent;
  if (!parent?.children) return spec;
  const i = parent.children.findIndex((c) => c.id === id);
  const j = i + by;
  if (j < 0 || j >= parent.children.length) return spec;
  const children = [...parent.children];
  [children[i], children[j]] = [children[j] as DesignNode, children[i] as DesignNode];
  return { ...spec, root: mapTree(spec.root, (n) => (n.id === parent.id ? { ...n, children } : n)) };
}

/** Sets a token (`value` null takes it out). */
export function setDesignToken(
  spec: DesignSpec,
  group: DesignTokenGroup,
  name: string,
  value: string | number | null,
): DesignSpec {
  const next = { ...spec.tokens[group] };
  if (value === null) delete next[name];
  else next[name] = value;
  return { ...spec, tokens: { ...spec.tokens, [group]: next } };
}

/** A new token's first value: black for a colour, 8 px for the rest. */
export const newDesignTokenValue = (group: DesignTokenGroup): string | number => (group === "colors" ? "#000000" : 8);

/** A token's value for a field, or the literal (`$primary` → `#3b5bdb`); undefined for a token that is gone. */
export function resolveDesignValue<T extends string | number>(
  spec: DesignSpec,
  group: DesignTokenGroup,
  value: T | undefined,
): string | number | undefined {
  if (typeof value === "string" && value.startsWith("$")) return spec.tokens[group][value.slice(1)];
  return value;
}
