import { Tokenizer } from "htmlparser2";

// What a model reads through an encoding it (or the client) undoes: markup, entities, JSON escapes, percent and MIME
// encodings, folded calendar lines, the other byte orders. Used by the scan in mail-security.ts. Every step is one pass
// over its input, so a hostile text costs no more than a long one.

const INLINE_TAGS = new Set(["a", "abbr", "b", "bdi", "bdo", "big", "cite", "code", "del", "dfn", "em", "font", "i", "ins", "kbd", "mark", "q", "s", "samp", "small", "span", "strike", "strong", "sub", "sup", "tt", "u", "var", "wbr"]);

/** What a tag leaves between the words around it: for an inline one a word joiner, which the scan reads both as nothing and as a space. */
export const tagGap = (name: string): string => (INLINE_TAGS.has(name) ? "\u2060" : " ");

export interface MarkupHandlers {
  open?: (name: string, attributes: Map<string, string>) => void;
  close?: (name: string) => void;
  comment?: (text: string) => void;
  text: (text: string) => void;
}

/**
 * Reads HTML as a browser tokenizes it (quoted attribute values, entities, comments, the raw text of title and style),
 * without building a tree, so the cost stays linear however it nests. Returns what follows the last finished token when
 * that is an unfinished tag or quote, which no reader sees.
 */
export function walkMarkup(html: string, handlers: MarkupHandlers): string {
  let name = "";
  let attribute = "";
  let value = "";
  let attributes = new Map<string, string>();
  let read = 0;
  const done = (end: number): void => {
    if (end > read) read = end;
  };
  const tagEnd = (end: number): void => {
    done(end + 1);
    handlers.open?.(name, attributes);
  };
  const tokenizer = new Tokenizer({}, {
    onopentagname: (start, end) => {
      name = html.slice(start, end).toLowerCase();
      attributes = new Map();
    },
    onattribname: (start, end) => {
      attribute = html.slice(start, end).toLowerCase();
      value = "";
    },
    onattribdata: (start, end) => {
      value += html.slice(start, end);
    },
    onattribentity: (code) => {
      value += String.fromCodePoint(code);
    },
    // As in a browser, the first of two attributes with one name counts.
    onattribend: () => {
      if (!attributes.has(attribute)) attributes.set(attribute, value);
    },
    onopentagend: tagEnd,
    onselfclosingtag: tagEnd,
    onclosetag: (start, end) => {
      done(end);
      handlers.close?.(html.slice(start, end).toLowerCase());
    },
    ontext: (start, end) => {
      done(end);
      handlers.text(html.slice(start, end));
    },
    ontextentity: (code, end) => {
      done(end);
      handlers.text(String.fromCodePoint(code));
    },
    oncomment: (start, end, offset) => {
      done(end + 1);
      handlers.comment?.(html.slice(start, end - offset));
    },
    oncdata: (_start, end) => done(end + 1),
    ondeclaration: (_start, end) => done(end + 1),
    onprocessinginstruction: (_start, end) => done(end + 1),
    onend: () => {},
  });
  tokenizer.write(html);
  tokenizer.end();
  const tail = html.slice(read);
  return tail.includes("<") ? tail : "";
}

const MARKUP = /<[a-z!/?]|&#?\w/i;
const ENCODED = /<[a-z!/?]|&#?\w|\\[u"/ntr]|%[0-9a-f]{2}|=\?/i;

