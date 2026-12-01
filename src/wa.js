import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
} from "baileys";
import QRCode from "qrcode";
import pino from "pino";

const DATA_DIR = process.env.DATA_DIR || "./data/auth";
const logger = pino({ level: process.env.LOG_LEVEL || "warn" });

// State koneksi disimpan di memori proses (proses ini WAJIB hidup 24 jam).
const state = {
  sock: null,
  connected: false,
  phone: null,
  qrPng: null, // data URL PNG QR terbaru (null bila sudah tersambung)
  starting: false,
  retries: 0, // jumlah gagal sambung ulang beruntun (reset saat "open")
  startFails: 0, // jumlah gagal start() beruntun (reset saat sukses)
};

function normalizeJid(to) {
  let d = String(to).replace(/\D/g, "");
  if (d.startsWith("0")) d = "62" + d.slice(1);
  else if (d.startsWith("8")) d = "62" + d;
  return `${d}@s.whatsapp.net`;
}

// Ambil versi WhatsApp Web LANGSUNG dari sw.js. Lebih mutakhir daripada
// fetchLatestBaileysVersion() yang membaca file versi di GitHub Baileys — versi
// usang dari situ memicu WA menolak koneksi (close 405) → QR tak pernah terbit.
// Ref: WhiskeySockets/Baileys#2943.
async function fetchWaWebVersion() {
  const res = await fetch("https://web.whatsapp.com/sw.js", {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      Accept: "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      "Service-Worker": "script",
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "same-origin",
      "Sec-Fetch-Dest": "serviceworker",
    },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`sw.js HTTP ${res.status}`);
  const text = await res.text();
  const m = text.match(/client_revision\D+(\d+)/);
  if (!m) throw new Error("client_revision tidak ditemukan di sw.js");
  return [2, 3000, Number(m[1])];
}

// Versi WA Web: utamakan dari sw.js, fallback ke file versi Baileys.
async function resolveWaVersion() {
  try {
    const version = await fetchWaWebVersion();
    logger.warn(`WA Web version (sw.js): ${version.join(".")}`);
    return version;
  } catch (e1) {
    logger.warn(`sw.js gagal (${e1?.message || e1}); fallback ke Baileys`);
    try {
      const { version } = await fetchLatestBaileysVersion();
      logger.warn(
        `WA Web version (baileys): ${Array.isArray(version) ? version.join(".") : version}`
      );
      return version;
    } catch (e2) {
      logger.warn(`Gagal ambil versi WA: ${e2?.message || e2}`);
      return undefined; // Baileys pakai default bawaan
    }
  }
}

export async function start() {
  if (state.starting) return;
  state.starting = true;
  try {
    mkdirSync(DATA_DIR, { recursive: true });

    const { state: authState, saveCreds } = await useMultiFileAuthState(DATA_DIR);

    // WAJIB: pakai versi WhatsApp Web terbaru (dari sw.js). Versi usang → 405.
    const version = await resolveWaVersion();

    const sock = makeWASocket({
      version,
      auth: authState,
      logger,
      printQRInTerminal: false,
      browser: Browsers.appropriate("Chrome"),
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });
    state.sock = sock;
    state.startFails = 0;

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        // Tersedia QR pairing baru → render ke PNG untuk ditampilkan SSO.
        try {
          state.qrPng = await QRCode.toDataURL(qr, { margin: 1, width: 300 });
        } catch {
          state.qrPng = null;
        }
      }

      if (connection === "open") {
        state.connected = true;
        state.qrPng = null;
        state.retries = 0;
        state.phone = sock.user?.id ? sock.user.id.split(":")[0] : null;
        logger.warn(`WA tersambung sebagai ${state.phone}`);
      }

      if (connection === "close") {
        state.connected = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        // Hanya 401 (logout) / 403 (diblokir) yang menandakan sesi tak valid →
        // bersihkan agar scan ulang (QR baru). Kode lain (mis. 405/428/515)
        // transient → JANGAN hapus kredensial (nanti paksa scan ulang sia-sia).
        const invalidSession =
          code === DisconnectReason.loggedOut || code === 403;
        state.retries += 1;
        logger.warn(
          `WA terputus (code=${code}) invalidSession=${invalidSession} retries=${state.retries}`
        );
        if (invalidSession) {
          await rm(DATA_DIR, { recursive: true, force: true }).catch(() => {});
          state.phone = null;
          state.qrPng = null;
          state.retries = 0;
          start();
        } else {
          // Backoff eksponensial (maks 60 dtk). Reconnect terlalu agresif bisa
          // memicu penolakan WhatsApp (close 405) — beri jeda agar block mereda.
          const delay = Math.min(60000, 2000 * 2 ** Math.min(state.retries - 1, 5));
          logger.warn(`Sambung ulang dalam ${Math.round(delay / 1000)} dtk…`);
          setTimeout(() => start(), delay);
        }
      }
    });
  } catch (e) {
    // Gagal memulai (mis. file kredensial rusak). JANGAN biarkan state.starting
    // macet — itu yang bikin gateway nyangkut "connecting" selamanya & logout pun
    // tak bisa memulihkan. Reset, coba lagi; setelah beberapa gagal, bersihkan
    // sesi agar mulai bersih (QR baru).
    state.startFails = (state.startFails || 0) + 1;
    logger.error(`Gagal start WA (${state.startFails}): ${e?.message || e}`);
    if (state.startFails >= 3) {
      await rm(DATA_DIR, { recursive: true, force: true }).catch(() => {});
      state.startFails = 0;
    }
    setTimeout(() => start(), 3000);
  } finally {
    state.starting = false;
  }
}

export function getStatus() {
  return {
    connected: state.connected,
    phone: state.phone,
    state: state.connected ? "open" : state.qrPng ? "qr" : "connecting",
  };
}

export function getQr() {
  return { connected: state.connected, qr: state.connected ? null : state.qrPng };
}

export async function sendText(to, message) {
  if (!state.sock || !state.connected) {
    throw new Error("WhatsApp belum tersambung");
  }
  // Bila sudah berupa JID (mis. grup ...@g.us), pakai apa adanya; selain itu normalisasi nomor.
  const jid = String(to).includes("@") ? String(to) : normalizeJid(to);
  await state.sock.sendMessage(jid, { text: message });
  return { to: jid };
}

export async function listGroups() {
  if (!state.sock || !state.connected) {
    throw new Error("WhatsApp belum tersambung");
  }
  const map = await state.sock.groupFetchAllParticipating();
  return Object.values(map).map((g) => ({ id: g.id, subject: g.subject }));
}

export async function logout() {
  try {
    if (state.sock) await state.sock.logout();
  } catch {
    /* ignore */
  }
  await rm(DATA_DIR, { recursive: true, force: true }).catch(() => {});
  state.connected = false;
  state.phone = null;
  state.qrPng = null;
  state.sock = null;
  setTimeout(() => start(), 1000);
  return { ok: true };
}
