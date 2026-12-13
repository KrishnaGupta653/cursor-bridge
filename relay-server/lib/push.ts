import webpush from "web-push";
import type { RelayMessage } from "./types.js";
import { getPush, lastSeenOf, removePush, type StoredPush } from "./store.js";

/**
 * Web Push: when a reply a phone asked for arrives while its app is in the background, the phone
 * is told through its browser's push service. The payload is encrypted for the phone (RFC 8291),
 * so the push service can't read it.
 *
 * Needs VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (from `npx web-push generate-vapid-keys`); without
 * them push is off and everything else works as before.
 */

/** A phone that polled this recently has the app open (a poll waits at most 25 s). */
export const AWAY_AFTER_MS = 35_000;
const MAX_ENDPOINT = 1024;
const SEND_TIMEOUT_MS = 4_000;

export function vapid(env: NodeJS.ProcessEnv = process.env): { publicKey: string; privateKey: string; subject: string } | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject: env.VAPID_SUBJECT?.trim() || "https://github.com/KrishnaGupta653/cursor-bridge" };
}

const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;

/** A browser's PushSubscription JSON, checked: an https endpoint and its two keys. */
export function validSubscription(value: unknown): StoredPush["subscription"] | null {
  if (!value || typeof value !== "object") return null;
  const { endpoint, keys } = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof endpoint !== "string" || endpoint.length > MAX_ENDPOINT) return null;
  let url: URL;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== "https:") return null;
  const p256dh = keys?.p256dh, auth = keys?.auth;
  if (typeof p256dh !== "string" || typeof auth !== "string" || p256dh.length > 200 || auth.length > 100 ||
      !B64URL.test(p256dh) || !B64URL.test(auth)) return null;
  return { endpoint, keys: { p256dh, auth } };
}

export interface Notice { title: string; body: string; tag: string; chatId?: string; source?: string }

function clip(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** What to tell the phone about [m], a message from the computer; null for anything not worth a notification. */
export function noticeFor(m: Pick<RelayMessage, "type" | "data">): Notice | null {
  if (m.type !== "chat_response") return null;
  const d = m.data ?? {};
  const chatId = typeof d.chatId === "string" ? d.chatId : undefined;
  // The app tags its own notifications with the chat id too, so one replaces the other.
  const tag = chatId ?? "cursor-remote";
  if (d.source === "cli") {
    if (d.stopped === true) return null;
    if (d.success === false) {
      return { title: "CLI chat failed", body: clip(typeof d.error === "string" ? d.error : "The Cursor CLI run failed."), tag, chatId, source: "cli" };
    }
    return { title: "CLI chat replied", body: "Your Cursor CLI chat has finished.", tag, chatId, source: "cli" };
  }
  const text = typeof d.text === "string" ? d.text : "";
  return { title: "Agent replied", body: clip(text) || "Your Cursor agent has finished.", tag, chatId, source: "agents" };
}

type Sender = (subscription: StoredPush["subscription"], payload: string) => Promise<unknown>;

const defaultSender: Sender = (subscription, payload) => {
  const keys = vapid();
  if (!keys) return Promise.resolve();
  return webpush.sendNotification(subscription, payload, {
    vapidDetails: { subject: keys.subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
    TTL: 60 * 60,
    urgency: "high",
    timeout: SEND_TIMEOUT_MS,
  });
};

export interface PushDeps {
  get: typeof getPush;
  seen: typeof lastSeenOf;
  remove: typeof removePush;
  send: Sender;
  now: () => number;
  enabled: () => boolean;
}

const live: PushDeps = { get: getPush, seen: lastSeenOf, remove: removePush, send: defaultSender, now: Date.now, enabled: () => !!vapid() };

/**
 * Notifies [deviceId] about [m] if it has push on and its app is away. Never throws: a push that
 * fails must not fail the delivery it rides along with. A subscription the push service says is
 * gone is dropped. Returns whether a push was sent.
 */
export async function notifyIfAway(sessionId: string, deviceId: string, m: Pick<RelayMessage, "type" | "data">, deps: PushDeps = live): Promise<boolean> {
  try {
    const notice = noticeFor(m);
    if (!notice || !deps.enabled()) return false;
    const [push, [seenAt]] = await Promise.all([deps.get(sessionId, deviceId), deps.seen(sessionId, [deviceId])]);
    if (!push) return false;
    if (!push.away && deps.now() - (seenAt ?? 0) < AWAY_AFTER_MS) return false;
    try {
      await deps.send(push.subscription, JSON.stringify(notice));
      return true;
    } catch (error) {
      const status = (error as { statusCode?: number })?.statusCode;
      if (status === 404 || status === 410) await deps.remove(sessionId, deviceId);
      console.warn("Push not sent", JSON.stringify({ status: status ?? null }));
      return false;
    }
  } catch {
    return false;
  }
}
