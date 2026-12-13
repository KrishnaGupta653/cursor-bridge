/**
 * Cursor CLI chats for the app, in the same shapes as Agents-window chats (`chats`, `chat`,
 * `chat_delta`, `composer_state`, `chat_statuses`, `chat_response`), tagged `source: "cli"`.
 * Each prompt runs `agent -p --resume <chat>` in the chat's own folder; chats run in parallel,
 * one process per chat. Nothing is broadcast: every payload names its subscriber.
 */

import { ChildProcess, execFile, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ChatItem, parseTranscript } from "./transcripts/transcript-index";
import { CliChatSummary, cliChatsRoot, listCliChats, readCliChat } from "./transcripts/cli-chats";

export interface Subscriber {
  clientId: string;
  targetDeviceId?: string;
}

export interface CliChatServiceOptions {
  send: (payload: Record<string, unknown>) => void;
  log: (msg: string) => void;
  /** Folder for new chats: the open workspace, else home. */
  defaultCwd: () => string;
  /** The `agent` executable; found on PATH or in the usual install folders when omitted. */
  agentBinary?: () => string | null;
  root?: string;
  maxRuns?: number;
  /** Minimum gap between streamed updates, per subscriber kind. */
  localDeltaMs?: number;
  relayDeltaMs?: number;
  /** cursorRemote.cliApproval, set on the computer only: the phone can't loosen it. */
  approval?: () => CliApproval;
  /** The CLI's own settings, for the approval mode in effect when it isn't overridden. */
  cliConfigFile?: string;
  /** The CLI's models; `agent --list-models` when omitted. */
  listModels?: () => Promise<CliModel[]>;
  /** CURSOR_API_KEY for the CLI; the editor's environment, else the login shell's, when omitted. */
  apiKey?: () => Promise<string>;
}

export type CliApproval = "cli" | "auto-review" | "run-everything";
export interface CliModel {
  id: string;
  name: string;
}
type CliMode = "Agent" | "Ask" | "Plan";

/** Flags a run gets for the approval setting; "cli" leaves the CLI's own settings in charge. */
export function approvalArgs(approval: CliApproval): string[] {
  return approval === "run-everything" ? ["--force"] : approval === "auto-review" ? ["--auto-review"] : [];
}

const APPROVAL_LABELS: Record<string, string> = {
  allowlist: "Allowlist", "auto-review": "Auto-review", unrestricted: "Run Everything", "run-everything": "Run Everything",
};

/** `agent --list-models` lines: "id - Display Name". */
export function parseModelList(out: string): CliModel[] {
  const models: CliModel[] = [];
  for (const line of out.split("\n")) {
    const m = /^(\S+) - (.+?)(?: \(default\))?\s*$/.exec(line.trim());
    if (m) models.push({ id: m[1], name: m[2] });
  }
  return models;
}

const MODELS_TTL_MS = 10 * 60 * 1000;
export const NO_KEY_HINT = "On the computer, add export CURSOR_API_KEY=your-key to ~/.zshrc (no restart needed), or run agent login in a terminal.";
export const CLI_NOT_FOUND = "Cursor CLI (agent) is not installed on the computer. Install it from https://cursor.com/cli";
const WATCH_TTL_MS = 10 * 60 * 1000;
const NEW_CHAT_TIMEOUT_MS = 60_000;
const STOP_GRACE_MS = 4000;
const MAX_STDERR = 4000;

/** CLI stream-json tool keys (`shellToolCall`, …) as the tool names stored in chats. */
const TOOL_NAMES: Record<string, string> = {
  shell: "Shell", edit: "StrReplace", write: "Write", delete: "Delete", read: "Read", ls: "Read",
  grep: "Grep", glob: "Glob", semSearch: "SemanticSearch", webSearch: "WebSearch", webFetch: "WebFetch",
};

type Part = { type: "text"; text: string } | { type: "tool_use"; name: string; input: unknown };

/**
 * Follows one `--output-format stream-json --stream-partial-output` run. Text arrives as deltas;
 * before each tool call and at the end the CLI repeats the run of text since the last tool call in
 * one event, which is skipped here.
 */
export class CliStream {
  sessionId: string | null = null;
  parts: Part[] = [];
  error: string | null = null;
  done = false;
  private segment = "";

