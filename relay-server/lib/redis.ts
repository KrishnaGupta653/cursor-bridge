import { Redis } from "@upstash/redis";
import {
  RelayMessage,
  Session,
  DeviceType,
  REDIS_KEYS,
  TTL,
  CommandEvent,
} from "./types.js";
import { longPoll, waitForWake, wakeChannel } from "./long-poll.js";

/**
 * Upstash's own variable names, or the KV_REST_API_* names that Vercel's Upstash integration adds.
 * Each pair is taken whole, so a URL from one database is never used with another's token.
 */
export function redisConfig(env: NodeJS.ProcessEnv = process.env): { url: string; token: string } | null {
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) {
    return { url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN };
  }
  if (env.KV_REST_API_URL && env.KV_REST_API_TOKEN) {
    return { url: env.KV_REST_API_URL, token: env.KV_REST_API_TOKEN };
  }
  return null;
}

// Upstash Redis client (lazy initialization)
let _redis: Redis | null = null;

function getRedis(): Redis {
  if (!_redis) {
    const config = redisConfig();
    if (!config) {
      const errorMsg = "Redis not configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or connect Upstash from the Vercel Marketplace, which sets KV_REST_API_URL and KV_REST_API_TOKEN).";
      console.error(errorMsg);
      throw new Error(errorMsg);
    }

    try {
      _redis = new Redis(config);
    } catch (error) {
      console.error("Failed to initialize Redis client:", error);
      throw new Error(
        `Failed to initialize Redis: ${
          error instanceof Error ? error.message : "Unknown error"
        }`
      );
    }
  }
  return _redis;
}

/** For /api/health: whether Redis is configured and answers within [timeoutMs]. Never returns details. */
export async function redisHealth(timeoutMs = 3000): Promise<"ok" | "not_configured" | "unreachable"> {
  if (!redisConfig()) return "not_configured";
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs); });
    return (await Promise.race([getRedis().ping(), timeout])) === "PONG" ? "ok" : "unreachable";
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

// Commands issued in the same tick share one HTTP round trip (Upstash auto-pipelining),
// so independent reads/writes below are started together with Promise.all.

/** Phones poll at least every 10 s while open; one silent for longer is no longer delivered to. */
export const MOBILE_STALE_MS = 2 * 60 * 1000;
const MAX_QUEUE_LENGTH = 1000;

/** Session JSON as stored. Records written before phones moved to their own set may still carry them. */
type StoredSession = Session & { pcPinHash?: string };

function parse<T>(data: unknown): T | null {
  if (data == null) return null;
  return (typeof data === "string" ? JSON.parse(data) : data) as T;
}

// Create a session (expiresAt: the credential's absolute expiry; the record never outlives it)
export async function createSession(sessionId: string, expiresAt: number): Promise<Session> {
  const session: Session = { sessionId, createdAt: Date.now(), expiresAt };
  await getRedis().set(REDIS_KEYS.session(sessionId), JSON.stringify(session), { pxat: expiresAt });
  return session;
}

/** The stored record only (no phone/last-seen lookups). */
export async function getSessionRecord(sessionId: string): Promise<StoredSession | null> {
  return parse<StoredSession>(await getRedis().get(REDIS_KEYS.session(sessionId)));
}

// Session lookup: record + phones that polled recently + the Mac's last-seen time
export async function getSession(sessionId: string): Promise<Session | null> {
  const redis = getRedis();
  const [raw, live, pcSeen] = await Promise.all([
    redis.get(REDIS_KEYS.session(sessionId)),
    redis.zrange<unknown[]>(REDIS_KEYS.sessionMobiles(sessionId), Date.now() - MOBILE_STALE_MS, "+inf", { byScore: true }),
    redis.get(REDIS_KEYS.pcLastSeen(sessionId)),
  ]);
  const stored = parse<StoredSession>(raw);
  if (!stored) return null;
  const mobiles = new Set([...(stored.mobileDeviceIds ?? []), ...(live ?? []).map(String)]);
  const pcLastSeenAt = Math.max(Number(pcSeen) || 0, stored.pcLastSeenAt ?? 0);
  return {
    sessionId: stored.sessionId,
    pcDeviceId: stored.pcDeviceId,
    ...(pcLastSeenAt ? { pcLastSeenAt } : {}),
    mobileDeviceIds: [...mobiles],
    createdAt: stored.createdAt,
    expiresAt: stored.expiresAt,
  };
}

