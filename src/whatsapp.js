const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    Browsers
} = require('@whiskeysockets/baileys');
const { db } = require('./firebase');
const { useFirestoreAuthState } = require('./authState');
const { upsertChat, upsertMessage, markMessageDeleted, editMessage, isQuotaError, isCacheReady, chatsCache, messagesCache } = require('./cache');
const { describeMessage, extractEdit, extractRevoke, unwrap } = require('./messageParser');
const { decryptSecretEdit, isMessageEdit } = require('./secretEdit');

// --- BAILEYS SETUP ---
let qrCodeData = null;
let sock = null;
let isConnected = false;

let consecutiveAuthFailures = 0;
let consecutiveConnectFailures = 0;

let contactsSeen = 0;          // saved-contact events received (used to report a resync)
let resyncing = false;
let autoResyncTried = false;   // the automatic first-time name sync runs at most once per process

// Baileys swallows its own sync failures into a silent logger. This one stays quiet except for warnings,
// errors and app-state sync lines, which go to the Logs page (each distinct line at most once a minute).
function makeBaileysLogger() {
    const recent = new Map();
    const interesting = /sync|snapshot|patch|app.?state|offline/i;
    const emit = (lvl, a, b) => {
        let msg = typeof a === 'string' ? a : (typeof b === 'string' ? b : '');
        let detail = '';
        if (a && typeof a === 'object') {
            const e = a.error || a.err;
            detail = typeof e === 'string' ? e : (e && (e.message || e.stack)) || '';
            if (!msg) msg = a.msg || a.name || '';
        }
        if (lvl === 'info' && !interesting.test(msg)) return;
        const line = `Baileys ${lvl}: ${msg}${detail ? ' | ' + String(detail).split('\n')[0].slice(0, 160) : ''}`.trim();
        const now = Date.now();
        if (now - (recent.get(line) || 0) < 60000) return;
        recent.set(line, now);
        if (recent.size > 200) recent.clear();
        console.log('System: ' + line);
    };
    const noop = () => {};
    const log = {
        level: 'info',
        trace: noop,
        debug: noop,
        info: (a, b) => emit('info', a, b),
        warn: (a, b) => emit('warn', a, b),
        error: (a, b) => emit('error', a, b),
        fatal: (a, b) => emit('error', a, b),
        child: () => log
    };
    return log;
}

// Each start gets a generation number; events from older sockets are ignored.
// This is what makes relog safe (the old socket can never restart or rewrite auth).
let generation = 0;
let startTimer = null;
let currentAuth = null;

function scheduleStart(ms) {
    if (startTimer) clearTimeout(startTimer);
    startTimer = setTimeout(() => { startTimer = null; startWhatsApp(); }, ms);
}

// Finds a stored message by id (the edit may arrive under a different JID spelling than the original)
function findStoredMessage(chatId, id) {
    const direct = messagesCache.get(chatId)?.get(id);
    if (direct) return { chatId, msg: direct };
    for (const [cid, map] of messagesCache) {
        const m = map.get(id);
        if (m) return { chatId: cid, msg: m };
    }
    return null;
}

// Who sent a message: normalized user parts of every JID spelling (phone/LID), group JID excluded
function authorIds(key, meIds) {
    if (key.fromMe) return ['me'];
    const out = new Set();
    for (const j of [key.participant, key.participantAlt, key.remoteJid, key.remoteJidAlt]) {
        if (!j || typeof j !== 'string' || j.endsWith('@g.us') || j.endsWith('@broadcast')) continue;
        out.add(j.split('@')[0].split(':')[0]);
    }
    return [...out];
}