  /** Returns true when what the chat shows changed. */
  feed(line: string): boolean {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return false;
    }
    if (typeof event?.session_id === "string" && !this.sessionId) this.sessionId = event.session_id;
    switch (event?.type) {
      case "assistant": {
        const content = Array.isArray(event.message?.content) ? event.message.content : [];
        const text = content.filter((c: any) => c?.type === "text").map((c: any) => String(c.text ?? "")).join("");
        if (!text) return false;
        if (this.segment && text === this.segment) {
          this.segment = "";
          return false;
        }
        this.segment += text;
        const last = this.parts[this.parts.length - 1];
        if (last?.type === "text") last.text += text;
        else this.parts.push({ type: "text", text });
        return true;
      }
      case "tool_call": {
        if (event.subtype !== "started" || !event.tool_call || typeof event.tool_call !== "object") return false;
        this.segment = "";
        const key = Object.keys(event.tool_call)[0] ?? "";
        const short = key.replace(/ToolCall$/, "");
        this.parts.push({ type: "tool_use", name: TOOL_NAMES[short] ?? short, input: event.tool_call[key]?.args });
        return true;
      }
      case "result":
        this.done = true;
        if (event.is_error) this.error = String(event.result || "The CLI run failed");
        return false;
      default:
        return false;
    }
  }

  /** What the chat shows for this run: the prompt, the work so far and the answer so far. */
  items(chatId: string, prompt: string, fromSeq: number): ChatItem[] {
    const lines = [
      JSON.stringify({ role: "user", message: { content: [{ type: "text", text: prompt }] } }),
      ...(this.parts.length ? [JSON.stringify({ role: "assistant", message: { content: this.parts } })] : []),
    ];
    return parseTranscript(chatId, lines.join("\n")).items.map((item, i) => ({
      ...item,
      seq: fromSeq + i,
      id: `${chatId}:live:${i}`,
    }));
  }
}

interface Run {
  chatId: string | null;
  proc: ChildProcess;
  sub: Subscriber;
  correlationId?: string;
  prompt: string;
  baseTotal: number;
  stream: CliStream;
  stderr: string;
  stopped: boolean;
  title: string;
  folder: string;
}

interface Watch extends Subscriber {
  chatId: string;
  expiresAt: number;
  lastSentAt: number;
  timer: NodeJS.Timeout | null;
}

function key(s: Subscriber): string {
  return `${s.clientId}\u0000${s.targetDeviceId || ""}`;
}

function isRelay(s: Subscriber): boolean {
  return s.clientId.startsWith("relay:");
}

