/**
 * Long polling. Upstash's REST API has no blocking pops, so a poll that finds its queue empty
 * subscribes to the queue's wake channel (Server-Sent Events) and answers as soon as a send
 * publishes there, or when the wait runs out.
 */

/** The longest wait a poll may ask for; clients ask for 20 s. */
export const MAX_WAIT_MS = 25_000;
const SUBSCRIBE_TIMEOUT_MS = 5_000;
/** After a wake, sends that follow within this long go in the same answer (one poll, not several). */
export const GATHER_MS = 100;

export const wakeChannel = (queueKey: string) => `wake:${queueKey}`;

/**
 * message: a send published. timeout: the wait ran out. ready: the queue had something once
 * subscribed. closed / failed: the subscription ended early or never started. aborted: the
 * client went away.
 */
export type WakeOutcome = "message" | "timeout" | "ready" | "closed" | "failed" | "aborted";

export interface WaitOptions {
  url: string;
  token: string;
  channel: string;
  waitMs: number;
  /** Runs once subscribed (so no publish can be missed); true when there is already something to return. */
  onSubscribed: () => Promise<boolean>;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  subscribeTimeoutMs?: number;
}

export function waitForWake(options: WaitOptions): Promise<WakeOutcome> {
  const { signal, waitMs } = options;
  const doFetch = options.fetch ?? fetch;
  if (signal?.aborted) return Promise.resolve("aborted");
  return new Promise((resolve) => {
    const controller = new AbortController();
    let subscribed = false;
    let done = false;
    const finish = (outcome: WakeOutcome) => {
      if (done) return;
      done = true;
      clearTimeout(waitTimer);
      clearTimeout(subscribeTimer);
      signal?.removeEventListener("abort", onAbort);
      controller.abort();
      resolve(outcome);
    };
    const onAbort = () => finish("aborted");
    signal?.addEventListener("abort", onAbort);
    const waitTimer = setTimeout(() => finish("timeout"), waitMs);
    const subscribeTimer = setTimeout(() => { if (!subscribed) finish("failed"); },
      options.subscribeTimeoutMs ?? SUBSCRIBE_TIMEOUT_MS);

    const onEvent = (data: string) => {
      const type = data.slice(0, data.indexOf(","));
      if (type === "subscribe" && !subscribed) {
        subscribed = true;
        options.onSubscribed().then((has) => { if (has) finish("ready"); }, () => finish("failed"));
      } else if (type === "message") {
        finish("message");
      }
    };

    (async () => {
      const response = await doFetch(`${options.url.replace(/\/$/, "")}/subscribe/${options.channel}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${options.token}`, Accept: "text/event-stream" },
        body: "[]",
        signal: controller.signal,
      });
      if (!response.ok || !response.body) return finish("failed");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!done) {
        const { value, done: ended } = await reader.read();
        if (ended) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) if (line.startsWith("data:")) onEvent(line.slice(5).trim());
      }
      finish(subscribed ? "closed" : "failed");
    })().catch(() => finish(subscribed ? "closed" : "failed"));
  });
}

/**
 * Takes what is queued; when nothing is and [waitMs] > 0, waits for a wake and takes again.
 * longPoll tells the client it may ask again at once: false when the wait could not be held,
 * so a client never spins against a relay whose subscriptions fail.
 * Nothing is taken once the client has gone, so no message is lost with it.
 */
export async function longPoll<T>(
  take: () => Promise<T[]>,
  waitMs: number,
  wait: (onSubscribed: () => Promise<boolean>) => Promise<WakeOutcome>,
  gatherMs = GATHER_MS
): Promise<{ messages: T[]; longPoll: boolean }> {
  let messages = await take();
  if (waitMs <= 0) return { messages, longPoll: false };
  if (messages.length) return { messages, longPoll: true };
  const outcome = await wait(async () => (messages = await take()).length > 0);
  if (outcome === "aborted") return { messages, longPoll: false };
  if (outcome === "message" && gatherMs > 0) await new Promise((r) => setTimeout(r, gatherMs));
  if (!messages.length) messages = await take();
  return { messages, longPoll: outcome === "message" || outcome === "timeout" || outcome === "ready" };
}
