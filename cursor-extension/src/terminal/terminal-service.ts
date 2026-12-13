/**
 * Terminals on the computer for the phone: login shells on a real PTY (the editor's own node-pty),
 * streamed to whoever is attached. They keep running while the phone is away, until the shell
 * exits, the phone closes them, or the editor window reloads.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { relaunchEnv } from "../cdp/relaunch";

export interface Pty {
  onData(cb: (data: string) => void): unknown;
  onExit(cb: (e: { exitCode: number }) => void): unknown;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}
export type SpawnPty = (
  file: string,
  args: string[],
  opts: { name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv }
) => Pty;

/** node-pty as the editor ships it (built for its own runtime), or null when it can't be loaded. */
export function loadEditorPty(appRoot: string, load: (id: string) => any = require): SpawnPty | null {
  for (const dir of ["node_modules", "node_modules.asar.unpacked"]) {
    const id = path.join(appRoot, dir, "node-pty");
    if (!fs.existsSync(id)) continue;
    try {
      const mod = load(id);
      if (typeof mod?.spawn === "function") return mod.spawn.bind(mod);
    } catch {
      // try the next location
    }
  }
  return null;
}

export interface TerminalSubscriber {
  clientId: string;
  targetDeviceId?: string;
}

export interface TerminalServiceOptions {
  /** Delivers a payload; a promise that settles when a relay send is done keeps output in order. */
  send: (payload: Record<string, unknown>) => Promise<void> | void;
  log: (msg: string) => void;
  spawn: SpawnPty | null;
  /** cursorRemote.remoteTerminal, set on the computer only. */
  enabled: () => boolean;
  defaultCwd: () => string;
  shell?: string;
  maxTerminals?: number;
  /** Characters of output kept per terminal, replayed to a phone that attaches. */
  scrollback?: number;
  /** Minimum gap between output messages to a local (Wi-Fi, tunnel) subscriber. */
  localGapMs?: number;
  /**
   * Relay pacing: up to [relayBurst] messages go at once, then [relayPerSecond] a second, so a steady
   * stream stays within the relay's per-device rate limit while typing echoes without delay.
   */
  relayBurst?: number;
  relayPerSecond?: number;
  /** Output arriving within this long of the first piece goes in the same relay message (one redraw, one message). */
  relayGatherMs?: number;
  attachTtlMs?: number;
}

export const TERMINAL_OFF =
  "Remote terminal is off on this computer. In the editor, turn on Settings › Cursor Remote › Remote Terminal (cursorRemote.remoteTerminal).";
export const PTY_MISSING = "This editor doesn't ship a terminal backend (node-pty) the extension can use.";

const TERMINAL_ID = /^t[0-9]{1,9}$/;
/** Output waiting for a slow link beyond this is cut to its newest part. */
const MAX_PENDING = 1024 * 1024;
const KEEP_WHEN_CUT = 256 * 1024;
const SKIPPED = "\r\n\x1b[2m[… output skipped while the connection caught up …]\x1b[0m\r\n";

interface Attachment extends TerminalSubscriber {
  pending: string;
  inflight: boolean;
  timer: NodeJS.Timeout | null;
  lastSentAt: number;
  expiresAt: number;
  /** Relay sends this subscriber may make now (refills over time). */
  tokens: number;
  refilledAt: number;
}

interface Term {
  id: string;
  title: string;
  cwd: string;
  pty: Pty;
  history: string;
  createdAt: number;
  cols: number;
  rows: number;
  subs: Map<string, Attachment>;
}

const subKey = (s: TerminalSubscriber) => `${s.clientId}\u0000${s.targetDeviceId || ""}`;
const isRelay = (s: TerminalSubscriber) => s.clientId.startsWith("relay:");
const clamp = (v: unknown, lo: number, hi: number, dflt: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : dflt;

export function validTerminalId(v: unknown): v is string {
  return typeof v === "string" && TERMINAL_ID.test(v);
}

/** The editor's environment for a user shell: without the editor's own variables, with a color terminal. */
export function shellEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean = relaunchEnv(env);
  delete clean.TERM_PROGRAM;
  delete clean.TERM_PROGRAM_VERSION;
  return { ...clean, TERM: "xterm-256color", COLORTERM: "truecolor", LANG: clean.LANG || "en_US.UTF-8" };
}

export class TerminalService {
  private terms = new Map<string, Term>();
  private nextId = 1;
  private readonly sweep: NodeJS.Timeout;

