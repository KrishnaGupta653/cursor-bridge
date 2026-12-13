import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { RelayClient, devicePairedMessage, pairingCodeTerms, relayForTelegram, resumeSavedRelaySession } from "../relay-client";

test("extension relay client persists device credentials and authenticates reconnect, pairing and revocation", async () => {
  const requests: Array<{ path: string; authorization?: string; body: any }> = [];
  const token = "t".repeat(43);
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url!, authorization: req.headers.authorization, body: raw ? JSON.parse(raw) : {} });
    res.setHeader("Content-Type", "application/json");
    res.statusCode = req.url === "/api/session" ? 201 : 200;
    res.end(JSON.stringify({ success: true, protocolVersion: 2, data: req.url === "/api/pair"
      ? { pairingCode: "p".repeat(43) } : { token, sessionId: "TEST12" } }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const secrets = new Map<string, string>();
  const vault = { get: async (key: string) => secrets.get(key),
    store: async (key: string, value: string) => { secrets.set(key, value); },
    delete: async (key: string) => { secrets.delete(key); } };
  const logs: string[] = [];
  const output = { appendLine: (line: string) => logs.push(line) };
  const url = `http://127.0.0.1:${address.port}`;
  const first = new RelayClient(url, output as any, vault as any);
  const second = new RelayClient(url, output as any, vault as any);
  try {
    await first.connectToSessionById("TEST12");
    assert.equal(first.isConnectedToSession(), true);
    assert.equal(secrets.size, 1);
    first.stop();
    await second.connectToSessionById("TEST12");
    assert.equal(second.isConnectedToSession(), true);
    assert.equal(await second.createMobilePairingCode(), "p".repeat(43));
    await second.disconnectSession();
    assert.equal(second.isConnectedToSession(), false);
    assert.equal(secrets.size, 0);
    assert.deepEqual(requests.map(r => r.path), ["/api/session", "/api/connect", "/api/pair", "/api/disconnect"]);
    assert.equal(requests[0].authorization, undefined);
    assert.equal(requests[0].body.deviceId, requests[1].body.deviceId);
    assert.ok(requests.slice(1).every(r => r.authorization === `Bearer ${token}`));
    assert.ok(logs.every(log => !log.includes(token)));
  } finally {
    first.stop(); second.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("relay client recovers from a failed poll instead of going silent", async () => {
  const pollFailures = [503, 401];
  const paths: string[] = [];
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    paths.push(req.url!.split("?")[0]);
    res.setHeader("Content-Type", "application/json");
    if (req.url!.startsWith("/api/poll") && pollFailures.length) {
      res.statusCode = pollFailures.shift()!;
      res.end("{}");
      return;
    }
    res.statusCode = req.url === "/api/session" ? 201 : 200;
    res.end(JSON.stringify({ success: true, protocolVersion: 2, data: { token: "t".repeat(43), sessionId: "TEST34", messages: [] } }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const secrets = new Map<string, string>();
  const vault = { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); },
    delete: async (k: string) => { secrets.delete(k); } };
  const client = new RelayClient(`http://127.0.0.1:${address.port}`, { appendLine() {} } as any, vault as any);
  const internals = client as unknown as { pollMessages: () => Promise<void>; nextConnectAt: number };
  let connectedCallbacks = 0;
  client.setOnSessionConnected(() => { connectedCallbacks++; });
  try {
    await client.connectToSessionById("TEST34");
    assert.equal(connectedCallbacks, 1);
    assert.ok((client as unknown as { pollInterval: unknown }).pollInterval, "connecting by ID starts receiving messages");
    await internals.pollMessages();
    assert.equal(client.isConnectedToSession(), true, "a relay hiccup (503) keeps the login");
    await internals.pollMessages();
    assert.equal(client.isConnectedToSession(), false, "a refused login (401) drops the connection");
    internals.nextConnectAt = 0;
    await internals.pollMessages();
    assert.equal(client.isConnectedToSession(), true, "the next poll re-authenticates");
    assert.equal(paths.filter((p) => p === "/api/connect").length, 1);
    assert.equal(connectedCallbacks, 1, "a reconnect does not re-announce the session");
  } finally {
    client.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("an expired relay login is dropped and replaced by a new session to pair", async () => {
  const requests: Array<{ path: string; sessionId: string }> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ path: req.url!.split("?")[0], sessionId: body.sessionId });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/connect") {
      res.statusCode = 401;
      res.end(JSON.stringify({ success: false, error: "CREDENTIAL_INVALID_OR_EXPIRED" }));
      return;
    }
    res.statusCode = req.url === "/api/session" ? 201 : 200;
    res.end(JSON.stringify({ success: true, protocolVersion: 2, data: { token: "n".repeat(43), sessionId: body.sessionId, messages: [] } }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const secrets = new Map<string, string>([[`cursorRemote.relay.v2:${url}:OLD123`, JSON.stringify({ token: "o".repeat(43), deviceId: "pc-1" })]]);
  const vault = { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); },
    delete: async (k: string) => { secrets.delete(k); } };
  const client = new RelayClient(url, { appendLine() {} } as any, vault as any);
  const expired: string[][] = [];
  let announced = 0;
  client.setOnSessionExpired((old, next) => expired.push([old, next]));
  client.setOnSessionConnected(() => { announced++; });
  try {
    // Pair Relay Client connects by ID and must come back connected so pairing can continue.
    await client.connectToSessionById("OLD123");
    assert.equal(expired.length, 1);
    const [old, next] = expired[0];
    assert.equal(old, "OLD123");
    assert.match(next, /^[A-Z2-9]{6}$/);
    assert.ok(![...secrets.keys()].some((k) => k.endsWith(":OLD123")), "the expired credential is deleted");
    assert.equal(client.isConnectedToSession(), true);
    assert.equal(client.getSessionId(), next);
    assert.equal(announced, 1, "the new session is announced so the user can pair the phone");
    assert.deepEqual(requests.slice(0, 2).map((r) => [r.path, r.sessionId]), [["/api/connect", "OLD123"], ["/api/session", next]]);
  } finally {
    client.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("a taken session ID is swapped for a fresh one, and a new session revokes the old", async () => {
  const requests: Array<{ path: string; sessionId: string }> = [];
  const taken = new Set(["KRISHN"]);
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const path = req.url!.split("?")[0];
    requests.push({ path, sessionId: body.sessionId });
    res.setHeader("Content-Type", "application/json");
    if (path === "/api/session" && taken.has(body.sessionId)) {
      res.statusCode = 409;
      res.end(JSON.stringify({ success: false, error: "LEGACY_SESSION_REQUIRES_NEW_ID" }));
      return;
    }
    if (path === "/api/session") taken.add(body.sessionId);
    res.statusCode = path === "/api/session" ? 201 : 200;
    res.end(JSON.stringify({ success: true, protocolVersion: 2, data: { token: "n".repeat(43), sessionId: body.sessionId, messages: [] } }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const secrets = new Map<string, string>();
  const vault = { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); },
    delete: async (k: string) => { secrets.delete(k); } };
  const client = new RelayClient(url, { appendLine() {} } as any, vault as any);
  try {
    await client.connectToSessionById("KRISHN");
    const first = client.getSessionId();
    assert.equal(client.isConnectedToSession(), true, "pairing can continue on the replacement");
    assert.notEqual(first, "KRISHN");
    assert.equal(await client.hasCredential(first!), true);

    const second = await client.startNewSession();
    assert.ok(second && second !== first);
    assert.equal(client.getSessionId(), second);
    assert.equal(await client.hasCredential(first!), false, "the old session's login is dropped");
    assert.ok(requests.some((r) => r.path === "/api/disconnect" && r.sessionId === first), "the old session is revoked on the relay");
  } finally {
    client.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

/** A fake relay: `routes` answers per path; everything else succeeds with a v2 credential. */
async function fakeRelay(routes: Record<string, (body: any) => Promise<[number, any]> | [number, any]> = {}) {
  const requests: Array<{ path: string; body: any; url: string }> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const path = req.url!.split("?")[0];
    requests.push({ path, body, url: req.url! });
    const [status, reply] = routes[path] ? await routes[path](body)
      : [path === "/api/session" ? 201 : 200, { success: true, protocolVersion: 2, data: { token: "t".repeat(43), sessionId: body.sessionId, messages: [] } }];
    res.setHeader("Content-Type", "application/json");
    res.statusCode = status;
    res.end(JSON.stringify(reply));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const secrets = new Map<string, string>();
  const vault = { get: async (k: string) => secrets.get(k), store: async (k: string, v: string) => { secrets.set(k, v); },
    delete: async (k: string) => { secrets.delete(k); } };
  const client = new RelayClient(url, { appendLine() {} } as any, vault as any);
  const close = async () => {
    client.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  return { client, requests, secrets, url, close };
}

test("one malformed relay message does not drop the rest of the batch", async () => {
  const deadline = Date.now() + 60_000;
  const relay = await fakeRelay({
    "/api/poll": () => [200, { success: true, data: { messages: [
      { id: "1", senderDeviceId: "phone", data: JSON.stringify({ type: "list_chats", id: "a", deadline }) },
      { id: "2", senderDeviceId: "phone", data: "{not json" },
      { id: "3", senderDeviceId: "phone", data: { type: "get_chat", id: "c", deadline } },
    ] } }],
  });
  const got: any[] = [];
  relay.client.setOnMessage((m) => got.push(JSON.parse(m)));
  try {
    await relay.client.connectToSessionById("TEST56");
    await (relay.client as any).pollMessages();
    assert.deepEqual(got.map((m) => m.id), ["a", "c"]);
    assert.ok(got.every((m) => m.clientId === "relay:TEST56:phone"));
  } finally { await relay.close(); }
});

test("a reply to a phone that left the session drops that phone's watches, not the connection", async () => {
  const relay = await fakeRelay({
    "/api/send": () => [403, { success: false, errorCode: "TARGET_MEMBERSHIP_REQUIRED" }],
  });
  const gone: string[] = [];
  relay.client.setOnTargetGone((clientId) => gone.push(clientId));
  try {
    await relay.client.connectToSessionById("TEST78");
    await relay.client.sendMessage(JSON.stringify({ type: "chat_delta", clientId: "relay:TEST78:phone", targetDeviceId: "phone" }));
    assert.deepEqual(gone, ["relay:TEST78:phone"]);
    assert.equal(relay.client.isConnectedToSession(), true);
  } finally { await relay.close(); }
});

test("a fatal rejection stops polling and says so once", async () => {
  const relay = await fakeRelay({
    "/api/session": () => [403, { success: false, errorCode: "ENROLLMENT_REFUSED" }],
  });
  const rejected: Array<[string, number]> = [];
  relay.client.setOnRejected((sid, status) => rejected.push([sid, status]));
  try {
    await relay.client.connectToSessionById("TEST90");
    assert.deepEqual(rejected, [["TEST90", 403]]);
    assert.equal((relay.client as any).pollInterval, null, "no poll timer keeps running");
    assert.equal(relay.client.isConnectedToSession(), false);
  } finally { await relay.close(); }
});

test("starting a new session waits out a connect already in flight, which then changes nothing", async () => {
  let releaseSlow!: () => void;
  const slow = new Promise<void>((r) => { releaseSlow = r; });
  const relay = await fakeRelay({
    "/api/session": async (body) => {
      if (body.sessionId === "SLOW12") await slow;
      return [201, { success: true, protocolVersion: 2, data: { token: (body.sessionId === "SLOW12" ? "s" : "n").repeat(43) } }];
    },
  });
  try {
    const first = relay.client.connectToSessionById("SLOW12");
    await new Promise((r) => setTimeout(r, 20));
    const next = relay.client.startNewSession();
    await new Promise((r) => setTimeout(r, 20));
    releaseSlow();
    await first;
    const sid = await next;
    assert.ok(sid && sid !== "SLOW12");
    assert.equal(relay.client.getSessionId(), sid);
    assert.equal(relay.client.isConnectedToSession(), true);
    assert.equal(await relay.client.hasCredential("SLOW12"), false, "the stale connect stored no login");
  } finally { await relay.close(); }
});

test("the relay client only polls: no heartbeat, discovery or debug requests", async () => {
  const relay = await fakeRelay();
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    await (relay.client as any).pollMessages();
    assert.equal(relay.requests.length, 0, "without a session ID there is nothing to discover");
    await relay.client.connectToSessionById("TEST99");
    mock.timers.tick(5 * 60_000);
    await (relay.client as any).pollMessages();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(relay.requests.map((r) => r.path), ["/api/session", "/api/poll"]);
  } finally {
    mock.timers.reset();
    await relay.close();
  }
});

test("startup resume reconnects only with a saved login and only in the window holding the lock", async () => {
  const relay = await fakeRelay();
  try {
    assert.equal(await resumeSavedRelaySession(relay.client, undefined, () => true), "no-session");
    assert.equal(await resumeSavedRelaySession(relay.client, "SAVED1", () => true), "no-credential");
    relay.secrets.set(`cursorRemote.relay.v2:${relay.url}:SAVED1`, JSON.stringify({ token: "o".repeat(43), deviceId: "pc-1" }));
    assert.equal(await resumeSavedRelaySession(relay.client, "saved1", () => false), "locked");
    assert.equal(relay.requests.length, 0, "a window without the lock never contacts the relay");
    assert.equal(await resumeSavedRelaySession(relay.client, "saved1", () => true), "connected");
    assert.deepEqual(relay.requests.map((r) => r.path), ["/api/connect"]);
  } finally { await relay.close(); }
});
test("a reusable pairing code is requested only when asked for, shown again while valid, and dropped with the session", async () => {
  let minted = 0;
  const relay = await fakeRelay({
    "/api/pair": (body) => [200, { success: true, data: body.reusable === true
      ? { pairingCode: `r${++minted}`.padEnd(43, "r"), expiresInSeconds: 3600, reusable: true, usesLeft: 3 }
      : { pairingCode: "s".repeat(43), expiresInSeconds: 300 } }],
  });
  try {
    await relay.client.connectToSessionById("REUSE1");
    const single = await relay.client.getPairingCode(false);
    assert.equal(single.reusable, false);
    const first = await relay.client.getPairingCode(true);
    const again = await relay.client.getPairingCode(true);
    assert.equal(first.reusable, true);
    assert.equal(first.usesLeft, 3);
    assert.equal(again.code, first.code, "Pair Relay Client shows the same code again");
    const pairs = relay.requests.filter((r) => r.path === "/api/pair");
    assert.deepEqual(pairs.map((r) => r.body.reusable), [undefined, true]);
    assert.ok(Math.abs(first.expiresAt - (Date.now() + 3600_000)) < 5000);

    await relay.client.disconnectSession();
    assert.equal(relay.secrets.size, 0, "revoking the session forgets its code");
  } finally { await relay.close(); }
});

test("an older relay that ignores the reusable flag still pairs with a single-use code", async () => {
  const relay = await fakeRelay({
    "/api/pair": () => [200, { success: true, data: { pairingCode: "p".repeat(43) } }],
  });
  try {
    await relay.client.connectToSessionById("OLDRLY");
    const code = await relay.client.getPairingCode(true);
    assert.deepEqual([code.code, code.reusable, code.usesLeft], ["p".repeat(43), false, undefined]);
    assert.ok(code.expiresAt > Date.now() + 290_000 && code.expiresAt <= Date.now() + 300_000);
    await relay.client.getPairingCode(true);
    assert.equal(relay.requests.filter((r) => r.path === "/api/pair").length, 2, "a single-use code is never reused");
    assert.match(pairingCodeTerms(code, true), /single use, expires in 5 minutes; this relay does not offer reusable codes yet/);
    assert.equal(pairingCodeTerms(code, false), "single use, expires in 5 minutes");
  } finally { await relay.close(); }
});

test("device_paired notices from the relay reach the callback, update the code's uses and are never run as commands", async () => {
  const deadline = Date.now() + 60_000;
  let messages: any[] = [];
  let minted = 0;
  const relay = await fakeRelay({
    "/api/pair": () => [200, { success: true, data: { pairingCode: `c${++minted}`.padEnd(43, "c"), expiresInSeconds: 3600, reusable: true, usesLeft: 3 } }],
    "/api/poll": () => [200, { success: true, data: { messages } }],
  });
  const paired: any[] = [];
  const forwarded: any[] = [];
  relay.client.setOnDevicePaired((e) => paired.push(e));
  relay.client.setOnMessage((m) => forwarded.push(JSON.parse(m)));
  try {
    await relay.client.connectToSessionById("NOTICE");
    const code = await relay.client.getPairingCode(true);
    messages = [
      { id: "1", type: "device_paired", from: "relay", senderDeviceId: "mobile-a", data: { type: "device_paired", deviceId: "mobile-a", at: 1, reusable: true, usesLeft: 2 } },
      { id: "2", type: "device_paired", from: "mobile", senderDeviceId: "phone", data: { type: "device_paired", deviceId: "fake", reusable: true, usesLeft: 0, deadline } },
      { id: "3", type: "list_chats", from: "mobile", senderDeviceId: "phone", data: { type: "list_chats", id: "a", deadline } },
    ];
    await (relay.client as any).pollMessages();
    assert.deepEqual(paired, [{ sessionId: "NOTICE", deviceId: "mobile-a", reusable: true, usesLeft: 2 }]);
    assert.deepEqual(forwarded.map((m) => m.type), ["device_paired", "list_chats"], "a phone's look-alike is just an (unknown) command");
    assert.equal(devicePairedMessage(paired[0]), "Cursor Remote: a new device joined relay session NOTICE (2 pairing uses left).");
    assert.match(pairingCodeTerms(await relay.client.getPairingCode(true), true), /^reusable: 2 uses left, valid for (59 minutes|1 hour 0 minutes)$/);

    messages = [{ id: "4", type: "device_paired", from: "relay", data: { type: "device_paired", deviceId: "mobile-b", reusable: true, usesLeft: 0 } }];
    await (relay.client as any).pollMessages();
    assert.equal(devicePairedMessage(paired[1]), "Cursor Remote: a new device joined relay session NOTICE (0 pairing uses left).");
    const next = await relay.client.getPairingCode(true);
    assert.notEqual(next.code, code.code, "a used-up code is replaced");
    messages = [{ id: "5", type: "device_paired", from: "relay", data: { type: "device_paired", deviceId: "mobile-c", reusable: false, usesLeft: 0 } }];
    await (relay.client as any).pollMessages();
    assert.equal(devicePairedMessage(paired[2]), "Cursor Remote: a new device joined relay session NOTICE.");
    assert.ok(paired.every((e) => !JSON.stringify(e).includes(code.code)));
  } finally { await relay.close(); }
});

test("Telegram codes are always single use and leave the session's reusable code as it was", async () => {
  let minted = 0;
  const relay = await fakeRelay({
    "/api/pair": (body) => [200, { success: true, data: body.reusable === true
      ? { pairingCode: `r${++minted}`.padEnd(43, "r"), expiresInSeconds: 3600, reusable: true, usesLeft: 3 }
      : { pairingCode: `s${++minted}`.padEnd(43, "s"), expiresInSeconds: 300 } }],
  });
  const telegram = relayForTelegram(() => relay.client);
  try {
    assert.deepEqual(telegram.status(), { sessionId: null, connected: false, serverUrl: relay.client.getServerUrl() });
    await assert.rejects(telegram.createSingleUseCode());
    await relay.client.connectToSessionById("TGPAIR");
    assert.deepEqual(telegram.status(), { sessionId: "TGPAIR", connected: true, serverUrl: relay.client.getServerUrl() });
    const reusable = await relay.client.getPairingCode(true);
    const saved = new Map(relay.secrets);
    const single = await telegram.createSingleUseCode();
    assert.notEqual(single.code, reusable.code);
    assert.ok(single.expiresInSeconds > 290 && single.expiresInSeconds <= 300);
    assert.deepEqual(relay.requests.filter((r) => r.path === "/api/pair").map((r) => r.body.reusable), [true, undefined]);
    assert.deepEqual(relay.secrets, saved, "the stored reusable code is untouched");
    assert.equal((await relay.client.getPairingCode(true)).code, reusable.code);
  } finally { await relay.close(); }
});

test("with no relay server the client refuses to connect, and switching relays drops the session", async () => {
  const lines: string[] = [];
  const none = new RelayClient("", { appendLine: (l: string) => lines.push(l) } as any);
  await assert.rejects(none.start("ABC123"), /No relay server is set up\. Run Cursor Remote: Set Up\./);
  assert.equal(await none.startNewSession(), null);
  await none.connectToSessionById("ABC123");
  assert.equal(none.isConnectedToSession(), false);
  assert.ok(lines.some((l) => l.includes("No relay server is set up")));

  const relay = await fakeRelay({});
  try {
    await relay.client.connectToSessionById("SWITCH");
    assert.equal(relay.client.isConnectedToSession(), true);
    relay.client.setServerUrl("https://other.example");
    assert.equal(relay.client.isConnectedToSession(), false);
    assert.equal(relay.client.getSessionId(), null);
    assert.equal(relay.client.getServerUrl(), "https://other.example");
  } finally {
    relay.client.stop();
    await relay.close();
  }
});

test("polls wait on the relay and go again at once when it long-polls; older relays keep the timed polls", async () => {
  let longPoll: boolean | undefined = true;
  const relay = await fakeRelay({
    "/api/poll": () => [200, { success: true, data: { messages: [], ...(longPoll === undefined ? {} : { longPoll }) } }],
  });
  try {
    await relay.client.connectToSessionById("LONGPL");
    await (relay.client as any).pollMessages();
    assert.match(relay.requests.filter((r) => r.path === "/api/poll")[0].url, /[?&]wait=20(&|$)/);
    assert.equal(relay.client.nextPollDelay(), 0);
    longPoll = undefined;
    await (relay.client as any).pollMessages();
    assert.equal(relay.client.nextPollDelay(), 2000, "an older relay answers at once, so the client waits between polls");
    longPoll = false;
    await (relay.client as any).pollMessages();
    assert.equal(relay.client.nextPollDelay(), 2000, "a relay that could not wait is not polled in a loop");
  } finally { await relay.close(); }
});

test("the CLI tab's tag survives the relay, which stamps its own source", async () => {
  const deadline = Date.now() + 60_000;
  const relay = await fakeRelay({
    "/api/poll": () => [200, { success: true, data: { messages: [
      { id: "1", type: "list_chats", from: "mobile", senderDeviceId: "phone", data: { type: "list_chats", id: "a", deadline, source: "cli" } },
      { id: "2", type: "list_chats", from: "mobile", senderDeviceId: "phone", data: { type: "list_chats", id: "b", deadline } },
    ] } }],
  });
  const forwarded: any[] = [];
  relay.client.setOnMessage((m) => forwarded.push(JSON.parse(m)));
  try {
    await relay.client.connectToSessionById("CLITAG");
    await (relay.client as any).pollMessages();
    assert.deepEqual(forwarded.map((m) => [m.id, m.source, m.backend]), [["a", "relay", "cli"], ["b", "relay", undefined]]);
  } finally { await relay.close(); }
});
