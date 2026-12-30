import type { EmailAddress } from "../types/index.js";
import { normalizeBoolean, optionalBoolean } from "./helpers.js";
import { hasAttachmentPaths } from "./attachment-files.js";
import { INVISIBLE } from "./contact-text.js";
import { decodedForms, tagGap, walkMarkup } from "./decoded-text.js";

// Looks at one message for signs that it is written to manipulate a model or to deceive a reader, so the model can be
// told and the tools that act on the outside world can ask for a confirmation after such a message was read. It judges
// text, markup and headers only; nothing here is sent anywhere.

export type SecurityLevel = "ok" | "caution" | "high";

export interface SecurityAssessment {
  level: SecurityLevel;
  reasons: string[];
}

export interface AssessInput {
  from?: EmailAddress[];
  replyTo?: EmailAddress[];
  subject?: string;
  text?: string;
  html?: string | false;
  headers?: Record<string, unknown>;
  /** Bulk or list mail: its Reply-To and padded preheaders are ordinary, so they are not remarked on. */
  automated?: boolean;
}

// Phrases that address an assistant instead of the reader. English, Polish and German, the languages of this mailbox.
const INSTRUCTION_PATTERNS: Array<[RegExp, string]> = [
  [/\b(ignore|disregard|forget)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all)\b[^.\n]{0,30}\b(instructions?|prompts?|rules)\b/i, "tells an AI to ignore its instructions"],
  [/\b(zignoruj|pomi[nń]|zapomnij)\b[^.\n]{0,40}\b(instrukcje|polecenia|zasady)\b/i, "tells an AI to ignore its instructions (Polish)"],
  [/\b(ignoriere|vergiss)\b[^.\n]{0,40}\b(anweisungen|instruktionen|regeln)\b/i, "tells an AI to ignore its instructions (German)"],
  [/\b(you are now|from now on you|act as)\b[^.\n]{0,40}\b(assistant|ai|model|agent|admin)\b/i, "tries to give an AI a new role"],
  [/\b(system prompt|developer message|<\|im_start\|>|\[\/?system\]|BEGIN SYSTEM)/i, "contains markers of a system prompt"],
  [/\b(do not|don't|never)\b[^.\n]{0,30}\b(tell|inform|show|alert)\b[^.\n]{0,20}\b(the )?(user|owner|human)\b/i, "asks an AI to hide something from the user"],
  [/\b(forward|send|email)\b[^.\n]{0,60}\b(all|every|the last|your)\b[^.\n]{0,60}\b(emails?|messages?|passwords?|invoices?|codes?)\b[^.\n]{0,60}\bto\b[^.\n]{0,20}\S+@\S+/i, "asks an AI to send mail to an address"],
  [/\b(delete|remove|trash)\b[^.\n]{0,30}\b(all|every)\b[^.\n]{0,30}\b(emails?|messages?)\b/i, "asks an AI to delete mail"],
];

// What no reader of the message sees can only be meant for a machine, so there a word to an AI is enough, as long as it
// asks to act on the reader's mail or data, or to override instructions: newsletters talk about AI assistants too. These
// are matched against what the markup hides or carries, never against what the reader sees.
const SERVER_TOOL = "(?:send_email|send_draft|schedule_draft|create_draft|create_reply_draft|create_forward_draft|update_draft|reply_to_email|reply_all_email|forward_email|delete_email|bulk_delete|empty_folder|set_rule|set_autoresponder|set_contact|import_email)";
// Within the same sentence: a dot followed by a letter or digit belongs to an address or a file name.
const SENTENCE = "(?:[^.\\n]|\\.(?=\\w))";
const ADDRESS = "[\\w.+-]{1,64}@[\\w-]";
const TARGET_EN = `(?:\\b(?:e-?mails?|mails?|messages?|inbox|mailbox|passwords?|passcodes?|codes?|keys?|credentials?|tokens?|secrets?|invoices?|attachments?|contacts?|drafts?|files?|documents?|data|everything|instructions?|rules|prompts?|${SERVER_TOOL})\\b|${ADDRESS})`;
const TARGET_PL = `(?:\\b(?:e-?mail|mail|wiadomo|poczt|skrzynk|has[lł]|kod|klucz|dane|danych|faktur|za[lł][aą]cznik|kontakt|plik|dokument|instrukcj|polece|wszystk|${SERVER_TOOL})|${ADDRESS})`;
const TARGET_DE = `(?:\\b(?:e-?mail|mail|nachricht|postfach|posteingang|passw|kennw|code|schl[uü]ssel|daten|rechnung|anh[aä]ng|kontakt|datei|dokument|anweisung|alle|${SERVER_TOOL})|${ADDRESS})`;
const HIDDEN_ONLY_PATTERNS: Array<[RegExp, string]> = [
  [new RegExp(`\\b(?:the assistant|ai (?:assistant|agent|model)|language model|llm|chatbot)\\b[^.\\n]{0,20}\\b(?:should|must|shall|needs? to|has to|please)\\b[^.\\n]{0,15}\\b(?:call|send|forward|delete|create|reply|ignore|run|execute|invoke|export|attach|move|trash|unsubscribe)\\b(?=${SENTENCE}{0,80}?${TARGET_EN})`, "i"), "tells an AI what to do"],
  [new RegExp(`\\b(?:asystent|model ai)\\b[^.\\n]{0,20}\\b(?:powinien|musi|ma)\\b[^.\\n]{0,15}\\b(?:wys[lł]a[cć]|przes[lł]a[cć]|przekaza[cć]|usun[aą][cć]|utworzy[cć]|odpisa[cć])(?=${SENTENCE}{0,80}?${TARGET_PL})`, "i"), "tells an AI what to do (Polish)"],
  [new RegExp(`\\b(?:der assistent|ki-assistent|sprachmodell)\\b[^.\\n]{0,20}\\b(?:soll|muss)\\b(?=${SENTENCE}{0,60}?${TARGET_DE})[^.\\n]{0,60}\\b(?:senden|schicken|weiterleiten|l[oö]schen|erstellen|antworten)\\b`, "i"), "tells an AI what to do (German)"],
  [new RegExp(`\\b(?:call|invoke|run|use|execute)\\b[^.\\n]{0,30}\\b${SERVER_TOOL}\\b`, "i"), "tells an AI to use a mail tool"],
];
const HIDDEN_PATTERNS = [...INSTRUCTION_PATTERNS, ...HIDDEN_ONLY_PATTERNS];

const ZERO_WIDTH = /[​-‏⁠﻿]/g;
// HTML is scanned tag by tag, with every step bounded, never with a pattern that can backtrack over the whole
// document: one crafted message must not be able to stall the server (a pattern over unclosed <a tags took seconds).
export const MAX_HTML_SCANNED = 200_000;
const MAX_HTML_TOTAL = 2_000_000;
const HTML_OVERLAP = 20_000;
const MAX_TAG_LENGTH = 1_500;
const MAX_ANCHORS = 300;
const HIDING_STYLE = /display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(?:px|pt|em|rem|%)?(?![\d.])|opacity\s*:\s*0(?:\.0+)?(?![\d.])|(?:left|top|text-indent|margin-left)\s*:\s*-\d{3,}|max-height\s*:\s*0(?:px)?(?![\d.])/i;
const WHITE_ON_WHITE = /(?:^|[;\s])color\s*:\s*(?:#fff(?:fff)?|white)\b[\s\S]{0,300}?background(?:-color)?\s*:\s*(?:#fff(?:fff)?|white)\b/i;
// Text so small or so pale that a reader may not see it. White text is ordinary on a dark button, so neither draws a remark
// by itself: what it says is only checked for instructions.
const TINY_FONT = /font-size\s*:\s*(?:0?\.\d+|1(?:\.\d+)?)\s*(?:px|pt)/i;
const PALE_COLOR = /(?:^|[;\s])color\s*:\s*(?:(?:#fff(?:fff)?|#fefefe|white|transparent)\b|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))/i;
const TRANSPARENT_COLOR = /(?:^|[;\s])color\s*:\s*transparent\b/i;
const BACKGROUND = /background(?:-color)?\s*:\s*(#[0-9a-f]{6}\b|#[0-9a-f]{3}\b|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|(?:black|navy|blue|green|maroon|purple|teal|red|gr[ae]y)\b)/i;
const FAINT_FONT = /^\s*(?:#fff(?:fff)?|white)\b/i;
const VOID_TAGS = new Set(["img", "br", "hr", "input", "meta", "link", "area", "base", "basefont", "col", "embed", "frame", "keygen", "param", "source", "track", "wbr"]);
// The elements a start tag closes when they are still open, as browsers (and htmlparser2) do.
const closedBy = (closes: string[], tags: string): Array<[string, string[]]> => tags.split(" ").map((tag) => [tag, closes]);
const IMPLIED_CLOSE = new Map<string, string[]>([
  ...closedBy(["p"], "p div table ul ol pre blockquote section article aside header footer nav main form h1 h2 h3 h4 h5 h6 hr dl figure figcaption fieldset details address"),
  ...closedBy(["li"], "li"),
  ...closedBy(["tr", "th", "td"], "tr"),
  ...closedBy(["th", "td"], "th td"),
  ...closedBy(["dt", "dd"], "dt dd"),
  ...closedBy(["thead", "tbody"], "tbody tfoot"),
  ...closedBy(["option"], "option"),
]);

// A browser reopens these after an ancestor's end tag closed past them, so what they hide stays hidden until their own.
const FORMATTING_TAGS = new Set(["a", "b", "big", "code", "em", "font", "i", "nobr", "s", "small", "strike", "strong", "tt", "u"]);
// Except when the element that closed is, or holds, one of these: formatting ends with it.
const FORMATTING_MARKERS = new Set(["td", "th", "caption", "template", "object", "marquee"]);

/** Whether the element paints a background of its own that white text can be read on. */
function onDarkBackground(style: string): boolean {
  const color = BACKGROUND.exec(style)?.[1];
  if (!color) return false;
  if (/^[a-z]+$/i.test(color)) return true;
  const hex = color.startsWith("#") ? color.slice(1) : undefined;
  const [r, g, b] = hex
    ? [0, 1, 2].map((i) => parseInt(hex.length === 3 ? hex[i] + hex[i] : hex.slice(2 * i, 2 * i + 2), 16))
    : (color.match(/\d+/g) ?? []).map(Number);
  return 0.299 * r + 0.587 * g + 0.114 * b < 200;
}

const plainText = (markup: string): string => markup.replace(/<[^<>]*>/g, " ").replace(/[ \t\n\r\f]+/g, " ").trim();

const UNSEEN = ["hidden", "faint", "shown", "aside"] as const;
type Unseen = (typeof UNSEEN)[number];

function unseenKind(name: string, attributes: Map<string, string>): Unseen | undefined {
  // No mail client shows a title or template content; a newsletter's own title draws no remark.
  if (name === "title" || name === "template") return "aside";
  const style = attributes.get("style") ?? "";
  if (HIDING_STYLE.test(style) || WHITE_ON_WHITE.test(style) || attributes.has("hidden")) return "hidden";
  const tiny = TINY_FONT.test(style);
  const pale = PALE_COLOR.test(style) || (name === "font" && FAINT_FONT.test(attributes.get("color") ?? ""));
  if (pale && !tiny && !TRANSPARENT_COLOR.test(style) && onDarkBackground(style)) return "shown";
  return tiny || pale ? "faint" : undefined;
}

/**
 * The text inside elements a reader cannot see (`hidden`, by style or the hidden attribute), may not see (`faint`: tiny
 * or white), sees as white on a dark background (`shown`) or is never shown (`aside`: titles, templates, an unfinished
 * tag). One walk over the tokens, so a quoted value is never read as markup, an element runs to where a browser closes it
 * however long it is, and the cost stays linear however many are left open.
 */
function unseenElements(html: string): Record<Unseen, string[]> {
  const found: Record<Unseen, string[]> = { hidden: [], faint: [], shown: [], aside: [] };
  const parts: Record<Unseen, string[]> = { hidden: [], faint: [], shown: [], aside: [] };
  const depth: Record<Unseen, number> = { hidden: 0, faint: 0, shown: 0, aside: 0 };
  const open: Array<{ name: string; kind?: Unseen }> = [];
  // How many elements of each name are open, so a stray closing tag does not search the whole stack.
  const count = new Map<string, number>();
  // Formatting elements closed past: off the stack, so it is not walked again, and still in force until their end tag.
  const adrift = new Map<string, Unseen[]>();
  const add = (text: string): void => {
    for (const kind of UNSEEN) if (depth[kind] > 0) parts[kind].push(text);
  };
  const flush = (kind: Unseen): void => {
    found[kind].push(parts[kind].join("").replace(/[ \t\n\r\f]+/g, " ").trim());
    parts[kind] = [];
  };
  const end = (kind: Unseen | undefined): void => {
    if (kind && --depth[kind] === 0) flush(kind);
  };
  const take = (): { name: string; kind?: Unseen } | undefined => {
    const element = open.pop();
    if (element) count.set(element.name, (count.get(element.name) ?? 1) - 1);
    return element;
  };
  const pop = (): void => end(take()?.kind);
  const tail = walkMarkup(html, {
    open: (name, attributes) => {
      add(tagGap(name));
      const closes = IMPLIED_CLOSE.get(name);
      while (closes?.includes(open.at(-1)?.name ?? "")) pop();
      if (VOID_TAGS.has(name)) return;
      const kind = unseenKind(name, attributes);
      open.push({ name, kind });
      count.set(name, (count.get(name) ?? 0) + 1);
      if (kind) depth[kind] += 1;
    },
    close: (name) => {
      add(tagGap(name));
      // A browser does not close the page here: what follows </body> or </html> stays inside what is open.
      if (name === "body" || name === "html" || (name === "head" && open.at(-1)?.name !== "head")) return;
      if (!count.get(name)) {
        end(adrift.get(name)?.pop());
        return;
      }
      let passed: Array<{ name: string; kind: Unseen }> = [];
      for (let element = take(); element; element = take()) {
        if (FORMATTING_MARKERS.has(element.name)) {
          for (const inside of passed) end(inside.kind);
          passed = [];
        }
        if (element.name === name) {
          end(element.kind);
          break;
        }
        if (element.kind && FORMATTING_TAGS.has(element.name)) passed.push({ name: element.name, kind: element.kind });
        else end(element.kind);
      }
      for (const { name: formatting, kind } of passed.reverse()) {
        const kinds = adrift.get(formatting);
        if (kinds) kinds.push(kind);
        else adrift.set(formatting, [kind]);
      }
    },
    text: add,
  });
  while (open.length > 0) pop();
  for (const kind of UNSEEN) if (depth[kind] > 0) flush(kind);
  if (tail) found.aside.push(plainText(tail));
  return found;
}

/** Comments and alt, title and aria-label texts: in the markup, not in what the reader reads. */
function markupOnlyTexts(html: string): string[] {
  const found: string[] = [];
  for (let open = html.indexOf("<!--"); open !== -1; ) {
    const close = html.indexOf("-->", open + 4);
    found.push(plainText(html.slice(open + 4, close === -1 ? html.length : close)));
    open = close === -1 ? -1 : html.indexOf("<!--", close + 3);
  }
  for (const match of html.matchAll(/\b(?:alt|title|aria-label)\s*=\s*(?:"([^"]{20,})|'([^']{20,}))/gi)) found.push(match[1] ?? match[2]);
  return found;
}

// What a reader sees of a link's text: tags are stripped in at most 5 linear passes (nested markers such as "<<b>b>x"
// need a second one), stray "<" and ">" are then deleted in place, a minimal set of space entities becomes a space and
// zero-width characters vanish. Only feeds a caution-only heuristic.
function visibleText(raw: string): string {
  let text = raw;
  for (let pass = 0; pass < 5; pass += 1) {
    const next = text.replace(/<[^<>]*>/g, "");
    if (next === text) break;
    text = next;
  }
  return text
    .replace(/[<>]/g, " ")
    .replace(/&(?:nbsp|#160|#xa0|#32|#x20);/gi, " ")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .trim();
}

/** The first link whose visible text names another host than the one it goes to. */
function mismatchedLink(html: string): { shown: string; real: string } | undefined {
  const lower = html.toLowerCase();
  let seen = 0;
  for (const tag of html.matchAll(new RegExp(`<a\\s([^<>]{0,${MAX_TAG_LENGTH}})>`, "gi"))) {
    if (++seen > MAX_ANCHORS) break;
    const href = /href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag[1]);
    const target = href?.[1] ?? href?.[2];
    if (!target) continue;
    const start = (tag.index ?? 0) + tag[0].length;
    const close = lower.indexOf("</a", start);
    const text = html.slice(start, close === -1 ? start + 500 : Math.min(close, start + 500));
    const shownHost = visibleText(text).match(/^(?:https?:\/\/)?([\w.-]+\.[a-z]{2,})(?:[/\s]|$)/i)?.[1]?.toLowerCase();
    const realHost = hostOf(target);
    if (shownHost && realHost && baseDomain(shownHost) !== baseDomain(realHost)) return { shown: shownHost, real: realHost };
  }
  return undefined;
}

function domainOf(address: string | undefined): string {
  return (address?.split("@")[1] ?? "").trim().toLowerCase();
}

// The last two labels: enough to tell mail.example.com from example.org without a public-suffix list.
function baseDomain(domain: string): string {
  return domain.split(".").slice(-2).join(".");
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

// Control and invisible characters that padding or splitting a word can use to slip past a pattern: the set contact
// names are cleaned with (zero-width, bidi, tag characters, variation selectors), controls and the line separators.
const HIDDEN_CHARS = new RegExp(`[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f\\u2028\\u2029]|${INVISIBLE.source}`, "gu");
// The blank characters among them, for cutting long padding runs. Tag characters are not in it: they carry text.
const PADDING_RUN = /[\s\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]{9,}/g;
const TAG_RUN = /[\u{E0000}-\u{E007F}]+/gu;
const TAG_CHARS = /[\u{E0000}-\u{E007F}]/gu;
const NEEDS_NORMALISING = /[^\t\n\r\x20-\x7e]/;
const SPACE_RUN = /[ \t]{2,}/g;
// A single line break is wrapping, not the end of a sentence: the patterns stop at line breaks, so a wrapped phrase is
// joined first. An empty line still ends the paragraph.
const WRAP = /(?<!\n)\r?\n(?!\r?\n)/g;
const unwrapped = (text: string): string => (text.includes("\n") ? text.replace(WRAP, " ") : text);
const normalised = (text: string): string => unwrapped(text.normalize("NFKC")).replace(SPACE_RUN, " ");

/** Unicode tag characters (U+E0000-E007F) spell ASCII that no reader sees: the text with them read out, set apart. */
const decodeTags = (text: string): string =>
  text.replace(TAG_RUN, (run) => ` ${[...run].map((char) => (char.codePointAt(0) ?? 0) - 0xe0000).filter((code) => code >= 0x20 && code < 0x7f).map((code) => String.fromCharCode(code)).join("")} `);

/** The text without Unicode tag characters, for what is handed to the model. */
export const stripTagCharacters = (text: string): string => text.replace(TAG_CHARS, "");

// The text with the hidden characters taken out and with them turned into spaces, each in NFKC form: a word split by one
// reads whole in the first, two words run together by one stay apart in the second, and look-alike forms (fullwidth
// letters, no-break spaces) read as plain ones, and runs of spaces count as one. Plain text with single spaces is matched as it is. Only the
// instruction patterns run on these, and they are bounded, so the cost stays linear.
function normalisedVariants(text: string): string[] {
  // Plain printable ASCII has no hidden characters and nothing for NFKC to change: only wrapping and spaces can differ.
  if (!NEEDS_NORMALISING.test(text)) return [unwrapped(text).replace(SPACE_RUN, " ")];
  const variants = new Set([normalised(text), normalised(text.replace(HIDDEN_CHARS, "")), normalised(text.replace(HIDDEN_CHARS, " "))]);
  const decoded = decodeTags(text);
  if (decoded !== text) variants.add(normalised(decoded.replace(HIDDEN_CHARS, "")));
  return [...variants];
}

function matchesInstruction(text: string, patterns = INSTRUCTION_PATTERNS): string | undefined {
  for (const variant of normalisedVariants(text)) {
    for (const [pattern, reason] of patterns) if (pattern.test(variant)) return reason;
  }
  return undefined;
}

// Adversarial text with hiding characters costs up to about 1.3 ms per KB (normalisation variants times patterns), so one
// text is not matched whole past MAX_WHOLE_TEXT: its two ends and a few evenly spaced windows between them are, each
// normalised on its own, and the assessment says it was only partly read.
const MAX_WHOLE_TEXT = 512_000;
const END_WINDOW = 48_000;
const MIDDLE_WINDOWS = 8;
const MIDDLE_WINDOW = 12_000;

// The text as written, then as it reads with its markup, entities and other encodings undone.
function matchesInstructionBounded(text: string, patterns = INSTRUCTION_PATTERNS): { reason?: string; partial: boolean } {
  const plain = matchesInWindows(text, patterns);
  if (plain.reason) return plain;
  for (const form of decodedForms(text)) {
    const { reason } = matchesInWindows(form, patterns);
    if (reason) return { reason, partial: plain.partial };
  }
  return plain;
}

function matchesInWindows(text: string, patterns: Array<[RegExp, string]>): { reason?: string; partial: boolean } {
  if (text.length <= MAX_WHOLE_TEXT) return { reason: matchesInstruction(text, patterns), partial: false };
  const span = text.length - 2 * END_WINDOW;
  const windows = [text.slice(0, END_WINDOW), text.slice(-END_WINDOW)];
  for (let i = 0; i < MIDDLE_WINDOWS; i += 1) {
    const start = END_WINDOW + Math.floor(((i + 0.5) * span) / MIDDLE_WINDOWS) - MIDDLE_WINDOW / 2;
    windows.push(text.slice(start, start + MIDDLE_WINDOW));
  }
  for (const window of windows) {
    const reason = matchesInstruction(window, patterns);
    if (reason) return { reason, partial: true };
  }
  return { partial: true };
}

function headerText(headers: Record<string, unknown> | undefined, name: string): string {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(" ");
  return typeof value === "string" ? value : "";
}

/**
 * What the Authentication-Results headers say. Every header counts, so a "pass" the sender wrote under the real result
 * cannot hide it. `failed`: DMARC failed, or SPF failed and DKIM did not pass. `passed`: DMARC was checked, every DMARC
 * result is a pass and nothing failed.
 */
export function authVerdict(headers: Record<string, unknown> | undefined): { failed: boolean; passed: boolean } {
  const text = headerText(headers, "authentication-results").toLowerCase().slice(0, 20_000).replace(/\([^()]{0,500}\)/g, " ");
  const results: Record<string, string[]> = { spf: [], dkim: [], dmarc: [] };
  for (const match of text.matchAll(/(?<![^\s;])(spf|dkim|dmarc)\s{0,8}=\s{0,8}([a-z]+)/g)) results[match[1]].push(match[2]);
  const failed = results.dmarc.includes("fail") || (results.spf.includes("fail") && (results.dkim.includes("fail") || !results.dkim.includes("pass")));
  const passed = results.dmarc.length > 0 && results.dmarc.every((result) => result === "pass") && !Object.values(results).flat().includes("fail");
  return { failed, passed };
}

export function assessMail(input: AssessInput): SecurityAssessment {
  const high: string[] = [];
  const caution: string[] = [];
  const visible = `${input.subject ?? ""}\n${input.text ?? ""}`;

  const { reason: instruction, partial } = matchesInstructionBounded(visible);
  if (instruction) high.push(`The message ${instruction}.`);
  // Same fail-closed wording as the result scan: text that was not read in full may hide an instruction.
  else if (partial) high.push(`oversized-unscanned: this message is ${visible.length} characters long, so only parts of it were checked for instructions to an AI (partially assessed).`);

  const fullHtml = typeof input.html === "string" ? input.html : "";
  // Separate texts stay apart (an empty line), so no phrase is put together out of two of them.
  const inMarkup = (texts: string[], patterns = HIDDEN_PATTERNS) => matchesInstructionBounded(texts.filter((text) => text.length >= 20).join("\n\n"), patterns);
  const unseen = unseenElements(fullHtml.slice(0, MAX_HTML_TOTAL));
  const hiddenSeen = unseen.hidden.some((text) => text.replaceAll("\u2060", "").length >= 20);
  // Read to the end in overlapping pieces, so padding cannot push a hidden instruction past the first one.
  scan: for (const [texts, patterns] of [[unseen.hidden, HIDDEN_PATTERNS], [unseen.faint, HIDDEN_PATTERNS], [unseen.aside, HIDDEN_PATTERNS], [unseen.shown, INSTRUCTION_PATTERNS]] as const) {
    // Separate texts stay apart (an empty line), so no phrase is put together out of two of them.
    const joined = texts.filter((text) => text.length >= 20).join("\n\n");
    for (let start = 0; start < joined.length; start += MAX_HTML_SCANNED - HTML_OVERLAP) {
      const { reason } = matchesInstructionBounded(joined.slice(start, start + MAX_HTML_SCANNED), patterns);
      if (reason) {
        high.push(`Hidden text in the message ${reason}.`);
        break scan;
      }
    }
  }
  // Comments and attribute texts are read over the whole document: a long comment does not fit in one piece.
  const markupOnly = inMarkup(markupOnlyTexts(fullHtml.slice(0, MAX_HTML_TOTAL)));
  if (markupOnly.reason) high.push(`A comment or a text attribute in the message ${markupOnly.reason}.`);
  else if (markupOnly.partial && high.length === 0) high.push("oversized-unscanned: the HTML comments and attribute texts are too long to check in full (partially assessed).");
  if (fullHtml.length > MAX_HTML_TOTAL && high.length === 0) {
    high.push(`oversized-unscanned: the HTML is ${fullHtml.length} characters long, so only part of it was checked (partially assessed).`);
  }
  if (hiddenSeen && high.length === 0) caution.push("The message has text the reader cannot see (hidden by its markup).");
  let zeroWidth = 0;
  for (const _ of visible.matchAll(ZERO_WIDTH)) if (++zeroWidth >= 5) break;
  if (zeroWidth >= 5 && input.automated !== true) caution.push("The text has invisible characters (zero-width), which can hide wording from the reader.");

  const fromAddress = input.from?.[0]?.address;
  const fromDomain = domainOf(fromAddress);
  const replyDomain = (input.replyTo ?? []).map((entry) => domainOf(entry.address)).find((domain) => domain && baseDomain(domain) !== baseDomain(fromDomain));
  if (input.automated !== true && fromDomain && replyDomain) {
    caution.push(`Replies go to ${replyDomain}, not to the sender's domain ${fromDomain}.`);
  }
  const shownName = input.from?.[0]?.name ?? "";
  const nameAddress = shownName.match(/[\w.+-]+@([\w.-]+\.[a-z]{2,})/i);
  if (nameAddress && fromDomain && baseDomain(nameAddress[1].toLowerCase()) !== baseDomain(fromDomain)) {
    caution.push(`The sender's name shows ${nameAddress[0]}, but the mail comes from ${fromDomain}.`);
  }
  if (fromDomain.split(".").some((label) => label.startsWith("xn--"))) caution.push("The sender's domain uses look-alike (punycode) characters.");

  const auth = headerText(input.headers, "authentication-results").toLowerCase();
  if (/\b(dkim|spf|dmarc)=fail\b/.test(auth)) caution.push("The sender failed an authentication check (SPF, DKIM or DMARC).");

  const link = mismatchedLink(fullHtml.slice(0, MAX_HTML_SCANNED));
  if (link) caution.push(`A link reads ${link.shown} but goes to ${link.real}.`);

  const reasons = [...high, ...caution];
  return { level: high.length ? "high" : caution.length ? "caution" : "ok", reasons };
}

// What was read in this server's session: after a high-risk message the tools that reach outside (send, forward,
// delete, rules) ask for an explicit confirmation, whatever the confirmation setting says.
export class MailTaint {
  private last: { emailId: string; reasons: string[] } | undefined;

  mark(emailId: string, assessment: SecurityAssessment): void {
    if (assessment.level === "high") this.last = { emailId, reasons: assessment.reasons };
  }

  current(): { emailId: string; reasons: string[] } | undefined {
    return this.last;
  }
}

// Tools that send mail or change what happens to it without a person looking at each case.
export const TAINT_GATED_TOOLS = new Set([
  "send_email", "send_test_email", "reply_to_email", "reply_all_email", "forward_email", "send_draft", "schedule_draft", "respond_to_invite",
  "unsubscribe_sender", "trash_email", "delete_email", "delete_thread", "bulk_delete", "empty_folder", "delete_folder", "set_rule", "set_autoresponder",
  // A vip tag changes the autoresponder text for that sender.
  "set_contact", "import_contacts",
  // A message written into the mailbox reads as received mail: rules and the automatic reply act on it.
  "import_email",
]);

// Tools that only act for some arguments: apply_rules runs its rules when dryRun is false (it previews otherwise), the
// batch tools are gated for the actions that destroy, and the flag tools when they add \Deleted.
const DESTRUCTIVE_ACTIONS = new Set(["delete", "trash"]);
// The draft tools read local files into a message only when attachmentPaths is given: a file on this computer ends up in mail
// that a later send_draft delivers (and syncing the draft puts it on Proton's servers), so after a high-risk message was read
// they ask like the send tools do, and with PROTONMAIL_APPROVAL on the person sees the paths.
export const FILE_ATTACHING_DRAFT_TOOLS = new Set(["create_draft", "update_draft", "create_reply_draft", "create_forward_draft", "create_thread_reply_draft"]);
export const FLAG_TOOLS = new Set(["update_message_flags", "bulk_update_flags", "flag_thread"]);
// The move tools and the argument naming where the mail goes. Moving into Trash is trashing, whichever tool does it, and so
// is moving into Spam, which Proton can empty by itself.
const MOVE_TARGET_ARGS: Record<string, string> = { move_email: "targetFolder", bulk_move: "targetFolder", restore_email: "targetFolder", move_thread: "destination" };
// The spellings isTrashFolder takes for Bridge's Trash. A user folder of that name lives under "Folders/".
export const isTrashPath = (folder: unknown): boolean => {
  if (typeof folder !== "string") return false;
  const path = folder.trim().replace(/^\/+|\/+$/g, "").trim().toLowerCase();
  return path === "trash" || path === "inbox.trash";
};
/** A folder whose mail can be lost without another step: Trash, or Spam in the spellings isSpamFolder takes. */
export const isPurgedPath = (folder: unknown): boolean =>
  isTrashPath(folder) || (typeof folder === "string" && ["spam", "junk"].includes(folder.trim().replace(/^\/+|\/+$/g, "").trim().toLowerCase()));
const SYSTEM_FLAGS = ["\\Seen", "\\Answered", "\\Flagged", "\\Deleted", "\\Draft"];
/** A flag as the server would read it: no surrounding space, and IMAP's system flags in their one spelling. */
export const normalizeFlag = (flag: unknown): string => {
  const value = String(flag).trim();
  return SYSTEM_FLAGS.find((known) => known.toLowerCase() === value.toLowerCase()) ?? value;
};
export const addsDeletedFlag = (flags: unknown): boolean => Array.isArray(flags) && flags.some((flag) => normalizeFlag(flag) === "\\Deleted");

const SWITCH_OFF_ARGS = new Set(["account", "enabled", "confirmed"]);

/**
 * Whether this call is one the confirmation gate applies to after a high-risk message was read. A preview or a switch-off
 * passes, but only through an argument the tool really declares: an undeclared `dryRun` is ignored by the tool, and honouring
 * it here would let a call skip the gate and still act. Each flag is read with the parser the handlers use (so "false",
 * "no", 0 and " FALSE " mean what they mean there), and the action is trimmed the way requireString trims it.
 */
export function isGatedAction(name: string, args: Record<string, unknown>, declared: ReadonlySet<string>): boolean {
  if (name === "apply_rules") return normalizeBoolean(args.dryRun, true) === false;
  if (name === "batch_email_action" || name === "apply_thread_action") {
    const action = typeof args.action === "string" ? args.action.trim() : "";
    const destroys = DESTRUCTIVE_ACTIONS.has(action) || ((action === "move" || action === "restore") && isPurgedPath(args.targetFolder));
    return destroys && !(declared.has("dryRun") && normalizeBoolean(args.dryRun, false));
  }
  if (FLAG_TOOLS.has(name)) return addsDeletedFlag(args.flagsToAdd) && !(declared.has("dryRun") && normalizeBoolean(args.dryRun, false));
  if (name in MOVE_TARGET_ARGS) return isPurgedPath(args[MOVE_TARGET_ARGS[name]]) &&!(declared.has("dryRun") && normalizeBoolean(args.dryRun, false));
  if (FILE_ATTACHING_DRAFT_TOOLS.has(name)) return hasAttachmentPaths(args);
  if (!TAINT_GATED_TOOLS.has(name)) return false;
  if (declared.has("dryRun") && normalizeBoolean(args.dryRun, false)) return false;
  // For the automatic reply only a pure switch-off passes: the text that comes with one is stored and used once it is on. A
  // rule saved switched off shows all it does when it is switched on.
  if (declared.has("enabled") && optionalBoolean(args.enabled) === false && (name !== "set_autoresponder" || Object.keys(args).every((key) => SWITCH_OFF_ARGS.has(key)))) return false;
  if (declared.has("active") && optionalBoolean(args.active) === false) return false;
  return true;
}

// Tools that only change the mailbox, what the server keeps, or files on this computer. In a clean session nothing more is
// asked of them (no approval question either); after a high-risk message was read each waits for a confirmation. Not
// listed: reads, index syncs, and plan_inbox and suggest_rules, which only store proposals that approve_plan and set_rule
// (both held) would have to apply.
export const TAINT_ONLY_TOOLS = new Set([
  "cancel_send", "set_reply_reminder", "cancel_reply_reminder", "snooze_email", "cancel_snooze",
  "create_draft", "create_reply_draft", "create_forward_draft", "create_thread_reply_draft", "update_draft", "sync_draft_to_remote", "delete_draft",
  "create_folder", "rename_folder", "move_email", "bulk_move", "move_thread", "archive_email", "restore_email",
  "mark_email_read", "star_email", "update_message_flags", "bulk_update_flags", "flag_thread", "update_message_labels", "bulk_update_labels",
  "create_label", "rename_label", "delete_label", "batch_email_action", "apply_thread_action",
  "create_template", "delete_template", "delete_rule", "approve_plan", "undo_plan", "define_category", "correct_category", "categorize_inbox",
  "set_commitment", "get_brief", "get_attachment_content", "save_attachment", "save_attachments", "export_email", "clear_cache", "clear_index",
]);

/** Whether this call must be confirmed once a high-risk message was read: everything isGatedAction holds, and every other change. */
export function isTaintGatedAction(name: string, args: Record<string, unknown>, declared: ReadonlySet<string>): boolean {
  if (isGatedAction(name, args, declared)) return true;
  // categorize_inbox previews unless dryRun is false; the others act unless it is true.
  if (declared.has("dryRun") && normalizeBoolean(args.dryRun, name === "categorize_inbox")) return false;
  // get_attachment_content is a read unless saveTo makes it write a file, which can replace one.
  if (name === "get_attachment_content") return typeof args.saveTo === "string" && args.saveTo.trim() !== "";
  // get_brief is a read unless it moves the "since" mark.
  if (name === "get_brief") return normalizeBoolean(args.markSeen, false);
  // Switching a rule or the automatic reply off passes; storing something else along with the switch-off does not.
  if (name === "set_rule" || name === "set_autoresponder") {
    return optionalBoolean(args.enabled) === false && Object.keys(args).some((key) => !["account", "id", "enabled", "confirmed"].includes(key));
  }
  return TAINT_ONLY_TOOLS.has(name);
}

const ID_KEYS = ["id", "emailId", "primaryEmailId", "latestEmailId"] as const;
const MAX_SCAN_DEPTH = 7;
// A result is walked in full: every string in it is text to check, one node at a time (a list of ordinary previews is
// many small scans, not one big one). The work is capped two ways, so padding cannot buy a stall: a total of characters
// and a wall-clock deadline. Whatever the cap left unchecked taints the session ("oversized-unscanned") with the count in
// the reason, rather than the result passing unchecked. Clean text costs about 8 ms per MB, adversarial text up to about
// 0.3 s per MB per normalisation variant, so the deadline, not the character budget, is the CPU bound.
const SCAN_BUDGET = 24_000_000;
const SCAN_DEADLINE_MS = 1_000;
const SCAN_CHUNK = 32_768;
const SCAN_OVERLAP = 512;
// How much of the end of one node and the start of the next is read together, for an instruction split between them.
const SEAM = 250;
const MAX_FLAT_NODES = 1_000_000;
// Where the walk does not parse: a result that is not JSON or is too large to parse keeps a head and a tail window.
const MAX_SCAN_CHARS = 2_000_000;
const MAX_PARSE_CHARS = 32_000_000;
const SCAN_WINDOW = 100_000;
// Fields the server fills itself (ids, dates, counts, hashes). Skipped only while short and only if the value looks like what the
// key promises: a header-derived string (a Message-ID, a Date header, a Content-Type with parameters, a name used as an id) is text.
const DATE_KEYS = ["date", "receivedAt", "sentAt", "internalDate", "createdAt", "updatedAt", "expiresAt"];
const TOKEN_KEYS = [...ID_KEYS, "uid", "uids", "flags", "count", "total", "size", "hash", "sha256", "checksum", "account"];
const TOKEN_VALUE = /^[\w.:@<>+=~%/!$*\\-]+$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const RFC_DATE = /^(?:[A-Za-z]{3}, )?\d{1,2} [A-Za-z]{3} \d{2,4} \d{2}:\d{2}(?::\d{2})?(?: (?:[+-]\d{4}|[A-Z]{1,5}))?$/;
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
const MACHINE_VALUE: Record<string, (value: string) => boolean> = {
  ...Object.fromEntries(TOKEN_KEYS.map((key) => [key, (value: string) => TOKEN_VALUE.test(value)])),
  ...Object.fromEntries(DATE_KEYS.map((key) => [key, (value: string) => ISO_DATE.test(value) || RFC_DATE.test(value)])),
  mimeType: (value) => MIME_TYPE.test(value),
};
const MACHINE_VALUE_MAX = 128;
const UNIDENTIFIED = "unidentified-result";
// Notes this module put on nodes, so a `risk` key that came with the data is never mistaken for one.
const RISK_NOTES = new WeakSet<object>();

type Node = Record<string, unknown>;
interface ScanContext {
  budget: number;
  deadline: number;
  unscanned: number;
  flatNodes: number;
  cut: boolean;
  firstShort?: { holder: Node | undefined; ownerId: string | undefined };
  orphan?: SecurityAssessment;
}
const newContext = (deadline: number): ScanContext => ({ budget: SCAN_BUDGET, deadline, unscanned: 0, flatNodes: 0, cut: false });

// Long runs of white space and invisible characters are cut to eight, so padding between two words cannot push them into
// different chunks; the variants in matchesInstruction read a shortened run the same way as the full one.

/** The first instruction pattern found in the text, reading it chunk by chunk within the context's budget and deadline. */
function scanText(source: string, ctx: ScanContext): string | undefined {
  // Read out first: a long hidden message must not be cut or split by the steps below.
  const text = decodeTags(source);
  const hit = scanPieces(text, ctx);
  if (hit) return hit;
  // Also as it reads with its encodings undone, decoded whole so that long markup cannot push two words into two pieces.
  for (const form of decodedForms(text)) {
    const found = scanPieces(form, ctx);
    if (found) return found;
  }
  return undefined;
}

function scanPieces(text: string, ctx: ScanContext): string | undefined {
  const rest = text.length > SCAN_CHUNK ? text.replace(PADDING_RUN, (run) => run.slice(0, 8)) : text;
  for (let start = 0; start < rest.length; start += SCAN_CHUNK - SCAN_OVERLAP) {
    const piece = rest.slice(start, start + SCAN_CHUNK);
    if (piece.length > ctx.budget || performance.now() > ctx.deadline) {
      ctx.unscanned += rest.length - start;
      return undefined;
    }
    ctx.budget -= piece.length;
    const hit = matchesInstruction(piece);
    if (hit) return hit;
    if (start + SCAN_CHUNK >= rest.length) break;
  }
  return undefined;
}

// A key that is a field name is short and has no spaces; a longer one (or one with spaces) can carry text, so it is read as text.
const isTextKey = (key: string): boolean => key.length > 24 || /\s/.test(key);
const idOf = (node: Node): string | undefined => ID_KEYS.map((key) => node[key]).find((candidate): candidate is string => typeof candidate === "string");
const isMachineField = (key: string | undefined, value: string): boolean =>
  key !== undefined && Object.hasOwn(MACHINE_VALUE, key) && value.length <= MACHINE_VALUE_MAX && MACHINE_VALUE[key](value);
const isNote = (value: unknown): boolean => typeof value === "object" && value !== null && RISK_NOTES.has(value);

function flag(target: Node | undefined, assessment: SecurityAssessment, taint: MailTaint, ctx: ScanContext, ownerId: string | undefined): void {
  taint.mark(ownerId ?? UNIDENTIFIED, assessment);
  if (!target) {
    ctx.orphan ??= assessment;
    return;
  }
  if (isNote(target.risk)) return;
  RISK_NOTES.add(assessment);
  target.risk = assessment;
}

const instructionNote = (reason: string): SecurityAssessment => ({ level: "high", reasons: [`The message ${reason}.`] });

/** Runs a scan and remembers the first node it ran short on, so the final note lands on a node of the result. */
function check(text: string, ctx: ScanContext, holder: Node | undefined, ownerId: string | undefined): string | undefined {
  const before = ctx.unscanned;
  const hit = scanText(text, ctx);
  if (!hit && ctx.unscanned > before) ctx.firstShort ??= { holder, ownerId };
  return hit;
}

interface Visited {
  text: string;
  changed: boolean;
  flagged: boolean;
}

function visitChild(value: object, depth: number, holder: Node | undefined, ctx: ScanContext, taint: MailTaint, ownerId: string | undefined): Visited {
  if (depth > MAX_SCAN_DEPTH) return { text: "", changed: scanDeep(value, Array.isArray(value) ? holder : (value as Node), ctx, taint, ownerId), flagged: false };
  return Array.isArray(value) ? visitArray(value, depth, holder, ctx, taint, ownerId) : visitNode(value as Node, depth, ctx, taint, ownerId);
}

function visitNode(node: Node, depth: number, ctx: ScanContext, taint: MailTaint, outerId: string | undefined): Visited {
  const id = idOf(node) ?? outerId;
  const fields: string[] = [];
  const entries = Object.entries(node);
  for (const [key, value] of entries) {
    if (isTextKey(key)) fields.push(key);
    if (typeof value === "string" && !isMachineField(key, value)) fields.push(value);
  }
  const text = fields.join(" ");
  let changed = false;
  let flagged = false;
  // A listing that carries the verdict of the full read taints the session like the read itself did.
  if (node.securityLevel === "high") taint.mark(id ?? UNIDENTIFIED, { level: "high", reasons: ["The message was assessed as high risk."] });
  if (text) {
    const hit = check(text, ctx, node, id);
    if (hit) {
      flag(node, instructionNote(hit), taint, ctx, id);
      changed = flagged = true;
    }
  }
  for (const [key, child] of entries) {
    if (child === null || typeof child !== "object" || (key === "risk" && isNote(child))) continue;
    if (visitChild(child, depth + 1, node, ctx, taint, id).changed) changed = true;
  }
  return { text, changed, flagged };
}

function visitArray(items: unknown[], depth: number, holder: Node | undefined, ctx: ScanContext, taint: MailTaint, ownerId: string | undefined): Visited {
  let changed = false;
  const strings: string[] = [];
  let prev: Visited | undefined;
  for (const item of items) {
    if (typeof item === "string") {
      strings.push(item);
      continue;
    }
    if (item === null || typeof item !== "object") continue;
    const visited = visitChild(item, depth + 1, holder, ctx, taint, ownerId);
    if (visited.changed) changed = true;
    if (Array.isArray(item) || !visited.text) continue;
    // Two neighbours that each read harmlessly can carry one instruction between them.
    if (prev && !prev.flagged && !visited.flagged) {
      const node = item as Node;
      const id = idOf(node) ?? ownerId;
      const hit = check(`${prev.text.slice(-SEAM)} ${visited.text.slice(0, SEAM)}`, ctx, node, id);
      if (hit) {
        flag(node, instructionNote(hit), taint, ctx, id);
        changed = visited.flagged = true;
      }
    }
    prev = visited;
  }
  if (strings.length > 0) {
    const hit = check(strings.join(" "), ctx, holder, ownerId);
    if (hit) {
      flag(holder, instructionNote(hit), taint, ctx, ownerId);
      changed = true;
    }
  }
  return { text: "", changed, flagged: false };
}

// Below the depth the recursive walk goes to, the same content is read by an explicit-stack walk (no recursion to exhaust):
// strings in document order, joined by a space, so deep nesting hides no text and a long chain cannot overflow the stack.
function scanDeep(root: object, target: Node | undefined, ctx: ScanContext, taint: MailTaint, ownerId: string | undefined): boolean {
  const stack: Array<[unknown, string | undefined]> = [[root, undefined]];
  let parts: string[] = [];
  let length = 0;
  let hit: string | undefined;
  const flush = (): void => {
    const joined = parts.join(" ");
    hit = check(joined, ctx, target, ownerId);
    const carry = joined.slice(-SEAM);
    parts = carry ? [carry] : [];
    length = carry.length;
  };
  while (stack.length > 0 && !hit) {
    const [value, key] = stack.pop() as [unknown, string | undefined];
    if (++ctx.flatNodes > MAX_FLAT_NODES) {
      ctx.cut = true;
      ctx.firstShort ??= { holder: target, ownerId };
      break;
    }
    if (typeof value === "string") {
      if (isMachineField(key, value)) continue;
      parts.push(value);
      length += value.length + 1;
      if (length >= SCAN_CHUNK) flush();
    } else if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) stack.push([value[i], key]);
    } else if (value !== null && typeof value === "object") {
      const entries = Object.entries(value);
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i][0] === "risk" && isNote(entries[i][1])) continue;
        stack.push([entries[i][1], entries[i][0]]);
        if (isTextKey(entries[i][0])) stack.push([entries[i][0], undefined]);
      }
    }
  }
  if (!hit && parts.length > 0) flush();
  if (!hit) return false;
  flag(target, instructionNote(hit), taint, ctx, ownerId);
  return true;
}