async function handleSecretEdit(msg, se, remoteJid) {
    const id = se.targetMessageKey?.id;
    const found = id && findStoredMessage(se.targetMessageKey.remoteJid || remoteJid, id);
    if (!found || !found.msg.ms) {
        console.log(`System: Encrypted edit for ${id} skipped (${found ? 'original has no saved secret' : 'original not in log'}).`);
        if (found) editMessage(found.chatId, id, '[--- Edited: new text could not be read ---]', Math.floor(Date.now() / 1000));   // at least flag it as edited
        return;
    }
    const k = msg.key;
    // Only the author may edit: ignore forged edits from other group members
    const origIds = found.msg.sa;
    if (!Array.isArray(origIds) || !origIds.length) {
        console.log(`System: Encrypted edit for ${id} skipped (original sender unknown).`);
        return;
    }
    const editIds = authorIds(k);
    if (!editIds.some(x => origIds.includes(x))) {
        console.log(`System: Encrypted edit for ${id} rejected (editor is not the original sender).`);
        return;
    }
    const me = sock?.user || {};
    const senders = [k.participant, k.remoteJid, k.participantAlt, k.remoteJidAlt, ...(k.fromMe ? [me.id, me.lid] : [])];
    // The key may have been derived with the phone JID while the chat is addressed by LID (or the reverse)
    const chat = chatsCache.get(found.chatId) || chatsCache.get(k.remoteJid);
    if (chat?.phoneNumber) senders.push(`${chat.phoneNumber}@s.whatsapp.net`);
    const lm = sock?.signalRepository?.lidMapping;
    for (const j of [k.participant, k.remoteJid]) {
        if (!j || j.endsWith('@g.us')) continue;
        try {
            if (j.endsWith('@lid') && lm?.getPNForLID) senders.push(await lm.getPNForLID(j));
            if (j.endsWith('@s.whatsapp.net') && lm?.getLIDForPN) senders.push(await lm.getLIDForPN(j));
        } catch (e) {}
    }
    const decoded = decryptSecretEdit(se, { secret: Buffer.from(found.msg.ms, 'base64'), senders });
    if (!decoded) {
        console.log(`System: Encrypted edit for ${id} could not be decrypted. tried=[${[...new Set(senders.filter(Boolean))].join(' | ')}] iv=${se.encIv?.length} payload=${se.encPayload?.length} secret=${found.msg.ms ? Buffer.from(found.msg.ms, 'base64').length : 0}`);
        editMessage(found.chatId, id, '[--- Edited: new text could not be read ---]', Math.floor(Date.now() / 1000));
        return;
    }
    const edit = extractEdit(decoded, { id, remoteJid: found.chatId }, undefined);
    let text = edit?.text;
    let ts = edit?.ts;
    if (!text) {
        const d = describeMessage(decoded.protocolMessage?.editedMessage || decoded);
        text = d?.text;
    }
    if (!text) {
        console.log(`System: Encrypted edit for ${id} decrypted but had no text (keys=[${Object.keys(decoded).join(',')}]).`);
        return;
    }
    if (!ts) {
        const ms = decoded.protocolMessage?.timestampMs;
        ts = ms ? Math.floor((typeof ms.toNumber === 'function' ? ms.toNumber() : Number(ms)) / 1000) : Math.floor(Date.now() / 1000);
    }
    editMessage(found.chatId, id, text, ts);
}

// WhatsApp rejects outdated client versions with status 405. fetchLatestBaileysVersion() only reads the
// constant in the Baileys repo (which lags behind), so ask web.whatsapp.com first and keep it as fallback.
async function resolveWaVersion() {
    const live = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(10000) });
    if (live.isLatest) {
        console.log(`System: Using WhatsApp Web version ${live.version.join('.')} (live).`);
        return live.version;
    }
    const { version } = await fetchLatestBaileysVersion({ signal: AbortSignal.timeout(10000) });
    console.log(`System: Live version lookup failed (${live.error?.message || 'unknown error'}). Using Baileys version ${version.join('.')}.`);
    return version;
}

// Baileys asks for only ONE batch of 100 queued (offline) items. With a bigger queue WhatsApp then waits,
// and live messages are held behind it. Keep asking until WhatsApp says the queue is finished.
function drainOfflineQueue(s) {
    let timer = null;
    let requests = 0;
    const stop = () => { clearInterval(timer); timer = null; };
    s.ws.on('CB:ib,,offline_preview', () => {
        if (timer) return;
        console.log('System: Offline queue found, requesting batches until it is finished.');
        timer = setInterval(() => {
            if (!s.ws.isOpen || requests >= 500) {
                console.log(`System: Stopped requesting offline batches after ${requests} request(s), queue not finished.`);
                return stop();
            }
            requests++;
            s.sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] })
                .catch(err => console.log(`System: Offline batch request failed: ${err.message}`));
        }, 3000);
    });
    s.ws.on('CB:ib,,offline', () => {
        if (timer) console.log(`System: Offline queue finished after ${requests} extra batch request(s).`);
        stop();
    });
    s.ev.on('connection.update', (u) => { if (u.connection === 'close') stop(); });
}

