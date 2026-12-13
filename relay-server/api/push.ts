import { withRelayAuth } from "../lib/relay-auth.js";
import { SecurityError } from "../lib/relay-security.js";
import { getPush, removePush, savePush } from "../lib/store.js";
import { validSubscription, vapid } from "../lib/push.js";

/**
 * A phone's notifications. GET: the key to subscribe with (null when push is off on this relay).
 * POST action: "subscribe" with the browser's subscription, "unsubscribe", or "away" / "here"
 * when the app goes to the background or comes back.
 */
export default withRelayAuth(async (req, res, principal) => {
  const { sessionId, deviceId, expiresAt } = principal;
  if (req.method === "GET") {
    const keys = vapid();
    const push = keys ? await getPush(sessionId, deviceId) : null;
    return res.status(200).json({ success: true, data: { publicKey: keys?.publicKey ?? null, subscribed: !!push } });
  }
  if (req.method !== "POST") throw new SecurityError(405, "METHOD_NOT_ALLOWED");
  const action = req.body?.action;
  if (action === "unsubscribe") {
    await removePush(sessionId, deviceId);
    return res.status(200).json({ success: true });
  }
  if (!vapid()) return res.status(503).json({ success: false, errorCode: "PUSH_NOT_CONFIGURED", error: "Notifications are not set up on this relay" });
  if (action === "subscribe") {
    const subscription = validSubscription(req.body?.subscription);
    if (!subscription) throw new SecurityError(400, "INVALID_SUBSCRIPTION");
    await savePush(sessionId, deviceId, { subscription, away: false }, expiresAt);
    return res.status(200).json({ success: true });
  }
  if (action === "away" || action === "here") {
    const push = await getPush(sessionId, deviceId);
    if (push && push.away !== (action === "away")) await savePush(sessionId, deviceId, { ...push, away: action === "away" }, expiresAt);
    return res.status(200).json({ success: true, data: { subscribed: !!push } });
  }
  throw new SecurityError(400, "INVALID_ACTION");
}, "mobile");