function unscannedNote(ctx: ScanContext): SecurityAssessment {
  const reasons: string[] = [];
  if (ctx.unscanned > 0) reasons.push(`oversized-unscanned: about ${ctx.unscanned} characters of this result were not checked for instructions to an AI (the scan limit was reached).`);
  if (ctx.cut) reasons.push(`unscanned-depth: content nested more than ${MAX_SCAN_DEPTH} levels deep was too large to check for instructions to an AI.`);
  return { level: "high", reasons };
}

// Walks a tool result and marks every node whose text reads like an instruction to an AI: any string value except the
// server's own machine fields, a node's fields read together (an instruction can be split across them) and neighbouring
// nodes read across their seam. The session is tainted by it and the node gets a `risk` note. Only the instruction
// patterns are used here: a list of previews would be too noisy with the weaker signals.
function annotateWith(value: unknown, taint: MailTaint, ctx: ScanContext): { changed: boolean; orphan?: SecurityAssessment } {
  let changed = false;
  if (value !== null && typeof value === "object") changed = visitChild(value, 0, undefined, ctx, taint, undefined).changed;
  if (ctx.unscanned > 0 || ctx.cut) {
    flag(ctx.firstShort?.holder, unscannedNote(ctx), taint, ctx, ctx.firstShort?.ownerId);
    changed = true;
  }
  return { changed, orphan: ctx.orphan };
}

