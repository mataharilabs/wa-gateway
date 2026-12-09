import crypto from "node:crypto";
import pino from "pino";

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });

// Per-instance (per-number): WEBHOOK_URL points at the CRM channel endpoint
// (/api/webhooks/baileys/{channelId}), WEBHOOK_SECRET is that channel's secret.
const WEBHOOK_URL = process.env.WEBHOOK_URL || "";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";

export function sign(body, secret = WEBHOOK_SECRET) {
  return crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

export function webhookConfigured() {
  return Boolean(WEBHOOK_URL && WEBHOOK_SECRET);
}

// POST an event to the CRM with an X-Signature HMAC. Retries 3x with backoff;
// logs and drops if it still fails (the CRM dedupes by external id anyway).
export async function postWebhook(event) {
  if (!webhookConfigured()) {
    logger.warn("WEBHOOK_URL/WEBHOOK_SECRET belum diset; event dilewati");
    return false;
  }
  const body = JSON.stringify(event);
  const signature = sign(body);

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Signature": signature },
        body,
      });
      if (res.ok) return true;
      logger.warn(`Webhook HTTP ${res.status} (percobaan ${attempt}/3)`);
    } catch (e) {
      logger.warn(`Webhook gagal (percobaan ${attempt}/3): ${e?.message || e}`);
    }
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
    }
  }
  logger.error(`Webhook gagal setelah 3 percobaan; event '${event?.event}' hilang`);
  return false;
}
