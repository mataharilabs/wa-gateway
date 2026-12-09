import { downloadMediaMessage } from "baileys";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import pino from "pino";

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });

const {
  S3_ENDPOINT,
  S3_REGION,
  S3_BUCKET,
  S3_ACCESS_KEY_ID,
  S3_SECRET_ACCESS_KEY,
  S3_PUBLIC_BASE_URL,
} = process.env;

// S3/R2 is optional. Without it, incoming media is forwarded as metadata only
// (type/mime/caption) and mediaUrl is null — text still works end to end.
const s3 =
  S3_BUCKET && S3_ACCESS_KEY_ID && S3_SECRET_ACCESS_KEY
    ? new S3Client({
        region: S3_REGION || "auto",
        endpoint: S3_ENDPOINT || undefined,
        credentials: { accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY },
        forcePathStyle: Boolean(S3_ENDPOINT),
      })
    : null;

export function s3Enabled() {
  return Boolean(s3);
}

function mediaNode(message) {
  if (!message) return null;
  return (
    message.imageMessage ||
    message.videoMessage ||
    message.documentMessage ||
    message.audioMessage ||
    message.stickerMessage ||
    null
  );
}

/**
 * Download an incoming media message and (if S3 is configured) upload it,
 * returning a public URL. Returns { url, mime } — url is null when S3 is off or
 * the download fails, so the caller still forwards the message.
 */
export async function downloadAndStore(sock, msg) {
  const node = mediaNode(msg.message);
  const mime = node?.mimetype || "application/octet-stream";

  if (!s3) return { url: null, mime };

  try {
    const buffer = await downloadMediaMessage(
      msg,
      "buffer",
      {},
      { logger, reuploadRequest: sock.updateMediaMessage },
    );
    const ext = (mime.split("/")[1] || "bin").split(";")[0];
    const key = `wa/${Date.now()}-${msg.key.id}.${ext}`;
    await s3.send(
      new PutObjectCommand({ Bucket: S3_BUCKET, Key: key, Body: buffer, ContentType: mime }),
    );
    const url = S3_PUBLIC_BASE_URL
      ? `${S3_PUBLIC_BASE_URL.replace(/\/$/, "")}/${key}`
      : key;
    return { url, mime, key };
  } catch (e) {
    logger.warn(`Gagal unduh/upload media: ${e?.message || e}`);
    return { url: null, mime };
  }
}

/** Fetch an outbound media URL into a buffer for sending via Baileys. */
export async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Gagal ambil media: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
