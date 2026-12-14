// Visible-text extraction from email HTML: drops what a reader never sees before the HTML is flattened.
//
// A regex tag stripper keeps text hidden with CSS or attributes, and once it is flattened nothing
// downstream can tell it was hidden. This parses the HTML and drops hidden subtrees first.
import { parseDocument } from "htmlparser2";

/** Words of the plain part missing from the visible HTML, as a share of all plain-part words, above which the parts differ. */
export const PARTS_DIFFER_MISSING_RATIO = 0.15;
/** A run of this many consecutive plain-part words missing from the visible HTML means the parts differ. */
export const PARTS_DIFFER_MISSING_RUN = 12;
/** Fewer missing words than this never count as a ratio difference, so a one-word plain part cannot trip it. */
export const PARTS_DIFFER_MIN_MISSING_WORDS = 4;
/** Nesting deeper than this is treated as a parse failure (it is not real layout, and it bounds recursion). */
export const MAX_HTML_DEPTH = 400;
/** Offsets at or below this (in px) count as off-screen positioning. */
const OFFSCREEN_PX = -500;
/** Two colours whose channels all differ by at most this are treated as the same colour. */
const SAME_COLOUR_TOLERANCE = 8;

const DROP_TAGS = new Set(["script", "style", "head", "template", "noscript", "title"]);
/** Closing these ends a line, as in the bridge's original stripHtml. */
const LINE_END_TAGS = new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"]);

type Node = {
  type: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: Node[];
};

export type VisibleText = {
  text: string;
  /** Elements dropped because they were hidden and held text, plus non-conditional comments that held text. */
  hiddenRemoved: number;
  /** Visible text plus visible link targets and image alt text, used only to compare against the plain part. */
  comparisonText: string;
};

type Rgb = [number, number, number];
/** Background behind an element: a colour, or unknown (an image, or a value this code cannot read). */
type Background = Rgb | "unknown";
type Styles = Map<string, string>;

const NAMED_COLOURS: Record<string, Rgb> = {
  white: [255, 255, 255],
  black: [0, 0, 0],
  red: [255, 0, 0],
  green: [0, 128, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  silver: [192, 192, 192],
  whitesmoke: [245, 245, 245],
  snow: [255, 250, 250],
  ivory: [255, 255, 240],
  linen: [250, 240, 230],
  ghostwhite: [248, 248, 255],
  aliceblue: [240, 248, 255],
};

function parseColour(value: string | undefined): Rgb | "transparent" | undefined {
  if (!value) return undefined;
  const v = value.trim().toLowerCase();
  if (v === "transparent") return "transparent";
  if (NAMED_COLOURS[v]) return NAMED_COLOURS[v];
  let m = /^#([0-9a-f]{3,4})$/.exec(v);
  if (m) {
    const [r, g, b, a] = [...m[1]].map((c) => parseInt(c + c, 16));
    return a === 0 ? "transparent" : [r, g, b];
  }
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(v);
  if (m) {
    if (m[2] === "00") return "transparent";
    return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)];
  }
  m = /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(v);
  if (m) {
    const ch = (s: string) => (s.endsWith("%") ? (parseFloat(s) * 255) / 100 : parseFloat(s));
    if (m[4] !== undefined && parseFloat(m[4]) === 0) return "transparent";
    return [ch(m[1]), ch(m[2]), ch(m[3])];
  }
  return undefined;
}

function sameColour(a: Rgb, b: Rgb): boolean {
  return a.every((c, i) => Math.abs(c - b[i]) <= SAME_COLOUR_TOLERANCE);
}

/** Parses "a: b; c: d" into a map, lower-casing names and dropping !important. */
function parseDeclarations(css: string): Styles {
  const out: Styles = new Map();
  for (const decl of css.split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const name = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).replace(/!\s*important/i, "").trim().toLowerCase();
    if (name) out.set(name, value);
  }
  return out;
}

/** Length in px, or undefined when the unit is unknown. Relative units assume a 16px font. */
function lengthPx(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const m = /^(-?[\d.]+)\s*(px|pt|em|rem|%|)?$/.exec(value.trim());
  if (!m) return undefined;
  const n = parseFloat(m[1]);
  if (Number.isNaN(n)) return undefined;
  switch (m[2]) {
    case "pt":
      return (n * 4) / 3;
    case "em":
    case "rem":
      return n * 16;
    case "%":
      return (n * 16) / 100;
    default:
      return n;
  }
}

/** Simple stylesheet rules from <style> blocks: one type, .class or #id per selector, outside any @-rule. */
type Sheet = { type: Map<string, Styles>; cls: Map<string, Styles>; id: Map<string, Styles> };