  constructor(private readonly options: TerminalServiceOptions) {
    this.sweep = setInterval(() => this.dropLapsed(), 30_000);
    this.sweep.unref?.();
  }

  /** Why terminals can't be used now, or null when they can. */
  unavailable(): string | null {
    if (!this.options.enabled()) return TERMINAL_OFF;
    if (!this.options.spawn) return PTY_MISSING;
    return null;
  }

  list(): Record<string, unknown>[] {
    return [...this.terms.values()].map((t) => ({
      id: t.id, title: t.title, cwd: t.cwd, createdAt: t.createdAt, cols: t.cols, rows: t.rows,
    }));
  }

  /** A new shell, or the running one named by [terminalId]; [sub] is attached and gets its scrollback. */
  open(sub: TerminalSubscriber, terminalId: string | undefined, cols?: unknown, rows?: unknown): Record<string, unknown> {
    const why = this.unavailable();
    if (why) throw new Error(why);
    let term = terminalId ? this.terms.get(terminalId) : undefined;
    if (terminalId && !term) throw new Error("This terminal has ended. Open a new one.");
    if (!term) term = this.create(clamp(cols, 2, 500, 80), clamp(rows, 2, 300, 24));
    else if (cols !== undefined && rows !== undefined) this.resize(term.id, cols, rows);
    this.attach(sub, term);
    return { terminalId: term.id, title: term.title, cwd: term.cwd, data: term.history };
  }

  input(sub: TerminalSubscriber, terminalId: string, data: string): void {
    const term = this.require(terminalId);
    this.renew(sub, term);
    term.pty.write(data);
  }

  resize(terminalId: string, cols: unknown, rows: unknown): void {
    const term = this.require(terminalId);
    const c = clamp(cols, 2, 500, term.cols);
    const r = clamp(rows, 2, 300, term.rows);
    if (c === term.cols && r === term.rows) return;
    term.cols = c;
    term.rows = r;
    try {
      term.pty.resize(c, r);
    } catch {
      // the shell just exited
    }
  }

  detach(sub: TerminalSubscriber, terminalId?: string): void {
    for (const term of this.terms.values()) {
      if (terminalId && term.id !== terminalId) continue;
      const a = term.subs.get(subKey(sub));
      if (a?.timer) clearTimeout(a.timer);
      term.subs.delete(subKey(sub));
    }
  }

  close(terminalId: string): boolean {
    const term = this.terms.get(terminalId);
    if (!term) return false;
    try {
      term.pty.kill();
    } catch {
      // already gone
    }
    this.ended(term, null);
    return true;
  }

  /** Keeps every attachment of [sub] alive (the app renews while a terminal is on screen). */
  renewAll(sub: TerminalSubscriber): void {
    for (const term of this.terms.values()) if (term.subs.has(subKey(sub))) this.renew(sub, term);
  }

  forgetClient(clientId: string): void {
    for (const term of this.terms.values()) {
      for (const [k, a] of term.subs) {
        if (a.clientId !== clientId) continue;
        if (a.timer) clearTimeout(a.timer);
        term.subs.delete(k);
      }
    }
  }

  dispose(): void {
    clearInterval(this.sweep);
    for (const term of [...this.terms.values()]) this.close(term.id);
  }

  private create(cols: number, rows: number): Term {
    const max = this.options.maxTerminals ?? 6;
    if (this.terms.size >= max) throw new Error(`${max} terminals are already open. Close one first.`);
    const shell = this.options.shell || process.env.SHELL || "/bin/zsh";
    let cwd = this.options.defaultCwd();
    if (!fs.existsSync(cwd)) cwd = os.homedir();
    const pty = this.options.spawn!(shell, ["-l"], { name: "xterm-256color", cols, rows, cwd, env: shellEnv() });
    const id = `t${this.nextId++}`;
    const term: Term = {
      id, title: `${path.basename(shell)} · ${path.basename(cwd) || "~"}`, cwd, pty, history: "",
      createdAt: Date.now(), cols, rows, subs: new Map(),
    };
    this.terms.set(id, term);
    pty.onData((data) => this.output(term, data));
    pty.onExit(({ exitCode }) => this.ended(term, exitCode));
    this.options.log(`[Terminal] ${id} started (${shell} in ${cwd})`);
    return term;
  }

