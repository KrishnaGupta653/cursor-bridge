import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ChatItem, FileEdit, parseTranscript } from "./transcript-index";

/**
 * Chats made with the Cursor CLI (`agent`). Each lives in
 * ~/.cursor/chats/<workspace hash>/<chat id>/ as a meta.json (title, cwd, times) and a
 * store.db (SQLite: a `meta` row naming the latest root blob, and `blobs` of messages).
 * The root blob is a protobuf whose field 1 repeats the message blob IDs in order;
 * each message blob is JSON ({ role, content }).
 *
 * Messages are turned into the Agents-window transcript format, so one parser gives both kinds
 * of chat the same items: prompts, work summaries (edits, commands, reads) and answers.
 */

export interface CliChatSummary {
  id: string;
  title: string;
  cwd: string;
  /** Last folder of cwd, as `agent ls` shows it. */
  folder: string;
  createdAt: number;
  updatedAt: number;
}

export interface CliChatParsed {
  chat: CliChatSummary;
  items: ChatItem[];
  filesChanged: FileEdit[];
  /** The chat as transcript lines, for edit snippets when the folder has no git. */
  transcript: string;
  /** The model the chat last ran with, and its own approval mode (allowlist, auto-review, unrestricted). */
  lastModel?: string;
  approvalMode?: string;
}

interface StoredMessage {
  role?: unknown;
  content?: unknown;
}

const CHAT_ID = /^[0-9a-fA-F-]{8,80}$/;
const BLOB_ID = /^[0-9a-f]{64}$/;

export function cliChatsRoot(home = os.homedir()): string {
  return path.join(home, ".cursor", "chats");
}

function readMeta(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function summary(id: string, meta: Record<string, unknown>): CliChatSummary | null {
  // Sub-agent runs and chats that never got a message are not chats a person would pick.
  if (meta.isSubagent === true || meta.hasConversation === false) return null;
  const title = typeof meta.title === "string" ? meta.title.trim() : "";
  if (!title) return null;
  const cwd = typeof meta.cwd === "string" ? meta.cwd : "";
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    id,
    title,
    cwd,
    folder: cwd ? path.basename(cwd) : "",
    createdAt: num(meta.createdAtMs),
    updatedAt: num(meta.updatedAtMs) || num(meta.createdAtMs),
  };
}

function subdirs(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

/** Every CLI chat, most recently used first. */
export function listCliChats(root = cliChatsRoot(), limit = 200): CliChatSummary[] {
  const chats: CliChatSummary[] = [];
  for (const workspace of subdirs(root)) {
    for (const id of subdirs(path.join(root, workspace))) {
      if (!CHAT_ID.test(id)) continue;
      const meta = readMeta(path.join(root, workspace, id, "meta.json"));
      const chat = meta && summary(id, meta);
      if (chat) chats.push(chat);
    }
  }
  return chats.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
}

export function findCliChat(chatId: string, root = cliChatsRoot()): { dir: string; chat: CliChatSummary } | null {
  if (!CHAT_ID.test(chatId)) return null;
  for (const workspace of subdirs(root)) {
    const dir = path.join(root, workspace, chatId);
    const meta = readMeta(path.join(dir, "meta.json"));
    const chat = meta && summary(chatId, meta);
    if (chat && fs.existsSync(path.join(dir, "store.db"))) return { dir, chat };
  }
  return null;
}

function varint(buf: Buffer, at: number): [number, number] {
  let value = 0;
  let shift = 0;
  for (;;) {
    if (at >= buf.length) throw new Error("truncated varint");
    const byte = buf[at++];
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if (byte < 0x80) return [value, at];
    if (shift > 63) throw new Error("bad varint");
  }
}

/** The message blob IDs (field 1) of a root blob, in order. Stops at anything it can't read. */
export function rootMessageIds(root: Buffer): string[] {
  const ids: string[] = [];
  let at = 0;
  try {
    while (at < root.length) {
      const [key, next] = varint(root, at);
      at = next;
      const field = Math.floor(key / 8);
      const wire = key & 7;
      if (wire === 0) {
        at = varint(root, at)[1];
      } else if (wire === 1) {
        at += 8;
      } else if (wire === 5) {
        at += 4;
      } else if (wire === 2) {
        const [len, start] = varint(root, at);
        at = start + len;
        if (at > root.length) break;
        if (field === 1 && len === 32) ids.push(root.subarray(start, at).toString("hex"));
      } else {
        break;
      }
    }
  } catch {
    // Keep what was read before the damage.
  }
  return ids;
}

/** CLI messages as Agents-window transcript lines (`{ role, message: { content } }`, tools as `tool_use`). */
export function toTranscript(messages: StoredMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
    const content: unknown[] = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const p = part as { type?: unknown; text?: unknown; toolName?: unknown; args?: unknown };
      if (p.type === "text" && typeof p.text === "string") content.push({ type: "text", text: p.text });
      else if (m.role === "assistant" && p.type === "tool-call" && typeof p.toolName === "string") {
        content.push({ type: "tool_use", name: p.toolName, input: p.args });
      }
    }
    if (content.length) lines.push(JSON.stringify({ role: m.role, message: { content } }));
  }
  return lines.join("\n");
}

