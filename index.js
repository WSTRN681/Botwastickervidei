// language: JavaScript (ES Module), file: index.js, runtime: Node.js + FFmpeg + yt-dlp + libwebp
import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    downloadMediaMessage,
    fetchLatestBaileysVersion,
    prepareWAMessageMedia,
    generateWAMessageFromContent,
    proto,
    Browsers
} from '@whiskeysockets/baileys';
import pino from 'pino';
import ffmpeg from 'fluent-ffmpeg';
import yts from 'yt-search';
import fs from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';

const ytSearch = yts.default || yts;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEDULES_PATH = path.join(__dirname, 'schedules.json');
const SETTINGS_PATH = path.join(__dirname, 'settings.json');
const MEDIA_CACHE_PATH = path.join(__dirname, 'media_cache.json');
const SESSION_PATH = path.join(__dirname, 'auth_session');

// === PATCH PROTOBUF STATIC ENCODER ===
try {
    const StickerMsg = proto.Message.StickerMessage;
    const AudioMsg = proto.Message.AudioMessage;

    if (StickerMsg && AudioMsg && !StickerMsg._audioPatched) {
        const origFromObject = StickerMsg.fromObject.bind(StickerMsg);
        const origEncode = StickerMsg.encode.bind(StickerMsg);

        StickerMsg.fromObject = function (obj) {
            const msg = origFromObject(obj);
            if (obj && obj.audioMessage) {
                msg.audioMessage = AudioMsg.fromObject(obj.audioMessage);
            }
            return msg;
        };

        StickerMsg.encode = function (message, writer) {
            const w = origEncode(message, writer);
            if (message && message.audioMessage) {
                const audioBytes = AudioMsg.encode(message.audioMessage).finish();
                w.uint32((26 << 3) | 2).bytes(audioBytes);
            }
            return w;
        };

        let CachedProtoReader = null;
        const standardStickerWire2 = new Set([1, 2, 3, 4, 5, 8, 12, 16, 17]);
        const origDecode = StickerMsg.decode.bind(StickerMsg);
        StickerMsg.decode = function (reader, length) {
            const isRawBytes = reader instanceof Uint8Array;
            if (!isRawBytes && reader && reader.constructor) {
                CachedProtoReader = reader.constructor;
            }
            const startPos = isRawBytes ? 0 : reader.pos;
            const msg = origDecode(reader, length);
            try {
                const buf = isRawBytes ? reader : reader.buf;
                const endPos = isRawBytes ? (length === undefined ? reader.length : length) : reader.pos;
                const ScanReader = isRawBytes ? CachedProtoReader : reader.constructor;
                const seenFields = [];
                if (buf && endPos > startPos && ScanReader) {
                    const scanReader = new ScanReader(buf.subarray(startPos, endPos));
                    while (scanReader.pos < scanReader.len) {
                        const tag = scanReader.uint32();
                        const fieldNo = tag >>> 3;
                        const wireType = tag & 7;
                        seenFields.push(`${fieldNo}:${wireType}`);
                        if (wireType === 2 && !standardStickerWire2.has(fieldNo)) {
                            const subLen = scanReader.uint32();
                            const subEnd = scanReader.pos + subLen;
                            try {
                                const candidate = AudioMsg.decode(scanReader, subLen);
                                if (fieldNo === 26 || (candidate && candidate.mediaKey && (candidate.url || candidate.directPath))) {
                                    msg.audioMessage = candidate;
                                }
                            } catch {}
                            scanReader.pos = subEnd;
                        } else {
                            scanReader.skipType(wireType);
                        }
                    }
                }
                if (seenFields.length > 0) {
                    console.log('[STICKER PROTO FIELDS]', seenFields.join(', '), '| audioFound:', Boolean(msg.audioMessage));
                }
            } catch {}
            return msg;
        };

        const origToObject = StickerMsg.toObject.bind(StickerMsg);
        StickerMsg.toObject = function (message, options) {
            const obj = origToObject(message, options);
            if (message && message.audioMessage) {
                obj.audioMessage = AudioMsg.toObject(message.audioMessage, options);
            }
            return obj;
        };

        StickerMsg._audioPatched = true;
        console.log('[INFO] Binary Encoder StickerMessage.audioMessage (Field 26) berhasil di-patch!');
    }
} catch (e) {
    console.log('[WARN] Gagal patch Protobuf:', e.message);
}

// === MANAJEMEN MODE BOT (.admin / .public) ===
function loadSettings() {
    try {
        if (!fs.existsSync(SETTINGS_PATH)) {
            const init = { adminOnly: false };
            fs.writeFileSync(SETTINGS_PATH, JSON.stringify(init, null, 2));
            return init;
        }
        const parsed = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
        return { adminOnly: Boolean(parsed?.adminOnly) };
    } catch {
        return { adminOnly: false };
    }
}

function saveSettings(data) {
    try {
        fs.writeFileSync(SETTINGS_PATH, JSON.stringify(data, null, 2));
    } catch {}
}

let botSettings = loadSettings();

// === CACHE METADATA MEDIA & SESI INTERAKTIF (.lagu / .dl) ===
const mediaStore = new Map();
const botSentIds = new Set();
const interactiveSessions = new Map();
const INTERACTIVE_SESSION_TTL_MS = 2 * 60 * 1000;

function loadMediaStore() {
    try {
        if (!fs.existsSync(MEDIA_CACHE_PATH)) return;
        const entries = JSON.parse(fs.readFileSync(MEDIA_CACHE_PATH, 'utf8'));
        if (Array.isArray(entries)) {
            for (const [id, val] of entries) {
                if (id && val) mediaStore.set(id, val);
            }
        }
    } catch {}
}

function saveMediaStore() {
    try {
        const entries = Array.from(mediaStore.entries()).slice(-300);
        mediaStore.clear();
        for (const [k, v] of entries) mediaStore.set(k, v);
        fs.writeFileSync(MEDIA_CACHE_PATH, JSON.stringify(entries, null, 2));
    } catch {}
}

loadMediaStore();

function trackBotSentId(id) {
    if (!id) return;
    botSentIds.add(id);
    if (botSentIds.size > 400) {
        const first = botSentIds.values().next().value;
        botSentIds.delete(first);
    }
}

function unwrapMessageContainer(rawMsg) {
    if (!rawMsg) return null;
    let m = rawMsg;
    for (let i = 0; i < 6; i++) {
        if (m?.ephemeralMessage?.message) {
            m = m.ephemeralMessage.message;
        } else if (m?.viewOnceMessage?.message) {
            m = m.viewOnceMessage.message;
        } else if (m?.viewOnceMessageV2?.message) {
            m = m.viewOnceMessageV2.message;
        } else if (m?.viewOnceMessageV2Extension?.message) {
            m = m.viewOnceMessageV2Extension.message;
        } else if (m?.documentWithCaptionMessage?.message) {
            m = m.documentWithCaptionMessage.message;
        } else {
            break;
        }
    }
    return m;
}

function getContextInfo(unwrappedMsg) {
    if (!unwrappedMsg) return null;
    return (
        unwrappedMsg.extendedTextMessage?.contextInfo ||
        unwrappedMsg.imageMessage?.contextInfo ||
        unwrappedMsg.videoMessage?.contextInfo ||
        unwrappedMsg.audioMessage?.contextInfo ||
        unwrappedMsg.stickerMessage?.contextInfo ||
        unwrappedMsg.documentMessage?.contextInfo ||
        null
    );
}

function extractMediaFromUnwrapped(unwrappedMsg) {
    if (!unwrappedMsg) return null;
    const validTypes = ['imageMessage', 'videoMessage', 'stickerMessage', 'audioMessage'];
    for (const t of validTypes) {
        if (unwrappedMsg[t]) {
            return { type: t, mediaData: unwrappedMsg[t] };
        }
    }
    if (unwrappedMsg.documentMessage) {
        const mime = unwrappedMsg.documentMessage.mimetype || '';
        if (mime.startsWith('image/')) {
            return { type: 'imageMessage', mediaData: unwrappedMsg.documentMessage };
        }
        if (mime.startsWith('video/')) {
            return { type: 'videoMessage', mediaData: unwrappedMsg.documentMessage };
        }
        if (mime.startsWith('audio/')) {
            return { type: 'audioMessage', mediaData: unwrappedMsg.documentMessage };
        }
    }
    return null;
}

function rememberMediaMessage(waMsg, skipDiskSave = false) {
    try {
        const id = waMsg?.key?.id;
        if (!id || !waMsg?.message) return false;
        const unwrapped = unwrapMessageContainer(waMsg.message);
        const extracted = extractMediaFromUnwrapped(unwrapped);
        if (extracted && (extracted.mediaData?.url || extracted.mediaData?.directPath)) {
            const existing = mediaStore.get(id);
            if (existing?.mediaData?.audioMessage && !extracted.mediaData.audioMessage) {
                extracted.mediaData.audioMessage = existing.mediaData.audioMessage;
            }
            mediaStore.set(id, {
                type: extracted.type,
                mediaData: extracted.mediaData,
                key: waMsg.key
            });
            if (!skipDiskSave) saveMediaStore();
            return true;
        }
    } catch {}
    return false;
}

async function safeDownloadMedia(sock, targetInfo) {
    const media = targetInfo.mediaData;
    if (!media?.url && !media?.directPath) {
        throw new Error(
            'Media lama di Self-Chat tidak lagi menyimpan link unduhan WhatsApp. Kirim ulang medianya (atau teruskan ulang), lalu balas dengan perintahnya.'
        );
    }

    const clonedMedia = { ...media };
    if (!clonedMedia.url && clonedMedia.directPath) {
        clonedMedia.url = `https://mmg.whatsapp.net${clonedMedia.directPath}`;
    }
const msgForDownload = {
        key: targetInfo.key,
        message: { [targetInfo.type]: clonedMedia }
    };

    return await downloadMediaMessage(
        msgForDownload,
        'buffer',
        {},
        {
            logger: pino({ level: 'silent' }),
            reuploadRequest: sock.updateMediaMessage
        }
    );
}

// === MANAJEMEN SCHEDULES.JSON ===
function loadSchedules() {
    try {
        if (!fs.existsSync(SCHEDULES_PATH)) {
            fs.writeFileSync(SCHEDULES_PATH, JSON.stringify([], null, 2));
            return [];
        }
        const data = JSON.parse(fs.readFileSync(SCHEDULES_PATH, 'utf8'));
        return Array.isArray(data) ? data : [];
    } catch (err) {
        return [];
    }
}

function saveSchedules(list) {
    fs.writeFileSync(SCHEDULES_PATH, JSON.stringify(list, null, 2));
}

let schedules = loadSchedules();
let activeSock = null;
let isSchedulerTickRunning = false;

function normalizePhoneNumber(rawInput) {
    let digits = String(rawInput || '').replace(/[^0-9]/g, '');
    if (!digits) return '';
    if (digits.startsWith('0')) digits = '62' + digits.slice(1);
    return digits;
}

function parseJadwalInput(rawText) {
    const hasFormLabels = /(nomor|nama|waktu|tanggal|waktu\/tanggal|jam|pesan)\s*:/i.test(rawText);

    if (hasFormLabels) {
        const lines = rawText.split(/\r?\n/);
        const data = { nomor: '', waktu: '', jumlah: '1', pesan: '' };
        let currentField = null;
        const messageLines = [];

        for (const line of lines) {
            const trimmed = line.trim();
            if (/^_?keterangan\s*:/i.test(trimmed) || /^•/.test(trimmed)) {
                currentField = null;
                continue;
            }
            if (/^(nomor|nama)\s*:/i.test(trimmed)) {
                currentField = 'nomor';
                data.nomor = trimmed.replace(/^(nomor|nama)\s*:/i, '').trim();
            } else if (/^(waktu|tanggal|waktu\/tanggal|jam)\s*:/i.test(trimmed)) {
                currentField = 'waktu';
                data.waktu = trimmed.replace(/^(waktu|tanggal|waktu\/tanggal|jam)\s*:/i, '').trim();
            } else if (/^jumlah\s*:/i.test(trimmed)) {
                currentField = 'jumlah';
                data.jumlah = trimmed.replace(/^jumlah\s*:/i, '').trim() || '1';
            } else if (/^pesan\s*:/i.test(trimmed)) {
                currentField = 'pesan';
                const firstMsgLine = line.replace(/^\s*pesan\s*:\s*/i, '');
                if (firstMsgLine.trim() !== '') messageLines.push(firstMsgLine);
            } else if (currentField === 'pesan') {
                messageLines.push(line);
            }
        }
        data.pesan = messageLines.join('\n').trim();
        return data;
    }

    const separator = rawText.includes('|') ? '|' : ',';
    const segs = rawText.split(separator).map((s) => s.trim());

    if (segs.length >= 4) {
        return {
            nomor: segs[0] || '',
            waktu: segs[1] || '',
            jumlah: segs[2] || '1',
            pesan: segs.slice(3).join(separator === ',' ? ', ' : ' | ').trim()
        };
    }

    if (segs.length === 3) {
        return { nomor: segs[0] || '', waktu: segs[1] || '', jumlah: '1', pesan: segs[2] || '' };
    }

    return { nomor: '', waktu: '', jumlah: '1', pesan: '' };
}

function getWibParts(timestamp = Date.now()) {
    const dtf = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });
    const parts = dtf.formatToParts(new Date(timestamp));
    const map = {};
    for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = p.value;
    }
    return map;
}

function formatWib(timestamp = Date.now()) {
    const p = getWibParts(timestamp);
    return `${p.day}-${p.month}-${p.year} ${p.hour}:${p.minute}:${p.second} WIB`;
}

function formatCountdown(ms) {
    if (ms <= 0) return 'Segera diproses...';
    const totalSec = Math.floor(ms / 1000);
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    const chunks = [];
    if (days > 0) chunks.push(`${days} hari`);
    if (hours > 0) chunks.push(`${hours} jam`);
    if (mins > 0) chunks.push(`${mins} menit`);
    if (secs > 0 || chunks.length === 0) chunks.push(`${secs} detik`);
    return chunks.join(' ');
}