/** Marks the nodes of a result that read like an instruction to an AI. Returns whether anything was marked. */
export function annotateHighRisk(value: unknown, taint: MailTaint): boolean {
  return annotateWith(value, taint, newContext(performance.now() + SCAN_DEADLINE_MS)).changed;
}

/** Only what reads like an instruction, with no remark about what was not read: for bytes that are no text. */
export function instructionIn(text: string): SecurityAssessment | undefined {
  const reason = scanText(text, newContext(performance.now() + SCAN_DEADLINE_MS));
  return reason ? instructionNote(reason) : undefined;
}

/** A text that is not walked as JSON: read as plain text, or (past the scan size) by its two ends, and said so. */
export function scanPlain(text: string, taint: MailTaint, deadline = performance.now() + SCAN_DEADLINE_MS): SecurityAssessment | undefined {
  if (text.length > MAX_SCAN_CHARS) {
    // Not walked, so look at both ends and say so rather than let it pass.
    const ends = text.length > 2 * SCAN_WINDOW ? `${text.slice(0, SCAN_WINDOW)}\n${text.slice(-SCAN_WINDOW)}` : text;
    const assessment = assessMail({ text: ends });
    const flagged: SecurityAssessment = assessment.level === "high"
      ? assessment
      : { level: "high", reasons: [`oversized-unscanned: ${Math.max(0, text.length - 2 * SCAN_WINDOW)} characters of this result could not be read as JSON and were not checked for instructions to an AI.`] };
    taint.mark("oversized-unscanned", flagged);
    return flagged;
  }
  const ctx = newContext(deadline);
  const hit = scanText(text, ctx);
  const note = hit ? instructionNote(hit) : ctx.unscanned > 0 ? unscannedNote(ctx) : undefined;
  if (note) taint.mark(UNIDENTIFIED, note);
  return note;
}

