import { Parser } from "htmlparser2";

// Converting HTML to text or Markdown runs on the event loop and grows with the square of hostile markup (many
// siblings, deep nesting, formatting tags never closed): a single message could stall the server for over a minute.
// Markup past these limits is read by the linear tag stripper instead. Real mail stays well below them.
const MAX_HTML_LENGTH = 4_000_000;
const MAX_TAGS = 20_000;
const MAX_DEPTH = 400;
/** Tags times deepest nesting: each is affordable alone, both together are not. */
const MAX_WORK = 500_000;
/** HTML5 reopens formatting tags never closed in every following block, which multiplies the elements. */
const MAX_UNCLOSED_FORMATTING = 100;
const FORMATTING_TAGS = new Set(["a", "b", "big", "code", "em", "font", "i", "nobr", "s", "small", "strike", "strong", "tt", "u"]);

/** Whether `html` is too costly to convert. Counted by the parser html-to-text uses, stopped at the first limit. */
export function htmlTooComplex(html: string): boolean {
  if (html.length > MAX_HTML_LENGTH) return true;
  let tags = 0;
  let depth = 0;
  let deepest = 0;
  let unclosed = 0;
  let over = false;
  const parser = new Parser({
    onopentag(name) {
      tags += 1;
      deepest = Math.max(deepest, ++depth);
      if (FORMATTING_TAGS.has(name)) unclosed += 1;
      if (tags > MAX_TAGS || deepest > MAX_DEPTH || tags * deepest > MAX_WORK || unclosed > MAX_UNCLOSED_FORMATTING) {
        over = true;
        parser.pause();
      }
    },
    onclosetag(name, implied) {
      depth -= 1;
      if (!implied && FORMATTING_TAGS.has(name)) unclosed = Math.max(0, unclosed - 1);
    },
  });
  parser.end(html);
  return over;
}
