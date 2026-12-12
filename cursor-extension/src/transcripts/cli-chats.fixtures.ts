import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

/** Shared by the CLI chat tests: a chat written the way the Cursor CLI lays it out. */
export const CHAT = "a7134b90-ab4a-4014-a491-4618f9b339f5";

export function blobId(data: string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** A root blob: field 1 repeated (message IDs) plus an unrelated field, as the CLI writes it. */
export function rootBlob(ids: string[]): Buffer {
  const parts: Buffer[] = [];
  for (const id of ids) parts.push(Buffer.from([0x0a, 0x20]), Buffer.from(id, "hex"));
  parts.push(Buffer.from([0x28, 0x01])); // field 5, varint 1
  return Buffer.concat(parts);
}

/** Writes a CLI chat (meta.json + store.db) the way the Cursor CLI lays it out. */
export function makeCliChat(root: string, id: string, meta: object, messages: object[], store: object = {}): void {
  const dir = path.join(root, "workspacehash", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
  const blobs = messages.map((m) => JSON.stringify(m));
  const ids = blobs.map(blobId);
  const rootData = rootBlob(ids);
  const rootId = blobId(rootData.toString("hex"));
  const storeMeta = Buffer.from(JSON.stringify({ agentId: id, latestRootBlobId: rootId, ...store })).toString("hex");
  const sql = [
    "create table blobs (id text primary key, data blob);",
    "create table meta (key text primary key, value text);",
    `insert into meta values ('0', '${storeMeta}');`,
    `insert into blobs values ('${rootId}', x'${rootData.toString("hex")}');`,
    ...blobs.map((b, i) => `insert into blobs values ('${ids[i]}', cast(x'${Buffer.from(b).toString("hex")}' as blob));`),
  ].join("\n");
  const db = path.join(dir, "store.db");
  fs.rmSync(db, { force: true });
  execFileSync("sqlite3", [db], { input: sql });
}

export const SAMPLE = [
  { role: "system", content: "You are…" },
  { role: "user", content: "<user_info>\nOS: darwin\n</user_info>" },
  { role: "user", content: [{ type: "text", text: "<timestamp>Sun</timestamp>\n<user_query>\nfix the build\n</user_query>" }] },
  { role: "assistant", content: [{ type: "reasoning", text: "" }, { type: "text", text: "Looking." }, { type: "tool-call", toolName: "Shell", args: { command: "npm test" } }] },
  { role: "tool", content: [{ type: "tool-result", output: "x".repeat(1000) }] },
  { role: "assistant", content: [{ type: "tool-call", toolName: "StrReplace", args: { path: "/repo/a.ts", old_string: "a", new_string: "b\nc" } }] },
  { role: "assistant", content: [{ type: "text", text: "Fixed it." }] },
  { role: "user", content: [{ type: "text", text: "<user_query>thanks</user_query>" }] },
  { role: "assistant", content: [{ type: "text", text: "Any time." }] },
];