  private require(terminalId: string): Term {
    const term = this.terms.get(terminalId);
    if (!term) throw new Error("This terminal has ended. Open a new one.");
    return term;
  }

  private attach(sub: TerminalSubscriber, term: Term): void {
    const k = subKey(sub);
    const old = term.subs.get(k);
    if (old?.timer) clearTimeout(old.timer);
    // The scrollback in the reply covers everything so far; only later output is pushed.
    term.subs.set(k, {
      ...sub, pending: "", inflight: false, timer: null, lastSentAt: 0, expiresAt: this.expiry(),
      tokens: this.options.relayBurst ?? 5, refilledAt: Date.now(),
    });
  }

  private renew(sub: TerminalSubscriber, term: Term): void {
    const a = term.subs.get(subKey(sub));
    if (a) a.expiresAt = this.expiry();
    else this.attach(sub, term);
  }

  private expiry(): number {
    return Date.now() + (this.options.attachTtlMs ?? 3 * 60_000);
  }

  private output(term: Term, data: string): void {
    const cap = this.options.scrollback ?? 200_000;
    term.history += data;
    if (term.history.length > cap) {
      // Cut at a line break so the replay doesn't start inside an escape sequence.
      const cut = term.history.length - cap;
      const nl = term.history.indexOf("\n", cut);
      term.history = term.history.slice(nl >= 0 && nl - cut < 4096 ? nl + 1 : cut);
    }
    for (const a of term.subs.values()) {
      a.pending += data;
      if (a.pending.length > MAX_PENDING) a.pending = SKIPPED + a.pending.slice(-KEEP_WHEN_CUT);
      this.schedule(term, a);
    }
  }

  /** One message in flight per subscriber, paced: in order, and within the relay's rate limit. */
  private schedule(term: Term, a: Attachment): void {
    if (a.timer || a.inflight || !a.pending) return;
    let wait: number;
    if (isRelay(a)) {
      this.refill(a);
      const perSecond = this.options.relayPerSecond ?? 4;
      wait = a.tokens >= 1 ? (this.options.relayGatherMs ?? 8) : Math.ceil(((1 - a.tokens) / perSecond) * 1000);
    } else {
      wait = Math.max(0, a.lastSentAt + (this.options.localGapMs ?? 10) - Date.now());
    }
    a.timer = setTimeout(() => {
      a.timer = null;
      if (term.subs.get(subKey(a)) !== a || !a.pending) return;
      if (isRelay(a)) {
        this.refill(a);
        a.tokens = Math.max(0, a.tokens - 1);
      }
      const data = a.pending;
      a.pending = "";
      a.inflight = true;
      a.lastSentAt = Date.now();
      Promise.resolve(this.deliver(a, { type: "term_output", terminalId: term.id, data }))
        .catch(() => undefined)
        .finally(() => {
          a.inflight = false;
          this.schedule(term, a);
        });
    }, wait);
  }

  private refill(a: Attachment): void {
    const now = Date.now();
    const burst = this.options.relayBurst ?? 5;
    a.tokens = Math.min(burst, a.tokens + ((now - a.refilledAt) / 1000) * (this.options.relayPerSecond ?? 4));
    a.refilledAt = now;
  }

  private deliver(sub: TerminalSubscriber, payload: Record<string, unknown>): Promise<void> | void {
    return this.options.send({ ...payload, clientId: sub.clientId, targetDeviceId: sub.targetDeviceId });
  }

  private ended(term: Term, exitCode: number | null): void {
    if (this.terms.get(term.id) !== term) return;
    this.terms.delete(term.id);
    this.options.log(`[Terminal] ${term.id} ended${exitCode === null ? "" : ` (exit ${exitCode})`}`);
    for (const a of term.subs.values()) {
      if (a.timer) clearTimeout(a.timer);
      const tail = a.pending;
      a.pending = "";
      void Promise.resolve(tail ? this.deliver(a, { type: "term_output", terminalId: term.id, data: tail }) : undefined)
        .catch(() => undefined)
        .then(() => this.deliver(a, { type: "term_exit", terminalId: term.id, exitCode }));
    }
    term.subs.clear();
  }

  private dropLapsed(): void {
    const now = Date.now();
    for (const term of this.terms.values()) {
      for (const [k, a] of term.subs) {
        if (a.expiresAt >= now) continue;
        if (a.timer) clearTimeout(a.timer);
        term.subs.delete(k);
      }
    }
  }
}
