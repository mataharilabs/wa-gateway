# wa-gateway — Gateway WhatsApp (Baileys) untuk AsiaCommerce

Layanan Node 24/7 yang memegang koneksi WhatsApp (scan QR satu nomor) dan menjembatani WhatsApp
dengan CRM. **Tidak bisa jalan di Vercel** (butuh proses hidup terus + simpan sesi di disk) —
deploy di Railway (atau VPS/Docker). **Satu instance = satu nomor.**

## Endpoint (semua kecuali `/health` butuh header `Authorization: Bearer <GATEWAY_API_KEY>`)
| Method | Path          | Fungsi |
| ------ | ------------- | ------ |
| GET    | `/health`     | Cek hidup (tanpa auth) |
| GET    | `/status`     | `{ connected, phone, state }` |
| GET    | `/qr`         | `{ connected, qr }` — `qr` = PNG data URL untuk di-scan |
| POST   | `/send`       | body `{ to, message }` — kirim teks → `{ ok, to, id }` |
| POST   | `/send-media` | body `{ to, type, url, caption, filename }` — kirim media → `{ ok, to, id }` |
| POST   | `/logout`     | Putus & hapus sesi (untuk ganti nomor) |

`/send` kompatibel dengan pemakaian SSO lama (sekarang tambah field `id` = WhatsApp message id).

## Webhook ke CRM (Fase 1a)
Jika `WEBHOOK_URL` + `WEBHOOK_SECRET` diisi, gateway mengirim **POST JSON** ke `WEBHOOK_URL`
dengan header `X-Signature` = HMAC-SHA256(body, `WEBHOOK_SECRET`). Tiga bentuk event:

```jsonc
// pesan masuk / dari HP (grup & status diabaikan)
{ "event": "message", "id": "<wamid>", "from": "628…", "fromMe": false,
  "pushName": "Budi", "type": "text|image|document|audio|video",
  "body": "…", "mediaUrl": "https://… atau null", "mediaMime": "image/jpeg",
  "quotedId": "<wamid>|undefined", "timestamp": 1733… }

// perubahan status kirim (centang)
{ "event": "status", "id": "<wamid>", "status": "sent|delivered|read|failed" }

// koneksi
{ "event": "connection", "state": "connected|disconnected|qr_required" }
```

Retry 3× dengan backoff; bila tetap gagal event dicatat di log (CRM dedup via `external_id`).
Media masuk diunduh lalu diunggah ke R2/S3 (lihat `S3_*`); tanpa R2, pesan tetap diteruskan
dengan `mediaUrl: null` (teks & caption tetap sampai).

## Menjalankan lokal
```bash
npm install
cp .env.example .env      # isi GATEWAY_API_KEY (+ WEBHOOK_URL/SECRET, S3_* bila perlu)
npm start                 # http://localhost:8080
# cek QR: curl -H "Authorization: Bearer <KEY>" localhost:8080/qr
```

## Deploy ke Railway — satu instance per nomor
1. Railway → **New Project → Deploy from GitHub repo** → pilih `mataharilabs/wa-gateway` (pakai `Dockerfile`).
2. **Variables**:
   - `GATEWAY_API_KEY` — acak; dipakai CRM saat menambah nomor.
   - `WEBHOOK_URL` — `https://crm.asiacommerce.net/api/webhooks/baileys/<channelId>` (dari wizard CRM).
   - `WEBHOOK_SECRET` — secret per-channel (dari wizard CRM).
   - (opsional) `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_PUBLIC_BASE_URL` untuk media. R2: endpoint `https://<accountid>.r2.cloudflarestorage.com`, region `auto`.
3. **Volume** (WAJIB agar sesi tak hilang saat redeploy): Mount path `/data` (sesi di `DATA_DIR=/data/auth`).
4. Deploy → salin **public URL** → masukkan sebagai URL gateway di wizard "Tambah nomor" CRM, lalu scan QR.
5. **Nomor kedua?** Buat **project/instance Railway baru** dari repo yang sama dengan `GATEWAY_API_KEY`, `WEBHOOK_URL/SECRET`, dan Volume sendiri.

## Catatan
- Baileys **tidak resmi**; gunakan nomor khusus, hindari spam, patuhi kebijakan WhatsApp.
- Auto-reconnect saat koneksi putus; bila `logged out` sesi dihapus agar bisa scan ulang.