/** Records that [deviceId] is alive. Called on every poll; expires with the session. */
export function markSeen(
  sessionId: string,
  deviceId: string,
  deviceType: DeviceType,
  expiresAt: number
): Promise<unknown> {
  const redis = getRedis();
  const now = Date.now();
  if (deviceType === "pc") {
    return redis.set(REDIS_KEYS.pcLastSeen(sessionId), now, { pxat: expiresAt });
  }
  const key = REDIS_KEYS.sessionMobiles(sessionId);
  return Promise.all([
    redis.zadd(key, { score: now, member: deviceId }),
    redis.pexpireat(key, expiresAt),
  ]);
}

/** Heartbeat: the caller has checked that [sessionId]'s record names this Mac. */
export async function updatePcLastSeen(sessionId: string, expiresAt: number): Promise<void> {
  await markSeen(sessionId, "", "pc", expiresAt);
}

// Attach a device to a session
export async function joinSession(
  sessionId: string,
  deviceId: string,
  deviceType: DeviceType
): Promise<Session | null> {
  const stored = await getSessionRecord(sessionId);
  if (!stored) return null;
  const writes: Promise<unknown>[] = [markSeen(sessionId, deviceId, deviceType, stored.expiresAt)];
  if (deviceType === "pc" && stored.pcDeviceId !== deviceId) {
    writes.push(getRedis().set(REDIS_KEYS.session(sessionId),
      JSON.stringify({ ...stored, pcDeviceId: deviceId }), { pxat: stored.expiresAt }));
  }
  await Promise.all(writes);
  return getSession(sessionId);
}

// Detach a mobile device from a session
export async function leaveSession(sessionId: string, deviceId: string): Promise<void> {
  const redis = getRedis();
  const [stored] = await Promise.all([
    getSessionRecord(sessionId),
    redis.zrem(REDIS_KEYS.sessionMobiles(sessionId), deviceId),
    redis.del(REDIS_KEYS.messagesForDevice(sessionId, deviceId)),
    redis.hdel(REDIS_KEYS.pushSubscriptions(sessionId), deviceId),
  ]);
  if (stored?.mobileDeviceIds?.includes(deviceId)) {
    const mobileDeviceIds = stored.mobileDeviceIds.filter((id) => id !== deviceId);
    await redis.set(REDIS_KEYS.session(sessionId), JSON.stringify({ ...stored, mobileDeviceIds }), { keepTtl: true });
  }
}

/**
 * Send a message (enqueue). PC → Mobile goes only to [recipients] (the target phone, or every
 * live phone for a broadcast); phones that stopped polling are pruned from the session.
 */
export async function sendMessage(
  sessionId: string,
  message: RelayMessage,
  recipients: string[] = []
): Promise<void> {
  const redis = getRedis();
  const payload = JSON.stringify(message);
  const toMobile = message.to === "mobile";
  const queues = toMobile
    ? recipients.map((deviceId) => REDIS_KEYS.messagesForDevice(sessionId, deviceId))
    : [REDIS_KEYS.messagesMobile2PC(sessionId)];
  await Promise.all([
    ...queues.flatMap((queueKey) => [
      redis.lpush(queueKey, payload),
      redis.ltrim(queueKey, 0, MAX_QUEUE_LENGTH - 1),
      redis.expire(queueKey, TTL.message),
      redis.publish(wakeChannel(queueKey), "1"),
    ]),
    ...(toMobile
      ? [redis.zremrangebyscore(REDIS_KEYS.sessionMobiles(sessionId), "-inf", `(${Date.now() - MOBILE_STALE_MS}`)]
      : []),
  ]);
}

// Receive messages (dequeue): phones read their own queue, the Mac reads the session queue
export async function receiveMessages(
  sessionId: string,
  deviceType: DeviceType,
  limit: number = 10,
  deviceId?: string
): Promise<RelayMessage[]> {
  if (deviceType === "mobile" && !deviceId) return [];
  const queueKey = deviceType === "mobile"
    ? REDIS_KEYS.messagesForDevice(sessionId, deviceId!)
    : REDIS_KEYS.messagesMobile2PC(sessionId);

  // RPOP returns oldest messages first (one command for the whole batch)
  const batch = await getRedis().rpop<unknown[]>(queueKey, Math.max(1, limit));
  if (!Array.isArray(batch)) return [];
  return batch.map((data) => (typeof data === "string" ? JSON.parse(data) : data)) as RelayMessage[];
}

