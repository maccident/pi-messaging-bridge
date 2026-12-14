// Gmail REST API v1 MIME parsing and RFC 2822 plain-text email building.
import { MessagingError } from "../errors.ts";
import type { RawEmailInput } from "../types/gmail.ts";
import type { AttachmentRef, Message, Participant } from "../types/messaging.ts";
import { plainDiffersFromVisible, type VisibleText, visibleTextFromHtml } from "./html.ts";

type MimeHeader = { name?: unknown; value?: unknown };
type MimeBody = { data?: unknown; size?: unknown; attachmentId?: unknown };
type MimePart = {
  partId?: unknown;
  mimeType?: unknown;
  filename?: unknown;
  headers?: unknown;
  body?: unknown;
  parts?: unknown;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Case-insensitive lookup of a MIME header from a Gmail message payload. */
export function mimeHeader(payload: unknown, name: string): string | undefined {
  if (!isRecord(payload) || !Array.isArray(payload.headers)) return undefined;
  const target = name.toLowerCase();
  for (const h of payload.headers as MimeHeader[]) {
    if (isRecord(h) && typeof h.name === "string" && h.name.toLowerCase() === target && typeof h.value === "string") {
      return h.value;
    }
  }
  return undefined;
}

/** Parses one "Ada Lovelace <ada@example.com>" or "ada@example.com" address. */
export function parseParticipant(value: string): Participant {
  const trimmed = value.trim();
  const match = /^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/.exec(trimmed);
  const email = match ? match[2].trim() : trimmed;
  return { id: email, email: email || undefined, name: match?.[1].trim() || undefined };
}

/** Splits a comma-separated RFC 2822 address list while ignoring commas inside quoted display names. */
export function parseAddressList(header: string | undefined): Participant[] {
  if (!header?.trim()) return [];
  const entries: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (const ch of header) {
    if (escaped) {
      current += ch;
      escaped = false;
    } else if (ch === "\\" && inQuotes) {
      current += ch;
      escaped = true;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === "," && !inQuotes) {
      if (current.trim()) entries.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) entries.push(current.trim());
  return entries.map(parseParticipant);
}

function partCharset(part: MimePart): string {
  const ct = mimeHeader(part, "Content-Type");
  const match = ct && /charset\s*=\s*"?([A-Za-z0-9._-]+)"?/i.exec(ct);
  return match ? match[1] : "utf-8";
}

function decodeBase64Url(data: string, charset = "utf-8"): string {
  const bytes = Buffer.from(data, "base64url");
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

/** Regex tag strip. Only a fallback now: it keeps hidden text, so its use is flagged as html_parse_failed. */
function stripHtml(html: string): string {
  return html
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function walkPayload(part: MimePart, out: { plain?: string; html?: string; attachments: AttachmentRef[] }): void {
  const mimeType = typeof part.mimeType === "string" ? part.mimeType.toLowerCase() : "";
  const filename = str(part.filename);
  const body = isRecord(part.body) ? (part.body as MimeBody) : undefined;
  const attachmentId = body ? str(body.attachmentId) : undefined;

  if (filename && attachmentId) {
    // Prefer Gmail's stable partId as the attachment handle because attachmentId can rotate between messages.get calls.
    const partId = str(part.partId);
    out.attachments.push({ id: partId ?? attachmentId, name: filename, mime: mimeType || undefined, size: body ? num(body.size) : undefined });
  } else if (body && typeof body.data === "string" && body.data.length > 0) {
    const charset = partCharset(part);
    if (mimeType === "text/plain" && out.plain === undefined) out.plain = decodeBase64Url(body.data, charset);
    else if (mimeType === "text/html" && out.html === undefined) out.html = decodeBase64Url(body.data, charset);
  }

  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      if (isRecord(child)) walkPayload(child as MimePart, out);
    }
  }
}

/** Walks a Gmail message payload and returns every downloadable attachment with both its stable partId and fresh attachmentId. */
export function gmailAttachments(payload: unknown): { partId?: string; attachmentId: string; name: string; mime?: string; size?: number }[] {
  const out: { partId?: string; attachmentId: string; name: string; mime?: string; size?: number }[] = [];
  const visit = (part: unknown) => {
    if (!isRecord(part)) return;
    const filename = str(part.filename);
    const body = isRecord(part.body) ? (part.body as MimeBody) : undefined;
    const attachmentId = body ? str(body.attachmentId) : undefined;
    if (filename && attachmentId) {
      const mimeType = typeof part.mimeType === "string" ? part.mimeType.toLowerCase() : "";
      out.push({
        partId: str(part.partId),
        attachmentId,
        name: filename,
        mime: mimeType || undefined,
        size: body ? num(body.size) : undefined,
      });
    }
    if (Array.isArray(part.parts)) for (const child of part.parts) visit(child);
  };
  visit(payload);
  return out;
}

function parseSentAt(payload: unknown, internalDate: unknown): string {
  const dateHeader = mimeHeader(payload, "Date");
  if (dateHeader) {
    const parsed = Date.parse(dateHeader);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  if (typeof internalDate === "string" && /^\d+$/.test(internalDate)) {
    return new Date(Number(internalDate)).toISOString();
  }
  return "";
}

export type BodyText = {
  text: string;
  /** Flags for the agent, such as "hidden_html_removed:3", "plain_html_mismatch" or "html_parse_failed". */
  warnings: string[];
  /** The plain part said things the visible HTML does not, so the visible HTML text was used. */
  partsDiffer: boolean;
  /** The HTML could not be parsed and the regex tag strip was used. */
  htmlParseFailed: boolean;
};

function tryVisible(html: string): VisibleText | undefined {
  try {
    return visibleTextFromHtml(html);
  } catch {
    return undefined;
  }
}

/**
 * Chooses the text the agent sees: what the reader sees in Gmail, which renders the HTML part.
 * The plain part is kept when it matches the visible HTML, and replaced when it says more.
 */
export function selectBodyText(plain: string | undefined, html: string | undefined, snippet?: string): BodyText {
  const warnings: string[] = [];
  if (html === undefined) return { text: plain ?? snippet ?? "", warnings, partsDiffer: false, htmlParseFailed: false };

  const visible = tryVisible(html);
  if (!visible) {
    warnings.push("html_parse_failed");
    return { text: plain ?? stripHtml(html), warnings, partsDiffer: false, htmlParseFailed: true };
  }
  if (visible.hiddenRemoved > 0) warnings.push(`hidden_html_removed:${visible.hiddenRemoved}`);
  if (plain === undefined) return { text: visible.text, warnings, partsDiffer: false, htmlParseFailed: false };
  if (plainDiffersFromVisible(plain, visible.comparisonText)) {
    warnings.push("plain_html_mismatch");
    return { text: visible.text, warnings, partsDiffer: true, htmlParseFailed: false };
  }
  return { text: plain, warnings, partsDiffer: false, htmlParseFailed: false };
}

/** Converts a Gmail REST API v1 Message resource into the unified Message shape. */
export function parseGmailMessage(raw: Record<string, unknown>): Message {
  const payload = isRecord(raw.payload) ? (raw.payload as MimePart) : {};
  const walked: { plain?: string; html?: string; attachments: AttachmentRef[] } = { attachments: [] };
  walkPayload(payload, walked);

  const labels = Array.isArray(raw.labelIds) ? raw.labelIds.filter((v): v is string => typeof v === "string") : [];
  const bcc = parseAddressList(mimeHeader(payload, "Bcc"));
  const body = selectBodyText(walked.plain, walked.html, str(raw.snippet));
  const extra = bcc.length ? { bcc } : undefined;

  return {
    conversationId: String(raw.threadId ?? ""),
    id: String(raw.id ?? ""),
    from: parseParticipant(mimeHeader(payload, "From") ?? ""),
    to: parseAddressList(mimeHeader(payload, "To")),
    cc: parseAddressList(mimeHeader(payload, "Cc")),
    subject: mimeHeader(payload, "Subject"),
    text: body.text,
    ...(body.warnings.length ? { contentWarnings: body.warnings } : {}),
    sentAt: parseSentAt(payload, raw.internalDate),
    outgoing: labels.includes("SENT"),
    attachments: walked.attachments,
    labels,
    extra,
  };
}

function assertCleanHeader(name: string, value: string): string {
  if (/[\r\n\0]/.test(value)) throw new MessagingError("invalid_request", `${name} header must not contain line breaks or NUL characters.`);
  return value;
}

/** Encodes a header value using RFC 2047 UTF-8 Base64 words (<= 75 chars each, folded with CRLF+space) when non-ASCII. */
function encodeHeader(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const words: string[] = [];
  let chunk = "";
  let chunkBytes = 0;
  // Each encoded-word is "=?UTF-8?B?<base64>?=" (12 overhead chars); 45 UTF-8 bytes -> 60 base64 chars -> 72 total (<= 75).
  for (const ch of value) {
    const len = Buffer.byteLength(ch, "utf8");
    if (chunkBytes + len > 45 && chunk) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`);
      chunk = ch;
      chunkBytes = len;
    } else {
      chunk += ch;
      chunkBytes += len;
    }
  }
  if (chunk) words.push(`=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`);
  return words.join("\r\n ");
}

/** Folds a space-separated header value (such as References) at ~78 chars per line. */
function foldTokens(value: string): string {
  const tokens = value.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const token of tokens) {
    if (line && line.length + 1 + token.length > 78) {
      lines.push(line);
      line = token;
    } else {
      line = line ? `${line} ${token}` : token;
    }
  }
  if (line) lines.push(line);
  return lines.join("\r\n ");
}

function foldBase64(b64: string): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join("\r\n");
}

/** Builds a plain-text RFC 2822 email encoded as base64url for Gmail's `raw` field. */
export function buildRawEmail(input: RawEmailInput): string {
  const headers: string[] = [];
  headers.push(`To: ${input.to.map((a) => assertCleanHeader("To", a)).join(", ")}`);
  if (input.cc?.length) headers.push(`Cc: ${input.cc.map((a) => assertCleanHeader("Cc", a)).join(", ")}`);
  if (input.bcc?.length) headers.push(`Bcc: ${input.bcc.map((a) => assertCleanHeader("Bcc", a)).join(", ")}`);
  if (input.subject !== undefined) headers.push(`Subject: ${encodeHeader(assertCleanHeader("Subject", input.subject))}`);
  if (input.inReplyTo) headers.push(`In-Reply-To: ${assertCleanHeader("In-Reply-To", input.inReplyTo)}`);
  if (input.references) headers.push(`References: ${foldTokens(assertCleanHeader("References", input.references))}`);
  headers.push("MIME-Version: 1.0");
  headers.push('Content-Type: text/plain; charset="UTF-8"');
  headers.push("Content-Transfer-Encoding: base64");

  const body = foldBase64(Buffer.from(input.body, "utf8").toString("base64"));
  const mime = `${headers.join("\r\n")}\r\n\r\n${body}`;
  return Buffer.from(mime, "utf8").toString("base64url");
}
