// Prints an HTML page to PDF with a Chromium-based browser that is already installed (Chrome, Chromium, Edge, Brave).
// The page holds hostile mail content, already sanitised and with a CSP that allows no script; as a second line the
// browser gets a throwaway profile and no way to reach the network. Its sandbox is left on.

import { type SpawnOptions, spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { childProcessEnv } from "./child-env.js";

// Below the 60 seconds an MCP client waits for a tool by default.
export const PDF_RENDER_TIMEOUT_MS = 45_000;

const HINT = 'Use format "html" instead and print that file from a browser.';

export class PdfRenderError extends Error {}

export interface PdfRenderDeps {
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  timeoutMs?: number;
}

/** Where the supported browsers are installed by default. */
export function pdfBrowserCandidates(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
  if (platform === "darwin") {
    const apps = ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"];
    return ["/Applications", posix.join(home, "Applications")].flatMap((root) => apps.map((app) => `${root}/${app}.app/Contents/MacOS/${app}`));
  }
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter((root): root is string => Boolean(root));
    const programs = [
      "Google\\Chrome\\Application\\chrome.exe",
      "Chromium\\Application\\chrome.exe",
      "Microsoft\\Edge\\Application\\msedge.exe",
      "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    ];
    return programs.flatMap((program) => roots.map((root) => win32.join(root, program)));
  }
  return [
    "google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
    "microsoft-edge", "microsoft-edge-stable", "brave-browser",
  ].map((name) => `/usr/bin/${name}`).concat("/snap/bin/chromium");
}

// Only an absolute path to a file: a bare name or a relative path would be looked up wherever the server happens to run.
function isProgramFile(path: string): boolean {
  try {
    return isAbsolute(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The browser to print with: PROTONMAIL_PDF_BROWSER when set, otherwise the first installed one. */
export function findPdfBrowser(override: string | undefined, candidates: string[] = pdfBrowserCandidates()): string {
  if (override) {
    if (isProgramFile(override)) return override;
    throw new PdfRenderError(`PROTONMAIL_PDF_BROWSER must be the absolute path of the browser's program file, got: ${override}. ${HINT}`);
  }
  const found = candidates.find(isProgramFile);
  if (found) return found;
  throw new PdfRenderError(`No Chrome, Chromium, Edge or Brave was found to create the PDF; set PROTONMAIL_PDF_BROWSER to its program file. ${HINT}`);
}

function browserArgs(profileDir: string, inputPath: string, outputPath: string): string[] {
  return [
    "--headless",
    // Without it a full Chrome (seen with 151 on macOS) starts on the fresh profile and never prints.
    "--incognito",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--use-mock-keychain",
    "--password-store=basic",
    // Not --blink-settings=scriptEnabled=false: --print-to-pdf then exits successfully without writing a file.
    // No name resolves, and anything that needs no name (an IP address, this machine) goes to a proxy that is not there.
    "--host-resolver-rules=MAP * ~NOTFOUND",
    "--proxy-server=http://127.0.0.1:9",
    "--proxy-bypass-list=<-loopback>",
    `--user-data-dir=${profileDir}`,
    "--no-pdf-header-footer",
    `--print-to-pdf=${outputPath}`,
    pathToFileURL(inputPath).href,
  ];
}

function runBrowser(browser: string, args: string[], deps: PdfRenderDeps): Promise<void> {
  const timeoutMs = deps.timeoutMs ?? PDF_RENDER_TIMEOUT_MS;
  const start = deps.spawn ?? spawn;
  // Its own process group, so stopping it also stops the renderer processes it started.
  const group = process.platform !== "win32";
  return new Promise((resolve, reject) => {
    // stdout is never inherited: the MCP protocol runs over this process's stdout.
    const child = start(browser, args, { stdio: ["ignore", "ignore", "pipe"], detached: group, windowsHide: true, env: childProcessEnv() });
    let stderr = "";
    let timedOut = false;
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2000);
    });
    const kill = () => {
      try {
        if (group && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new PdfRenderError(`The browser could not be started (${browser}): ${error.message}. ${HINT}`));
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      kill();
      child.stderr?.destroy();
      if (timedOut) return reject(new PdfRenderError(`The browser took longer than ${Math.round(timeoutMs / 1000)} seconds to create the PDF and was stopped. ${HINT}`));
      if (code === 0) return resolve();
      const detail = stderr.trim().split("\n").at(-1)?.slice(0, 300) ?? "";
      reject(new PdfRenderError(`The browser failed to create the PDF (${signal ?? `exit code ${code}`}${detail ? `: ${detail}` : ""}). ${HINT}`));
    });
  });
}

export async function renderPdf(html: string, browser: string, deps: PdfRenderDeps = {}): Promise<Buffer> {
  // mkdtemp makes the directory owner-only; the page and the PDF hold decrypted mail.
  const dir = await mkdtemp(join(tmpdir(), "pmb-pdf-"));
  try {
    const input = join(dir, "message.html");
    const output = join(dir, "message.pdf");
    await writeFile(input, html, { mode: 0o600 });
    await runBrowser(browser, browserArgs(join(dir, "profile"), input, output), deps);
    const pdf = await readFile(output).catch(() => undefined);
    if (pdf?.subarray(0, 5).toString("latin1") !== "%PDF-") {
      throw new PdfRenderError(`The browser finished without creating a PDF. ${HINT}`);
    }
    return pdf;
  } finally {
    // A browser that is still closing can hold its profile for a moment; leftovers must not fail a finished export.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}
