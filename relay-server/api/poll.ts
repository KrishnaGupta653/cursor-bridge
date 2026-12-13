import { logUnexpected, withRelayAuth } from "../lib/relay-auth.js";
import type { Principal } from "../lib/relay-security.js";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { receiveOrWait, markSeen } from "../lib/store.js";
import { MAX_WAIT_MS } from "../lib/long-poll.js";
import { ApiResponse, RelayMessage } from "../lib/types.js";

async function handler(req: VercelRequest, res: VercelResponse, principal: Principal) {
  // CORS headers
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, X-Device-Id, X-Device-Type"
  );
  res.setHeader("Access-Control-Max-Age", "86400"); // 24 hours

  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(200, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-Device-Id, X-Device-Type",
      "Access-Control-Max-Age": "86400",
    });
    return res.end();
  }

  if (req.method !== "GET") {
    const response: ApiResponse = {
      success: false,
      error: "Method not allowed",
      timestamp: Date.now(),
    };
    return res.status(405).json(response);
  }

  try {
    // Session, device and role come from the credential (authorize rejects mismatching query values).
    const { sessionId, deviceId, role, expiresAt } = principal;
    const maxLimit = Math.min(parseInt(req.query.limit as string) || 10, 50);
    // `wait` (seconds): with an empty queue, answer when a message arrives or the wait runs out.
    const waitMs = Math.min(Math.max(Number(req.query.wait) || 0, 0) * 1000, MAX_WAIT_MS);
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    // Each poll refreshes this device's last-seen time (the Mac's liveness, a phone's delivery).
    const [{ messages, longPoll }] = await Promise.all([
      receiveOrWait(sessionId, role, maxLimit, deviceId, waitMs, gone.signal),
      markSeen(sessionId, deviceId, role, expiresAt),
    ]);
    if (gone.signal.aborted) return;

    // longPoll: this relay waits, so the client may poll again at once (older relays omit it).
    const response: ApiResponse<{ messages: RelayMessage[]; count: number; longPoll: boolean }> = {
      success: true,
      data: {
        messages,
        count: messages.length,
        longPoll,
      },
      timestamp: Date.now(),
    };

    return res.status(200).json(response);
  } catch (error) {
    logUnexpected(req, error, "RELAY_OPERATION_FAILED");
    const response: ApiResponse = {
      success: false,
      error: "Relay operation failed",
      timestamp: Date.now(),
    };
    return res.status(500).json(response);
  }
}

export default withRelayAuth(handler);