/** Like receiveMessages, but an empty queue waits up to [waitMs] for a send (see long-poll.ts). */
export async function receiveOrWait(
  sessionId: string,
  deviceType: DeviceType,
  limit: number,
  deviceId: string,
  waitMs: number,
  signal?: AbortSignal
): Promise<{ messages: RelayMessage[]; longPoll: boolean }> {
  const config = redisConfig();
  const queueKey = deviceType === "mobile"
    ? REDIS_KEYS.messagesForDevice(sessionId, deviceId)
    : REDIS_KEYS.messagesMobile2PC(sessionId);
  return longPoll(
    () => receiveMessages(sessionId, deviceType, limit, deviceId),
    config ? waitMs : 0,
    (onSubscribed) => waitForWake({ ...config!, channel: wakeChannel(queueKey), waitMs, onSubscribed, signal })
  );
}

export async function deleteSession(sessionId: string): Promise<void> {
  const redis = getRedis();
  const [stored, members] = await Promise.all([
    getSessionRecord(sessionId),
    redis.zrange<unknown[]>(REDIS_KEYS.sessionMobiles(sessionId), 0, -1),
  ]);
  const devices = new Set([...(stored?.mobileDeviceIds ?? []), ...(members ?? []).map(String)]);
  await redis.del(
    REDIS_KEYS.session(sessionId),
    REDIS_KEYS.sessionMobiles(sessionId),
    REDIS_KEYS.pcLastSeen(sessionId),
    REDIS_KEYS.messagesPC2Mobile(sessionId),
    REDIS_KEYS.messagesMobile2PC(sessionId),
    REDIS_KEYS.commandEvents(sessionId),
    REDIS_KEYS.pushSubscriptions(sessionId),
    ...[...devices].map((deviceId) => REDIS_KEYS.messagesForDevice(sessionId, deviceId))
  );
}

const MAX_COMMAND_EVENTS_PER_SESSION = 500;

export async function appendCommandEvent(
  sessionId: string,
  event: CommandEvent
): Promise<void> {
  const redis = getRedis();
  const key = REDIS_KEYS.commandEvents(sessionId);
  await Promise.all([
    redis.lpush(key, JSON.stringify(event)),
    redis.ltrim(key, 0, MAX_COMMAND_EVENTS_PER_SESSION - 1),
    redis.expire(key, TTL.session),
  ]);
}

/** Atomic security operations; never use destructive queue helpers for credentials. */
export async function securityOperation(action: string, key: string, value: unknown, ttl: number): Promise<any> {
  const redisKey = `security:v2:${key}`;
  const client = getRedis();
  if (action === "get") return client.get(redisKey);
  if (action === "put") return (await client.set(redisKey, value, { nx: true, ex: ttl })) === "OK";
  if (action === "delete") { await client.del(redisKey); return null; }
  if (action === "take") {
    const value = await client.eval<[], string | null>(
      "local v = redis.call('GET', KEYS[1]); redis.call('DEL', KEYS[1]); return v", [redisKey], []);
    return typeof value === "string" ? JSON.parse(value) : value;
  }
  if (action === "increment") return client.eval<[number], number>(
    "local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]); end; return n",
    [redisKey], [ttl]);
  throw new Error("Unsupported security operation");
}

/** A phone's Web Push subscription, and whether its app said it went to the background. */
export interface StoredPush {
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
  away: boolean;
}

export async function savePush(sessionId: string, deviceId: string, push: StoredPush, expiresAt: number): Promise<void> {
  const redis = getRedis();
  const key = REDIS_KEYS.pushSubscriptions(sessionId);
  await Promise.all([redis.hset(key, { [deviceId]: JSON.stringify(push) }), redis.pexpireat(key, expiresAt)]);
}

export async function getPush(sessionId: string, deviceId: string): Promise<StoredPush | null> {
  return parse<StoredPush>(await getRedis().hget(REDIS_KEYS.pushSubscriptions(sessionId), deviceId));
}

export async function removePush(sessionId: string, deviceId: string): Promise<void> {
  await getRedis().hdel(REDIS_KEYS.pushSubscriptions(sessionId), deviceId);
}

/** When each of [deviceIds] last polled (ms), or 0 if it is not in the session's live set. */
export async function lastSeenOf(sessionId: string, deviceIds: string[]): Promise<number[]> {
  if (!deviceIds.length) return [];
  const scores = await getRedis().zmscore(REDIS_KEYS.sessionMobiles(sessionId), deviceIds);
  return (scores ?? []).map((s) => Number(s) || 0);
}