function parseScheduleTime(input) {
    const clean = input.trim().toLowerCase();
    const now = Date.now();

    const relMatch = clean.match(/^\+(\d+)([smh])$/);
    if (relMatch) {
        const val = Number(relMatch[1]);
        const unit = relMatch[2];
        if (val <= 0) return null;
        const mult = unit === 's' ? 1000 : unit === 'm' ? 60000 : 3600000;
        return now + val * mult;
    }

    const timeOnlyMatch = clean.match(/^(\d{1,2}):(\d{2})$/);
    if (timeOnlyMatch) {
        const hh = Number(timeOnlyMatch[1]);
        const mm = Number(timeOnlyMatch[2]);
        if (hh > 23 || mm > 59) return null;

        const p = getWibParts(now);
        const isoStr = `${p.year}-${p.month}-${p.day}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+07:00`;
        let targetTs = Date.parse(isoStr);
        if (targetTs <= now) targetTs += 24 * 60 * 60 * 1000;
        return targetTs;
    }

    const fullMatch = clean.match(/^(\d{1,2})-(\d{1,2})-(\d{4})\s+(\d{1,2}):(\d{2})$/);
    if (fullMatch) {
        const dd = String(fullMatch[1]).padStart(2, '0');
        const mo = String(fullMatch[2]).padStart(2, '0');
        const yyyy = fullMatch[3];
        const hh = String(fullMatch[4]).padStart(2, '0');
        const mm = String(fullMatch[5]).padStart(2, '0');
        if (Number(hh) > 23 || Number(mm) > 59 || Number(mo) > 12 || Number(dd) > 31) return null;

        const isoStr = `${yyyy}-${mo}-${dd}T${hh}:${mm}:00+07:00`;
        const targetTs = Date.parse(isoStr);
        if (Number.isNaN(targetTs) || targetTs <= now) return null;
        return targetTs;
    }

    return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

setInterval(async () => {
    if (!activeSock || isSchedulerTickRunning) return;
    const now = Date.now();
    const dueJobs = schedules.filter((j) => j.status === 'ACTIVE' && j.nextRunAt <= now);
    if (dueJobs.length === 0) return;

    isSchedulerTickRunning = true;
    try {
        for (const job of dueJobs) {
            if (job.status !== 'ACTIVE') continue;
            try {
                await activeSock.sendPresenceUpdate('composing', job.targetJid);
                await sleep(1200);
                const sent = await activeSock.sendMessage(job.targetJid, { text: job.message });
                trackBotSentId(sent?.key?.id);
                await activeSock.sendPresenceUpdate('paused', job.targetJid);

                job.sentCount += 1;
                const sentTime = formatWib(Date.now());
                job.logs.push(`${sentTime} - Terkirim (${job.sentCount}/${job.totalCount})`);

                if (job.sentCount >= job.totalCount) {
                    job.status = 'COMPLETED';
                    job.completedAt = sentTime;
                    saveSchedules(schedules);
                    if (job.notifyJid) {
                        const notif = await activeSock.sendMessage(job.notifyJid, {
                            text: `✅ *Jadwal #${job.id} Selesai*\nNomor: ${job.targetLabel}\nTerkirim: *${job.sentCount}/${job.totalCount} pesan*\nSelesai pada: ${sentTime}`
                        });
                        trackBotSentId(notif?.key?.id);
                    }
                } else {
                    job.nextRunAt = Date.now() + job.intervalSec * 1000;
                    saveSchedules(schedules);
                }
            } catch (err) {
                job.status = 'FAILED';
                job.logs.push(`${formatWib(Date.now())} - Gagal: ${err.message}`);
                saveSchedules(schedules);
                if (job.notifyJid) {
                    const notif = await activeSock.sendMessage(job.notifyJid, {
                        text: `❌ *Jadwal #${job.id} Gagal*\nNomor: ${job.targetLabel}\nAlasan: ${err.message}`
                    });
                    trackBotSentId(notif?.key?.id);
                }
            }
        }
    } finally {
        isSchedulerTickRunning = false;
    }
}, 1000);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const question = (text) => new Promise((resolve) => rl.question(text, resolve));

// === PENGUAT LOUDNESS SPEAKER PONSEL (TRUE-PEAK SAFE -1.3 dBFS) ===
const DEFAULT_SA_NORMALIZER = [
    'highpass=f=150',
    'equalizer=f=1800:t=q:w=1.1:g=3.5',
    'equalizer=f=3200:t=q:w=1.2:g=3.0',
    'dynaudnorm=f=100:g=11:p=0.85:m=10',
    'alimiter=limit=0.85:attack=2:release=40'
].join(',');

function buildLoudnessBoostFilter(boostDb, label) {
    const clampedDb = Math.min(24, Math.max(2, boostDb));
    const filter = [
        'highpass=f=170',
        'equalizer=f=1800:t=q:w=1.1:g=4.5',
        'equalizer=f=3200:t=q:w=1.2:g=4.0',
        'dynaudnorm=f=100:g=11:p=0.85:m=14',
        `acompressor=threshold=-22dB:ratio=5:attack=5:release=50:makeup=${clampedDb.toFixed(1)}dB`,
        'alimiter=limit=0.86:attack=2:release=40'
    ].join(',');
    return { filter, label };
}

function buildBoostOrCutFilter(mult, label) {
    if (mult > 1) {
        const boostDb = 20 * Math.log10(mult);
        return buildLoudnessBoostFilter(boostDb, label);
    }
    return { filter: `volume=${mult}`, label };
}

function parseVolumeToken(token) {
    if (!token) return null;
    if (token === 'max' || token === 'maks' || token === 'full') {
        return buildLoudnessBoostFilter(22, 'MAX (+22dB)');
    }
    const dbMatch = token.match(/^([+-]?\d+(?:\.\d+)?)db$/);
    if (dbMatch) {
        const rawDb = Number(dbMatch[1]);
        if (rawDb > 0) {
            return buildLoudnessBoostFilter(rawDb, `+${Math.min(24, rawDb)}dB`);
        }
        const clampedDb = Math.max(-30, rawDb);
        return { filter: `volume=${clampedDb}dB`, label: `${clampedDb}dB` };
    }
    const pctMatch = token.match(/^(\d+(?:\.\d+)?)%$/);
    if (pctMatch) {
        const mult = Math.max(0.1, Math.min(10, Number(pctMatch[1]) / 100));
        return buildBoostOrCutFilter(mult, `${Math.round(mult * 100)}%`);
    }
    const multMatch = token.match(/^(\d+(?:\.\d+)?)x?$/);
    if (multMatch) {
        const mult = Math.max(0.1, Math.min(10, Number(multMatch[1])));
        return buildBoostOrCutFilter(mult, `${mult}x`);
    }
    return null;
}

// === RANTAI ATEMPO SINKRON UNTUK .speed (0.25x - 4.0x) ===
function buildAtempoChain(speed) {
    let s = Math.min(4.0, Math.max(0.25, speed));
    const filters = [];
    while (s > 2.0001) {
        filters.push('atempo=2.0');
        s /= 2.0;
    }
    while (s < 0.4999) {
        filters.push('atempo=0.5');
        s /= 0.5;
    }
    filters.push(`atempo=${s.toFixed(4)}`);
    return filters.join(',');
}

// === PENGUBAH SUARA (EFEK AUDIO + RASIO KECEPATAN VIDEO SINKRON) ===
function parseVoiceEffect(token) {
    const key = (token || '').toLowerCase();
    switch (key) {
        case 'bass':
        case 'bassboost':
            return {
                name: 'bass',
                label: 'Bass Boost',
                filter: 'bass=g=14:f=110:w=0.6,equalizer=f=2200:t=q:w=1.2:g=2.5',
                speedRatio: 1.0
            };
        case 'tupai':
        case 'chipmunk':
            return {
                name: 'tupai',
                label: 'Tupai (Chipmunk)',
                filter: 'asetrate=48000*1.35,aresample=48000',
                speedRatio: 1.35
            };
        case 'slow':
        case 'lambat':
            return {
                name: 'slow',
                label: 'Slow (Berat)',
                filter: 'asetrate=48000*0.8,aresample=48000',
                speedRatio: 0.8
            };
        case 'gema':
        case 'echo':
            return {
                name: 'gema',
                label: 'Gema (Echo)',
                filter: 'aecho=0.8:0.88:260:0.45',
                speedRatio: 1.0
            };
        case 'robot':
            return {
                name: 'robot',
                label: 'Robot',
                filter: 'vibrato=f=35:d=0.6,aecho=0.8:0.85:25:0.45,highpass=f=300,lowpass=f=3200',
                speedRatio: 1.0
            };
        default:
            return null;
    }
}

function composeAudioFilterChain({ effectObj = null, volumeFilter = null, useDefaultLoud = false }) {
    const chain = [];
    if (effectObj?.filter) {
        chain.push(effectObj.filter);
    }
    if (volumeFilter) {
        chain.push(volumeFilter);
    } else if (useDefaultLoud) {
        chain.push(DEFAULT_SA_NORMALIZER);
    } else if (effectObj) {
        chain.push('alimiter=limit=0.86:attack=2:release=40');
    }
    return chain.length > 0 ? chain.join(',') : null;
}

// === PARSER WAKTU POTONG (DETIK ATAU MENIT:DETIK) ===
function parseTimeSeconds(token) {
    if (!token) return null;
    const clean = token.toLowerCase().replace(/s$/, '');
    if (/^\d+(?:\.\d+)?$/.test(clean)) {
        const val = Number(clean);
        return Number.isFinite(val) && val >= 0 ? val : null;
    }
    const parts = clean.split(':');
    if (parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+(?:\.\d+)?$/.test(parts[1])) {
        return Number(parts[0]) * 60 + Number(parts[1]);
    }
    if (parts.length === 3 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1]) && /^\d+(?:\.\d+)?$/.test(parts[2])) {
        return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
    }
    return null;
}

function parseStickerArgs(argsArray) {
    const validModes = ['tengah', 'center', 'crop', 'atas', 'top', 'bawah', 'bottom', 'kiri', 'left', 'kanan', 'right'];
    let cropMode = 'auto';
    let volumeFilter = null;
    let volumeLabel = null;
    let effectObj = null;
    let cutStart = null;
    let cutDuration = null;

    for (let i = 0; i < argsArray.length; i++) {
        const arg = argsArray[i].toLowerCase();
        if (validModes.includes(arg)) {
            cropMode = arg;
            continue;
        }
        if (arg === 'vol' || arg === 'volume') {
            const parsed = parseVolumeToken((argsArray[i + 1] || '').toLowerCase());
            if (parsed) {
                volumeFilter = parsed.filter;
                volumeLabel = parsed.label;
                i++;
            }
            continue;
        }
        if (arg.startsWith('vol')) {
            const parsed = parseVolumeToken(arg.slice(3));
            if (parsed) {
                volumeFilter = parsed.filter;
                volumeLabel = parsed.label;
            }
            continue;
        }
        if (arg === 'efek' || arg === 'effect') {
            const parsedFx = parseVoiceEffect(argsArray[i + 1]);
            if (parsedFx) {
                effectObj = parsedFx;
                i++;
            }
            continue;
        }
        if (arg === 'cut' || arg === 'potong') {
            const s = parseTimeSeconds(argsArray[i + 1]);
            if (s !== null) {
                cutStart = s;
                i++;
                const d = parseTimeSeconds(argsArray[i + 1]);
                if (d !== null && d > 0) {
                    cutDuration = d;
                    i++;
                }
            }
            continue;
        }
    }

    return { cropMode, volumeFilter, volumeLabel, effectObj, cutStart, cutDuration };
}