type Row = Record<string, unknown>;

/** Node's built-in SQLite (Cursor ships Node 22.5+), else null. */
function builtinSqlite(): { DatabaseSync: new (file: string, options?: object) => any } | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require("node:sqlite");
  } catch {
    return null;
  }
}

function sqliteCli(db: string, sql: string): Promise<Row[]> {
  return new Promise((resolve, reject) => {
    execFile("sqlite3", ["-readonly", "-json", db, sql], { maxBuffer: 128 * 1024 * 1024, timeout: 20_000 }, (error, stdout, stderr) => {
      if (error) {
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        reject(new Error(missing ? "Reading Cursor CLI chats needs a newer Cursor, or sqlite3 installed" : `Reading the chat failed: ${stderr || error.message}`));
        return;
      }
      const out = stdout.trim();
      resolve(out ? JSON.parse(out) : []);
    });
  });
}

/** Runs read-only [sql] (values in it are validated hex). */
export async function query(db: string, sql: string, useBuiltin = true): Promise<Row[]> {
  const sqlite = useBuiltin ? builtinSqlite() : null;
  if (!sqlite) return sqliteCli(db, sql);
  const conn = new sqlite.DatabaseSync(db, { readOnly: true });
  try {
    return conn.prepare(sql).all() as Row[];
  } finally {
    conn.close();
  }
}

/** The chat's user and assistant messages, in order, and its stored settings. */
export async function readMessages(
  dbFile: string,
  useBuiltin = true
): Promise<{ messages: StoredMessage[]; meta: Record<string, unknown> }> {
  const [metaRow] = await query(dbFile, "select value from meta where key = '0'", useBuiltin);
  let meta: Record<string, unknown> = {};
  try {
    meta = JSON.parse(Buffer.from(String(metaRow?.value ?? ""), "hex").toString("utf8")) ?? {};
  } catch {
    meta = {};
  }
  const rootId = typeof meta.latestRootBlobId === "string" ? meta.latestRootBlobId : "";
  if (!BLOB_ID.test(rootId)) return { messages: [], meta };
  const [rootRow] = await query(dbFile, `select hex(data) as d from blobs where id = '${rootId}'`, useBuiltin);
  const ids = rootMessageIds(Buffer.from(String(rootRow?.d ?? ""), "hex")).filter((id) => BLOB_ID.test(id));
  if (!ids.length) return { messages: [], meta };
  // Only prompts and replies: tool output can be large and isn't shown.
  const list = ids.map((id) => `'${id}'`).join(",");
  const rows = await query(
    dbFile,
    `select id, cast(data as text) as t from blobs where id in (${list}) ` +
      `and json_valid(cast(data as text)) and json_extract(cast(data as text), '$.role') in ('user', 'assistant')`,
    useBuiltin
  );
  const byId = new Map<string, StoredMessage>();
  for (const row of rows) {
    try {
      byId.set(String(row.id), JSON.parse(String(row.t)));
    } catch {
      // skip an unreadable message
    }
  }
  return { messages: ids.map((id) => byId.get(id)).filter((m): m is StoredMessage => !!m), meta };
}

function mtime(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

const cache = new Map<string, { stamp: string; parsed: CliChatParsed }>();
const CACHE_SIZE = 12;

/** A CLI chat parsed into items; reused until its database changes. */
export async function readCliChat(chatId: string, root = cliChatsRoot(), useBuiltin = true): Promise<CliChatParsed> {
  const found = findCliChat(chatId, root);
  if (!found) throw new Error("That Cursor CLI chat was not found on this computer");
  const db = path.join(found.dir, "store.db");
  const stamp = `${mtime(db)}:${mtime(db + "-wal")}:${found.chat.updatedAt}`;
  const hit = cache.get(chatId);
  if (hit && hit.stamp === stamp) return { ...hit.parsed, chat: found.chat };
  const { messages, meta } = await readMessages(db, useBuiltin);
  const transcript = toTranscript(messages);
  const { items, filesChanged } = parseTranscript(chatId, transcript);
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const parsed = {
    chat: found.chat, items, filesChanged, transcript,
    lastModel: text(meta.lastUsedModel), approvalMode: text(meta.approvalMode),
  };
  cache.delete(chatId);
  cache.set(chatId, { stamp, parsed });
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value as string);
  return parsed;
}