function removeAtBlocks(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    if (css[i] === "@") {
      const brace = css.indexOf("{", i);
      const semi = css.indexOf(";", i);
      if (semi >= 0 && (brace < 0 || semi < brace)) {
        i = semi + 1; // @import / @charset statement
        continue;
      }
      if (brace < 0) break;
      let depth = 1;
      let j = brace + 1;
      while (j < css.length && depth > 0) {
        if (css[j] === "{") depth++;
        else if (css[j] === "}") depth--;
        j++;
      }
      i = j;
      continue;
    }
    out += css[i++];
  }
  return out;
}

function addRules(sheet: Sheet, css: string): void {
  const body = removeAtBlocks(css.replace(/\/\*[\s\S]*?\*\//g, ""));
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = rule.exec(body); m; m = rule.exec(body)) {
    const decls = parseDeclarations(m[2]);
    for (const raw of m[1].split(",")) {
      const sel = raw.trim().toLowerCase();
      let target: Map<string, Styles> | undefined;
      let key = sel;
      if (/^[a-z][a-z0-9]*$/.test(sel)) target = sheet.type;
      else if (/^\.[a-z0-9_-]+$/.test(sel)) [target, key] = [sheet.cls, sel.slice(1)];
      else if (/^#[a-z0-9_-]+$/.test(sel)) [target, key] = [sheet.id, sel.slice(1)];
      if (!target) continue;
      const merged = target.get(key) ?? new Map();
      for (const [k, v] of decls) merged.set(k, v);
      target.set(key, merged);
    }
  }
}

function collectSheet(nodes: Node[], sheet: Sheet, depth = 0): void {
  if (depth > MAX_HTML_DEPTH) throw new Error("HTML nesting too deep");
  for (const n of nodes) {
    if (n.name?.toLowerCase() === "style") {
      addRules(sheet, (n.children ?? []).map((c) => c.data ?? "").join(""));
    } else if (n.children) collectSheet(n.children, sheet, depth + 1);
  }
}

/** Stylesheet rules (type, then class, then id), then the inline style, later winning. */
function computedStyle(el: Node, sheet: Sheet): Styles {
  const out: Styles = new Map();
  const apply = (s: Styles | undefined) => s?.forEach((v, k) => out.set(k, v));
  const attribs = el.attribs ?? {};
  apply(sheet.type.get((el.name ?? "").toLowerCase()));
  for (const c of (attribs.class ?? "").toLowerCase().split(/\s+/).filter(Boolean)) apply(sheet.cls.get(c));
  if (attribs.id) apply(sheet.id.get(attribs.id.toLowerCase()));
  if (attribs.style) apply(parseDeclarations(attribs.style));
  return out;
}

/** The first colour in a background shorthand; unknown when the background has an image. */
function backgroundOf(style: Styles, attribs: Record<string, string>): Background | undefined {
  const bg = style.get("background-color") ?? style.get("background");
  if (style.has("background-image") && style.get("background-image") !== "none") return "unknown";
  if (attribs.background) return "unknown";
  if (bg !== undefined) {
    if (/url\(|gradient\(/.test(bg)) return "unknown";
    for (const token of bg.split(/\s+(?![^(]*\))/)) {
      const c = parseColour(token);
      if (c === "transparent") return undefined;
      if (c) return c;
    }
    return "unknown";
  }
  if (attribs.bgcolor) {
    const c = parseColour(attribs.bgcolor);
    return c === "transparent" ? undefined : (c ?? "unknown");
  }
  return undefined;
}

function textColourOf(el: Node, style: Styles): Rgb | undefined {
  const raw = style.get("color") ?? (el.name?.toLowerCase() === "font" ? el.attribs?.color : undefined);
  const c = parseColour(raw);
  return c === "transparent" ? undefined : c;
}

/** Why an element is hidden, or undefined if it is visible. Colour checks need the inherited background. */
function hiddenReason(el: Node, style: Styles): string | undefined {
  const a = el.attribs ?? {};
  if ("hidden" in a) return "hidden attribute";
  if ((a["aria-hidden"] ?? "").toLowerCase() === "true") return "aria-hidden";
  if (style.get("display") === "none") return "display:none";
  const vis = style.get("visibility");
  if (vis === "hidden" || vis === "collapse") return "visibility";
  const opacity = style.get("opacity");
  if (opacity !== undefined && parseFloat(opacity) <= 0.05) return "opacity";
  const fs = lengthPx(style.get("font-size"));
  if (fs !== undefined && fs <= 1) return "font-size";
  const overflow = style.get("overflow") ?? style.get("overflow-y") ?? style.get("overflow-x");
  if (overflow === "hidden") {
    for (const prop of ["max-height", "height", "max-width", "width"]) {
      const px = lengthPx(style.get(prop));
      if (px !== undefined && px <= 0) return `${prop}:0`;
    }
  }
  const pos = style.get("position");
  if (pos === "absolute" || pos === "fixed") {
    for (const prop of ["left", "top"]) {
      const px = lengthPx(style.get(prop));
      if (px !== undefined && px <= OFFSCREEN_PX) return "off-screen";
    }
  }
  const indent = lengthPx(style.get("text-indent"));
  if (indent !== undefined && indent <= OFFSCREEN_PX) return "text-indent";
  return undefined;
}

function hasText(n: Node): boolean {
  if (n.type === "text") return /\S/.test(n.data ?? "");
  return (n.children ?? []).some(hasText);
}

/** Outlook conditional comments ("[if mso]") are layout, not content. */
const isConditionalComment = (data: string) => /^\s*\[(if|endif)/i.test(data);

type Walk = { out: string[]; compare: string[]; hiddenRemoved: number; sheet: Sheet };

function walk(nodes: Node[], w: Walk, colour: Rgb, background: Background, depth: number): void {
  if (depth > MAX_HTML_DEPTH) throw new Error("HTML nesting too deep");
  for (const n of nodes) {
    if (n.type === "text") {
      w.out.push(n.data ?? "");
      w.compare.push(n.data ?? "");
      continue;
    }
    if (n.type === "comment") {
      if (/\S/.test(n.data ?? "") && !isConditionalComment(n.data ?? "")) w.hiddenRemoved++;
      continue;
    }
    if (n.type === "cdata" || n.type === "directive") continue;
    const name = (n.name ?? "").toLowerCase();
    if (DROP_TAGS.has(name) || n.type === "script" || n.type === "style") continue;

    const style = computedStyle(n, w.sheet);
    if (hiddenReason(n, style)) {
      if (hasText(n)) w.hiddenRemoved++;
      continue;
    }
    const ownBackground = backgroundOf(style, n.attribs ?? {});
    const bg = ownBackground ?? background;
    const fg = textColourOf(n, style) ?? colour;
    if (bg !== "unknown" && sameColour(fg, bg) && hasText(n)) {
      w.hiddenRemoved++;
      continue;
    }

    if (name === "br") w.out.push("\n");
    if (name === "a" && n.attribs?.href) w.compare.push(` ${n.attribs.href} `);
    if (name === "img" && n.attribs?.alt) w.compare.push(` ${n.attribs.alt} `);
    walk(n.children ?? [], w, fg, bg, depth + 1);
    if (LINE_END_TAGS.has(name)) w.out.push("\n");
    w.compare.push(" ");
  }
}

function tidy(text: string): string {
  return text.replace(/ /g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Returns the text a reader of the rendered HTML would see. Throws if the HTML cannot be walked
 * (for example absurd nesting); callers fall back to a plain tag strip and flag it.
 */
export function visibleTextFromHtml(html: string): VisibleText {
  const doc = parseDocument(html, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true }) as unknown as Node;
  const sheet: Sheet = { type: new Map(), cls: new Map(), id: new Map() };
  collectSheet(doc.children ?? [], sheet);
  const w: Walk = { out: [], compare: [], hiddenRemoved: 0, sheet };
  // Gmail renders mail as dark text on a white page.
  walk(doc.children ?? [], w, [0, 0, 0], [255, 255, 255], 0);
  return { text: tidy(w.out.join("")), hiddenRemoved: w.hiddenRemoved, comparisonText: w.compare.join("") };
}

/** Lower-cased words with punctuation removed, for comparing parts. */
export function normalizedWords(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** True when the plain part carries a meaningful amount of text that the visible HTML does not show. */
export function plainDiffersFromVisible(plain: string, visibleComparisonText: string): boolean {
  const words = normalizedWords(plain);
  if (words.length === 0) return false;
  const seen = new Set(normalizedWords(visibleComparisonText));
  let missing = 0;
  let run = 0;
  for (const word of words) {
    if (seen.has(word)) {
      run = 0;
      continue;
    }
    missing++;
    run++;
    if (run >= PARTS_DIFFER_MISSING_RUN) return true;
  }
  return missing >= PARTS_DIFFER_MIN_MISSING_WORDS && missing / words.length > PARTS_DIFFER_MISSING_RATIO;
}
