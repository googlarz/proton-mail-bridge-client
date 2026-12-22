// The environment handed to external programs that handle mail content (the PDF browser, the OCR command): only what
// a program needs to run, so the Bridge password and other secrets of this process are not passed on.
const ALLOWED = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "LANG", "LANGUAGE", "TZ",
  "LD_LIBRARY_PATH", "FONTCONFIG_FILE", "FONTCONFIG_PATH", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_DATA_DIRS", "XDG_RUNTIME_DIR",
  "TESSDATA_PREFIX", "OMP_THREAD_LIMIT",
  // Windows
  "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
]);

export function childProcessEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // Windows variable names are case-insensitive ("Path", "SystemRoot").
  return Object.fromEntries(Object.entries(base).filter(([name]) => ALLOWED.has(name.toUpperCase()) || name.startsWith("LC_")));
}