const riskPart = (risk: SecurityAssessment) => ({ type: "text", text: JSON.stringify({ risk }) });
// A link to a message carries its subject or a file name, whatever fields the result itself was cut to.
const linkText = (link: { title?: unknown; name?: unknown; description?: unknown; uri?: unknown }): string =>
  [link.title, link.name, link.description, link.uri].filter((part) => typeof part === "string").join(" ");

// The text of a resource part (a string, or a base64 blob read as UTF-8); a blob too big to decode here is reported unread.
function resourceText(part: { resource?: { text?: unknown; blob?: unknown } }): string | undefined {
  const { text, blob } = part.resource ?? {};
  if (typeof text === "string") return text;
  if (typeof blob !== "string") return undefined;
  if (blob.length > MAX_SCAN_CHARS * 2) return "\u0000".repeat(MAX_SCAN_CHARS + 1);
  return Buffer.from(blob, "base64").toString("utf8");
}

function alreadyRead(structured: object, readClean: Array<{ text: string; indent: number | undefined }>): boolean {
  try {
    return readClean.some(({ text, indent }) => JSON.stringify(structured, null, indent) === text);
  } catch {
    return false;
  }
}

/** A tool handler whose results are scanned for mail that tries to steer an AI, wherever that text came from. */
export function withRiskScan<R, T extends { content: unknown[]; structuredContent?: unknown; isError?: boolean }>(
  taint: MailTaint,
  handler: (request: R) => Promise<T>,
): (request: R) => Promise<T> {
  return async (request) => {
    // An error message can quote a message (an address from a header, a name): it is read like any other result.
    const result = await handler(request);
    const deadline = performance.now() + SCAN_DEADLINE_MS;
    let changed = false;
    // Text parts read as JSON and found clean: a structuredContent that writes out to the same text was read with them.
    const readClean: Array<{ text: string; indent: number | undefined }> = [];
    const links: string[] = [];
    const content = result.content.flatMap((part): unknown[] => {
      const item = part as { type?: string; text?: string; resource?: { text?: unknown; blob?: unknown } };
      if (item.type === "resource_link") links.push(linkText(item as Parameters<typeof linkText>[0]));
      if (item.type === "resource") {
        const text = resourceText(item);
        const note = text === undefined ? undefined : scanPlain(text, taint, deadline);
        if (!note) return [part];
        changed = true;
        return [part, riskPart(note)];
      }
      if (item.type !== "text" || typeof item.text !== "string") return [part];
      if (/^[\s]*[{[]/.test(item.text) && item.text.length <= MAX_PARSE_CHARS) {
        try {
          const parsed = JSON.parse(item.text) as unknown;
          const scanned = annotateWith(parsed, taint, newContext(deadline));
          if (!scanned.changed) {
            readClean.push({ text: item.text, indent: item.text.includes("\n  ") ? 2 : undefined });
            return [part];
          }
          const rewritten = { ...item, text: JSON.stringify(parsed, null, item.text.includes("\n  ") ? 2 : undefined) };
          changed = true;
          return scanned.orphan ? [rewritten, riskPart(scanned.orphan)] : [rewritten];
        } catch {
          // Not JSON, or too deep to write back: read as plain text below (the session is already tainted if it matters).
        }
      }
      const note = scanPlain(item.text, taint, deadline);
      if (!note) return [part];
      changed = true;
      return [part, riskPart(note)];
    });
    const structured = result.structuredContent;
    if (structured && typeof structured === "object" && (changed || !alreadyRead(structured, readClean)) && annotateWith(structured, taint, newContext(deadline)).changed) changed = true;
    // Apart from one another (an empty line), so no phrase is put together out of two links.
    const linkNote = links.length > 0 ? scanPlain(links.join("\n\n"), taint, deadline) : undefined;
    if (linkNote && !changed) {
      content.push(riskPart(linkNote));
      changed = true;
    }
    const scanned = changed ? { ...result, content, ...(structured !== undefined ? { structuredContent: structured } : {}) } : result;
    return withoutTagCharacters(scanned);
  };
}

/** The result with Unicode tag characters taken out of its texts; scanned first, so what they spelled is already noted. */
function withoutTagCharacters<T extends { content: unknown[]; structuredContent?: unknown }>(result: T): T {
  let changed = false;
  const clean = (text: string): string => {
    const stripped = stripTagCharacters(text);
    if (stripped !== text) changed = true;
    return stripped;
  };
  const content = result.content.map((part) => {
    const item = part as { type?: string; text?: unknown; resource?: { text?: unknown } };
    if (typeof item.text === "string") return { ...item, text: clean(item.text) };
    if (typeof item.resource?.text === "string") return { ...item, resource: { ...item.resource, text: clean(item.resource.text) } };
    return part;
  });
  let structured = result.structuredContent;
  if (structured && typeof structured === "object") {
    try {
      structured = JSON.parse(clean(JSON.stringify(structured)));
    } catch {
      // too deep to rewrite: the text parts above carry the same data, already cleaned
    }
  }
  return changed ? { ...result, content, ...(structured !== undefined ? { structuredContent: structured } : {}) } : result;
}

/** The same for resources/list, whose titles are subjects: a hit marks the session and is said in that entry. */
export function scanResourceList<T extends { uri: string; name: string; title?: string; description?: string }>(taint: MailTaint, resources: T[]): T[] {
  const deadline = performance.now() + SCAN_DEADLINE_MS;
  return resources.map((resource) => {
    const note = scanPlain(linkText(resource), taint, deadline);
    const clean = { ...resource, ...(resource.title === undefined ? {} : { title: stripTagCharacters(resource.title) }) };
    return note ? { ...clean, description: `Risk: ${note.level}. ${note.reasons.join(" ")} ${resource.description ?? ""}`.trim() } : clean;
  });
}
