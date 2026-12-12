import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CliChatService, CliStream } from "../cli-chat-service";
import { CHAT, SAMPLE, makeCliChat } from "./cli-chats.fixtures";

const NEW_ID = "cccccccc-1111-2222-3333-444444444444";
const say = (text: string, extra: object = {}) =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, session_id: "s", ...extra });
const tool = JSON.stringify({ type: "tool_call", subtype: "started", call_id: "c1", tool_call: { shellToolCall: { args: { command: "npm test" } } } });

/** The event order the real CLI writes with --stream-partial-output (see CliStream). */
const RUN = [
  say("Look"), say("ing."), say("Looking.", { model_call_id: "m1" }), tool,
  JSON.stringify({ type: "tool_call", subtype: "completed", call_id: "c1", tool_call: {} }),
  say("Done."), say("Done.", { model_call_id: "m2" }),
  JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Looking.Done." }),
];

test("CliStream keeps deltas, skips the CLI's repeated segments, and records tools", () => {
  const s = new CliStream();
  s.feed(JSON.stringify({ type: "system", subtype: "init", session_id: NEW_ID }));
  for (const line of RUN) s.feed(line);
  assert.equal(s.sessionId, NEW_ID);
  assert.equal(s.done, true);
  assert.deepEqual(s.parts, [
    { type: "text", text: "Looking." },
    { type: "tool_use", name: "Shell", input: { command: "npm test" } },
    { type: "text", text: "Done." },
  ]);
  const items = s.items(CHAT, "fix it", 5);
  assert.deepEqual(items.map((i) => [i.seq, i.role, i.text || i.work?.summary]), [
    [5, "user", "fix it"],
    [6, "work", "Ran 1 command"],
    [7, "assistant", "Done."],
  ]);
});

test("CliStream reports a failed run", () => {
  const s = new CliStream();
  s.feed(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "Authentication required" }));
  assert.equal(s.error, "Authentication required");
});

/** A stand-in for `agent`: prints RUN for the chat it was asked to resume (or NEW_ID), or hangs. */
function fakeAgent(dir: string): string {
  const bin = path.join(dir, "agent");
  const lines = RUN.map((l) => `echo '${l}'; sleep 0.05`).join("\n");
  fs.writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "--resume" ]; then ID="$2"; else ID="${NEW_ID}"; fi
pwd > "${dir}/cwd"
echo "{\\"type\\":\\"system\\",\\"subtype\\":\\"init\\",\\"session_id\\":\\"$ID\\"}"
for a in "$@"; do last="$a"; done
if [ "$last" = "hang" ]; then exec sleep 30; fi
if [ "$last" = "fail" ]; then echo "Error: Authentication required. Please run 'agent login' first." >&2; exit 1; fi
${lines}
`,
    { mode: 0o755 }
  );
  return bin;
}

function setup(maxRuns = 3) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-cli-service-"));
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cr-cli-cwd-")));
  makeCliChat(root, CHAT, { title: "CC-PRS", cwd: work, hasConversation: true, updatedAtMs: 2 }, SAMPLE);
  const bin = fakeAgent(root);
  const sent: Record<string, any>[] = [];
  const service = new CliChatService({
    send: (p) => sent.push(p),
    log: () => {},
    defaultCwd: () => os.tmpdir(),
    agentBinary: () => bin,
    root,
    maxRuns,
    localDeltaMs: 10,
  });
  return { root, work, service, sent };
}

const phone = { clientId: "local-1" };

function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => (cond() ? resolve() : Date.now() - start > ms ? reject(new Error("timed out")) : setTimeout(tick, 20));
    tick();
  });
}

test("a prompt resumes the chat in its own folder, streams live items, then ends with chat_response", async () => {
  const { root, work, service, sent } = setup();
  const page = await service.page(CHAT);
  assert.equal(page.total, 5);
  service.watch(phone, CHAT);
  service.watchList(phone);
  const { chatId } = await service.prompt(phone, "go", CHAT, "req-1");
  assert.equal(chatId, CHAT);
  assert.equal(service.isRunning(CHAT), true);
  await waitFor(() => sent.some((p) => p.type === "chat_response"));
  assert.equal(fs.readFileSync(path.join(root, "cwd"), "utf8").trim(), work);
  const live = sent.filter((p) => p.type === "chat_delta" && p.items.some((i: any) => i.id.includes(":live:")));
  assert.ok(live.length > 0, "streamed while running");
  assert.equal(live[0].fromSeq, 5);
  assert.equal(live[0].items[0].text, "go");
  const statuses = sent.filter((p) => p.type === "chat_statuses").map((p) => p.statuses[0].status);
  assert.deepEqual(statuses, ["running", "done"]);
  const done = sent.find((p) => p.type === "chat_response")!;
  assert.deepEqual([done.chatId, done.correlationId, done.success, done.source], [CHAT, "req-1", true, "cli"]);
  assert.equal(service.isRunning(CHAT), false);
  service.dispose();
});

test("a new chat resolves with the ID the CLI gives it", async () => {
  const { service, sent } = setup();
  const { chatId } = await service.prompt(phone, "start something", null, "req-2");
  assert.equal(chatId, NEW_ID);
  const row = service.list().find((r) => r.id === NEW_ID);
  assert.equal(row?.status, "running", "an untitled running chat is still listed");
  await waitFor(() => sent.some((p) => p.type === "chat_response"));
  service.dispose();
});

test("chats run in parallel up to the limit; the same chat can't run twice; Stop ends only that chat", async () => {
  const { root, service, sent } = setup(2);
  const other = "dddddddd-1111-2222-3333-444444444444";
  makeCliChat(root, other, { title: "Other", cwd: os.tmpdir(), hasConversation: true, updatedAtMs: 1 }, SAMPLE);
  await service.prompt(phone, "hang", CHAT);
  await assert.rejects(service.prompt(phone, "again", CHAT), /still working/);
  await service.prompt(phone, "hang", other);
  await assert.rejects(service.prompt(phone, "third", null), /2 CLI chats are already running/);
  assert.equal(service.stop(CHAT), true);
  await waitFor(() => !service.isRunning(CHAT));
  assert.equal(service.isRunning(other), true, "stopping one chat leaves the other running");
  const stopped = sent.find((p) => p.type === "chat_response" && p.chatId === CHAT)!;
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.error, undefined);
  service.dispose();
});

test("a failed run reports the CLI's own error", async () => {
  const { service, sent } = setup();
  await service.prompt(phone, "fail", CHAT, "req-3");
  await waitFor(() => sent.some((p) => p.type === "chat_response"));
  const done = sent.find((p) => p.type === "chat_response")!;
  assert.equal(done.success, false);
  assert.match(done.error, /Authentication required/);
  service.dispose();
});