/** The words of the markup with entities decoded, then what its attributes and encoded comments say. */
function markupText(html: string): string {
  if (!MARKUP.test(html)) return html;
  const parts: string[] = [];
  const attributeTexts: string[] = [];
  const tail = walkMarkup(html, {
    open: (name, attributes) => {
      parts.push(tagGap(name));
      // Any other attribute that reads like a sentence too: entities hide it from the scan of the text as written.
      for (const [key, text] of attributes) {
        if (text && (key === "alt" || key === "title" || key === "aria-label" || (text.length >= 20 && /\s/.test(text)))) attributeTexts.push(text);
      }
    },
    close: (name) => parts.push(tagGap(name)),
    text: (text) => parts.push(text),
    // A comment stays out of the words, so one cannot split them; an encoded one is read apart.
    comment: (comment) => {
      if (!/&#?\w/.test(comment)) return;
      const decoded: string[] = [];
      walkMarkup(comment.replaceAll("<", " "), { text: (text) => decoded.push(text) });
      attributeTexts.push(decoded.join(""));
    },
  });
  // What follows an unfinished tag is read too, as text: with no "<" left this does not come here again.
  if (tail) parts.push(" ", markupText(tail.replaceAll("<", " ")));
  return [parts.join(""), ...attributeTexts].join("\n\n");
}

const fromCharset = (bytes: Buffer, charset: string): string => {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
};

/** RFC 2047 "=?charset?B|Q?...?=" words, as a mail client shows a header. */
const decodeMimeWords = (text: string): string =>
  text.replace(/\?=\s+(?==\?)/g, "?=").replace(/=\?([^?\s]{1,40})\?([bq])\?([^?\s]{0,2000})\?=/gi, (_word, charset: string, kind: string, data: string) =>
    fromCharset(
      kind.toLowerCase() === "b"
        ? Buffer.from(data, "base64")
        : Buffer.from(data.replaceAll("_", " ").replace(/=([0-9a-f]{2})/gi, (_hex, code: string) => String.fromCharCode(Number.parseInt(code, 16))), "latin1"),
      charset.split("*")[0],
    ));

function decode(source: string): string {
  if (!ENCODED.test(source)) return source;
  const text = source
    // JSON escapes, also escaped twice.
    .replace(/\\{1,8}u([0-9a-f]{4})/gi, (_escape, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/\\{1,8}[ntr]/g, " ")
    .replace(/\\{1,8}(["/])/g, "$1")
    // "+" stands for a space in the query of a link.
    .replace(/[?&][^\s"'<>?&]+/g, (query) => query.replaceAll("+", " "))
    .replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"));
  // Twice: markup that was itself escaped ("&amp;#105;", "&lt;b&gt;") comes out on the second pass.
  return markupText(markupText(decodeMimeWords(text)));
}

/** The base64 and quoted-printable bodies of a raw message quoted or attached as text, decoded. */
function transferDecoded(text: string): string {
  const bodies: string[] = [];
  let state: "text" | "headers" | "body" = "text";
  let block: string[] = [];
  const flush = (): void => {
    if (block.length > 0) bodies.push(decodeBytes(Buffer.from(block.join(""), "base64")));
    block = [];
  };
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (state === "headers") {
      if (!trimmed) state = "body";
    } else if (state === "body" && trimmed && /^[a-z0-9+/]*={0,2}$/i.test(trimmed)) {
      block.push(trimmed);
    } else {
      flush();
      state = /^content-transfer-encoding:\s*base64/i.test(trimmed) ? "headers" : "text";
    }
  }
  flush();
  if (/content-transfer-encoding:\s*quoted-printable/i.test(text)) {
    bodies.push(text.replace(/=\r?\n/g, "").replace(/(?:=[0-9A-F]{2})+/g, (run) => Buffer.from(run.replaceAll("=", ""), "hex").toString("utf8")));
  }
  return bodies.join("\n\n");
}

// A line only a calendar or contact file starts with: only there is a line that begins with a space a continuation.
const CALENDAR_LINE = /(?:^|\n)(?:BEGIN:V|SUMMARY[;:]|DESCRIPTION[;:]|LOCATION[;:]|COMMENT[;:]|NOTE[;:]|FN[;:]|ORG[;:])/;

/** The text as it reads with its encodings undone, for each way that changes it. Empty for plain text. */
export function decodedForms(text: string): string[] {
  const forms = new Set([decode(text)]);
  if (/\r?\n[ \t]/.test(text) && CALENDAR_LINE.test(text)) {
    forms.add(decode(text.replace(/\r?\n[ \t]/g, "").replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1")));
  }
  if (/content-transfer-encoding:/i.test(text)) forms.add(decode(transferDecoded(text)));
  forms.delete(text);
  forms.delete("");
  return [...forms];
}

/** Bytes as the text in them: by byte order mark, UTF-16 without one told by its zero bytes, else UTF-8. */
export function decodeBytes(content: Buffer): string {
  let label = "utf-8";
  if (content[0] === 0xff && content[1] === 0xfe) label = "utf-16le";
  else if (content[0] === 0xfe && content[1] === 0xff) label = "utf-16be";
  else {
    const sample = content.subarray(0, 4096);
    const zeros = [0, 0];
    for (let i = 0; i < sample.length; i += 1) if (sample[i] === 0) zeros[i % 2] += 1;
    if (zeros[1] > sample.length / 5 && zeros[1] > zeros[0] * 4) label = "utf-16le";
    else if (zeros[0] > sample.length / 5 && zeros[0] > zeros[1] * 4) label = "utf-16be";
  }
  return new TextDecoder(label).decode(content);
}
