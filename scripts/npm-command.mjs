import { dirname, join } from "node:path";

// Avoid .cmd and shell quoting on Windows, including when npm itself lives under Program Files.
export function npmCommand(name, args) {
  const npm = process.env.npm_execpath;
  if (!npm && process.platform !== "win32") return [name, args];
  const bin = npm ? dirname(npm) : join(dirname(process.execPath), "node_modules", "npm", "bin");
  return [process.execPath, [join(bin, `${name}-cli.js`), ...args]];
}
