import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { listCliChats, readCliChat, rootMessageIds, toTranscript } from "./cli-chats";
import { parseTranscript } from "./transcript-index";
import { CHAT, SAMPLE, makeCliChat, rootBlob } from "./cli-chats.fixtures";

test("rootMessageIds reads field 1 in order and skips other fields", () => {
  const a = "11".repeat(32);
  const b = "22".repeat(32);
  assert.deepEqual(rootMessageIds(rootBlob([a, b])), [a, b]);
  assert.deepEqual(rootMessageIds(Buffer.from([0x0a, 0x20, 0x01])), []);
});

test("CLI messages parse like an Agents transcript: prompts, one work summary per turn, answers", () => {
  const { items, filesChanged } = parseTranscript(CHAT, toTranscript(SAMPLE));
  assert.deepEqual(items.map((i) => [i.role, i.text || i.work?.summary]), [
    ["user", "fix the build"],
    ["work", "Edited 1 file, ran 1 command"],
    ["assistant", "Fixed it."],
    ["user", "thanks"],
    ["assistant", "Any time."],
  ]);
  assert.deepEqual(items[1].work?.commands, ["npm test"]);
  assert.deepEqual(items[1].work?.notes, ["Looking."]);
  assert.deepEqual(filesChanged, [{ path: "/repo/a.ts", kind: "modified", added: 2, removed: 1 }]);
});

test("listCliChats shows titled chats newest first and hides sub-agents", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-cli-chats-"));
  const write = (id: string, meta: object) => {
    fs.mkdirSync(path.join(root, "ws", id), { recursive: true });
    fs.writeFileSync(path.join(root, "ws", id, "meta.json"), JSON.stringify(meta));
  };
  write("aaaaaaaa-0000-0000-0000-000000000001", { title: "Old", cwd: "/Users/me/old", updatedAtMs: 1 });
  write("aaaaaaaa-0000-0000-0000-000000000002", { title: "New", cwd: "/Users/me", updatedAtMs: 5 });
  write("aaaaaaaa-0000-0000-0000-000000000003", { isSubagent: true, updatedAtMs: 9 });
  write("aaaaaaaa-0000-0000-0000-000000000004", { title: "Empty", hasConversation: false });
  const chats = listCliChats(root);
  assert.deepEqual(chats.map((c) => [c.title, c.folder]), [["New", "me"], ["Old", "old"]]);
});

for (const useBuiltin of [true, false]) {
  test(`readCliChat reads the chat in order (${useBuiltin ? "built-in SQLite" : "sqlite3 command"})`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-cli-chats-"));
    makeCliChat(root, CHAT, { title: "CC-PRS", cwd: "/Users/me", hasConversation: true, updatedAtMs: 2 }, SAMPLE);
    const parsed = await readCliChat(CHAT, root, useBuiltin);
    assert.equal(parsed.chat.title, "CC-PRS");
    assert.equal(parsed.chat.folder, "me");
    assert.deepEqual(parsed.items.map((i) => i.role), ["user", "work", "assistant", "user", "assistant"]);
    await assert.rejects(readCliChat("bbbbbbbb-0000-0000-0000-000000000000", root, useBuiltin), /not found/);
  });
}
