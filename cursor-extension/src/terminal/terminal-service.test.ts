import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PTY_MISSING, Pty, SpawnPty, TERMINAL_OFF, TerminalService, loadEditorPty, shellEnv } from "./terminal-service";
import { remoteCommandError } from "../command-policy";

class FakePty implements Pty {
  written: string[] = [];
  size: [number, number];
  killed = false;
  private data: ((d: string) => void)[] = [];
  private exit: ((e: { exitCode: number }) => void)[] = [];
  constructor(public file: string, public args: string[], public opts: any) {
    this.size = [opts.cols, opts.rows];
  }
  onData(cb: (d: string) => void) { this.data.push(cb); }
  onExit(cb: (e: { exitCode: number }) => void) { this.exit.push(cb); }
  write(d: string) { this.written.push(d); }
  resize(c: number, r: number) { this.size = [c, r]; }
  kill() { this.killed = true; this.end(130); }
  emit(d: string) { for (const cb of this.data) cb(d); }
  end(code: number) { for (const cb of this.exit) cb({ exitCode: code }); }
}

function setup(opts: { enabled?: boolean; spawn?: boolean; send?: (p: any) => Promise<void> | void; scrollback?: number } = {}) {
  const ptys: FakePty[] = [];
  const sent: any[] = [];
  const spawn: SpawnPty = (file, args, o) => {
    const p = new FakePty(file, args, o);
    ptys.push(p);
    return p;
  };
  const service = new TerminalService({
    send: opts.send ?? ((p) => { sent.push(p); }),
    log: () => {},
    spawn: opts.spawn === false ? null : spawn,
    enabled: () => opts.enabled ?? true,
    defaultCwd: () => os.tmpdir(),
    shell: "/bin/zsh",
    localGapMs: 0,
    relayGatherMs: 0,
    scrollback: opts.scrollback,
  });
  return { service, ptys, sent };
}

const phone = { clientId: "local-1" };
const relayPhone = { clientId: "relay:S1", targetDeviceId: "phone-a" };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test("terminals stay closed until the computer turns them on, and say why", () => {
  const off = setup({ enabled: false });
  assert.equal(off.service.unavailable(), TERMINAL_OFF);
  assert.throws(() => off.service.open(phone, undefined), { message: TERMINAL_OFF });
  assert.equal(off.ptys.length, 0);
  assert.equal(setup({ spawn: false }).service.unavailable(), PTY_MISSING);
  assert.equal(setup().service.unavailable(), null);
});

test("a login shell opens at the phone's size; keystrokes reach it and its output reaches the phone", async () => {
  const { service, ptys, sent } = setup();
  const opened = service.open(phone, undefined, 100, 30);
  assert.equal(opened.terminalId, "t1");
  assert.deepEqual([ptys[0].file, ptys[0].args, ptys[0].size], ["/bin/zsh", ["-l"], [100, 30]]);
  assert.equal(ptys[0].opts.env.TERM, "xterm-256color");
  service.input(phone, "t1", "ls\r");
  assert.deepEqual(ptys[0].written, ["ls\r"]);
  ptys[0].emit("file.txt\r\n");
  await tick();
  assert.deepEqual(sent.map((p) => [p.type, p.terminalId, p.data, p.clientId]), [["term_output", "t1", "file.txt\r\n", "local-1"]]);
  service.resize("t1", 40, 12);
  assert.deepEqual(ptys[0].size, [40, 12]);
  assert.deepEqual(service.list().map((t) => t.id), ["t1"]);
  service.dispose();
});

test("a phone that comes back gets the scrollback, then only new output", async () => {
  const { service, ptys, sent } = setup({ scrollback: 20 });
  service.open(phone, undefined);
  ptys[0].emit("old line one\r\nline two\r\n");
  service.forgetClient("local-1");
  ptys[0].emit("while away\r\n");
  await tick();
  assert.equal(sent.length, 0, "nobody attached, nothing sent");
  const back = service.open(relayPhone, "t1");
  assert.ok(String(back.data).endsWith("while away\r\n"));
  assert.ok(String(back.data).length <= 20, "scrollback is capped");
  assert.ok(!String(back.data).includes("old line one"), "cut at a line break");
  ptys[0].emit("new");
  await tick();
  assert.deepEqual(sent.map((p) => [p.data, p.targetDeviceId]), [["new", "phone-a"]]);
  assert.throws(() => service.open(phone, "t9"), /ended/);
  service.dispose();
});

