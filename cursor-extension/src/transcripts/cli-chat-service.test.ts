import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CliApproval, CliChatService, CliStream, NO_KEY_HINT, approvalArgs, parseModelList, readShellApiKey } from "../cli-chat-service";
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
printf '%s\n' "$@" > "${dir}/args"
echo "\${CURSOR_API_KEY:-none}" > "${dir}/key"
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

function writeConfig(root: string, body: string): string {
  const file = path.join(root, "cli-config.json");
  fs.writeFileSync(file, body);
  return file;
}

function setup(maxRuns = 3, approval: CliApproval = "cli", cliConfig = '{"approvalMode":"allowlist"}', key = "") {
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
    approval: () => approval,
    cliConfigFile: writeConfig(root, cliConfig),
    listModels: async () => [{ id: "auto", name: "Auto" }, { id: "gpt-5.2", name: "GPT-5.2" }],
    apiKey: async () => key,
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
  assert.ok(done.error.endsWith(NO_KEY_HINT), "says where to set the key");
  service.dispose();
});

test("the API key from the shell profile reaches the CLI; with a key the hint is left out", async () => {
  const { root, service, sent } = setup(3, "cli", '{"approvalMode":"allowlist"}', "key-from-zshrc");
  await service.prompt(phone, "fail", CHAT, "req-k");
  await waitFor(() => sent.some((p) => p.type === "chat_response"));
  assert.equal(fs.readFileSync(path.join(root, "key"), "utf8").trim(), "key-from-zshrc");
  assert.ok(!sent.find((p) => p.type === "chat_response")!.error.includes(NO_KEY_HINT));
  service.dispose();
});

test("readShellApiKey reads the login shell's CURSOR_API_KEY, ignoring what the profile prints", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cr-shell-"));
  const shell = path.join(dir, "fake-zsh");
  // Stands in for `zsh -ilc <cmd>` after ~/.zshrc printed a banner and exported the key.
  fs.writeFileSync(shell, `#!/bin/sh\necho "Welcome __banner__"\nexport CURSOR_API_KEY=key_abc123\neval "$2"\n`, { mode: 0o755 });
  assert.equal(await readShellApiKey(shell), "key_abc123");
  const bare = path.join(dir, "bare-zsh");
  fs.writeFileSync(bare, `#!/bin/sh\nunset CURSOR_API_KEY\neval "$2"\n`, { mode: 0o755 });
  assert.equal(await readShellApiKey(bare), "");
  assert.equal(await readShellApiKey(path.join(dir, "missing")), "");
});

test("the model list is read from `agent --list-models` output", () => {
  const out = "Available models\n\nauto - Auto (default)\ngpt-5.3-codex - Codex 5.3\nclaude-opus-5-5-high - Claude Opus 5.5 1M High\n\nTip: use --model <id> to switch.";
  assert.deepEqual(parseModelList(out), [
    { id: "auto", name: "Auto" },
    { id: "gpt-5.3-codex", name: "Codex 5.3" },
    { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 1M High" },
  ]);
});

test("the approval setting maps to the CLI's own flags; the default adds none", () => {
  assert.deepEqual(approvalArgs("cli"), []);
  assert.deepEqual(approvalArgs("auto-review"), ["--auto-review"]);
  assert.deepEqual(approvalArgs("run-everything"), ["--force"]);
});

const args = (root: string) => fs.readFileSync(path.join(root, "args"), "utf8").trim().split("\n");

test("the model and mode picked on the phone, and the computer's approval setting, reach the run", async () => {
  const { root, service, sent } = setup(3, "auto-review");
  await service.page(CHAT);
  await service.setModel(CHAT, "GPT-5.2");
  service.setMode(CHAT, "Plan");
  await assert.rejects(service.setModel(CHAT, "Nope"), /no model "Nope"/);
  assert.throws(() => service.setMode(CHAT, "Debug"), /Agent, Ask or Plan/);
  await service.prompt(phone, "go", CHAT);
  await waitFor(() => sent.some((p) => p.type === "chat_response"));
  const a = args(root);
  assert.deepEqual(a.slice(0, 7), ["--resume", CHAT, "--model", "gpt-5.2", "--mode", "plan", "--auto-review"]);
  const composer = service.composerFor(CHAT);
  assert.equal(composer.model, "GPT-5.2");
  assert.equal(composer.mode, "Plan");
  assert.match(String(composer.environment), /Approvals: Auto-review/);
  service.dispose();
});

test("picks made for New Chat carry over to the chat the CLI creates", async () => {
  const { root, service, sent } = setup();
  await service.setModel(null, "auto");
  service.setMode(null, "Ask");
  const { chatId } = await service.prompt(phone, "start", null);
  await waitFor(() => sent.some((p) => p.type === "chat_response"));
  assert.ok(args(root).includes("--mode") && args(root).includes("ask"));
  assert.equal(service.composerFor(chatId).mode, "Ask");
  assert.equal(service.composerFor(null).mode, "Agent", "the next new chat starts fresh");
  service.dispose();
});

test("the approval shown is the computer's setting, else the chat's own, else the CLI's", async () => {
  let { service } = setup(3, "run-everything");
  assert.match(String(service.composerFor(null).environment), /Approvals: Run Everything/);
  service.dispose();

  ({ service } = setup(3, "cli", '{"approvalMode":"auto-review"}'));
  assert.match(String(service.composerFor(null).environment), /Approvals: Auto-review/, "the CLI's own setting");
  service.dispose();

  const fixture = setup(3, "cli", '{"approvalMode":"auto-review"}');
  makeCliChat(fixture.root, CHAT, { title: "CC-PRS", cwd: os.tmpdir(), hasConversation: true, updatedAtMs: 3 }, SAMPLE, { approvalMode: "unrestricted", lastUsedModel: "gpt-5.2" });
  await fixture.service.page(CHAT);
  await fixture.service.listModels();
  const composer = fixture.service.composerFor(CHAT);
  assert.match(String(composer.environment), /Approvals: Run Everything/, "the chat's own mode wins over the CLI default");
  assert.equal(composer.model, "GPT-5.2", "the chat's last model, by name");
  fixture.service.dispose();
});