function getMediaInfo(inputPath) {
    return new Promise((resolve) => {
        ffmpeg.ffprobe(inputPath, (err, metadata) => {
            const rawDuration = Number(metadata?.format?.duration) || 10;
            const duration = Math.min(30, Math.max(1, Math.ceil(rawDuration)));
            const audioStream = metadata?.streams?.find((s) => s.codec_type === 'audio');
            const videoStream = metadata?.streams?.find((s) => s.codec_type === 'video' && s.width && s.height);
            const hasAudio = Boolean(audioStream);
            const hasVideo = Boolean(videoStream);
            const videoCodec = (videoStream?.codec_name || '').toLowerCase();
            const audioCodec = (audioStream?.codec_name || '').toLowerCase();

            const rotation = Math.abs(Number(videoStream?.tags?.rotate || 0));
            const origW = rotation === 90 || rotation === 270 ? (videoStream?.height || 0) : (videoStream?.width || 0);
            const origH = rotation === 90 || rotation === 270 ? (videoStream?.width || 0) : (videoStream?.height || 0);

            if (!hasVideo || origW === 0 || origH === 0) {
                resolve({ rawDuration, duration, autoCrop: null, hasAudio, hasVideo, videoCodec, audioCodec, origW, origH });
                return;
            }

            const seekPoint = Math.max(0, (rawDuration * 0.5) - 0.5).toFixed(2);

            execFile(
                'ffmpeg',
                ['-ss', seekPoint, '-i', inputPath, '-t', '1.5', '-vf', 'cropdetect=24:2:0', '-f', 'null', '-'],
                (cErr, stdout, stderr) => {
                    const matches = [...(stderr || '').matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
                    let autoCrop = null;
                    if (matches.length > 0 && origW > 0 && origH > 0) {
                        const last = matches[matches.length - 1];
                        const cw = Number(last[1]);
                        const ch = Number(last[2]);
                        const cx = Number(last[3]);
                        const cy = Number(last[4]);

                        const isValidArea = cw > origW * 0.35 && ch > origH * 0.35;
                        const hasBlackBars = cw < origW * 0.95 || ch < origH * 0.95;

                        if (isValidArea && hasBlackBars) {
                            autoCrop = `crop=${cw}:${ch}:${cx}:${cy}`;
                        }
                    }
                    resolve({ rawDuration, duration, autoCrop, hasAudio, hasVideo, videoCodec, audioCodec, origW, origH });
                }
            );
        });
    });
}

function resolveTrimRange(rawDuration, cutStart, cutDuration, maxClampSeconds = null) {
    let startSec = 0;
    let effSec = rawDuration;

    if (cutStart !== null) {
        if (cutStart >= rawDuration) {
            throw new Error(
                `Titik mulai potong (${cutStart} detik) melebihi durasi media (${Math.floor(rawDuration)} detik).`
            );
        }
        startSec = cutStart;
        effSec = cutDuration !== null
            ? Math.min(cutDuration, rawDuration - startSec)
            : (rawDuration - startSec);
    }

    if (maxClampSeconds !== null) {
        effSec = Math.min(maxClampSeconds, Math.max(1, effSec));
    }

    return {
        startSec,
        durationSec: Math.max(0.5, effSec),
        ceilSeconds: Math.max(1, Math.ceil(effSec))
    };
}

function addStickerExif(webpBuffer, packName = 'Sound Stickers', author = 'BotWA') {
    const jsonMetadata = {
        'sticker-pack-id': 'com.bot.soundsticker.official',
        'sticker-pack-name': packName,
        'sticker-pack-publisher': author,
        'emojis': ['🔊']
    };
    const exifAttr = Buffer.from([
        0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);
    const jsonBuffer = Buffer.from(JSON.stringify(jsonMetadata), 'utf8');
    const exifPayload = Buffer.concat([exifAttr, jsonBuffer]);
    exifPayload.writeUIntLE(jsonBuffer.length, 14, 4);

    const exifChunkHeader = Buffer.alloc(8);
    exifChunkHeader.write('EXIF', 0, 4, 'ascii');
    exifChunkHeader.writeUInt32LE(exifPayload.length, 4);
    const exifPad = exifPayload.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);

    const chunkFourCC = webpBuffer.toString('ascii', 12, 16);
    if (chunkFourCC === 'VP8 ' || chunkFourCC === 'VP8L') {
        const vp8xHeader = Buffer.alloc(18);
        vp8xHeader.write('VP8X', 0, 4, 'ascii');
        vp8xHeader.writeUInt32LE(10, 4);
        vp8xHeader.writeUInt8(chunkFourCC === 'VP8L' ? 0x18 : 0x08, 8);
        vp8xHeader.writeUIntLE(511, 12, 3);
        vp8xHeader.writeUIntLE(511, 15, 3);

        const bodyWithoutRiff = webpBuffer.subarray(12);
        const combined = Buffer.concat([
            Buffer.from('RIFF'),
            Buffer.alloc(4),
            Buffer.from('WEBP'),
            vp8xHeader,
            bodyWithoutRiff,
            exifChunkHeader,
            exifPayload,
            exifPad
        ]);
        combined.writeUInt32LE(combined.length - 8, 4);
        return combined;
    }

    const updatedWebp = Buffer.from(webpBuffer);
    if (chunkFourCC === 'VP8X') {
        updatedWebp[20] = updatedWebp[20] | 0x08;
    }

    const combined = Buffer.concat([updatedWebp, exifChunkHeader, exifPayload, exifPad]);
    combined.writeUInt32LE(combined.length - 8, 4);
    return combined;
}

function buildScaleFilter(size, cropMode, autoCrop) {
    let filterChain = [];

    if (cropMode === 'auto' && autoCrop) {
        filterChain.push(autoCrop);
    }

    switch (cropMode) {
        case 'tengah':
        case 'center':
        case 'crop':
            filterChain.push(`crop=min(iw\\,ih):min(iw\\,ih):(iw-min(iw\\,ih))/2:(ih-min(iw\\,ih))/2`);
            filterChain.push(`format=yuva420p,scale=${size}:${size}:flags=lanczos`);
            break;
        case 'atas':
        case 'top':
            filterChain.push(`crop=min(iw\\,ih):min(iw\\,ih):(iw-min(iw\\,ih))/2:0`);
            filterChain.push(`format=yuva420p,scale=${size}:${size}:flags=lanczos`);
            break;
        case 'bawah':
        case 'bottom':
            filterChain.push(`crop=min(iw\\,ih):min(iw\\,ih):(iw-min(iw\\,ih))/2:ih-min(iw\\,ih)`);
            filterChain.push(`format=yuva420p,scale=${size}:${size}:flags=lanczos`);
            break;
        case 'kiri':
        case 'left':
            filterChain.push(`crop=min(iw\\,ih):min(iw\\,ih):0:(ih-min(iw\\,ih))/2`);
            filterChain.push(`format=yuva420p,scale=${size}:${size}:flags=lanczos`);
            break;
        case 'kanan':
        case 'right':
            filterChain.push(`crop=min(iw\\,ih):min(iw\\,ih):iw-min(iw\\,ih):(ih-min(iw\\,ih))/2`);
            filterChain.push(`format=yuva420p,scale=${size}:${size}:flags=lanczos`);
            break;
        default:
            filterChain.push(
                `format=yuva420p,scale=${size}:${size}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
            );
            break;
    }

    return filterChain.join(',');
}

function runFfmpegWebp(
    inputPath,
    outputPath,
    isVideo,
    maxSeconds,
    size,
    fps,
    quality,
    cropMode,
    autoCrop,
    startSec = 0,
    speedRatio = 1.0
) {
    return new Promise((resolve, reject) => {
        const vf = buildScaleFilter(size, cropMode, autoCrop);
        const cmd = ffmpeg(inputPath);

        if (isVideo && startSec > 0) {
            cmd.inputOptions(['-ss', String(startSec)]);
        }

        const ptsFilter = speedRatio !== 1.0 ? `setpts=${(1 / speedRatio).toFixed(4)}*PTS,` : '';
        const outDuration = speedRatio !== 1.0 ? Math.min(30, Math.max(1, maxSeconds / speedRatio)) : maxSeconds;

        const args = isVideo
            ? [
                  '-vf', `${ptsFilter}${vf},fps=${fps}`,
                  '-loop', '0',
                  '-t', String(outDuration),
                  '-quality', String(quality),
                  '-compression_level', '4',
                  '-an',
                  '-fps_mode', 'passthrough'
              ]
            : [
                  '-vf', vf,
                  '-vframes', '1',
                  '-quality', '85'
              ];

        cmd.outputOptions(args)
            .toFormat('webp')
            .save(outputPath)
            .on('end', () => resolve(outputPath))
            .on('error', (err) => reject(err));
    });
}

async function renderWebp(
    inputPath,
    outputPath,
    isVideo = false,
    maxSeconds = 10,
    cropMode = 'auto',
    autoCrop = null,
    startSec = 0,
    speedRatio = 1.0
) {
    if (!isVideo) {
        return runFfmpegWebp(inputPath, outputPath, false, 1, 512, 1, 85, cropMode, autoCrop, 0, 1.0);
    }

    const presets = [
        { size: 512, fps: maxSeconds > 10 ? 10 : 12, quality: 75 },
        { size: 384, fps: 9, quality: 60 },
        { size: 320, fps: 8, quality: 50 },
        { size: 256, fps: 7, quality: 45 }
    ];

    for (const preset of presets) {
        await runFfmpegWebp(
            inputPath,
            outputPath,
            true,
            maxSeconds,
            preset.size,
            preset.fps,
            preset.quality,
            cropMode,
            autoCrop,
            startSec,
            speedRatio
        );
        const sizeKB = fs.statSync(outputPath).size / 1024;
        console.log(`[CHECK] Mode:${cropMode} | ${preset.size}px @${preset.fps}fps Q${preset.quality} -> ${Math.round(sizeKB)} KB`);
        if (sizeKB <= 900) {
            return outputPath;
        }
    }
    return outputPath;
}

// === RENDER FOTO DIAM MENJADI ANIMATED WEBP 2 FPS (AGAR SOUND STICKER FOTO BERSUARA) ===
function renderAnimatedImageWebp(imagePath, outputPath, durationSeconds = 5, cropMode = 'auto', autoCrop = null) {
    return new Promise((resolve, reject) => {
        const vf = buildScaleFilter(512, cropMode, autoCrop);
        const clampedDur = Math.min(30, Math.max(1, durationSeconds));

        ffmpeg(imagePath)
            .inputOptions(['-loop', '1', '-framerate', '2'])
            .outputOptions([
                '-vf', `${vf},fps=2`,
                '-loop', '0',
                '-t', String(clampedDur),
                '-quality', '80',
                '-compression_level', '4',
                '-an'
            ])
            .toFormat('webp')
            .save(outputPath)
            .on('end', () => resolve(outputPath))
            .on('error', (err) => reject(err));
    });
}

// === MONO 96KBPS + 48KHZ + .toFormat('ipod') ===
function renderAudioM4a(inputPath, outputPath, maxSeconds = 30, audioFilter = null, startSec = 0) {
    return new Promise((resolve, reject) => {
        const opts = ['-movflags', '+faststart'];
        if (maxSeconds) {
            opts.unshift('-t', String(maxSeconds));
        }

        const cmd = ffmpeg(inputPath);
        if (startSec > 0) {
            cmd.inputOptions(['-ss', String(startSec)]);
        }

        cmd.noVideo()
            .audioCodec('aac')
            .audioBitrate('96k')
            .audioChannels(1)
            .audioFrequency(48000);

        if (audioFilter) {
            cmd.audioFilters(audioFilter);
        }

        cmd.outputOptions(opts)
            .toFormat('ipod')
            .save(outputPath)
            .on('end', () => resolve(outputPath))
            .on('error', (err) => reject(err));
    });
}

function renderVideoProcessed(
    inputPath,
    outputPath,
    { audioFilter = null, startSec = 0, durationSec = null, speedRatio = 1.0, hasAudio = true, targetResP = null }
) {
    return new Promise((resolve, reject) => {
        const cmd = ffmpeg(inputPath);
        if (startSec > 0) {
            cmd.inputOptions(['-ss', String(startSec)]);
        }

        const outOpts = ['-movflags', '+faststart'];
        if (durationSec !== null) {
            const finalDur = speedRatio !== 1.0 ? durationSec / speedRatio : durationSec;
            outOpts.unshift('-t', String(finalDur));
        }

        const vfParts = [];
        if (speedRatio !== 1.0) {
            vfParts.push(`setpts=${(1 / speedRatio).toFixed(4)}*PTS`);
        }
        if (targetResP) {
            const clampedP = Math.min(720, Math.max(144, targetResP));
            vfParts.push(`scale='if(gt(iw,ih),-2,min(iw,${clampedP}))':'if(gt(iw,ih),min(ih,${clampedP}),-2)'`);
        }

        if (vfParts.length > 0) {
            vfParts.push('scale=trunc(iw/2)*2:trunc(ih/2)*2', 'format=yuv420p');
            cmd.videoCodec('libx264')
                .videoFilters(vfParts.join(','))
                .outputOptions(['-preset', 'veryfast', '-crf', '24']);
        } else {
            cmd.videoCodec('copy');
        }

        if (hasAudio) {
            cmd.audioCodec('aac')
                .audioBitrate('128k')
                .audioFrequency(48000);

            if (audioFilter) {
                cmd.audioFilters(audioFilter);
            }
        } else {
            cmd.noAudio();
        }

        cmd.outputOptions(outOpts)
            .save(outputPath)
            .on('end', () => resolve(outputPath))
            .on('error', (err) => reject(err));
    });
}

// === PUTAR BALIK (REVERSE) VIDEO & AUDIO ===
function renderVideoReverse(inputPath, outputPath, hasAudio = true, maxSeconds = 15) {
    return new Promise((resolve, reject) => {
        const cmd = ffmpeg(inputPath)
            .videoCodec('libx264')
            .videoFilters("scale='min(720,iw)':-2,reverse,format=yuv420p");

        const outOpts = [
            '-t', String(maxSeconds),
            '-preset', 'veryfast',
            '-crf', '25',
            '-movflags', '+faststart'
        ];

        if (hasAudio) {
            cmd.audioCodec('aac')
                .audioBitrate('128k')
                .audioFrequency(48000)
                .audioFilters('areverse');
        } else {
            cmd.noAudio();
        }

        cmd.outputOptions(outOpts)
            .save(outputPath)
            .on('end', () => resolve(outputPath))
            .on('error', (err) => reject(err));
    });
}

function convertWebpToPng(inputPath, outputPath) {
    return new Promise((resolve, reject) => {
        ffmpeg(inputPath)
            .outputOptions(['-vframes', '1'])
            .save(outputPath)
            .on('end', () => resolve(outputPath))
            .on('error', (err) => reject(err));
    });
}

// === KONVERSI STIKER ANIMASI / SOUND STICKER KE VIDEO MP4 ===
function execFileAsync(cmd, args) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, (err, stdout, stderr) => {
            if (err) {
                err.stdout = stdout;
                err.stderr = stderr;
                reject(err);
            } else {
                resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
            }
        });
    });
}

function convertAnimatedWebpToMp4(webpPath, outputMp4Path, audioPath = null) {
    return new Promise(async (resolve, reject) => {
        const framesDir = path.join(__dirname, `tovid_frames_${Date.now()}_${Math.floor(Math.random() * 1000)}`);
        fs.mkdirSync(framesDir, { recursive: true });

        const cleanupFrames = () => {
            try {
                if (fs.existsSync(framesDir)) {
                    fs.rmSync(framesDir, { recursive: true, force: true });
                }
            } catch {}
        };

        try {
            let canvasW = 512;
            let canvasH = 512;
            let frameMetas = [];

            try {
                const { stdout: infoOut } = await execFileAsync('webpmux', ['-info', webpPath]);
                const canvasMatch = infoOut.match(/Canvas size:\s*(\d+)\s*x\s*(\d+)/i);
                if (canvasMatch) {
                    canvasW = Number(canvasMatch[1]) || 512;
                    canvasH = Number(canvasMatch[2]) || 512;
                }

                for (const line of infoOut.split(/\r?\n/)) {
                    const m = line.match(/^\s*(\d+):\s+(\d+)\s+(\d+)\s+\w+\s+(\d+)\s+(\d+)\s+(\d+)\s+(\w+)\s+(\w+)/);
                    if (m) {
                        frameMetas.push({
                            index: Number(m[1]),
                            w: Number(m[2]),
                            h: Number(m[3]),
                            x: Number(m[4]),
                            y: Number(m[5]),
                            durationMs: Math.max(20, Number(m[6]) || 83),
                            dispose: m[7].toLowerCase(),
                            blend: m[8].toLowerCase()
                        });
                    }
                }
            } catch (infoErr) {
                if (infoErr.code === 'ENOENT') {
                    throw new Error('Perintah webpmux tidak ditemukan. Jalankan: pkg install libwebp -y');
                }
            }

            if (frameMetas.length <= 1) {
                const singlePng = path.join(framesDir, 'single.png');
                await execFileAsync('dwebp', [webpPath, '-o', singlePng]);

                const cmd = ffmpeg()
                    .input(singlePng)
                    .inputOptions(['-loop', '1', '-framerate', '10']);

                const outOpts = [
                    '-vf', 'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
                    '-c:v', 'libx264',
                    '-pix_fmt', 'yuv420p',
                    ...(audioPath && fs.existsSync(audioPath) ? [] : ['-t', '3']),
                    '-preset', 'veryfast',
                    '-crf', '23',
                    '-movflags', '+faststart'
                ];

                if (audioPath && fs.existsSync(audioPath)) {
                    cmd.input(audioPath);
                    outOpts.push('-c:a', 'aac', '-b:a', '128k', '-shortest');
                }

                cmd.outputOptions(outOpts)
                    .save(outputMp4Path)
                    .on('end', () => {
                        cleanupFrames();
                        resolve(outputMp4Path);
                    })
                    .on('error', (ffErr) => {
                        cleanupFrames();
                        reject(ffErr);
                    });
                return;
            }

            const baseBlankPng = path.join(framesDir, 'base_blank.png');
            await execFileAsync('ffmpeg', [
                '-y', '-f', 'lavfi',
                '-i', `color=c=black@0.0:s=${canvasW}x${canvasH}:d=1`,
                '-frames:v', '1',
                baseBlankPng
            ]);

            let prevCanvas = baseBlankPng;
            let prevDispose = 'background';

            for (let i = 0; i < frameMetas.length; i++) {
                const fm = frameMetas[i];
                const numStr = String(i + 1).padStart(4, '0');
                const rawWebpFrame = path.join(framesDir, `raw_${numStr}.webp`);
                const rawPngFrame = path.join(framesDir, `raw_${numStr}.png`);
                const finalFramePng = path.join(framesDir, `frame_${numStr}.png`);

                await execFileAsync('webpmux', ['-get', 'frame', String(fm.index), webpPath, '-o', rawWebpFrame]);
                await execFileAsync('dwebp', [rawWebpFrame, '-o', rawPngFrame]);

                const isFullCanvas = fm.x === 0 && fm.y === 0 && fm.w === canvasW && fm.h === canvasH;
                const currentBase = i === 0 || prevDispose === 'background' ? baseBlankPng : prevCanvas;

                if (isFullCanvas && fm.blend === 'no') {
                    fs.copyFileSync(rawPngFrame, finalFramePng);
                } else {
                    await execFileAsync('ffmpeg', [
                        '-y',
                        '-i', currentBase,
                        '-i', rawPngFrame,
                        '-filter_complex', `overlay=${fm.x}:${fm.y}`,
                        '-frames:v', '1',
                        finalFramePng
                    ]);
                }

                prevCanvas = finalFramePng;
                prevDispose = fm.dispose;
            }

            const totalDurationMs = frameMetas.reduce((acc, f) => acc + f.durationMs, 0);
            let fps = totalDurationMs > 0
                ? Math.min(30, Math.max(2, Math.round((frameMetas.length * 1000) / totalDurationMs)))
                : 10;

            if (audioPath && fs.existsSync(audioPath)) {
                const audInfo = await getMediaInfo(audioPath);
                if (audInfo.rawDuration > 0 && frameMetas.length > 1) {
                    fps = Math.min(30, Math.max(2, Math.round(frameMetas.length / audInfo.rawDuration)));
                }
            }

            const pattern = path.join(framesDir, 'frame_%04d.png');
            const cmd = ffmpeg()
                .input(pattern)
                .inputOptions(['-framerate', String(fps)]);

            const outOpts = [
                '-vf', 'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
                '-c:v', 'libx264',
                '-pix_fmt', 'yuv420p',
                '-preset', 'veryfast',
                '-crf', '23',
                '-movflags', '+faststart'
            ];

            if (audioPath && fs.existsSync(audioPath)) {
                cmd.input(audioPath);
                outOpts.push('-c:a', 'aac', '-b:a', '128k', '-shortest');
            }

            cmd.outputOptions(outOpts)
                .save(outputMp4Path)
                .on('end', () => {
                    cleanupFrames();
                    resolve(outputMp4Path);
                })
                .on('error', (ffErr) => {
                    cleanupFrames();
                    reject(ffErr);
                });
        } catch (procErr) {
            cleanupFrames();
            reject(procErr);
        }
    });
}

// === DOWNLOADER VIDEO SOSMED (.dl) DENGAN RESOLUSI ASLI MAKS 720p & ANTI LAYAR HITAM ===
function runYtDlpJsonAttempt(videoUrl, extraArgs = []) {
    return new Promise((resolve) => {
        const args = [
            '--dump-single-json',
            '--no-playlist',
            '--no-warnings',
            '--geo-bypass',
            '--socket-timeout', '20',
            ...extraArgs,
            videoUrl
        ];

        execFile('yt-dlp', args, { timeout: 45000, maxBuffer: 12 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (!err && stdout) {
                try {
                    const parsed = JSON.parse(stdout);
                    resolve({ ok: true, info: parsed });
                    return;
                } catch {}
            }
            resolve({
                ok: false,
                code: err?.code || '',
                stderr: String(stderr || err?.message || '').trim()
            });
        });
    });
}

async function fetchSocialVideoOptions(videoUrl) {
    let attempt = await runYtDlpJsonAttempt(videoUrl, []);
    if (!attempt.ok && attempt.code !== 'ENOENT') {
        attempt = await runYtDlpJsonAttempt(videoUrl, [
            '--extractor-args', 'youtube:player_client=tv,android_vr'
        ]);
    }

    if (!attempt.ok) {
        if (attempt.code === 'ENOENT') {
            throw new Error('Paket yt-dlp belum terpasang di Termux. Jalankan: pkg install yt-dlp -y');
        }
        const lastLine =
            attempt.stderr
                .split(/\r?\n/)
                .map((l) => l.replace(/^ERROR:\s*/i, '').trim())
                .filter(Boolean)
                .pop() || 'Tautan tidak didukung atau bersifat privat';
        throw new Error(`Gagal membaca info video (${lastLine.slice(0, 140)}).`);
    }

    const info = attempt.info;
    const rawFormats = Array.isArray(info?.formats) ? info.formats : [];
    const durationSec = Number(info?.duration) || 0;

    // Estimasi ukuran audio terbaik untuk video-only streams
    const audioFormats = rawFormats.filter((f) => f && f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));
    const bestAudioBytes = audioFormats.reduce((max, f) => {
        const sz = Number(f.filesize || f.filesize_approx || 0);
        return sz > max ? sz : max;
    }, 0);

    const videoFormats = rawFormats.filter((f) => f && f.vcodec && f.vcodec !== 'none');
    if (videoFormats.length === 0) {
        throw new Error('Tautan ini tidak memiliki aliran video (kemungkinan slide foto atau teks saja).');
    }

    // Kelompokkan berdasarkan resolusi asli (sisi pendek video) maksimal 720p
    const byRes = new Map();
    for (const f of videoFormats) {
        const w = Number(f.width) || 0;
        const h = Number(f.height) || 0;
        const shortSide = w > 0 && h > 0 ? Math.min(w, h) : (h || w);
        if (!shortSide || shortSide < 144 || shortSide > 720) continue;

        const isAvc = String(f.vcodec || '').toLowerCase().startsWith('avc1') || String(f.vcodec || '').toLowerCase().includes('h264');
        const isMp4 = String(f.ext || '').toLowerCase() === 'mp4';
        const hasEmbeddedAudio = Boolean(f.acodec && f.acodec !== 'none');
        const vBytes = Number(f.filesize || f.filesize_approx || 0);
        const totalBytes = vBytes > 0 ? (hasEmbeddedAudio ? vBytes : vBytes + bestAudioBytes) : 0;

        // Skor prioritas agar memilih format H.264 / MP4 terbaik pada resolusi yang sama
        const score = (isAvc ? 100 : 0) + (isMp4 ? 30 : 0) + (hasEmbeddedAudio ? 10 : 0) + (Number(f.tbr) || 0) / 1000;

        const existing = byRes.get(shortSide);
        if (!existing || score > existing.score) {
            byRes.set(shortSide, {
                p: shortSide,
                label: `${shortSide}p`,
                formatId: String(f.format_id || ''),
                hasEmbeddedAudio,
                sizeMB: totalBytes > 0 ? (totalBytes / (1024 * 1024)).toFixed(1) : null,
                score
            });
        }
    }

    let options = Array.from(byRes.values()).sort((a, b) => b.p - a.p).slice(0, 5);

    // Fallback jika metadata tidak mencantumkan angka dimensi eksplisit
    if (options.length === 0) {
        options = [
            { p: 720, label: '720p (HD)', formatId: '', hasEmbeddedAudio: false, sizeMB: null, score: 1 },
            { p: 480, label: '480p (SD)', formatId: '', hasEmbeddedAudio: false, sizeMB: null, score: 1 },
            { p: 360, label: '360p (Hemat)', formatId: '', hasEmbeddedAudio: false, sizeMB: null, score: 1 }
        ];
    }

    return {
        title: String(info?.title || 'Video Sosmed').slice(0, 80),
        durationSec,
        options
    };
}

function pickClosestResolutionOption(options, requestedP) {
    const capped = Math.min(720, Math.max(144, requestedP));
    if (!Array.isArray(options) || options.length === 0) {
        return { p: capped, label: `${capped}p`, formatId: '', hasEmbeddedAudio: false, sizeMB: null };
    }
    let best = options[0];
    let bestDiff = Math.abs(best.p - capped);
    for (const opt of options) {
        const diff = Math.abs(opt.p - capped);
        if (diff < bestDiff) {
            best = opt;
            bestDiff = diff;
        }
    }
    return best;
}

function runYtDlpVideoAttempt(videoUrl, tempRaw, dir, basePrefix, formatSelector, extraArgs = []) {
    return new Promise((resolve) => {
        const args = [
            '--no-playlist',
            '--no-warnings',
            '--geo-bypass',
            '--socket-timeout', '25',
            '--retries', '2',
            ...extraArgs,
            '-f', formatSelector,
            '--merge-output-format', 'mp4',
            '--max-filesize', '55M',
            '-o', tempRaw,
            videoUrl
        ];

        execFile('yt-dlp', args, { timeout: 120000 }, (err, stdout, stderr) => {
            const foundFile = fs.existsSync(dir)
                ? fs.readdirSync(dir).find((f) => f.startsWith(basePrefix) && !f.endsWith('.part') && !f.endsWith('.ytdl'))
                : null;
            const fullRawPath = foundFile ? path.join(dir, foundFile) : null;

            if (!err && fullRawPath && fs.existsSync(fullRawPath) && fs.statSync(fullRawPath).size > 0) {
                resolve({ ok: true, filePath: fullRawPath, stderr: '' });
                return;
            }

            if (fullRawPath && fs.existsSync(fullRawPath)) {
                try { fs.unlinkSync(fullRawPath); } catch {}
            }

            resolve({
                ok: false,
                code: err?.code || '',
                stderr: String(stderr || err?.message || '').trim()
            });
        });
    });
}

function normalizeVideoForWhatsApp(inputPath, outputMp4Path, hasAudio) {
    return new Promise((resolve, reject) => {
        const cmd = ffmpeg(inputPath)
            .videoCodec('libx264')
            .videoFilters('scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p')
            .outputOptions(['-preset', 'veryfast', '-crf', '24', '-movflags', '+faststart']);

        if (hasAudio) {
            cmd.audioCodec('aac').audioBitrate('128k').audioFrequency(44100);
        } else {
            cmd.noAudio();
        }

        cmd.save(outputMp4Path)
            .on('end', () => resolve(outputMp4Path))
            .on('error', (err) => reject(err));
    });
}

async function downloadSocialVideoMp4(videoUrl, chosenOption, outputMp4Path) {
    const p = Math.min(720, Math.max(144, chosenOption?.p || 720));
    const dir = path.dirname(outputMp4Path);
    const tempRaw = outputMp4Path.replace(/\.mp4$/, '_raw.%(ext)s');
    const basePrefix = path.basename(outputMp4Path.replace(/\.mp4$/, '_raw.'));

    const cleanupLeftovers = () => {
        try {
            for (const f of fs.readdirSync(dir)) {
                if (f.startsWith(basePrefix)) {
                    fs.unlinkSync(path.join(dir, f));
                }
            }
        } catch {}
    };

    const genericSelector =
        `bv*[height<=${p}][vcodec^=avc1]+ba[acodec^=mp4a]/` +
        `bv*[width<=${p}][vcodec^=avc1]+ba[acodec^=mp4a]/` +
        `b[height<=${p}][ext=mp4]/b[width<=${p}][ext=mp4]/` +
        `bv*[height<=${p}]+ba/bv*[width<=${p}]+ba/b[height<=${p}]/b[width<=${p}]/b`;

    const primarySelector = chosenOption?.formatId
        ? `${chosenOption.formatId}+ba[acodec^=mp4a]/${chosenOption.formatId}+ba/${chosenOption.formatId}/${genericSelector}`
        : genericSelector;

    let attempt = await runYtDlpVideoAttempt(videoUrl, tempRaw, dir, basePrefix, primarySelector, []);
    if (!attempt.ok && attempt.code !== 'ENOENT') {
        cleanupLeftovers();
        attempt = await runYtDlpVideoAttempt(videoUrl, tempRaw, dir, basePrefix, genericSelector, [
            '--extractor-args', 'youtube:player_client=tv,android_vr'
        ]);
    }

    if (!attempt.ok) {
        cleanupLeftovers();
        if (attempt.code === 'ENOENT') {
            throw new Error('Paket yt-dlp belum terpasang di Termux. Jalankan: pkg install yt-dlp -y');
        }
        const lastErrorLine =
            attempt.stderr
                .split(/\r?\n/)
                .map((l) => l.replace(/^ERROR:\s*/i, '').trim())
                .filter(Boolean)
                .pop() || 'Gagal mengunduh video dari tautan tersebut';
        throw new Error(`Gagal mengunduh video (${lastErrorLine.slice(0, 140)}).`);
    }

    const rawFile = attempt.filePath;
    try {
        const info = await getMediaInfo(rawFile);
        const isSafeVideoCodec = info.videoCodec === 'h264';
        const isSafeAudioCodec = !info.hasAudio || info.audioCodec === 'aac' || info.audioCodec === 'mp3';
        const isMp4Ext = rawFile.toLowerCase().endsWith('.mp4');

        if (isSafeVideoCodec && isSafeAudioCodec && isMp4Ext) {
            fs.renameSync(rawFile, outputMp4Path);
        } else {
            console.log(`[INFO] Menyesuaikan codec (${info.videoCodec}/${info.audioCodec}) ke H.264/AAC agar aman di WA...`);
            await normalizeVideoForWhatsApp(rawFile, outputMp4Path, info.hasAudio);
        }
    } finally {
        cleanupLeftovers();
    }

    return outputMp4Path;
}

// === UNDUH AUDIO LAGU VIA YT-DLP (MULTI-CLIENT FALLBACK + ERROR DETAIL) ===
function runYtDlpAttempt(youtubeUrl, tempRaw, dir, basePrefix, extraArgs = []) {
    return new Promise((resolve) => {
        const args = [
            '--no-playlist',
            '--no-warnings',
            '--geo-bypass',
            '--socket-timeout', '20',
            '--retries', '2',
            ...extraArgs,
            '-f', 'ba/b',
            '--max-filesize', '25M',
            '-o', tempRaw,
            youtubeUrl
        ];

        execFile('yt-dlp', args, { timeout: 90000 }, (err, stdout, stderr) => {
            const foundFile = fs.existsSync(dir)
                ? fs.readdirSync(dir).find((f) => f.startsWith(basePrefix) && !f.endsWith('.part'))
                : null;
            const fullRawPath = foundFile ? path.join(dir, foundFile) : null;

            if (!err && fullRawPath && fs.existsSync(fullRawPath) && fs.statSync(fullRawPath).size > 0) {
                resolve({ ok: true, filePath: fullRawPath, stderr: '' });
                return;
            }

            if (fullRawPath && fs.existsSync(fullRawPath)) {
                try { fs.unlinkSync(fullRawPath); } catch {}
            }

            resolve({
                ok: false,
                code: err?.code || '',
                stderr: String(stderr || err?.message || '').trim()
            });
        });
    });
}

async function downloadSongAudioM4a(youtubeUrl, outputM4aPath) {
    const tempRaw = outputM4aPath.replace(/\.m4a$/, '_raw.%(ext)s');
    const tempPrefix = outputM4aPath.replace(/\.m4a$/, '_raw.');
    const dir = path.dirname(outputM4aPath);
    const basePrefix = path.basename(tempPrefix);

    const cleanupLeftovers = () => {
        try {
            for (const f of fs.readdirSync(dir)) {
                if (f.startsWith(basePrefix)) {
                    fs.unlinkSync(path.join(dir, f));
                }
            }
        } catch {}
    };

    let attempt = await runYtDlpAttempt(youtubeUrl, tempRaw, dir, basePrefix, []);

    if (!attempt.ok && attempt.code !== 'ENOENT') {
        cleanupLeftovers();
        console.log('[WARN] Percobaan 1 yt-dlp gagal, mencoba klien cadangan (tv,android_vr)...');
        attempt = await runYtDlpAttempt(youtubeUrl, tempRaw, dir, basePrefix, [
            '--extractor-args', 'youtube:player_client=tv,android_vr'
        ]);
    }

    if (!attempt.ok) {
        cleanupLeftovers();
        if (attempt.code === 'ENOENT') {
            throw new Error('Paket yt-dlp belum terpasang di Termux. Jalankan: pkg install yt-dlp -y');
        }
        console.error('[DETAIL YT-DLP ERROR]:\n', attempt.stderr);
        const lastErrorLine =
            attempt.stderr
                .split(/\r?\n/)
                .map((l) => l.replace(/^ERROR:\s*/i, '').trim())
                .filter(Boolean)
                .pop() || 'Tidak ada respons dari server YouTube';

        throw new Error(
            `Gagal mengunduh dari YouTube (${lastErrorLine.slice(0, 140)}).\n_Tips: Jalankan *pkg upgrade yt-dlp -y* di Termux jika yt-dlp kedaluwarsa._`
        );
    }

    const fullRawPath = attempt.filePath;
    return new Promise((resolve, reject) => {
        ffmpeg(fullRawPath)
            .noVideo()
            .audioCodec('aac')
            .audioBitrate('128k')
            .audioChannels(2)
            .audioFrequency(44100)
            .outputOptions(['-movflags', '+faststart'])
            .toFormat('ipod')
            .save(outputM4aPath)
            .on('end', () => {
                cleanupLeftovers();
                resolve(outputM4aPath);
            })
            .on('error', (ffErr) => {
                cleanupLeftovers();
                reject(ffErr);
            });
    });
}

// === PEMBERSIH CACHE BOT & FILE SEMENTARA (.hapuscache) ===
function getPathSizeBytes(targetPath) {
    try {
        const stat = fs.statSync(targetPath);
        if (stat.isFile()) return stat.size;
        if (stat.isDirectory()) {
            let total = 0;
            for (const item of fs.readdirSync(targetPath)) {
                total += getPathSizeBytes(path.join(targetPath, item));
            }
            return total;
        }
    } catch {}
    return 0;
}

function formatBytesReadable(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function clearYtDlpInternalCache() {
    return new Promise((resolve) => {
        execFile('yt-dlp', ['--rm-cache-dir'], { timeout: 15000 }, (err) => {
            resolve(!err);
        });
    });
}

function extractDigits(jid = '') {
    return jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

let cachedPhoneNumber = '';
let isPairingActive = false;
let pairingTimeout = null;

async function startBot() {
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_PATH);
    const { version } = await fetchLatestBaileysVersion();

    if (!state.creds.registered && !cachedPhoneNumber) {
        console.log('\n=== MODE PAIRING CODE AKTIF ===');
        const rawNumber = await question('Masukkan nomor WA bot (awalan 62, contoh 6281234567890): ');
        cachedPhoneNumber = rawNumber.replace(/[^0-9]/g, '');
    }

    const sock = makeWASocket({
        version,
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.macOS('Chrome'),
        printQRInTerminal: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 10000
    });

    if (!sock.authState.creds.registered && !isPairingActive) {
        isPairingActive = true;
        setTimeout(async () => {
            try {
                let code = await sock.requestPairingCode(cachedPhoneNumber);
                code = code?.match(/.{1,4}/g)?.join('-') || code;
                console.log(`\nKODE PAIRING: ${code} (Berlaku 60 detik)\n`);

                let sisaDetik = 60;
                pairingTimeout = setInterval(() => {
                    sisaDetik -= 10;
                    if (sisaDetik > 0 && !sock.authState.creds.registered) {
                        console.log(`Sisa waktu pairing: ${sisaDetik} detik...`);
                    } else {
                        clearInterval(pairingTimeout);
                        if (!sock.authState.creds.registered) {
                            isPairingActive = false;
                            startBot();
                        }
                    }
                }, 10000);
            } catch (err) {
                isPairingActive = false;
                setTimeout(() => startBot(), 3000);
            }
        }, 3000);
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'open') {
            activeSock = sock;
            isPairingActive = false;
            if (pairingTimeout) clearInterval(pairingTimeout);
            try { rl.close(); } catch (e) {}
            console.log(`\n[SUKSES] Bot WhatsApp aktif! Mode: ${botSettings.adminOnly ? 'ADMIN ONLY' : 'PUBLIC'} | Waktu: ${formatWib()}`);
        }
        if (connection === 'close') {
            activeSock = null;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            if (isPairingActive && statusCode !== DisconnectReason.restartRequired) return;
            if (shouldReconnect) startBot();
        }
    });

    async function handleIncomingMessage(msg, isEdited = false) {
        if (!msg || !msg.message) return;

        if (!isEdited && msg.key?.id && botSentIds.has(msg.key.id)) return;

        const remoteJid = msg.key?.remoteJid;
        if (!remoteJid || remoteJid === 'status@broadcast') return;

        const isGroup = remoteJid.endsWith('@g.us');
        const botDigits = extractDigits(sock.user?.id || '');
        const botLidDigits = extractDigits(sock.user?.lid || '');

        const rawCandidate = isGroup
            ? (msg.key.participantPn || msg.key.participant || '')
            : (msg.key.senderPn || remoteJid);

        let senderDigits = extractDigits(rawCandidate);
        if (msg.key.fromMe && botDigits) {
            senderDigits = botDigits;
        }

        const isOwner =
            Boolean(msg.key.fromMe) ||
            (senderDigits !== '' && (senderDigits === botDigits || senderDigits === botLidDigits));

        // === FILTER MODE .admin / .public ===
        if (botSettings.adminOnly && !isOwner) {
            return;
        }

        const remoteDigits = extractDigits(remoteJid);
        const isSelfChat =
            !isGroup &&
            (remoteDigits === botDigits || remoteDigits === botLidDigits);

        const unwrappedMain = unwrapMessageContainer(msg.message);
        const ctxInfo = getContextInfo(unwrappedMain);
        const unwrappedQuoted = unwrapMessageContainer(ctxInfo?.quotedMessage);

        const caption =
            unwrappedMain?.conversation ||
            unwrappedMain?.extendedTextMessage?.text ||
            unwrappedMain?.imageMessage?.caption ||
            unwrappedMain?.videoMessage?.caption ||
            unwrappedMain?.documentMessage?.caption ||
            '';

        const parts = caption.trim().split(/\s+/);
        const baseCmd = (parts[0] || '').toLowerCase();

        // === PERINTAH KONTROL AKSES BOT (.admin & .public) ===
        if (baseCmd === '.admin' || baseCmd === '.self') {
            if (!isOwner) return;
            botSettings.adminOnly = true;
            saveSettings(botSettings);
            const sent = await sock.sendMessage(
                remoteJid,
                { text: '🔒 *Mode Admin Aktif!*\nBot sekarang hanya merespons perintah dari kamu (Owner).' },
                { quoted: msg }
            );
            trackBotSentId(sent?.key?.id);
            return;
        }

        if (baseCmd === '.public') {
            if (!isOwner) return;
            botSettings.adminOnly = false;
            saveSettings(botSettings);
            const sent = await sock.sendMessage(
                remoteJid,
                { text: '🌐 *Mode Public Aktif!*\nBot sekarang dapat digunakan kembali oleh semua orang.' },
                { quoted: msg }
            );
            trackBotSentId(sent?.key?.id);
            return;
        }

        // === PERINTAH HAPUS CACHE & RIWAYAT PEMBERSIHAN (.hapuscache - KHUSUS OWNER) ===
        if (baseCmd === '.hapuscache' || baseCmd === '.clearcache') {
            if (!isOwner) return;
            await sock.sendMessage(remoteJid, { react: { text: '🧹', key: msg.key } });

            const protectedNames = new Set([
                'auth_session',
                'schedules.json',
                'settings.json',
                'index.js',
                'package.json',
                'package-lock.json',
                '.gitignore',
                '.git',
                'node_modules'
            ]);

            const tempPrefixes = [
                'in_', 'out_', 'sa_', 'tovid_', 'dl_', 'song_',
                'rev_', 'spd_', 'res_', 'fx_', 'cut_', 'vol_',
                'tomp3_', 'toimg_', 'meme_'
            ];

            let deletedFiles = [];
            let deletedFileBytes = 0;

            try {
                for (const entry of fs.readdirSync(__dirname)) {
                    if (protectedNames.has(entry)) continue;
                    const isTempPrefix = tempPrefixes.some((pref) => entry.startsWith(pref));
                    const isLeftoverPart = entry.endsWith('.part') || entry.endsWith('.ytdl');
                    if (isTempPrefix || isLeftoverPart) {
                        const fullPath = path.join(__dirname, entry);
                        const sz = getPathSizeBytes(fullPath);
                        fs.rmSync(fullPath, { recursive: true, force: true });
                        deletedFiles.push(entry);
                        deletedFileBytes += sz;
                    }
                }
            } catch {}

            const mediaEntriesCount = mediaStore.size;
            const mediaCacheFileBytes = fs.existsSync(MEDIA_CACHE_PATH) ? getPathSizeBytes(MEDIA_CACHE_PATH) : 0;
            mediaStore.clear();
            try {
                fs.writeFileSync(MEDIA_CACHE_PATH, '[]', 'utf8');
            } catch {}

            const sessionCount = interactiveSessions.size;
            interactiveSessions.clear();

            const sentIdCount = botSentIds.size;
            botSentIds.clear();

            const ytDlpCleared = await clearYtDlpInternalCache();
            const totalFreedBytes = deletedFileBytes + mediaCacheFileBytes;

            const filePreview =
                deletedFiles.length > 0
                    ? `\n  _(${deletedFiles.slice(0, 8).join(', ')}${deletedFiles.length > 8 ? `, +${deletedFiles.length - 8} lainnya` : ''})_`
                    : '';

            const reportText =
                `🧹 *Pembersihan Cache Selesai*\n` +
                `Waktu: ${formatWib()}\n\n` +
                `*Riwayat Cache yang Dihapus:*\n` +
                `• File sisa media: *${deletedFiles.length} item* (${formatBytesReadable(deletedFileBytes)})${filePreview}\n` +
                `• Cache metadata media: *${mediaEntriesCount} entri* (${formatBytesReadable(mediaCacheFileBytes)})\n` +
                `• Sesi pilihan (.lagu / .dl): *${sessionCount} sesi*\n` +
                `• Riwayat ID pesan bot: *${sentIdCount} ID*\n` +
                `• Cache internal yt-dlp: *${ytDlpCleared ? 'Dibersihkan' : 'Sudah bersih'}*\n\n` +
                `💾 *Total ruang dibebaskan:* *${formatBytesReadable(totalFreedBytes)}*`;

            const sent = await sock.sendMessage(remoteJid, { text: reportText }, { quoted: msg });
            trackBotSentId(sent?.key?.id);
            await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            return;
        }

        // === FITUR PESAN TERJADWAL (KHUSUS OWNER) ===
        if (baseCmd === '.jam') {
            if (!isOwner) return;
            const activeCount = schedules.filter((j) => j.status === 'ACTIVE').length;
            const sent = await sock.sendMessage(
                remoteJid,
                { text: `🕒 *Waktu Realtime Bot:*\n${formatWib()}\nAntrean jadwal aktif: *${activeCount}*` },
                { quoted: msg }
            );
            trackBotSentId(sent?.key?.id);
            return;
        }

        if (baseCmd === '.jadwal') {
            if (!isOwner) return;
            const rawBody = caption.slice(parts[0].length).trim();

            if (!rawBody) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        text:
                            `.jadwal\n` +
                            `Nomor: \n` +
                            `Waktu: \n` +
                            `Jumlah: \n` +
                            `Pesan: \n\n` +
                            `_Keterangan:_\n` +
                            `• _Nomor: +62 812-xxx / 0812xxx / sini_\n` +
                            `• _Waktu: 12:30 / 27-11-2026 07:00 / +15m_\n` +
                            `• _Jumlah: 1 (default) atau 3:10 (3 pesan, jeda 10d)_\n` +
                            `• _Cara pakai: Salin templat di atas lalu Edit pesan ".jadwal"-mu, atau ketik sebaris: .jadwal 0812xxx, 12:30, 1, Pesan_`
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
            const form = parseJadwalInput(rawBody);

            if (!form.nomor || !form.waktu || !form.pesan) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: `⚠️ *Formulir belum lengkap!*\nPastikan mengisi *Nomor:*, *Waktu:*, dan *Pesan:*.\nKetik *.jadwal* tanpa teks untuk templat kosong.` },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const targetTs = parseScheduleTime(form.waktu);
            if (!targetTs) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: `❌ *Format Waktu tidak valid atau sudah lewat!*\nGunakan: *12:30*, *27-11-2026 07:00*, atau *+15m* / *+2h*` },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const countMatch = form.jumlah.match(/^(\d+)(?::(\d+))?$/);
            if (!countMatch) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '❌ *Format Jumlah salah!* Contoh: *1*, *3* (jeda 5 detik), atau *3:60*.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const totalCount = Number(countMatch[1]);
            const intervalSec = countMatch[2] ? Number(countMatch[2]) : 5;

            if (totalCount < 1 || totalCount > 15 || intervalSec < 3) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '❌ Jumlah harus *1–15 pesan* dan jeda minimal *3 detik*.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            let targetJid = '';
            let targetLabel = '';

            if (form.nomor.toLowerCase() === 'sini' || form.nomor.toLowerCase() === 'here') {
                targetJid = remoteJid;
                targetLabel = isGroup ? 'Grup Ini' : 'Chat Ini';
            } else {
                const cleanNum = normalizePhoneNumber(form.nomor);
                if (cleanNum.length < 9) {
                    await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                    const sent = await sock.sendMessage(remoteJid, { text: '❌ *Nomor:* tidak valid.' }, { quoted: msg });
                    trackBotSentId(sent?.key?.id);
                    return;
                }

                try {
                    const [waCheck] = await sock.onWhatsApp(cleanNum);
                    if (!waCheck || !waCheck.exists) {
                        await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                        const sent = await sock.sendMessage(
                            remoteJid,
                            { text: `❌ Nomor *${cleanNum}* tidak terdaftar di WhatsApp.` },
                            { quoted: msg }
                        );
                        trackBotSentId(sent?.key?.id);
                        return;
                    }
                    targetJid = waCheck.jid;
                    targetLabel = cleanNum;
                } catch (err) {
                    targetJid = `${cleanNum}@s.whatsapp.net`;
                    targetLabel = cleanNum;
                }
            }

            const nextId = schedules.length > 0 ? Math.max(...schedules.map((s) => s.id)) + 1 : 1;
            const ownerNotifyJid = botDigits ? `${botDigits}@s.whatsapp.net` : remoteJid;
            const scheduledText = formatWib(targetTs);

            const newJob = {
                id: nextId,
                targetJid,
                targetLabel,
                notifyJid: ownerNotifyJid,
                message: form.pesan,
                createdAt: formatWib(Date.now()),
                scheduledAt: targetTs,
                nextRunAt: targetTs,
                scheduledText,
                totalCount,
                sentCount: 0,
                intervalSec,
                status: 'ACTIVE',
                logs: []
            };

            schedules.push(newJob);
            saveSchedules(schedules);

            const sisaWaktu = formatCountdown(targetTs - Date.now());
            const sent = await sock.sendMessage(
                remoteJid,
                {
                    text:
                        `📅 *Jadwal #${newJob.id} Aktif!*${isEdited ? ' _(dari edit pesan)_' : ''}\n\n` +
                        `Nomor: *${targetLabel}*\n` +
                        `Waktu: *${scheduledText}*\n` +
                        `Hitung Mundur: *${sisaWaktu}*\n` +
                        `Jumlah: *${totalCount} pesan* (jeda ${intervalSec} detik)\n` +
                        `Pesan: _"${form.pesan}"_\n\n` +
                        `Ketik *.listjadwal* untuk cek hitung mundur atau *.stopjadwal ${newJob.id}* untuk batal.`
                },
                { quoted: msg }
            );
            trackBotSentId(sent?.key?.id);
            await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            return;
        }

        if (baseCmd === '.listjadwal') {
            if (!isOwner) return;
            const activeJobs = schedules.filter((j) => j.status === 'ACTIVE');
            if (activeJobs.length === 0) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: `📭 Tidak ada jadwal aktif saat ini.\nWaktu sekarang: *${formatWib()}*` },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const now = Date.now();
            const lines = activeJobs.map((j) => {
                const remain = formatCountdown(j.nextRunAt - now);
                return (
                    `*#${j.id}* → *${j.targetLabel}*\n` +
                    `   Waktu: ${j.scheduledText}\n` +
                    `   Sisa Waktu: *${remain}*\n` +
                    `   Progres: ${j.sentCount}/${j.totalCount} pesan (jeda ${j.intervalSec}d)`
                );
            });

            const sent = await sock.sendMessage(
                remoteJid,
                {
                    text:
                        `⏳ *Antrean Jadwal Aktif (${activeJobs.length})*\n` +
                        `Realtime: ${formatWib(now)}\n\n` +
                        lines.join('\n\n') +
                        `\n\n_Ketik .stopjadwal <id> untuk menghentikan._`
                },
                { quoted: msg }
            );
            trackBotSentId(sent?.key?.id);
            return;
        }

        if (baseCmd === '.stopjadwal') {
            if (!isOwner) return;
            const arg = (parts[1] || '').replace('#', '').toLowerCase();
            if (!arg) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Masukkan ID jadwal atau *all*.\nContoh: *.stopjadwal 1* atau *.stopjadwal all*' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            if (arg === 'all') {
                const activeJobs = schedules.filter((j) => j.status === 'ACTIVE');
                if (activeJobs.length === 0) {
                    const sent = await sock.sendMessage(remoteJid, { text: '📭 Tidak ada jadwal aktif untuk dihentikan.' }, { quoted: msg });
                    trackBotSentId(sent?.key?.id);
                    return;
                }
                const stopTime = formatWib();
                for (const j of activeJobs) {
                    j.status = 'STOPPED';
                    j.logs.push(`${stopTime} - Dihentikan manual (${j.sentCount}/${j.totalCount})`);
                }
                saveSchedules(schedules);
                const sent = await sock.sendMessage(remoteJid, { text: `🛑 *${activeJobs.length} jadwal aktif* berhasil dihentikan.` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
                return;
            }

            const targetId = Number(arg);
            const job = schedules.find((j) => j.id === targetId && j.status === 'ACTIVE');
            if (!job) {
                const sent = await sock.sendMessage(remoteJid, { text: `❌ Jadwal aktif *#${arg}* tidak ditemukan.` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
                return;
            }

            job.status = 'STOPPED';
            job.logs.push(`${formatWib()} - Dihentikan manual (${job.sentCount}/${job.totalCount})`);
            saveSchedules(schedules);
            const sent = await sock.sendMessage(
                remoteJid,
                { text: `🛑 *Jadwal #${job.id}* (${job.targetLabel}) dihentikan pada progres *${job.sentCount}/${job.totalCount}*.` },
                { quoted: msg }
            );
            trackBotSentId(sent?.key?.id);
            return;
        }

        if (baseCmd === '.riwayatjadwal') {
            if (!isOwner) return;
            const pastJobs = schedules.filter((j) => j.status !== 'ACTIVE').slice(-10).reverse();
            if (pastJobs.length === 0) {
                const sent = await sock.sendMessage(remoteJid, { text: '📭 Belum ada riwayat pesan terjadwal.' }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
                return;
            }

            const lines = pastJobs.map((j) => {
                const icon = j.status === 'COMPLETED' ? '✅' : j.status === 'STOPPED' ? '🛑' : '❌';
                const lastLog = j.logs[j.logs.length - 1] || j.scheduledText;
                return `${icon} *#${j.id}* → ${j.targetLabel} (${j.sentCount}/${j.totalCount})\n   ${lastLog}`;
            });

            const sent = await sock.sendMessage(
                remoteJid,
                { text: `📜 *Riwayat 10 Jadwal Terakhir*\n\n${lines.join('\n\n')}\n\n_Ketik .hapusriwayat untuk membersihkan._` },
                { quoted: msg }
            );
            trackBotSentId(sent?.key?.id);
            return;
        }

        if (baseCmd === '.hapusriwayat') {
            if (!isOwner) return;
            const before = schedules.length;
            schedules = schedules.filter((j) => j.status === 'ACTIVE');
            saveSchedules(schedules);
            const deleted = before - schedules.length;
            const sent = await sock.sendMessage(remoteJid, { text: `🗑️ *${deleted} riwayat jadwal* dibersihkan.` }, { quoted: msg });
            trackBotSentId(sent?.key?.id);
            return;
        }

        if (isEdited) return;

        // === MENU UTAMA ===
        if (baseCmd === '.menu') {
            const modeBadge = botSettings.adminOnly ? '🔒 Admin Only' : '🌐 Public';
            let menuText =
                `*BOT SOUND STICKER & MEDIA* (${modeBadge})\n\n` +
                `*1. Pembuat Stiker:*\n` +
                `• *.s* → Ubah foto/video/stiker jadi stiker (auto transparan)\n` +
                `  _(Arah: tengah, atas, bawah, kiri, kanan | Potong: cut 5 6)_\n` +
                `• *.sa* → Ubah video jadi Sound Sticker bersuara\n` +
                `• *.sa* _(Foto + Audio/VN)_ → Kirim foto sambil balas VN/audio, atau balas foto dengan VN/audio ber-caption *.sa*\n` +
                `• *.sa tengah cut 5 6 efek bass vol max* → Gabungan crop, potong durasi, efek suara & volume\n` +
                `  _(Opsi volume: vol 2, vol 15db, vol max, vol 0.5)_\n\n` +
                `💡 *Tips Suara Keras:*\n` +
                `Gunakan tombol *Teruskan (Forward)* atau *Beri Bintang* saat mengirim ulang Sound Sticker agar suaranya tetap keras (jika disimpan ke Favorit, WhatsApp otomatis mengecilkan volumenya).\n\n` +
                `*2. Downloader & Pemutar Lagu:*\n` +
                `• *.dl <link>* → Unduh video TikTok, IG Reels, YT Shorts, atau X/Twitter\n` +
                `  _(Menampilkan pilihan resolusi asli maks 720p, atau ketik: .dl <link> 480p)_\n` +
                `• *.lagu <judul>* / *.play <judul>* → Cari lagu & tampilkan 5 pilihan\n` +
                `• *.1* – *.5* → Pilih nomor dari hasil pencarian lagu / resolusi video\n\n` +
                `*3. Editor, Efek Suara & Konversi:*\n` +
                `• *.efek <jenis>* → Ubah suara pada VN, audio, atau video _(bisa juga dipakai di .sa)_\n` +
                `  _(Pilihan: bass, tupai, slow, gema, robot)_\n` +
                `• *.vol <angka>* → Ubah volume video atau audio/VN\n` +
                `  _(Contoh: .vol 2, .vol 15db, .vol max, .vol 0.5)_\n` +
                `• *.speed <angka>* → Ubah kecepatan video atau VN/audio _(contoh: .speed 1.5, .speed 2, .speed 0.5)_\n` +
                `• *.res <resolusi>* → Ubah resolusi video di chat _(contoh: .res 720p, .res 480p, .res 360p)_\n` +
                `• *.reverse* → Putar balik (rewind) video atau VN/audio beserta suaranya\n` +
                `• *.cut <mulai> <durasi>* → Potong bagian video/audio _(contoh: .cut 10 6 atau .cut 1:15 8)_\n` +
                `• *.tomp3* → Ambil audio dari video\n` +
                `• *.tovid* → Ubah stiker bergerak (termasuk Sound Sticker) jadi video MP4\n` +
                `• *.toimg* → Ubah stiker diam jadi gambar PNG`;

            if (isOwner && isSelfChat) {
                menuText +=
                    `\n\n━━━━━━━━━━━━━━━━━━\n` +
                    `👑 *MENU KHUSUS OWNER* _(hanya tampil di Self-Chat)_\n\n` +
                    `*Kontrol Akses, Watermark & Cache:*\n` +
                    `• *.admin* → Kunci bot (hanya kamu yang bisa pakai)\n` +
                    `• *.public* → Buka akses bot untuk semua orang\n` +
                    `• *.wm Pack | Author* → Ubah watermark nama pack stiker\n` +
                    `• *.hapuscache* → Bersihkan file sampah & cache bot beserta riwayatnya\n\n` +
                    `*Pesan Terjadwal & Sistem:*\n` +
                    `• *.jadwal* 0812xxx, 12:30, 1, pesan\n` +
                    `  _(Atau ketik .jadwal saja lalu Edit pesanmu)_\n` +
                    `• *.listjadwal* → Cek antrean & hitung mundur\n` +
                    `• *.stopjadwal* id / all → Hentikan jadwal\n` +
                    `• *.riwayatjadwal* → Catatan terkirim & berhenti\n` +
                    `• *.hapusriwayat* → Bersihkan riwayat jadwal\n` +
                    `• *.jam* → Cek waktu realtime WIB bot\n` +
                    `• *.ping* → Cek kecepatan respons & RAM Termux`;
            }

            const sent = await sock.sendMessage(remoteJid, { text: menuText }, { quoted: msg });
            trackBotSentId(sent?.key?.id);
            return;
        }

        // === CEK STATUS BOT & RAM (.ping) ===
        if (baseCmd === '.ping') {
            const startTick = Date.now();
            const freeMemMB = Math.round(os.freemem() / 1024 / 1024);
            const totalMemMB = Math.round(os.totalmem() / 1024 / 1024);
            const uptimeSec = Math.floor(process.uptime());
            const upHours = Math.floor(uptimeSec / 3600);
            const upMins = Math.floor((uptimeSec % 3600) / 60);
            const latency = Date.now() - startTick;

            const sent = await sock.sendMessage(
                remoteJid,
                {
                    text:
                        `⚡ *Status Bot Termux*\n` +
                        `• Mode: *${botSettings.adminOnly ? 'Admin Only' : 'Public'}*\n` +
                        `• Respon: *${latency} ms*\n` +
                        `• Aktif selama: *${upHours} jam ${upMins} menit*\n` +
                        `• RAM Tersisa: *${freeMemMB} MB / ${totalMemMB} MB*`
                },
                { quoted: msg }
            );
            trackBotSentId(sent?.key?.id);
            return;
        }

        // === DOWNLOADER VIDEO SOSMED (.dl <link> [resolusi]) ===
        const searchSessionKey = `${remoteJid}_${senderDigits || 'user'}`;

        async function sendDownloadedVideoFile(videoUrl, chosenOption, videoTitle) {
            const stamp = Date.now();
            const tempMp4 = path.join(__dirname, `dl_${stamp}.mp4`);
            try {
                await downloadSocialVideoMp4(videoUrl, chosenOption, tempMp4);
                const fileSizeMB = fs.statSync(tempMp4).size / (1024 * 1024);
                const captionText = `🎬 *${videoTitle}*\nResolusi: *${chosenOption.label}* (${fileSizeMB.toFixed(1)} MB)`;

                let sent;
                if (fileSizeMB > 45) {
                    sent = await sock.sendMessage(
                        remoteJid,
                        {
                            document: fs.readFileSync(tempMp4),
                            mimetype: 'video/mp4',
                            fileName: `${videoTitle.replace(/[^a-zA-Z0-9 _-]/g, '').trim() || 'video'}_${chosenOption.p}p.mp4`,
                            caption: captionText
                        },
                        { quoted: msg }
                    );
                } else {
                    sent = await sock.sendMessage(
                        remoteJid,
                        {
                            video: fs.readFileSync(tempMp4),
                            caption: captionText
                        },
                        { quoted: msg }
                    );
                }
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
            } finally {
                if (fs.existsSync(tempMp4)) fs.unlinkSync(tempMp4);
            }
        }

        if (baseCmd === '.dl' || baseCmd === '.download') {
            const rawBody = caption.slice(parts[0].length).trim();
            const urlMatch = rawBody.match(/https?:\/\/[^\s]+/i);

            if (!urlMatch) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        text:
                            '⚠️ Masukkan tautan video TikTok, Instagram Reels, YouTube Shorts, atau X/Twitter.\n' +
                            'Contoh:\n' +
                            '• *.dl https://vt.tiktok.com/xxxx/* (pilih resolusi)\n' +
                            '• *.dl https://vt.tiktok.com/xxxx/ 480p* (langsung unduh)'
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const cleanUrl = urlMatch[0];
            const restTokens = rawBody.replace(cleanUrl, '').trim().split(/\s+/).filter(Boolean);
            let requestedResP = null;
            for (const tok of restTokens) {
                const resMatch = tok.toLowerCase().match(/^(\d{3,4})p?$/);
                if (resMatch) {
                    requestedResP = Number(resMatch[1]);
                    break;
                }
            }

            try {
                await sock.sendMessage(remoteJid, { react: { text: '🔎', key: msg.key } });
                const meta = await fetchSocialVideoOptions(cleanUrl);

                if (requestedResP !== null) {
                    await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                    const chosen = pickClosestResolutionOption(meta.options, requestedResP);
                    await sendDownloadedVideoFile(cleanUrl, chosen, meta.title);
                    await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
                    return;
                }

                interactiveSessions.set(searchSessionKey, {
                    kind: 'dl',
                    url: cleanUrl,
                    title: meta.title,
                    items: meta.options,
                    expiresAt: Date.now() + INTERACTIVE_SESSION_TTL_MS
                });

                const resListText = meta.options
                    .map((opt, idx) => {
                        const sizeInfo = opt.sizeMB ? ` | ~${opt.sizeMB} MB` : '';
                        return `*${idx + 1}.* ${opt.label}${sizeInfo}`;
                    })
                    .join('\n');

                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        text:
                            `🎬 *${meta.title}*\n\n` +
                            `*Pilih Resolusi Asli (Maks 720p):*\n` +
                            `${resListText}\n\n` +
                            `_Ketik *.1* sampai *.${meta.options.length}* untuk mengunduh (berlaku 2 menit)._`
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                console.error('Detail Error .dl:', err);
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .dl: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            }
            return;
        }

        // === PEMUTAR LAGU INTERAKTIF (.lagu / .play & .1 - .5) ===
        if (baseCmd === '.lagu' || baseCmd === '.play') {
            const query = caption.slice(parts[0].length).trim();
            if (!query) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '🎵 Masukkan judul lagu yang ingin dicari.\nContoh: *.lagu Hindia Evaluasi*' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            try {
                await sock.sendMessage(remoteJid, { react: { text: '🔎', key: msg.key } });
                const result = await ytSearch(query);
                const videos = (result?.videos || [])
                    .filter((v) => v && v.url && v.seconds > 0 && v.seconds <= 600)
                    .slice(0, 5);

                if (videos.length === 0) {
                    await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                    const sent = await sock.sendMessage(
                        remoteJid,
                        { text: `❌ Lagu *${query}* tidak ditemukan (atau durasi melebihi 10 menit).` },
                        { quoted: msg }
                    );
                    trackBotSentId(sent?.key?.id);
                    return;
                }

                interactiveSessions.set(searchSessionKey, {
                    kind: 'song',
                    items: videos,
                    expiresAt: Date.now() + INTERACTIVE_SESSION_TTL_MS
                });

                const formattedList = videos
                    .map((v, idx) => {
                        const artistName = v.author?.name || 'Tidak diketahui';
                        const durText = v.timestamp || `${v.seconds}d`;
                        return `*${idx + 1}.* Nama: ${v.title}\n   Artis: ${artistName} | Durasi: ${durText}`;
                    })
                    .join('\n\n');

                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        text:
                            `🔎 *Search: ${query}*\n\n` +
                            `${formattedList}\n\n` +
                            `_Ketik *.1* sampai *.${videos.length}* untuk memilih (berlaku 2 menit)._`
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                console.error('Detail Error .lagu:', err);
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .lagu: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            }
            return;
        }

        const choiceMatch = baseCmd.match(/^\.([1-5])$/);
        if (choiceMatch) {
            const session = interactiveSessions.get(searchSessionKey);
            if (!session) return;

            if (Date.now() > session.expiresAt) {
                interactiveSessions.delete(searchSessionKey);
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⌛ Sesi pilihan sudah habis (2 menit). Silakan ulangi perintah *.lagu* atau *.dl*.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const idx = Number(choiceMatch[1]) - 1;
            const chosen = session.items[idx];
            if (!chosen) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: `⚠️ Pilihan hanya tersedia dari *.1* sampai *.${session.items.length}*.` },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            interactiveSessions.delete(searchSessionKey);

            // PILIHAN RESOLUSI VIDEO (.dl)
            if (session.kind === 'dl') {
                try {
                    await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                    await sendDownloadedVideoFile(session.url, chosen, session.title);
                    await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
                } catch (err) {
                    console.error('Detail Error unduh video .dl:', err);
                    await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                    const sent = await sock.sendMessage(remoteJid, { text: `Error .dl: ${err.message}` }, { quoted: msg });
                    trackBotSentId(sent?.key?.id);
                }
                return;
            }

            // PILIHAN LAGU (.lagu)
            const stamp = Date.now();
            const tempSongM4a = path.join(__dirname, `song_${stamp}.m4a`);

            try {
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                console.log(`[PROSES] Mengunduh lagu: ${chosen.title} (${chosen.url})`);

                await downloadSongAudioM4a(chosen.url, tempSongM4a);

                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        audio: fs.readFileSync(tempSongM4a),
                        mimetype: 'audio/mp4',
                        ptt: false,
                        seconds: chosen.seconds || undefined
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
                console.log(`[SELESAI] Lagu terkirim: ${chosen.title}`);
            } catch (err) {
                console.error('Detail Error unduh lagu:', err);
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error memutar lagu: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempSongM4a)) fs.unlinkSync(tempSongM4a);
            }
            return;
        }

        // === EKSTRAKSI MEDIA LENGKAP (MAIN + QUOTED + MEDIA STORE CACHE) ===
        const { cropMode, volumeFilter, volumeLabel, effectObj, cutStart, cutDuration } = parseStickerArgs(parts.slice(1));

        const mainExtracted = extractMediaFromUnwrapped(unwrappedMain);
        const quotedExtracted = extractMediaFromUnwrapped(unwrappedQuoted);
        const quotedId = ctxInfo?.stanzaId || '';
        const cachedQuoted = quotedId ? mediaStore.get(quotedId) : null;

        const mainMediaObj = mainExtracted ? { ...mainExtracted, key: msg.key } : null;

        let quotedMediaObj = null;
        if (cachedQuoted && (cachedQuoted.mediaData?.url || cachedQuoted.mediaData?.directPath)) {
            quotedMediaObj = {
                type: quotedExtracted?.type || cachedQuoted.type,
                mediaData: { ...(quotedExtracted?.mediaData || {}), ...cachedQuoted.mediaData },
                key: cachedQuoted.key || {
                    remoteJid,
                    id: quotedId,
                    fromMe: ctxInfo?.participant ? extractDigits(ctxInfo.participant) === botDigits : msg.key.fromMe,
                    participant: ctxInfo?.participant
                }
            };
        } else if (quotedExtracted) {
            quotedMediaObj = {
                ...quotedExtracted,
                key: {
                    remoteJid,
                    id: quotedId || msg.key.id,
                    fromMe: ctxInfo?.participant ? extractDigits(ctxInfo.participant) === botDigits : msg.key.fromMe,
                    participant: ctxInfo?.participant
                }
            };
        }

        const activeMedia = mainMediaObj || quotedMediaObj;

        const isSticker = activeMedia?.type === 'stickerMessage';
        const isAudio = activeMedia?.type === 'audioMessage';
        const isVideo =
            activeMedia?.type === 'videoMessage' ||
            Boolean(activeMedia?.mediaData?.isAnimated);

        // === PERINTAH .s ===
        if (baseCmd === '.s') {
            if (!activeMedia || isAudio) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                return;
            }

            const stamp = Date.now();
            const ext = isSticker ? 'webp' : isVideo ? 'mp4' : 'jpg';
            const tempIn = path.join(__dirname, `in_${stamp}.${ext}`);
            const tempWebp = path.join(__dirname, `out_${stamp}.webp`);

            try {
                console.log(`[PROSES] Membuat stiker .s (mode: ${cropMode}, video: ${isVideo})...`);
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });

                const buffer = await safeDownloadMedia(sock, activeMedia);
                fs.writeFileSync(tempIn, buffer);

                const info = await getMediaInfo(tempIn);
                const trim = isVideo
                    ? resolveTrimRange(info.rawDuration, cutStart, cutDuration, 30)
                    : { startSec: 0, durationSec: 1, ceilSeconds: 1 };

                await renderWebp(
                    tempIn,
                    tempWebp,
                    isVideo,
                    trim.ceilSeconds,
                    cropMode,
                    info.autoCrop,
                    trim.startSec,
                    1.0
                );
                const finalSticker = addStickerExif(fs.readFileSync(tempWebp));

                const sent = await sock.sendMessage(remoteJid, { sticker: finalSticker }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
                console.log('[SELESAI] Stiker .s terkirim!');
            } catch (err) {
                console.error('Detail Error .s:', err);
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .s: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempIn)) fs.unlinkSync(tempIn);
                if (fs.existsSync(tempWebp)) fs.unlinkSync(tempWebp);
            }
            return;
        }

        // === PERINTAH .sa (VIDEO -> SOUND STICKER, ATAU FOTO + AUDIO/VN -> SOUND STICKER) ===
        if (baseCmd === '.sa') {
            const isStaticImageMedia = (m) =>
                m && (m.type === 'imageMessage' || (m.type === 'stickerMessage' && !m.mediaData?.isAnimated));
            const isSoundSourceMedia = (m) =>
                m && (m.type === 'audioMessage' || m.type === 'videoMessage');

            let photoPair = null;
            if (isStaticImageMedia(mainMediaObj) && isSoundSourceMedia(quotedMediaObj)) {
                photoPair = { imageMedia: mainMediaObj, soundMedia: quotedMediaObj };
            } else if (isSoundSourceMedia(mainMediaObj) && isStaticImageMedia(quotedMediaObj)) {
                photoPair = { imageMedia: quotedMediaObj, soundMedia: mainMediaObj };
            }

            // JALUR A: SOUND STICKER DARI FOTO + AUDIO/VN
            if (photoPair) {
                const stamp = Date.now();
                const imgExt = photoPair.imageMedia.type === 'stickerMessage' ? 'webp' : 'jpg';
                const tempImg = path.join(__dirname, `sa_img_${stamp}.${imgExt}`);
                const tempSnd = path.join(__dirname, `sa_snd_${stamp}.media`);
                const tempWebp = path.join(__dirname, `sa_out_${stamp}.webp`);
                const tempM4a = path.join(__dirname, `sa_aud_${stamp}.m4a`);

                try {
                    await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                    const [imgBuf, sndBuf] = await Promise.all([
                        safeDownloadMedia(sock, photoPair.imageMedia),
                        safeDownloadMedia(sock, photoPair.soundMedia)
                    ]);
                    fs.writeFileSync(tempImg, imgBuf);
                    fs.writeFileSync(tempSnd, sndBuf);

                    const [imgInfo, sndInfo] = await Promise.all([
                        getMediaInfo(tempImg),
                        getMediaInfo(tempSnd)
                    ]);

                    if (!sndInfo.hasAudio) {
                        throw new Error('Media suara yang dipilih tidak memiliki audio.');
                    }

                    const trim = resolveTrimRange(sndInfo.rawDuration, cutStart, cutDuration, 30);
                    const speedRatio = effectObj?.speedRatio || 1.0;
                    const finalAudSeconds = Math.min(30, Math.max(1, Math.ceil(trim.durationSec / speedRatio)));

                    const audioFilterChain = composeAudioFilterChain({
                        effectObj,
                        volumeFilter,
                        useDefaultLoud: true
                    });

                    await renderAudioM4a(tempSnd, tempM4a, finalAudSeconds, audioFilterChain, trim.startSec);
                    await renderAnimatedImageWebp(tempImg, tempWebp, finalAudSeconds, cropMode, imgInfo.autoCrop);

                    const stickerBuffer = addStickerExif(fs.readFileSync(tempWebp), 'Sound Stickers', 'BotWA');
                    const audioBuffer = fs.readFileSync(tempM4a);

                    const uploadedSticker = await prepareWAMessageMedia(
                        { sticker: stickerBuffer },
                        { upload: sock.waUploadToServer }
                    );

                    const uploadedAudio = await prepareWAMessageMedia(
                        {
                            audio: audioBuffer,
                            mimetype: 'audio/mp4',
                            ptt: false,
                            seconds: finalAudSeconds
                        },
                        { upload: sock.waUploadToServer }
                    );

                    uploadedSticker.stickerMessage.audioMessage = uploadedAudio.audioMessage;

                    const waMsg = generateWAMessageFromContent(
                        remoteJid,
                        { stickerMessage: uploadedSticker.stickerMessage },
                        { userJid: sock.user.id, quoted: msg }
                    );

                    await sock.relayMessage(remoteJid, waMsg.message, { messageId: waMsg.key.id });
                    trackBotSentId(waMsg?.key?.id);
                    rememberMediaMessage(waMsg);
                    await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
                    console.log('[SELESAI] Sound Sticker Foto berhasil terkirim!');
                } catch (err) {
                    console.error('Detail Error .sa foto:', err);
                    await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                    const sent = await sock.sendMessage(remoteJid, { text: `Error .sa foto: ${err.message}` }, { quoted: msg });
                    trackBotSentId(sent?.key?.id);
                } finally {
                    if (fs.existsSync(tempImg)) fs.unlinkSync(tempImg);
                    if (fs.existsSync(tempSnd)) fs.unlinkSync(tempSnd);
                    if (fs.existsSync(tempWebp)) fs.unlinkSync(tempWebp);
                    if (fs.existsSync(tempM4a)) fs.unlinkSync(tempM4a);
                }
                return;
            }

            // JALUR B: SOUND STICKER DARI VIDEO
            if (!activeMedia || !isVideo || isSticker || isAudio) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Kirim/balas *video* dengan *.sa*, atau kirim *foto* sambil membalas *VN/audio* dengan caption *.sa*.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const stamp = Date.now();
            const tempIn = path.join(__dirname, `sa_in_${stamp}.mp4`);
            const tempWebp = path.join(__dirname, `sa_out_${stamp}.webp`);
            const tempM4a = path.join(__dirname, `sa_aud_${stamp}.m4a`);

            try {
                console.log(`[PROSES] Mengunduh video untuk .sa (mode: ${cropMode}, efek: ${effectObj?.name || 'normal'}, vol: ${volumeLabel || 'auto-loud'})...`);
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });

                const buffer = await safeDownloadMedia(sock, activeMedia);
                fs.writeFileSync(tempIn, buffer);

                const info = await getMediaInfo(tempIn);
                if (!info.hasAudio) {
                    throw new Error('Video ini tidak memiliki audio. Gunakan .s untuk stiker tanpa suara.');
                }

                const trim = resolveTrimRange(info.rawDuration, cutStart, cutDuration, 30);
                const speedRatio = effectObj?.speedRatio || 1.0;
                const finalSeconds = Math.min(30, Math.max(1, Math.ceil(trim.durationSec / speedRatio)));

                const audioFilterChain = composeAudioFilterChain({
                    effectObj,
                    volumeFilter,
                    useDefaultLoud: true
                });

                await renderWebp(
                    tempIn,
                    tempWebp,
                    true,
                    trim.ceilSeconds,
                    cropMode,
                    info.autoCrop,
                    trim.startSec,
                    speedRatio
                );
                await renderAudioM4a(tempIn, tempM4a, finalSeconds, audioFilterChain, trim.startSec);

                const rawWebp = fs.readFileSync(tempWebp);
                const sizeKB = Math.round(rawWebp.length / 1024);
                console.log(`[INFO] Ukuran akhir WebP: ${sizeKB} KB`);

                const stickerBuffer = addStickerExif(rawWebp, 'Sound Stickers', 'BotWA');
                const audioBuffer = fs.readFileSync(tempM4a);

                const uploadedSticker = await prepareWAMessageMedia(
                    { sticker: stickerBuffer },
                    { upload: sock.waUploadToServer }
                );

                const uploadedAudio = await prepareWAMessageMedia(
                    {
                        audio: audioBuffer,
                        mimetype: 'audio/mp4',
                        ptt: false,
                        seconds: finalSeconds
                    },
                    { upload: sock.waUploadToServer }
                );

                uploadedSticker.stickerMessage.audioMessage = uploadedAudio.audioMessage;

                const waMsg = generateWAMessageFromContent(
                    remoteJid,
                    { stickerMessage: uploadedSticker.stickerMessage },
                    { userJid: sock.user.id, quoted: msg }
                );

                await sock.relayMessage(remoteJid, waMsg.message, { messageId: waMsg.key.id });
                trackBotSentId(waMsg?.key?.id);
                rememberMediaMessage(waMsg);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
                console.log('[SELESAI] Sound Sticker berhasil terkirim!');
            } catch (err) {
                console.error('Detail Error .sa:', err);
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .sa: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempIn)) fs.unlinkSync(tempIn);
                if (fs.existsSync(tempWebp)) fs.unlinkSync(tempWebp);
                if (fs.existsSync(tempM4a)) fs.unlinkSync(tempM4a);
            }
            return;
        }

        // === PERINTAH .speed (UBAH KECEPATAN VIDEO & AUDIO/VN SECARA SINKRON) ===
        if (baseCmd === '.speed') {
            const rawSpd = (parts[1] || '').toLowerCase().replace(/x$/, '');
            const spdVal = Number(rawSpd);

            if (!rawSpd || Number.isNaN(spdVal) || spdVal < 0.25 || spdVal > 4.0) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Masukkan angka kecepatan antara *0.25* sampai *4*.\nContoh: *.speed 1.5*, *.speed 2*, atau *.speed 0.5*' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            if (!activeMedia || (!isVideo && !isAudio) || isSticker) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Balas atau kirim *video* maupun *VN/audio* yang ingin diubah kecepatannya.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const stamp = Date.now();
            const atempoChain = buildAtempoChain(spdVal);

            if (isAudio) {
                const tempIn = path.join(__dirname, `spd_aud_in_${stamp}.audio`);
                const tempOut = path.join(__dirname, `spd_aud_out_${stamp}.m4a`);
                try {
                    await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                    const buf = await safeDownloadMedia(sock, activeMedia);
                    fs.writeFileSync(tempIn, buf);

                    await renderAudioM4a(tempIn, tempOut, null, atempoChain, 0);
                    const isPtt = Boolean(activeMedia.mediaData?.ptt);
                    const sent = await sock.sendMessage(
                        remoteJid,
                        {
                            audio: fs.readFileSync(tempOut),
                            mimetype: 'audio/mp4',
                            ptt: isPtt
                        },
                        { quoted: msg }
                    );
                    trackBotSentId(sent?.key?.id);
                    rememberMediaMessage(sent);
                    await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
                } catch (err) {
                    await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                    const sent = await sock.sendMessage(remoteJid, { text: `Error .speed audio: ${err.message}` }, { quoted: msg });
                    trackBotSentId(sent?.key?.id);
                } finally {
                    if (fs.existsSync(tempIn)) fs.unlinkSync(tempIn);
                    if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut);
                }
                return;
            }

            const tempVidIn = path.join(__dirname, `spd_vid_in_${stamp}.mp4`);
            const tempVidOut = path.join(__dirname, `spd_vid_out_${stamp}.mp4`);
            try {
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                const buf = await safeDownloadMedia(sock, activeMedia);
                fs.writeFileSync(tempVidIn, buf);

                const info = await getMediaInfo(tempVidIn);
                await renderVideoProcessed(tempVidIn, tempVidOut, {
                    audioFilter: info.hasAudio ? atempoChain : null,
                    speedRatio: spdVal,
                    hasAudio: info.hasAudio
                });

                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        video: fs.readFileSync(tempVidOut),
                        caption: `⏩ Kecepatan diubah menjadi *${spdVal}x*`
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .speed video: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempVidIn)) fs.unlinkSync(tempVidIn);
                if (fs.existsSync(tempVidOut)) fs.unlinkSync(tempVidOut);
            }
            return;
        }

        // === PERINTAH .res (UBAH RESOLUSI VIDEO DI CHAT MAKS 720p) ===
        if (baseCmd === '.res' || baseCmd === '.resolusi') {
            const resMatch = (parts[1] || '').toLowerCase().match(/^(\d{3,4})p?$/);
            if (!resMatch) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Masukkan target resolusi (maksimal 720p).\nContoh: *.res 720p*, *.res 480p*, atau *.res 360p*' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            if (!activeMedia || !isVideo || isSticker || isAudio) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Balas atau kirim *video* yang ingin diubah resolusinya.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const targetP = Math.min(720, Math.max(144, Number(resMatch[1])));
            const stamp = Date.now();
            const tempVidIn = path.join(__dirname, `res_vid_in_${stamp}.mp4`);
            const tempVidOut = path.join(__dirname, `res_vid_out_${stamp}.mp4`);

            try {
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                const buf = await safeDownloadMedia(sock, activeMedia);
                fs.writeFileSync(tempVidIn, buf);

                const info = await getMediaInfo(tempVidIn);
                await renderVideoProcessed(tempVidIn, tempVidOut, {
                    hasAudio: info.hasAudio,
                    targetResP: targetP
                });

                const outInfo = await getMediaInfo(tempVidOut);
                const actualShortP = outInfo.origW && outInfo.origH ? Math.min(outInfo.origW, outInfo.origH) : targetP;
                const outSizeMB = (fs.statSync(tempVidOut).size / (1024 * 1024)).toFixed(1);

                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        video: fs.readFileSync(tempVidOut),
                        caption: `🎞️ Resolusi disesuaikan ke *${actualShortP}p* (${outSizeMB} MB)`
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .res: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempVidIn)) fs.unlinkSync(tempVidIn);
                if (fs.existsSync(tempVidOut)) fs.unlinkSync(tempVidOut);
            }
            return;
        }

        // === PERINTAH .reverse (PUTAR BALIK VIDEO & AUDIO/VN) ===
        if (baseCmd === '.reverse' || baseCmd === '.rewind') {
            if (!activeMedia || (!isVideo && !isAudio) || isSticker) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Balas atau kirim *video* maupun *VN/audio* yang ingin diputar balik.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const stamp = Date.now();
            if (isAudio) {
                const tempIn = path.join(__dirname, `rev_aud_in_${stamp}.audio`);
                const tempOut = path.join(__dirname, `rev_aud_out_${stamp}.m4a`);
                try {
                    await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                    const buf = await safeDownloadMedia(sock, activeMedia);
                    fs.writeFileSync(tempIn, buf);

                    const info = await getMediaInfo(tempIn);
                    const revAudDur = Math.min(30, Math.max(1, info.rawDuration));

                    await renderAudioM4a(tempIn, tempOut, revAudDur, 'areverse', 0);
                    const isPtt = Boolean(activeMedia.mediaData?.ptt);
                    const sent = await sock.sendMessage(
                        remoteJid,
                        {
                            audio: fs.readFileSync(tempOut),
                            mimetype: 'audio/mp4',
                            ptt: isPtt
                        },
                        { quoted: msg }
                    );
                    trackBotSentId(sent?.key?.id);
                    rememberMediaMessage(sent);
                    await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
                } catch (err) {
                    await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                    const sent = await sock.sendMessage(remoteJid, { text: `Error .reverse audio: ${err.message}` }, { quoted: msg });
                    trackBotSentId(sent?.key?.id);
                } finally {
                    if (fs.existsSync(tempIn)) fs.unlinkSync(tempIn);
                    if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut);
                }
                return;
            }

            const tempVidIn = path.join(__dirname, `rev_vid_in_${stamp}.mp4`);
            const tempVidOut = path.join(__dirname, `rev_vid_out_${stamp}.mp4`);
            try {
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                const buf = await safeDownloadMedia(sock, activeMedia);
                fs.writeFileSync(tempVidIn, buf);

                const info = await getMediaInfo(tempVidIn);
                await renderVideoReverse(tempVidIn, tempVidOut, info.hasAudio, 15);

                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        video: fs.readFileSync(tempVidOut),
                        caption: `⏪ Video berhasil diputar balik${info.rawDuration > 15 ? ' _(maksimal 15 detik pertama)_' : ''}!`
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .reverse video: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempVidIn)) fs.unlinkSync(tempVidIn);
                if (fs.existsSync(tempVidOut)) fs.unlinkSync(tempVidOut);
            }
            return;
        }

        // === PERINTAH .efek (PENGUBAH SUARA MANDIRI UNTUK VN, AUDIO, ATAU VIDEO) ===
        if (baseCmd === '.efek' || baseCmd === '.effect') {
            const parsedFx = parseVoiceEffect(parts[1]);
            if (!parsedFx) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        text:
                            '⚠️ Pilih jenis efek suara:\n' +
                            '• *.efek bass* (Bass Boost menggelegar)\n' +
                            '• *.efek tupai* (Suara melengking cepat)\n' +
                            '• *.efek slow* (Suara berat lambat)\n' +
                            '• *.efek gema* (Gema ruangan)\n' +
                            '• *.efek robot* (Suara robot)'
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            if (!activeMedia || (!isVideo && !isAudio) || isSticker) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Balas atau kirim *VN/audio* maupun *video* yang ingin diubah suaranya.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const stamp = Date.now();
            const finalChain = composeAudioFilterChain({ effectObj: parsedFx, volumeFilter });

            if (isAudio) {
                const tempIn = path.join(__dirname, `fx_aud_in_${stamp}.audio`);
                const tempOut = path.join(__dirname, `fx_aud_out_${stamp}.m4a`);
                try {
                    await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                    const buf = await safeDownloadMedia(sock, activeMedia);
                    fs.writeFileSync(tempIn, buf);

                    await renderAudioM4a(tempIn, tempOut, null, finalChain, 0);
                    const isPtt = Boolean(activeMedia.mediaData?.ptt);
                    const sent = await sock.sendMessage(
                        remoteJid,
                        {
                            audio: fs.readFileSync(tempOut),
                            mimetype: 'audio/mp4',
                            ptt: isPtt
                        },
                        { quoted: msg }
                    );
                    trackBotSentId(sent?.key?.id);
                    rememberMediaMessage(sent);
                    await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
                } catch (err) {
                    await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                    const sent = await sock.sendMessage(remoteJid, { text: `Error .efek: ${err.message}` }, { quoted: msg });
                    trackBotSentId(sent?.key?.id);
                } finally {
                    if (fs.existsSync(tempIn)) fs.unlinkSync(tempIn);
                    if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut);
                }
                return;
            }

            const tempVidIn = path.join(__dirname, `fx_vid_in_${stamp}.mp4`);
            const tempVidOut = path.join(__dirname, `fx_vid_out_${stamp}.mp4`);
            try {
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                const buf = await safeDownloadMedia(sock, activeMedia);
                fs.writeFileSync(tempVidIn, buf);

                const info = await getMediaInfo(tempVidIn);
                if (!info.hasAudio) {
                    throw new Error('Video ini tidak memiliki audio.');
                }

                await renderVideoProcessed(tempVidIn, tempVidOut, {
                    audioFilter: finalChain,
                    speedRatio: parsedFx.speedRatio,
                    hasAudio: true
                });

                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        video: fs.readFileSync(tempVidOut),
                        caption: `🎙️ Efek suara: *${parsedFx.label}*`
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .efek video: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempVidIn)) fs.unlinkSync(tempVidIn);
                if (fs.existsSync(tempVidOut)) fs.unlinkSync(tempVidOut);
            }
            return;
        }

        // === PERINTAH .cut (POTONG BAGIAN VIDEO / AUDIO SECARA MANDIRI) ===
        if (baseCmd === '.cut' || baseCmd === '.potong') {
            const startArg = parseTimeSeconds(parts[1]);
            const durArg = parseTimeSeconds(parts[2]);

            if (startArg === null) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Format potong bagian:\n• *.cut 10 6* (mulai detik ke-10, ambil 6 detik)\n• *.cut 1:15 8* (mulai menit 1:15, ambil 8 detik)' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            if (!activeMedia || (!isVideo && !isAudio) || isSticker) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Balas atau kirim *video* maupun *audio/VN* yang ingin dipotong.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const stamp = Date.now();
            if (isAudio) {
                const tempIn = path.join(__dirname, `cut_aud_in_${stamp}.audio`);
                const tempOut = path.join(__dirname, `cut_aud_out_${stamp}.m4a`);
                try {
                    await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                    const buf = await safeDownloadMedia(sock, activeMedia);
                    fs.writeFileSync(tempIn, buf);

                    const info = await getMediaInfo(tempIn);
                    const trim = resolveTrimRange(info.rawDuration, startArg, durArg, null);

                    await renderAudioM4a(tempIn, tempOut, trim.durationSec, null, trim.startSec);
                    const isPtt = Boolean(activeMedia.mediaData?.ptt);
                    const sent = await sock.sendMessage(
                        remoteJid,
                        {
                            audio: fs.readFileSync(tempOut),
                            mimetype: 'audio/mp4',
                            ptt: isPtt
                        },
                        { quoted: msg }
                    );
                    trackBotSentId(sent?.key?.id);
                    rememberMediaMessage(sent);
                    await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
                } catch (err) {
                    await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                    const sent = await sock.sendMessage(remoteJid, { text: `Error .cut: ${err.message}` }, { quoted: msg });
                    trackBotSentId(sent?.key?.id);
                } finally {
                    if (fs.existsSync(tempIn)) fs.unlinkSync(tempIn);
                    if (fs.existsSync(tempOut)) fs.unlinkSync(tempOut);
                }
                return;
            }

            const tempVidIn = path.join(__dirname, `cut_vid_in_${stamp}.mp4`);
            const tempVidOut = path.join(__dirname, `cut_vid_out_${stamp}.mp4`);
            try {
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                const buf = await safeDownloadMedia(sock, activeMedia);
                fs.writeFileSync(tempVidIn, buf);

                const info = await getMediaInfo(tempVidIn);
                const trim = resolveTrimRange(info.rawDuration, startArg, durArg, null);

                await renderVideoProcessed(tempVidIn, tempVidOut, {
                    startSec: trim.startSec,
                    durationSec: trim.durationSec,
                    hasAudio: info.hasAudio
                });

                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        video: fs.readFileSync(tempVidOut),
                        caption: `✂️ Dipotong mulai *${startArg}d* (durasi *${Math.round(trim.durationSec)}d*)`
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .cut video: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempVidIn)) fs.unlinkSync(tempVidIn);
                if (fs.existsSync(tempVidOut)) fs.unlinkSync(tempVidOut);
            }
            return;
        }

        // === PERINTAH .vol (UNTUK VIDEO DAN AUDIO / VN, BUKAN STIKER) ===
        if (baseCmd === '.vol' || baseCmd === '.volume') {
            const rawVolArg = (parts[1] || '').toLowerCase();
            const parsedVol = parseVolumeToken(rawVolArg);

            if (!parsedVol) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Masukkan tingkat volume. Contoh:\n• *.vol 2* (2x lebih keras / 200%)\n• *.vol 15db* (naik +15dB)\n• *.vol max* (suara maksimal)\n• *.vol 0.5* (kecilkan 50%)' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            if (!activeMedia || (!isVideo && !isAudio) || isSticker) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Balas atau kirim *video* maupun *audio/VN* yang ingin diubah volumenya.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const stamp = Date.now();

            if (isAudio) {
                const tempAudIn = path.join(__dirname, `vol_aud_in_${stamp}.audio`);
                const tempAudOut = path.join(__dirname, `vol_aud_out_${stamp}.m4a`);

                try {
                    await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                    const audBuf = await safeDownloadMedia(sock, activeMedia);
                    fs.writeFileSync(tempAudIn, audBuf);

                    await renderAudioM4a(tempAudIn, tempAudOut, null, parsedVol.filter, 0);

                    const isPtt = Boolean(activeMedia.mediaData?.ptt);
                    const sent = await sock.sendMessage(
                        remoteJid,
                        {
                            audio: fs.readFileSync(tempAudOut),
                            mimetype: 'audio/mp4',
                            ptt: isPtt
                        },
                        { quoted: msg }
                    );
                    trackBotSentId(sent?.key?.id);
                    rememberMediaMessage(sent);
                    await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
                } catch (err) {
                    console.error('Detail Error .vol audio:', err);
                    await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                    const sent = await sock.sendMessage(remoteJid, { text: `Error .vol audio: ${err.message}` }, { quoted: msg });
                    trackBotSentId(sent?.key?.id);
                } finally {
                    if (fs.existsSync(tempAudIn)) fs.unlinkSync(tempAudIn);
                    if (fs.existsSync(tempAudOut)) fs.unlinkSync(tempAudOut);
                }
                return;
            }

            const tempVidIn = path.join(__dirname, `vol_vid_in_${stamp}.mp4`);
            const tempVidOut = path.join(__dirname, `vol_vid_out_${stamp}.mp4`);

            try {
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                const vidBuf = await safeDownloadMedia(sock, activeMedia);
                fs.writeFileSync(tempVidIn, vidBuf);

                const { hasAudio } = await getMediaInfo(tempVidIn);
                if (!hasAudio) {
                    await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                    const sent = await sock.sendMessage(remoteJid, { text: '⚠️ Video ini tidak memiliki audio.' }, { quoted: msg });
                    trackBotSentId(sent?.key?.id);
                    return;
                }

                await renderVideoProcessed(tempVidIn, tempVidOut, {
                    audioFilter: parsedVol.filter,
                    hasAudio: true
                });

                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        video: fs.readFileSync(tempVidOut),
                        caption: `🔊 Volume diubah ke *${parsedVol.label}*`
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                console.error('Detail Error .vol video:', err);
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .vol video: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempVidIn)) fs.unlinkSync(tempVidIn);
                if (fs.existsSync(tempVidOut)) fs.unlinkSync(tempVidOut);
            }
            return;
        }

        // === PERINTAH .tomp3 (HANYA UNTUK VIDEO) ===
        if (baseCmd === '.tomp3' || baseCmd === '.toaudio') {
            if (!activeMedia || !isVideo || isSticker || isAudio) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Balas atau kirim *video* yang ingin diambil audionya.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const stamp = Date.now();
            const tempIn = path.join(__dirname, `tomp3_in_${stamp}.mp4`);
            const tempM4a = path.join(__dirname, `tomp3_out_${stamp}.m4a`);

            try {
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                const buf = await safeDownloadMedia(sock, activeMedia);
                fs.writeFileSync(tempIn, buf);

                const { hasAudio } = await getMediaInfo(tempIn);
                if (!hasAudio) {
                    await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                    const sent = await sock.sendMessage(remoteJid, { text: '⚠️ Video ini tidak memiliki audio.' }, { quoted: msg });
                    trackBotSentId(sent?.key?.id);
                    return;
                }

                await renderAudioM4a(tempIn, tempM4a, null, null, 0);
                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        audio: fs.readFileSync(tempM4a),
                        mimetype: 'audio/mp4',
                        ptt: false
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);

                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                console.error('Detail Error .tomp3:', err);
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .tomp3: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempIn)) fs.unlinkSync(tempIn);
                if (fs.existsSync(tempM4a)) fs.unlinkSync(tempM4a);
            }
            return;
        }

        // === PERINTAH .tovid (STIKER ANIMASI / SOUND STICKER KE VIDEO MP4) ===
        if (baseCmd === '.tovid' || baseCmd === '.tomp4') {
            if (!isSticker || !activeMedia) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Balas stiker bergerak (atau Sound Sticker) dengan perintah *.tovid*.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const stamp = Date.now();
            const tempWebp = path.join(__dirname, `tovid_${stamp}.webp`);
            const tempAud = path.join(__dirname, `tovid_aud_${stamp}.m4a`);
            const tempMp4 = path.join(__dirname, `tovid_${stamp}.mp4`);

            try {
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                const webpBuf = await safeDownloadMedia(sock, activeMedia);
                fs.writeFileSync(tempWebp, webpBuf);

                let hasExtractedAudio = false;
                const embeddedAudio =
                    activeMedia.mediaData?.audioMessage ||
                    quotedExtracted?.mediaData?.audioMessage;
                console.log('[TOVID DEBUG] Audio tertanam terdeteksi:', Boolean(embeddedAudio));
                if (embeddedAudio && (embeddedAudio.url || embeddedAudio.directPath)) {
                    try {
                        const audBuf = await safeDownloadMedia(sock, {
                            type: 'audioMessage',
                            mediaData: embeddedAudio,
                            key: activeMedia.key
                        });
                        fs.writeFileSync(tempAud, audBuf);
                        hasExtractedAudio = true;
                        console.log('[TOVID DEBUG] Audio berhasil diunduh:', audBuf.length, 'bytes');
                    } catch (audErr) {
                        console.error('[TOVID AUDIO ERROR]:', audErr.message);
                    }
                }

                await convertAnimatedWebpToMp4(tempWebp, tempMp4, hasExtractedAudio ? tempAud : null);

                const sent = await sock.sendMessage(
                    remoteJid,
                    {
                        video: fs.readFileSync(tempMp4),
                        caption: hasExtractedAudio ? '🎬 Sound Sticker berhasil diubah ke video!' : '🎬 Stiker berhasil diubah ke video!'
                    },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                console.error('Detail Error .tovid:', err);
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .tovid: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempWebp)) fs.unlinkSync(tempWebp);
                if (fs.existsSync(tempAud)) fs.unlinkSync(tempAud);
                if (fs.existsSync(tempMp4)) fs.unlinkSync(tempMp4);
            }
            return;
        }

        // === PERINTAH .wm (KHUSUS OWNER - UBAH WATERMARK PACK & AUTHOR STIKER) ===
        if (baseCmd === '.wm') {
            if (!isOwner) return;
            if (!isSticker || !activeMedia) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Balas stiker yang ingin diubah namanya.\nContoh: *.wm Koleksi Saya | Budi*' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const rawWm = caption.slice(parts[0].length).trim();
            if (!rawWm) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Masukkan nama pack. Contoh: *.wm Nama Pack | Nama Pembuat*' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const [packRaw, authorRaw] = rawWm.split('|').map((s) => s.trim());
            const packName = packRaw || 'Sound Stickers';
            const authorName = authorRaw || 'BotWA';

            try {
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                const stickerBuf = await safeDownloadMedia(sock, activeMedia);
                const updatedSticker = addStickerExif(stickerBuf, packName, authorName);

                const sent = await sock.sendMessage(remoteJid, { sticker: updatedSticker }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .wm: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            }
            return;
        }

        // === PERINTAH .toimg (STIKER STATIS KE GAMBAR PNG) ===
        if (baseCmd === '.toimg') {
            if (!isSticker || !activeMedia || isVideo) {
                const sent = await sock.sendMessage(
                    remoteJid,
                    { text: '⚠️ Balas stiker biasa (tidak bergerak) dengan perintah *.toimg*.' },
                    { quoted: msg }
                );
                trackBotSentId(sent?.key?.id);
                return;
            }

            const stamp = Date.now();
            const tempWebp = path.join(__dirname, `toimg_${stamp}.webp`);
            const tempPng = path.join(__dirname, `toimg_${stamp}.png`);

            try {
                await sock.sendMessage(remoteJid, { react: { text: '⏳', key: msg.key } });
                const buf = await safeDownloadMedia(sock, activeMedia);
                fs.writeFileSync(tempWebp, buf);

                await convertWebpToPng(tempWebp, tempPng);
                const sent = await sock.sendMessage(remoteJid, { image: fs.readFileSync(tempPng) }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
                rememberMediaMessage(sent);
                await sock.sendMessage(remoteJid, { react: { text: '✅', key: msg.key } });
            } catch (err) {
                await sock.sendMessage(remoteJid, { react: { text: '❌', key: msg.key } });
                const sent = await sock.sendMessage(remoteJid, { text: `Error .toimg: ${err.message}` }, { quoted: msg });
                trackBotSentId(sent?.key?.id);
            } finally {
                if (fs.existsSync(tempWebp)) fs.unlinkSync(tempWebp);
                if (fs.existsSync(tempPng)) fs.unlinkSync(tempPng);
            }
            return;
        }
    }

    sock.ev.on('messaging-history.set', ({ messages }) => {
        if (!Array.isArray(messages)) return;
        let updated = false;
        for (const m of messages) {
            if (rememberMediaMessage(m, true)) updated = true;
        }
        if (updated) saveMediaStore();
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        for (const m of messages) {
            rememberMediaMessage(m);
            if (type === 'notify') {
                await handleIncomingMessage(m, false);
            }
        }
    });

    sock.ev.on('messages.update', async (updates) => {
        for (const { key, update } of updates) {
            const editedContent =
                update?.message?.editedMessage?.message ||
                update?.message?.protocolMessage?.editedMessage;

            if (editedContent) {
                await handleIncomingMessage({ key, message: editedContent }, true);
            }
        }
    });
}

startBot();
