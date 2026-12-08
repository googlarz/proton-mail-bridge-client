// Stands in for a headless browser in the PDF tests: `node fake-pdf-browser.mjs <mode> <browser arguments>`.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [mode, ...args] = process.argv.slice(2);
const output = args.find((arg) => arg.startsWith("--print-to-pdf=")).slice("--print-to-pdf=".length);

if (mode === "hang") setInterval(() => {}, 1000);
else if (mode === "fail") {
  process.stderr.write("fake browser: cannot render\n");
  process.exitCode = 3;
} else if (mode === "junk") writeFileSync(output, "not a pdf");
else if (mode === "ok") writeFileSync(output, Buffer.concat([Buffer.from("%PDF-1.4\n"), readFileSync(fileURLToPath(args.at(-1)))]));