/** `cursor-agent` or `agent` on PATH, or in the usual install folders (Cursor's PATH may lack ~/.local/bin). */
export function findAgentBinary(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  const dirs = [
    ...(env.PATH || "").split(path.delimiter).filter(Boolean),
    path.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const name of ["cursor-agent", "agent"]) {
    for (const dir of dirs) {
      const file = path.join(dir, name);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

const KEY_MARK = "__CURSOR_REMOTE_KEY__";

/**
 * CURSOR_API_KEY as the user's login shell sets it (~/.zshrc, ~/.bash_profile…): an editor
 * opened from the Dock or Finder doesn't read shell profiles. "" when unset or the shell fails.
 */
export function readShellApiKey(shell = process.env.SHELL || "/bin/zsh"): Promise<string> {
  return new Promise((resolve) => {
    // A marker separates the value from anything the profile itself prints.
    execFile(shell, ["-ilc", `printf '\\n${KEY_MARK}%s' "$CURSOR_API_KEY"`], { timeout: 8_000 }, (_error, stdout) => {
      const out = String(stdout ?? "");
      const at = out.lastIndexOf(KEY_MARK);
      resolve(at < 0 ? "" : out.slice(at + KEY_MARK.length).trim());
    });
  });
}

/** How long a missing key is remembered before the shell is asked again. */
const NO_KEY_TTL_MS = 60_000;

export class CliChatService {
  private runs = new Map<string, Run>();
  /** Runs for new chats until the CLI names them. */
  private starting = new Set<Run>();
  private watches = new Map<string, Watch>();
  private lists = new Map<string, Subscriber & { expiresAt: number }>();
  private readonly root: string;
  private readonly maxRuns: number;
  /** Model and mode picked on the phone, per chat ("" = the next new chat). */
  private prefs = new Map<string, { model?: string; mode?: CliMode }>();
  /** What each chat last ran with and its own approval mode, from its store. */
  private known = new Map<string, { lastModel?: string; approvalMode?: string; folder: string; title: string }>();
  private models: { at: number; list: CliModel[] } | null = null;
  private key: { at: number; value: string } | null = null;

  constructor(private readonly options: CliChatServiceOptions) {
    this.root = options.root ?? cliChatsRoot();
    this.maxRuns = options.maxRuns ?? 3;
  }

  isRunning(chatId: string): boolean {
    return this.runs.has(chatId);
  }

  /** Rows for the app's chat list, grouped by folder; running chats first marked as such. */
  list(query?: string): Record<string, unknown>[] {
    const q = query?.trim().toLowerCase();
    const chats = listCliChats(this.root);
    const listed = new Set(chats.map((c) => c.id));
    const rows = chats.map((c) => this.row(c));
    // A chat started from the phone has no title until the CLI names it.
    for (const run of this.runs.values()) {
      if (run.chatId && !listed.has(run.chatId)) {
        rows.unshift(this.row({ id: run.chatId, title: run.title, cwd: "", folder: "", createdAt: Date.now(), updatedAt: Date.now() }));
      }
    }
    return q ? rows.filter((r) => String(r.title).toLowerCase().includes(q) || String(r.group).toLowerCase().includes(q)) : rows;
  }

  private row(c: CliChatSummary): Record<string, unknown> {
    return {
      id: c.id, title: c.title, time: "", group: c.folder, repoName: c.folder, pinned: false,
      status: this.runs.has(c.id) ? "running" : "done", unread: false, active: false,
      updatedAt: c.updatedAt ? new Date(c.updatedAt).toISOString() : null, inSidebar: false,
    };
  }

  composer(chatId: string | null, title = "", folder = ""): Record<string, unknown> {
    const running = !!chatId && this.runs.has(chatId);
    const pref = this.prefs.get(chatId ?? "") ?? {};
    const known = chatId ? this.known.get(chatId) : undefined;
    const modelId = pref.model ?? known?.lastModel ?? "";
    const model = this.models?.list.find((m) => m.id === modelId)?.name ?? modelId;
    const approval = APPROVAL_LABELS[this.approvalInEffect(known?.approvalMode)] ?? "CLI settings";
    return {
      chatId, title, model, mode: pref.mode ?? "Agent", running,
      environment: [folder ? `Cursor CLI · ${folder}` : "Cursor CLI", `Approvals: ${approval}`].join("  ·  "),
      available: { model: true, mode: true, stop: running, prompt: true },
    };
  }

  /** The composer for a chat already opened (or the next new chat, when null). */
  composerFor(chatId: string | null): Record<string, unknown> {
    const known = chatId ? this.known.get(chatId) : undefined;
    return this.composer(chatId, known?.title ?? "", known?.folder ?? "");
  }

  /** The setting on the computer, else the chat's own approval mode, else the CLI's. */
  private approvalInEffect(chatMode?: string): string {
    const setting = this.options.approval?.() ?? "cli";
    if (setting !== "cli") return setting;
    if (chatMode) return chatMode;
    try {
      const file = this.options.cliConfigFile ?? path.join(os.homedir(), ".cursor", "cli-config.json");
      const mode = JSON.parse(fs.readFileSync(file, "utf8"))?.approvalMode;
      return typeof mode === "string" ? mode : "allowlist";
    } catch {
      return "allowlist";
    }
  }

  /** CURSOR_API_KEY for the CLI: kept once found; a missing one is looked up again after a minute. */
  private async apiKey(): Promise<string> {
    if (this.key && (this.key.value || Date.now() - this.key.at < NO_KEY_TTL_MS)) return this.key.value;
    const value = await (this.options.apiKey ?? (async () => process.env.CURSOR_API_KEY || readShellApiKey()))();
    this.key = { at: Date.now(), value };
    return value;
  }

  /** The editor's environment for the CLI, plus the API key when one is set. */
  private async cliEnv(): Promise<NodeJS.ProcessEnv> {
    const key = await this.apiKey();
    return { ...process.env, NODE_NO_WARNINGS: "1", ...(key ? { CURSOR_API_KEY: key } : {}) };
  }

  /** The CLI's models by display name, cached for a while (listing takes about two seconds). */
  async listModels(): Promise<CliModel[]> {
    if (this.models && Date.now() - this.models.at < MODELS_TTL_MS) return this.models.list;
    const list = await (this.options.listModels ?? (() => this.runListModels()))();
    this.models = { at: Date.now(), list };
    return list;
  }

  private runListModels(): Promise<CliModel[]> {
    const bin = (this.options.agentBinary ?? findAgentBinary)();
    if (!bin) return Promise.reject(new Error(CLI_NOT_FOUND));
    return this.cliEnv().then((env) => new Promise((resolve, reject) => {
      execFile(bin, ["--list-models"], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, env }, (error, stdout, stderr) => {
        const list = parseModelList(String(stdout));
        if (list.length) resolve(list);
        else reject(new Error(String(stderr).trim().split("\n").pop() || error?.message || "The CLI listed no models"));
      });
    }));
  }

  /** Picks the model for [chatId]'s next runs (null: the next new chat). Accepts a name or an ID. */
  async setModel(chatId: string | null, model: string): Promise<void> {
    const list = await this.listModels();
    const picked = list.find((m) => m.name === model || m.id === model);
    if (!picked) throw new Error(`The Cursor CLI has no model "${model}"`);
    this.prefs.set(chatId ?? "", { ...this.prefs.get(chatId ?? ""), model: picked.id });
  }

  setMode(chatId: string | null, mode: string): void {
    if (mode !== "Agent" && mode !== "Ask" && mode !== "Plan") throw new Error("CLI chats run in Agent, Ask or Plan mode");
    this.prefs.set(chatId ?? "", { ...this.prefs.get(chatId ?? ""), mode });
  }

  /** One page of a chat, as `get_chat` returns it. While it runs, the run's live items end it. */
  async page(chatId: string, before?: number, limit = 40): Promise<Record<string, unknown>> {
    const run = this.runs.get(chatId);
    let items: ChatItem[] = [];
    let filesChanged: unknown[] = [];
    let chat: CliChatSummary | null = null;
    try {
      const parsed = await readCliChat(chatId, this.root);
      chat = parsed.chat;
      items = parsed.items;
      filesChanged = parsed.filesChanged;
      this.known.set(chatId, { lastModel: parsed.lastModel, approvalMode: parsed.approvalMode, folder: chat.folder, title: chat.title });
    } catch (err) {
      if (!run) throw err;
    }
    if (run) items = [...items.slice(0, run.baseTotal), ...run.stream.items(chatId, run.prompt, run.baseTotal)];
    const size = Math.min(200, Math.max(1, limit));
    const end = before != null ? Math.max(0, Math.min(items.length, before)) : items.length;
    const start = Math.max(0, end - size);
    const title = chat?.title ?? run?.title ?? "";
    return {
      chatId,
      chat: { id: chatId, title, repoName: chat?.folder ?? "", repoPath: chat?.cwd ?? null },
      items: items.slice(start, end),
      total: items.length,
      hasOlder: start > 0,
      before: before ?? null,
      filesChanged,
      composer: this.composer(chatId, title, chat?.folder ?? run?.folder ?? ""),
    };
  }

  /** The folder a chat runs in, for diffs. */
  async folder(chatId: string): Promise<{ cwd: string; transcript: string }> {
    const parsed = await readCliChat(chatId, this.root);
    return { cwd: parsed.chat.cwd, transcript: parsed.transcript };
  }

  watch(sub: Subscriber, chatId: string): void {
    const k = key(sub);
    const prev = this.watches.get(k);
    if (prev?.timer) clearTimeout(prev.timer);
    this.watches.set(k, { ...sub, chatId, expiresAt: Date.now() + WATCH_TTL_MS, lastSentAt: 0, timer: null });
  }

  unwatch(sub: Subscriber): void {
    const w = this.watches.get(key(sub));
    if (w?.timer) clearTimeout(w.timer);
    this.watches.delete(key(sub));
  }

  watchList(sub: Subscriber): void {
    this.lists.set(key(sub), { ...sub, expiresAt: Date.now() + WATCH_TTL_MS });
  }

  forgetClient(clientId: string): void {
    for (const [k, w] of this.watches) {
      if (w.clientId === clientId) {
        if (w.timer) clearTimeout(w.timer);
        this.watches.delete(k);
      }
    }
    for (const [k, l] of this.lists) if (l.clientId === clientId) this.lists.delete(k);
  }

  /**
   * Sends [text] to [chatId], or to a new chat when null. Resolves with the chat's ID once the CLI
   * has started it; the answer streams to the chat's watchers and ends with a `chat_response`.
   */
  async prompt(sub: Subscriber, text: string, chatId: string | null, correlationId?: string): Promise<{ chatId: string }> {
    if (chatId && this.runs.has(chatId)) throw new Error("This chat is still working. Wait for it to finish, or stop it.");
    if (this.runs.size + this.starting.size >= this.maxRuns) {
      throw new Error(`${this.maxRuns} CLI chats are already running. Wait for one to finish, or stop one.`);
    }
    const bin = (this.options.agentBinary ?? findAgentBinary)();
    if (!bin) throw new Error(CLI_NOT_FOUND);

    let cwd = this.options.defaultCwd();
    let baseTotal = 0;
    let title = text.split("\n")[0].slice(0, 60);
    if (chatId) {
      const parsed = await readCliChat(chatId, this.root);
      if (parsed.chat.cwd && fs.existsSync(parsed.chat.cwd)) cwd = parsed.chat.cwd;
      baseTotal = parsed.items.length;
      title = parsed.chat.title;
    }
    const pref = this.prefs.get(chatId ?? "") ?? {};
    const args = [
      ...(chatId ? ["--resume", chatId] : []),
      ...(pref.model ? ["--model", pref.model] : []),
      ...(pref.mode === "Ask" || pref.mode === "Plan" ? ["--mode", pref.mode.toLowerCase()] : []),
      ...approvalArgs(this.options.approval?.() ?? "cli"),
      "-p", "--output-format", "stream-json", "--stream-partial-output", "--", text,
    ];
    const proc = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: await this.cliEnv() });
    const run: Run = { chatId, proc, sub, correlationId, prompt: text, baseTotal, stream: new CliStream(), stderr: "", stopped: false, title, folder: path.basename(cwd) };
    this.options.log(`[CLI chats] ${chatId ? `resume ${chatId}` : "new chat"} in ${cwd}`);

    /** Runs after each piece of output is parsed, until the new chat has its ID. */
    let afterFeed: (() => void) | null = null;
    const named = new Promise<string>((resolve, reject) => {
      if (chatId) {
        this.started(run);
        resolve(chatId);
        return;
      }
      this.starting.add(run);
      const timer = setTimeout(() => {
        if (run.chatId) return;
        proc.kill("SIGKILL");
        reject(new Error("The Cursor CLI did not start the chat in time."));
      }, NEW_CHAT_TIMEOUT_MS);
      const check = () => {
        if (run.chatId || !run.stream.sessionId) return;
        clearTimeout(timer);
        this.starting.delete(run);
        if (this.runs.has(run.stream.sessionId)) {
          proc.kill("SIGKILL");
          reject(new Error("The CLI reused a chat that is already running."));
          return;
        }
        run.chatId = run.stream.sessionId;
        const draft = this.prefs.get("");
        if (draft) {
          this.prefs.set(run.chatId, draft);
          this.prefs.delete("");
        }
        this.started(run);
        resolve(run.chatId);
      };
      afterFeed = check;
      proc.on("close", () => {
        clearTimeout(timer);
        this.starting.delete(run);
        if (!run.chatId) reject(new Error(this.failure(run) || "The Cursor CLI exited before starting the chat."));
      });
      proc.on("error", (err) => {
        clearTimeout(timer);
        this.starting.delete(run);
        reject(err);
      });
    });

    let buffer = "";
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      let changed = false;
      for (const line of lines) if (line.trim()) changed = run.stream.feed(line) || changed;
      afterFeed?.();
      if (changed && run.chatId) this.push(run.chatId);
    });
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      run.stderr = (run.stderr + chunk).slice(-MAX_STDERR);
    });
    proc.on("close", (code) => {
      if (buffer.trim()) run.stream.feed(buffer);
      void this.finished(run, code);
    });
    proc.on("error", (err) => {
      run.stderr = (run.stderr + String(err.message)).slice(-MAX_STDERR);
    });

    return { chatId: await named };
  }

  /** Stops [chatId]'s run: Ctrl-C first, then a hard stop if it lingers. */
  stop(chatId: string): boolean {
    const run = this.runs.get(chatId);
    if (!run) return false;
    run.stopped = true;
    run.proc.kill("SIGINT");
    setTimeout(() => {
      if (run.proc.exitCode === null && run.proc.signalCode === null) run.proc.kill("SIGKILL");
    }, STOP_GRACE_MS).unref();
    return true;
  }

  dispose(): void {
    for (const run of [...this.runs.values(), ...this.starting]) run.proc.kill("SIGKILL");
    for (const w of this.watches.values()) if (w.timer) clearTimeout(w.timer);
    this.runs.clear();
    this.starting.clear();
    this.watches.clear();
    this.lists.clear();
  }

  private started(run: Run): void {
    this.runs.set(run.chatId!, run);
    this.statuses(run.chatId!, "running");
    for (const w of this.watchersOf(run.chatId!)) this.sendComposer(w, run.chatId!, run.title, run.folder);
    this.push(run.chatId!);
  }

  private failure(run: Run): string | null {
    if (run.stream.error) return run.stream.error;
    const lines = run.stderr.split("\n").map((l) => l.trim()).filter(Boolean);
    const error = lines.find((l) => /^error/i.test(l)) ?? lines[lines.length - 1] ?? null;
    return error && /authentication required/i.test(error) && !this.key?.value ? `${error} ${NO_KEY_HINT}` : error;
  }

  private async finished(run: Run, code: number | null): Promise<void> {
    const chatId = run.chatId;
    if (!chatId || this.runs.get(chatId) !== run) return;
    this.runs.delete(chatId);
    const error = run.stopped ? null : code === 0 && !run.stream.error ? null : this.failure(run) || `The Cursor CLI exited with code ${code}`;
    this.options.log(`[CLI chats] ${chatId} finished${run.stopped ? " (stopped)" : ""}${error ? `: ${error}` : ""}`);
    // The CLI's own record is the truth: replace the live items with it.
    for (const w of this.watchersOf(chatId)) {
      if (w.timer) clearTimeout(w.timer);
      w.timer = null;
      try {
        const page = await this.page(chatId, undefined, 200);
        const items = (page.items as ChatItem[]).filter((i) => i.seq >= run.baseTotal);
        this.options.send({ type: "chat_delta", source: "cli", chatId, fromSeq: run.baseTotal, total: page.total, items, clientId: w.clientId, targetDeviceId: w.targetDeviceId });
      } catch {
        // The chat could not be read back; the live items stay.
      }
      this.sendComposer(w, chatId, run.title, run.folder);
    }
    this.statuses(chatId, "done");
    this.options.send({
      type: "chat_response", source: "cli", chatId, correlationId: run.correlationId, success: !error,
      ...(error ? { error } : {}), stopped: run.stopped, clientId: run.sub.clientId, targetDeviceId: run.sub.targetDeviceId,
    });
  }

  private watchersOf(chatId: string): Watch[] {
    const now = Date.now();
    const out: Watch[] = [];
    for (const [k, w] of this.watches) {
      if (w.expiresAt < now) {
        if (w.timer) clearTimeout(w.timer);
        this.watches.delete(k);
      } else if (w.chatId === chatId) {
        out.push(w);
      }
    }
    return out;
  }

  /** Streams the run's live items to the chat's watchers, at most one update per interval each. */
  private push(chatId: string): void {
    for (const w of this.watchersOf(chatId)) {
      if (w.timer) continue;
      const gap = isRelay(w) ? this.options.relayDeltaMs ?? 1500 : this.options.localDeltaMs ?? 250;
      const wait = Math.max(0, w.lastSentAt + gap - Date.now());
      w.timer = setTimeout(() => {
        w.timer = null;
        const run = this.runs.get(chatId);
        if (!run || this.watches.get(key(w)) !== w) return;
        w.lastSentAt = Date.now();
        const items = run.stream.items(chatId, run.prompt, run.baseTotal);
        this.options.send({
          type: "chat_delta", source: "cli", chatId, fromSeq: run.baseTotal, total: run.baseTotal + items.length, items,
          clientId: w.clientId, targetDeviceId: w.targetDeviceId,
        });
      }, wait);
    }
  }

  private sendComposer(w: Subscriber, chatId: string, title: string, folder: string): void {
    this.options.send({ type: "composer_state", source: "cli", chatId, state: this.composer(chatId, title, folder), clientId: w.clientId, targetDeviceId: w.targetDeviceId });
  }

  private statuses(chatId: string, status: "running" | "done"): void {
    const now = Date.now();
    for (const [k, l] of this.lists) {
      if (l.expiresAt < now) {
        this.lists.delete(k);
        continue;
      }
      this.options.send({ type: "chat_statuses", source: "cli", statuses: [{ id: chatId, status, unread: false }], clientId: l.clientId, targetDeviceId: l.targetDeviceId });
    }
  }
}
