// JSON.parse can quote the input (including passwords). Return only a location, never the diagnostic.
export function jsonErrorLocation(raw: string, error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const position = message.match(/position (\d+)(?: \(line \d+ column \d+\))?$/)?.[1];
  if (position) return ` at line ${raw.slice(0, Number(position)).split("\n").length}`;
  if (message === "Unexpected end of JSON input") return ` at line ${raw.split("\n").length}`;
  // V8 omits the offset for unexpected tokens. Only locate one if it is unambiguous.
  const token = message.match(/^Unexpected token '(.)',/)?.[1];
  if (token && raw.includes(token) && !raw.slice(raw.indexOf(token), raw.lastIndexOf(token)).includes("\n")) {
    return ` at line ${raw.slice(0, raw.indexOf(token)).split("\n").length}`;
  }
  return "";
}