test("relay output is one message at a time, in order, with what arrived meanwhile batched", async () => {
  const sends: { payload: any; done: () => void }[] = [];
  const { service, ptys } = setup({ send: (payload) => new Promise<void>((done) => sends.push({ payload, done })) });
  service.open(relayPhone, undefined);
  ptys[0].emit("a");
  await tick();
  ptys[0].emit("b");
  ptys[0].emit("c");
  await tick();
  assert.equal(sends.length, 1, "waits for the send in flight");
  sends[0].done();
  await tick();
  assert.deepEqual(sends.map((s) => s.payload.data), ["a", "bc"]);
  sends[1].done();
  service.dispose();
});

test("a shell that exits tells the phone and leaves the list; closing kills it", async () => {
  const { service, ptys, sent } = setup();
  service.open(phone, undefined);
  service.open(phone, undefined);
  ptys[0].emit("bye\r\n");
  ptys[0].end(0);
  await tick();
  assert.deepEqual(sent.map((p) => [p.type, p.terminalId, p.exitCode]), [["term_output", "t1", undefined], ["term_exit", "t1", 0]]);
  assert.deepEqual(service.list().map((t) => t.id), ["t2"]);
  assert.equal(service.close("t2"), true);
  assert.equal(ptys[1].killed, true);
  assert.equal(service.close("t2"), false);
  assert.throws(() => service.input(phone, "t2", "x"), /ended/);
  service.dispose();
});

test("relay output goes at once in bursts, then settles to the steady rate", async () => {
  const sent: any[] = [];
  const ptys: FakePty[] = [];
  const service = new TerminalService({
    send: (p) => { sent.push(p); },
    log: () => {},
    spawn: (f, a, o) => { const p = new FakePty(f, a, o); ptys.push(p); return p; },
    enabled: () => true,
    defaultCwd: () => os.tmpdir(),
    relayBurst: 2,
    relayPerSecond: 20,
    relayGatherMs: 0,
  });
  service.open(relayPhone, undefined);
  for (const piece of ["a", "b", "c"]) {
    ptys[0].emit(piece);
    await tick(2);
  }
  assert.deepEqual(sent.map((p) => p.data), ["a", "b"], "the burst goes at once");
  await tick(80);
  assert.deepEqual(sent.map((p) => p.data), ["a", "b", "c"], "then the rest, once a send is allowed");
  service.dispose();
});

test("the number of terminals is capped", () => {
  const { service } = setup();
  for (let i = 0; i < 6; i++) service.open(phone, undefined);
  assert.throws(() => service.open(phone, undefined), /6 terminals/);
  service.dispose();
});

test("the shell gets a clean environment without the editor's variables", () => {
  const env = shellEnv({ PATH: "/bin", ELECTRON_RUN_AS_NODE: "1", VSCODE_PID: "9", TERM_PROGRAM: "vscode", HOME: "/h" });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/h", TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8" });
});

test("node-pty is loaded from the editor's own folder, or not at all", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-app-"));
  assert.equal(loadEditorPty(root), null);
  fs.mkdirSync(path.join(root, "node_modules", "node-pty"), { recursive: true });
  const spawn = () => ({}) as any;
  const loaded = loadEditorPty(root, (id) => (id === path.join(root, "node_modules", "node-pty") ? { spawn } : null));
  assert.equal(typeof loaded, "function");
  assert.equal(loadEditorPty(root, () => { throw new Error("wrong ABI"); }), null);
});

test("terminal commands need a terminal ID and bounded input", () => {
  assert.equal(remoteCommandError({ type: "term_list" }), null);
  assert.equal(remoteCommandError({ type: "term_open" }), null);
  assert.equal(remoteCommandError({ type: "term_open", terminalId: "t1" }), null);
  assert.match(String(remoteCommandError({ type: "term_open", terminalId: "../x" })), /terminalId/);
  assert.match(String(remoteCommandError({ type: "term_input", data: "ls" })), /terminalId/);
  assert.match(String(remoteCommandError({ type: "term_input", terminalId: "t1" })), /input/);
  assert.match(String(remoteCommandError({ type: "term_input", terminalId: "t1", data: "x".repeat(70_000) })), /64 KB/);
  assert.equal(remoteCommandError({ type: "term_input", terminalId: "t1", data: "ls\r" }), null);
});