async function startWhatsApp() {
    const logger = makeBaileysLogger();
    const myGen = ++generation;

    let authResult;
    try {
        authResult = await useFirestoreAuthState(db, 'auth_store');
    } catch (err) {
        consecutiveAuthFailures++;
        const backoff = isQuotaError(err) ? 30 * 60 * 1000 : Math.min(5000 * Math.pow(2, consecutiveAuthFailures), 300000); // cap 5 min (30 min on quota errors)
        console.error(`System: Auth state read failed (attempt ${consecutiveAuthFailures}). Retrying in ${backoff / 1000}s.`);
        scheduleStart(backoff);
        return;
    }
    if (myGen !== generation) return;   // a relog happened while loading
    consecutiveAuthFailures = 0; // Reset on success

    const { state, saveCreds } = authResult;
    currentAuth = authResult;
    const version = await resolveWaVersion();
    if (myGen !== generation) return;   // a relog happened during the lookup

    console.log("System: Connecting to WhatsApp servers...");

    sock = makeWASocket({
        version,
        logger,
        auth: state,
        browser: Browsers.ubuntu('Chrome'),
        syncFullHistory: true,
        markOnlineOnConnect: false   // don't announce 'online' to contacts every time the socket connects
    });

    drainOfflineQueue(sock);

    sock.ev.on('connection.update', async (update) => {
        if (myGen !== generation) return;
        const { connection, lastDisconnect, qr } = update;
        if (update.receivedPendingNotifications) console.log("System: Pending (offline) messages received from WhatsApp.");

        if (qr) {
            console.log("System: No valid credentials. New QR Code generated.");
            qrCodeData = qr;
            isConnected = false;
        }

        if (connection === 'close') {
            isConnected = false;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            if (statusCode === DisconnectReason.restartRequired) {
                // Normal right after pairing: flush fresh creds to Firestore before restarting.
                console.log("System: Pairing finished, flushing auth and restarting socket...");
                try {
                    await authResult.flushNow();
                } catch (err) {
                    console.error("System: Flush before restart failed:", err.message);
                }
                scheduleStart(0);
            } else if (shouldReconnect) {
                consecutiveConnectFailures++;
                const backoff = Math.min(5000 * Math.pow(2, consecutiveConnectFailures), 300000); // cap 5 min
                console.log(`System: Connection closed (Status: ${statusCode}). Reconnecting in ${backoff / 1000}s...`);
                scheduleStart(backoff);
            } else {
                console.log("System: Device Logged Out. Wiping session from Firestore.");
                let wiped = true;
                try { await authResult.clearAll(); } catch (err) { wiped = false; console.error("System: Could not wipe auth:", err.message); }
                qrCodeData = null;
                consecutiveConnectFailures = 0;
                scheduleStart(wiped ? 0 : 60 * 1000);   // if the wipe failed, don't hammer the dead session
            }
        } else if (connection === 'open') {
            console.log("System: Connection Open and Authenticated. Firebase Auth Sync Active.");
            qrCodeData = null;
            isConnected = true;
            consecutiveConnectFailures = 0; // Reset on success
            authResult.flushNow().catch(() => {});   // persist the fresh session right away

            // First run after names were never stored: fetch them once, automatically.
            if (!autoResyncTried) {
                autoResyncTried = true;
                setTimeout(() => {
                    if (myGen !== generation || !isConnected || !isCacheReady() || chatsCache.size === 0) return;
                    for (const c of chatsCache.values()) if (c.savedName) return;   // names already present
                    resyncContacts()
                        .then(r => console.log(`System: Contact names synced automatically (${r.received} contacts received, sync version ${r.version}, contact key ${r.hasKey ? 'present' : 'missing'}).`))
                        .catch(e => console.log(`System: Automatic contact name sync skipped: ${e.message}`));
                }, 20000);
            }
        }
    });

    sock.ev.on('creds.update', saveCreds);

    // --- Contact names ---------------------------------------------------------
    // The same person can appear as a phone JID and as a LID. Remember which pairs we have seen so a
    // saved name is stored on BOTH, otherwise a chat that arrives as @lid never gets the name.
    const pairs = new Map();
    const norm = j => { const [u, srv] = String(j).split('@'); return u.split(':')[0] + '@' + srv; };   // drop the device suffix
    const pairUp = (a, b) => { if (a && b && a !== b) { a = norm(a); b = norm(b); pairs.set(a, b); pairs.set(b, a); } };
    // Looks only in memory and in Baileys' own stored phone<->LID table (never asks WhatsApp over the network,
    // so hundreds of contacts at once cannot trigger a storm of lookups). The table exists on Baileys 7+.
    const counterpart = async (jid) => {
        jid = norm(jid);
        if (pairs.has(jid)) return pairs.get(jid);
        try {
            const keys = sock?.authState?.keys;
            if (!keys) return null;
            const u = jid.split('@')[0];
            let other = null;
            if (jid.endsWith('@lid')) {
                const pn = (await keys.get('lid-mapping', [`${u}_reverse`]))[`${u}_reverse`];
                if (pn) other = `${pn}@s.whatsapp.net`;
            } else if (jid.endsWith('@s.whatsapp.net')) {
                const lid = (await keys.get('lid-mapping', [u]))[u];
                if (lid) other = `${lid}@lid`;
            }
            if (other) pairUp(jid, other);
            return other;
        } catch (e) { return null; }
    };
    sock.ev.on('lid-mapping.update', (m) => { for (const x of [].concat(m || [])) pairUp(x?.pn, x?.lid); });
    const isPn = j => typeof j === 'string' && j.endsWith('@s.whatsapp.net');
    const isLid = j => typeof j === 'string' && j.endsWith('@lid');

    sock.ev.on('contacts.upsert', async (contacts) => {
        contactsSeen += contacts.length;   // counted up front: saving them below takes a while
        for (const contact of contacts) {
            try {
                const pn = [contact.jid, contact.phoneNumber, contact.id].find(isPn);
                const lid = [contact.lid, contact.id].find(isLid);
                pairUp(pn, lid);

                const ids = new Set([contact.id, contact.lid, contact.jid, contact.phoneNumber].filter(j => typeof j === 'string' && j.includes('@')));
                for (const j of [...ids]) {
                    const other = await counterpart(j);
                    if (other) ids.add(other);
                }
                if (!ids.size) continue;

                const phone = [...ids].find(isPn);
                const data = {};
                if (contact.name) {
                    data.displayName = contact.name;      // the name saved in the phone's address book
                    data.savedName = contact.name;
                } else if (contact.notify) {
                    // Their own WhatsApp profile name: only use it when no saved name is known
                    const hasSaved = [...ids].some(j => chatsCache.get(j)?.savedName);
                    if (!hasSaved) data.displayName = contact.notify;
                }
                if (phone) data.phoneNumber = phone.split('@')[0].split(':')[0];   // lets the UI merge phone and LID chats

                if (!Object.keys(data).length) continue;
                for (const j of ids) upsertChat(j, data);
            } catch (err) {
                console.error('System: Saving a contact name failed:', err.message);
            }
        }
    });

    // A chat that arrives under one spelling (@lid) inherits the saved name stored under the other
    const inheritName = async (jid) => {
        if (!jid || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || chatsCache.get(jid)?.savedName) return;
        const other = await counterpart(jid);
        const src = other && chatsCache.get(other);
        if (src?.savedName) {
            const d = { displayName: src.savedName, savedName: src.savedName };
            if (src.phoneNumber) d.phoneNumber = src.phoneNumber;
            upsertChat(jid, d);
        }
    };

    // --- Group names -----------------------------------------------------------
    const groupAttempted = new Map();   // jid -> last attempt time
    const ensureGroupName = async (jid) => {
        if (!jid.endsWith('@g.us')) return;
        if (chatsCache.get(jid)?.displayName) return;
        const last = groupAttempted.get(jid) || 0;
        if (Date.now() - last < 10 * 60 * 1000) return;
        groupAttempted.set(jid, Date.now());
        try {
            const meta = await sock.groupMetadata(jid);
            if (meta?.subject) upsertChat(jid, { displayName: meta.subject, id: jid });
        } catch (err) {}
    };
    sock.ev.on('groups.upsert', (groups) => {
        for (const g of groups || []) if (g?.id && g.subject) upsertChat(g.id, { displayName: g.subject, id: g.id });
    });
    sock.ev.on('groups.update', (updates) => {
        for (const g of updates || []) if (g?.id && g.subject) upsertChat(g.id, { displayName: g.subject, id: g.id });
    });

    // --- Revokes / edits that arrive as updates --------------------------------
    sock.ev.on('messages.update', async (updates) => {
        for (const { key, update } of updates) {
            try {
                if (!key?.id || key.remoteJid === 'status@broadcast') continue;
                const revoked = update?.messageStubType === 1 || update?.messageStubType === 'REVOKE' ||
                    extractRevoke(update?.message);
                if (revoked) { markMessageDeleted(key.remoteJid, key.id); continue; }
                const ts = update?.messageTimestamp ? Number(update.messageTimestamp.low ?? update.messageTimestamp) : undefined;
                const edit = extractEdit(update?.message, key, ts);
                if (edit) editMessage(edit.key.remoteJid || key.remoteJid, edit.key.id, edit.text, edit.ts);
            } catch (err) { console.error('System: messages.update handling failed:', err.message); }
        }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        console.log(`System: Received ${messages.length} message event(s) (type=${type}).`);   // counts only, no content
        if (type !== 'notify' && type !== 'append') return;

        for (const msg of messages) {
            try {
                if (!msg.message) continue;

                const remoteJid = msg.key.remoteJid;
                if (remoteJid === 'status@broadcast') continue;

                // "Delete for everyone": keep the original text and just flag it
                const revokedKey = extractRevoke(msg.message);
                if (revokedKey) {
                    markMessageDeleted(revokedKey.remoteJid || remoteJid, revokedKey.id);
                    continue;
                }

                // Encrypted edits (secretEncryptedMessage): decrypt with the original's messageSecret
                const secretEdit = unwrap(msg.message).content.secretEncryptedMessage;
                if (isMessageEdit(secretEdit)) {
                    await handleSecretEdit(msg, secretEdit, remoteJid);
                    continue;
                }

                // Edits: keep the original AND every edited version
                const edit = extractEdit(msg.message);
                if (edit) {
                    editMessage(edit.key.remoteJid || remoteJid, edit.key.id, edit.text, edit.ts);
                    continue;
                }

                // Text, plus a readable placeholder for images, voice notes, stickers, etc.
                const described = describeMessage(msg.message);
                if (!described || !described.text) continue;

                const rawTs = msg.messageTimestamp;
                let timestamp = rawTs ? Number(typeof rawTs === 'object' ? (rawTs.low ?? rawTs) : rawTs) : 0;
                if (!timestamp || !isFinite(timestamp)) {
                    timestamp = Math.floor(Date.now() / 1000);
                    console.log(`System: Message ${msg.key.id} had no timestamp (type=${type}, fromMe=${!!msg.key.fromMe}); used server time.`);
                } else if (timestamp > 1e11) {
                    timestamp = Math.floor(timestamp / 1000);   // milliseconds -> seconds
                }

                if (!remoteJid.endsWith('@g.us') && msg.key.remoteJidAlt) pairUp(remoteJid, msg.key.remoteJidAlt);   // phone <-> LID, Baileys 7+
                const isFromMe = msg.key.fromMe || false;
                // In groups the pushName is the sender; fromMe is always "Me"
                const senderName = isFromMe ? "Me" : (msg.pushName || "Unknown");

                // Memory first, Firestore second (queued and retried if it is down)
                upsertChat(remoteJid, {
                    lastActive: timestamp,
                    id: remoteJid,
                    preview: described.text
                });

                // Keep the message secret: it is the only way to decrypt a later edit of this message
                const ctx = unwrap(msg.message).content.messageContextInfo || msg.message.messageContextInfo;
                const secretB64 = ctx?.messageSecret ? Buffer.from(ctx.messageSecret).toString('base64') : null;

                const data = {
                    text: described.text,
                    type: described.type,
                    senderId: remoteJid,
                    senderName: senderName,
                    timestamp: timestamp,
                    fromMe: isFromMe,
                    id: msg.key.id
                };
                if (described.viewOnce) data.viewOnce = true;
                if (secretB64) data.ms = secretB64;
                data.sa = authorIds(msg.key);
                upsertMessage(remoteJid, msg.key.id, data);

                ensureGroupName(remoteJid);
                inheritName(remoteJid).catch(() => {});
            } catch (err) {
                console.error(`System: Logging a message failed: ${err.message}`);
            }
        }
    });
}

