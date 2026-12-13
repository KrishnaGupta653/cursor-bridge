import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, spawnSync } from "child_process";
import { RELAUNCH_SCRIPT, claimAttempt, claimOnce, cursorBinary, refusesDebuggingPort, relaunchEnv, scheduleRelaunchWithCdp } from "./relaunch";

test("the relaunched Cursor does not inherit the extension host's Node mode", () => {
  const env = relaunchEnv({
    HOME: "/Users/me",
    PATH: "/usr/bin",
    ELECTRON_RUN_AS_NODE: "1",
    ELECTRON_NO_ATTACH_CONSOLE: "1",
    VSCODE_IPC_HOOK: "/tmp/x.sock",
    VSCODE_PID: "123",
  });
  assert.deepEqual(env, { HOME: "/Users/me", PATH: "/usr/bin" });
});

test("cursorBinary resolves the bundle executable from appRoot on macOS only", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relaunch-"));
  const appRoot = path.join(root, "Cursor.app", "Contents", "Resources", "app");
  const bin = path.join(root, "Cursor.app", "Contents", "MacOS", "Cursor");
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  try {
    assert.equal(cursorBinary(appRoot, "darwin"), null, "missing executable");
    fs.writeFileSync(bin, "");
    assert.equal(cursorBinary(appRoot, "darwin"), bin);
    assert.equal(cursorBinary(appRoot, "linux"), null);
    assert.equal(cursorBinary(path.join(root, "a", "b", "c"), "darwin"), null, "not inside an .app bundle");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("cursorBinary follows Info.plist when the bundle was renamed", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relaunch-"));
  const contents = path.join(root, "Grok Build.app", "Contents");
  const appRoot = path.join(contents, "Resources", "app");
  const bin = path.join(contents, "MacOS", "Cursor");
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "");
  try {
    assert.equal(cursorBinary(appRoot, "darwin"), null, "no Info.plist: looks for 'Grok Build'");
    fs.writeFileSync(
      path.join(contents, "Info.plist"),
      "<plist><dict>\n\t<key>CFBundleExecutable</key>\n\t<string>Cursor</string>\n</dict></plist>"
    );
    assert.equal(cursorBinary(appRoot, "darwin"), bin);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("claimOnce lets only the first window prompt within the window", () => {
  const name = `test-${process.pid}-${Date.now()}`;
  const marker = path.join(os.tmpdir(), `cursor-remote-${name}`);
  try {
    const now = Date.now();
    assert.equal(claimOnce(name, 60_000, now), true);
    assert.equal(claimOnce(name, 60_000, now + 1_000), false);
    assert.equal(claimOnce(name, 60_000, now + 61_000), true);
  } finally {
    fs.rmSync(marker, { force: true });
  }
});

test("claimAttempt allows a retry, then stops until the window passes", () => {
  const name = `test-attempt-${process.pid}-${Date.now()}`;
  const marker = path.join(os.tmpdir(), `cursor-remote-${name}.json`);
  try {
    const now = Date.now();
    assert.equal(claimAttempt(name, 600_000, 2, now), true);
    assert.equal(claimAttempt(name, 600_000, 2, now + 60_000), true);
    assert.equal(claimAttempt(name, 600_000, 2, now + 120_000), false);
    assert.equal(claimAttempt(name, 600_000, 2, now + 601_000), true);
    fs.writeFileSync(marker, "not json");
    assert.equal(claimAttempt(name, 600_000, 2, now), true);
  } finally {
    fs.rmSync(marker, { force: true });
  }
});

test("scheduleRelaunchWithCdp rejects ports outside the unprivileged range", () => {
  assert.throws(() => scheduleRelaunchWithCdp("/nonexistent/Cursor", 80));
  assert.throws(() => scheduleRelaunchWithCdp("/nonexistent/Cursor", 9222.5));
});

test("the relaunch waits while Cursor's executable is still running, then starts it with the flags", { skip: process.platform !== "darwin" }, async () => {
  // ps lists the resolved path (/private/var/…), and macOS kills a copied system binary at once,
  // so the stand-in for Cursor is a symlink to sleep inside a resolved temp folder.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relaunch-wait-")));
  const bin = path.join(dir, "Cursor");
  const log = path.join(dir, "cursor.log");
  fs.symlinkSync("/bin/sleep", bin);
  const running = spawn(bin, ["2"], { stdio: "ignore" });
  try {
    await new Promise((r) => setTimeout(r, 200));
    const started = Date.now();
    spawnSync("/bin/sh", ["-c", RELAUNCH_SCRIPT, "relaunch-test", bin, "9333", log]);
    assert.ok(Date.now() - started >= 1500, "it waited for the running copy to exit");
    assert.ok(fs.existsSync(log), "then it launched, logging to the relaunch log");
  } finally {
    running.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("builds that refuse debugger switches are recognised, so they are never relaunched with them", () => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), "cr-app-"));
  assert.equal(refusesDebuggingPort(app), false, "no main.js: assume it allows them");
  fs.mkdirSync(path.join(app, "out"));
  fs.writeFileSync(path.join(app, "out", "main.js"), "app.commandLine.appendSwitch('x');");
  assert.equal(refusesDebuggingPort(app), false);
  fs.writeFileSync(path.join(app, "out", "main.js"),
    'HY=["remote-debugging-port","remote-debugging-pipe"];detail:`${t} can\'t start with ${e}. Release builds don\'t allow debugger switches.`');
  assert.equal(refusesDebuggingPort(app), true);
  // The real thing, where installed (Grok Build 3.34 refuses them).
  const grok = "/Applications/Grok Build.app/Contents/Resources/app";
  if (fs.existsSync(path.join(grok, "out", "main.js"))) assert.equal(refusesDebuggingPort(grok), true);
});
