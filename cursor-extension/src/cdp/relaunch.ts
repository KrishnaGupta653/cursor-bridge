/**
 * Relaunch Cursor with session control (CDP) on.
 * Cursor's argv.json does not accept --remote-debugging-port, so a normal launch from the Dock
 * always starts without it. A detached helper waits for Cursor to quit, then starts it again
 * with the port bound to loopback only.
 */

import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** Quits are interactive (unsaved files), so the helper gives up after this long. */
const WAIT_FOR_QUIT_S = 90;

/**
 * Waits for Cursor to quit, then starts it with session control. Starting it earlier only hands the
 * flags to the running instance, which ignores them. macOS 27's pgrep doesn't list Cursor's main
 * process, so this matches the executable's full path in ps.
 */
export const RELAUNCH_SCRIPT = [
  'bin="$1"; port="$2"; log="$3"; i=0',
  `while ps -axo comm= | grep -Fxq -- "$bin"; do i=$((i+1)); [ "$i" -gt ${WAIT_FOR_QUIT_S * 2} ] && exit 0; sleep 0.5; done`,
  "sleep 1",
  "unset ELECTRON_RUN_AS_NODE",
  'exec "$bin" --remote-debugging-address=127.0.0.1 --remote-debugging-port="$port" >"$log" 2>&1',
].join("\n");

/**
 * Some Cursor-based builds (Grok Build, for one) refuse to start with --remote-debugging-port: they
 * show "Release builds don't allow debugger switches" and quit. Their main.js carries that check, so
 * for them session control can't be turned on and the extension must never relaunch with the flag.
 */
export function refusesDebuggingPort(appRoot: string): boolean {
  try {
    const main = fs.readFileSync(path.join(appRoot, "out", "main.js"), "utf8");
    return main.includes("allow debugger switches") || main.includes('"remote-debugging-port","remote-debugging-pipe"');
  } catch {
    return false;
  }
}

/**
 * The main executable of the app bundle hosting this extension, or null off macOS. Its name comes
 * from Info.plist: a renamed bundle (e.g. "Grok Build.app") still runs Contents/MacOS/Cursor.
 */
export function cursorBinary(appRoot: string, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "darwin") return null;
  const bundle = path.resolve(appRoot, "..", "..", "..");
  if (!bundle.endsWith(".app")) return null;
  let name = path.basename(bundle, ".app");
  try {
    const plist = fs.readFileSync(path.join(bundle, "Contents", "Info.plist"), "utf8");
    const match = /<key>CFBundleExecutable<\/key>\s*<string>([^<\/]+)<\/string>/.exec(plist);
    if (match) name = match[1].trim();
  } catch {
    // No readable Info.plist: fall back to the bundle's own name.
  }
  const bin = path.join(bundle, "Contents", "MacOS", name);
  return fs.existsSync(bin) ? bin : null;
}

/**
 * The extension host runs with ELECTRON_RUN_AS_NODE=1 and its own VSCODE_* wiring; a Cursor
 * started with those inherited runs as plain Node, rejects the flags and exits at once.
 */
export function relaunchEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || k.startsWith("ELECTRON_") || k.startsWith("VSCODE_")) continue;
    clean[k] = v;
  }
  return clean;
}

export function scheduleRelaunchWithCdp(bin: string, port: number): void {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`Invalid CDP port ${port}`);
  const log = path.join(os.tmpdir(), "cursor-remote-cursor.log");
  const child = spawn("/bin/sh", ["-c", RELAUNCH_SCRIPT, "cursor-remote-relaunch", bin, String(port), log], {
    detached: true,
    stdio: "ignore",
    env: relaunchEnv(),
  });
  child.unref();
}

/**
 * Every Cursor window runs this extension; only one should nag. Returns true for the first
 * caller within `windowMs`, using a marker file in the user's temp folder.
 */
/**
 * Like claimOnce, but up to `max` claims per `windowMs`, across all Cursor windows. Lets an automatic
 * step retry once when the first try didn't stick, without ever looping.
 */
export function claimAttempt(name: string, windowMs: number, max: number, now: number = Date.now()): boolean {
  const marker = path.join(os.tmpdir(), `cursor-remote-${name}.json`);
  let recent: number[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(marker, "utf8"));
    if (Array.isArray(parsed)) recent = parsed.filter((t) => typeof t === "number" && now - t < windowMs && t <= now);
  } catch {
    // No attempts yet.
  }
  if (recent.length >= max) return false;
  try {
    fs.writeFileSync(marker, JSON.stringify([...recent, now]), { mode: 0o600 });
  } catch {
    // Not being able to record it only risks one extra attempt.
  }
  return true;
}

export function claimOnce(name: string, windowMs: number, now: number = Date.now()): boolean {
  const marker = path.join(os.tmpdir(), `cursor-remote-${name}`);
  try {
    if (now - fs.statSync(marker).mtimeMs < windowMs) return false;
  } catch {
    // No marker yet.
  }
  try {
    fs.writeFileSync(marker, String(now), { mode: 0o600 });
  } catch {
    // Failing to write only means another window may also show the prompt.
  }
  return true;
}