// Relog: unlink, wipe the stored session, and start over so a fresh QR is shown.
async function relog() {
    console.log("System: Relog requested. Wiping session and restarting.");
    generation++;                         // silence the old socket
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    const oldSock = sock;
    const oldAuth = currentAuth;
    sock = null;
    currentAuth = null;
    isConnected = false;
    qrCodeData = null;
    consecutiveConnectFailures = 0;
    consecutiveAuthFailures = 0;

    if (oldSock) {
        try { await Promise.race([oldSock.logout(), new Promise(r => setTimeout(r, 5000))]); } catch (e) {}
        try { oldSock.end(undefined); } catch (e) {}
    }
    // Wipe through the live adapter if there is one, otherwise straight from Firestore
    try {
        if (oldAuth) {
            await oldAuth.clearAll();
        } else {
            const col = db.collection('auth_store');
            const batch = db.batch();
            const snap = await col.get();
            snap.forEach(d => batch.delete(d.ref));
            await batch.commit();
        }
    } catch (e) {
        scheduleStart(30 * 1000);   // never leave the server without a socket
        throw e;
    }
    scheduleStart(500);
}

// Ask WhatsApp to send every saved contact name again, without relinking.
// Baileys only asks for a full copy when its stored sync version is 0, so reset that version first.
async function resyncContacts() {
    if (!sock || !isConnected) throw new Error('Not connected to WhatsApp right now.');
    if (resyncing) throw new Error('A contact sync is already running.');
    resyncing = true;
    const before = contactsSeen;
    try {
        const collections = ['critical_block', 'critical_unblock_low', 'regular_high', 'regular_low', 'regular'];
        const reset = {};
        for (const c of collections) reset[c] = null;
        await sock.authState.keys.set({ 'app-state-sync-version': reset });
        await sock.resyncAppState(collections, false);
        // Baileys releases the contacts shortly AFTER this call returns; wait before counting them
        await new Promise(r => setTimeout(r, 3000));
        let version = 0;
        try {
            const st = (await sock.authState.keys.get('app-state-sync-version', ['critical_unblock_low']))['critical_unblock_low'];
            version = st ? Number(st.version) || 0 : 0;   // 0 = the sync did not complete
        } catch (e) {}
        return {
            received: contactsSeen - before,
            version,
            hasKey: !!sock.authState.creds.myAppStateKeyId   // the phone shares this key when the device is linked
        };
    } finally {
        resyncing = false;
    }
}

// Link with a phone number instead of a QR code (WhatsApp -> Linked devices -> Link with phone number)
async function requestPairing(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) throw new Error('Enter the number with country code, digits only.');
    if (isConnected) throw new Error('Already linked.');
    if (!sock || !qrCodeData) throw new Error('Not ready yet. Wait a few seconds and try again.');
    if (sock.authState.creds.registered) throw new Error('Session already registered.');
    return sock.requestPairingCode(digits);
}

module.exports = {
    startWhatsApp,
    requestPairing,
    relog,
    resyncContacts,
    flushAuth: () => (currentAuth ? currentAuth.flushNow() : Promise.resolve()),
    getQrCodeData: () => qrCodeData,
    getIsConnected: () => isConnected
};
