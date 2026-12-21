const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const cors = require('cors');

const ALLOWED_ORIGINS = [
  "https://anonglobe.vercel.app",
  "https://anonglobe-frontend.vercel.app"
];

const app = express();
app.use(cors({ origin: ALLOWED_ORIGINS }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: ALLOWED_ORIGINS, methods: ["GET", "POST"] }
});

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "8952723564:AAHPEytBkCLcR1l6M4VW-qMA0Q7btHSqvvs";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "5663722482";

const AWAY_GRACE_MS = 45 * 1000;

// ===== DDoS ও স্প্যাম প্রোটেকশন =====
const ipConnectionCount = new Map();
const MAX_CONN_PER_IP = 3;
const msgRateLimit = new Map();

let waitingQueue = [];
const activePairs = new Map();
const clientSockets = new Map();
const socketToClient = new Map();
const awayTimers = new Map();
const clientAwayState = new Map();

const chatMeta = new Map();
const chatHistory = new Map();
const userWarnings = new Map();
const bannedUsers = new Map();
const banIdToIP = new Map();
const userCountries = new Map();
const userIPs = new Map();
const pendingReports = new Map();
const pendingUnfriends = new Map(); // অফলাইনে থাকা ফ্রেন্ডদের আনফ্রেন্ড লিস্ট সেভ রাখার জন্য

function generateBanId() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = (len) => Array.from({ length: len }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  return `B-${part(4)}-${part(4)}`;
}

function telegramRequest(method, body = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const options = {
      hostname: 'api.telegram.org',
      port: 443,
      path: `/bot${TELEGRAM_BOT_TOKEN}/${method}`,
      method: 'POST',
      family: 4,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve({ ok: false, raw: data }); }
      });
    });
    req.on('error', (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

async function sendTelegramReport(text, reportId) {
  try {
    const cleanText = text.replace(/<[^>]*>/g, '');
    await telegramRequest('sendMessage', {
      chat_id: TELEGRAM_CHAT_ID,
      text: cleanText,
      reply_markup: reportId ? {
        inline_keyboard: [
          [
            { text: '🚫 Ban 1 Hour', callback_data: `ban1h:${reportId}` },
            { text: '⛔ Ban 24 Hours', callback_data: `ban24h:${reportId}` }
          ],
          [{ text: '✅ Ignore', callback_data: `ignore:${reportId}` }]
        ]
      } : undefined
    });
  } catch (err) { console.error('Telegram Error:', err); }
}

async function sendTelegramAppeal(text, banId) {
  try {
    await telegramRequest('sendMessage', {
      chat_id: TELEGRAM_CHAT_ID,
      text,
      reply_markup: {
        inline_keyboard: [[
          { text: '✅ Unban User', callback_data: `unban:${banId}` },
          { text: '❌ Reject Appeal', callback_data: `reject:${banId}` }
        ]]
      }
    });
  } catch (err) { console.error('Telegram Appeal Error:', err); }
}

let lastUpdateId = 0;
async function pollTelegramUpdates() {
  try {
    const res = await telegramRequest('getUpdates', {
      offset: lastUpdateId + 1,
      timeout: 20,
      allowed_updates: ['callback_query']
    });
    if (res && res.ok && Array.isArray(res.result)) {
      for (const update of res.result) {
        lastUpdateId = update.update_id;
        const cq = update.callback_query;
        if (!cq || !cq.data) continue;
        if (String(cq.from.id) !== String(TELEGRAM_CHAT_ID)) {
          await telegramRequest('answerCallbackQuery', { callback_query_id: cq.id, text: 'Unauthorized!' });
          continue;
        }
        const [action, refId] = cq.data.split(':');
        let statusText = '';
        if (action === 'ban1h' || action === 'ban24h') {
          const target = pendingReports.get(refId);
          if (!target) {
            statusText = '⚠️ Report expired or already handled.';
          } else {
            const hours = action === 'ban24h' ? 24 : 1;
            const until = Date.now() + hours * 60 * 60 * 1000;
            const banId = generateBanId();
            const banRecord = {
              until, banId,
              reason: target.reason || 'Reported for Rule Violation',
              desc: 'A moderator reviewed your chat and issued a temporary ban.',
              word: target.lastMessage || ''
            };
            bannedUsers.set(target.ip, banRecord);
            banIdToIP.set(banId, target.ip);
            for (const [cId, cIp] of userIPs.entries()) {
              if (cIp === target.ip) {
                const s = getSocketByClient(cId);
                if (s) s.emit('banned', banRecord);
                leaveChat(cId, 'disconnected');
              }
            }
            pendingReports.delete(refId);
            statusText = `✅ User banned for ${hours}h (ID: ${banId})`;
          }
        } else if (action === 'ignore') {
          pendingReports.delete(refId);
          statusText = '✅ Report ignored.';
        } else if (action === 'unban') {
          const targetIp = banIdToIP.get(refId);
          if (targetIp) {
            bannedUsers.delete(targetIp);
            userWarnings.delete(targetIp);
            banIdToIP.delete(refId);
            for (const [cId, cIp] of userIPs.entries()) {
              if (cIp === targetIp) {
                const s = getSocketByClient(cId);
                if (s) s.emit('unbanned');
              }
            }
            statusText = `✅ Unbanned ${refId}!`;
          } else { statusText = '⚠️ Ban already expired or unbanned.'; }
        } else if (action === 'reject') {
          statusText = `❌ Appeal rejected for ${refId}.`;
        }
        await telegramRequest('answerCallbackQuery', { callback_query_id: cq.id, text: statusText });
        if (cq.message && cq.message.chat && cq.message.message_id) {
          await telegramRequest('editMessageText', {
            chat_id: cq.message.chat.id,
            message_id: cq.message.message_id,
            text: `${cq.message.text}\n\n[ACTION TAKEN]: ${statusText}`
          });
        }
      }
    }
  } catch (err) { console.error('Telegram Poll Error:', err.message); }
  finally { setTimeout(pollTelegramUpdates, 2000); }
}

function findForbiddenContent(text, isFriend = false) {
  const phoneMatch = text.match(/(\+?\d[\d\s\-()]{7,}\d)/);
  if (phoneMatch) return { reason: 'Sharing Phone Number', word: phoneMatch[0] };

  if (!isFriend) {
    const urlMatch = text.match(/(https?:\/\/\S+|www\.\S+|[a-zA-Z0-9-]+\.(com|net|org|io|me|xyz|info|bd|co|app|link))/i);
    if (urlMatch) return { reason: 'Sharing Forbidden Links', word: urlMatch[0] };

    const emailMatch = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/i);
    if (emailMatch) return { reason: 'Sharing Email Address', word: emailMatch[0] };
  }
  return null;
}

function isUnsafeForFriendOffer(text) {
  const badPattern = /(under\s?18|i\s?am\s?1[0-7]|porn|sex|nude|fuck|bitch|madarchod|magi|khanki|bal|choda)/i;
  return badPattern.test(text);
}

function getUserIP(socket) {
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  if (forwarded) return forwarded.split(',')[0].trim();
  return socket.handshake.address || socket.id;
}

function getSocketByClient(clientId) {
  const sId = clientSockets.get(clientId);
  return sId ? io.sockets.sockets.get(sId) : null;
}

function clearAwayTimer(clientId) {
  const timer = awayTimers.get(clientId);
  if (timer) { clearTimeout(timer); awayTimers.delete(clientId); }
}

function markAway(clientId, partnerReason = 'disconnected') {
  const partnerId = activePairs.get(clientId);
  if (!partnerId) return;
  if (!clientAwayState.get(clientId)) {
    clientAwayState.set(clientId, true);
    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) partnerSocket.emit('partner_away');
  }
  clearAwayTimer(clientId);
  const timer = setTimeout(() => leaveChat(clientId, partnerReason), AWAY_GRACE_MS);
  awayTimers.set(clientId, timer);
}

function markBack(clientId) {
  clearAwayTimer(clientId);
  const wasAway = clientAwayState.get(clientId);
  clientAwayState.set(clientId, false);
  const partnerId = activePairs.get(clientId);
  if (partnerId && wasAway) {
    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) partnerSocket.emit('partner_back');
  }
}

function leaveChat(clientId, reason = 'left') {
  clearAwayTimer(clientId);
  clientAwayState.delete(clientId);
  waitingQueue = waitingQueue.filter(id => id !== clientId);

  const partnerId = activePairs.get(clientId);
  if (partnerId) {
    clearAwayTimer(partnerId);
    clientAwayState.delete(partnerId);
    const pairKey = [clientId, partnerId].sort().join('_');
    chatHistory.delete(pairKey);
    chatMeta.delete(pairKey);

    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) partnerSocket.emit('partner_disconnected', { reason });

    activePairs.delete(partnerId);
    activePairs.delete(clientId);
  }
}

app.get('/', (req, res) => { res.send('AnonGlobe Backend is running!'); });

io.on('connection', (socket) => {
  const ip = getUserIP(socket);

  // একই IP থেকে অতিরিক্ত কানেকশন ব্লক (DDoS Protection)
  const currentConns = (ipConnectionCount.get(ip) || 0) + 1;
  if (currentConns > MAX_CONN_PER_IP) {
    socket.emit('warning', { message: 'Too many connections from your IP.' });
    socket.disconnect(true);
    return;
  }
  ipConnectionCount.set(ip, currentConns);

  const clientId = (socket.handshake.auth && socket.handshake.auth.clientId) || socket.id;

  clientSockets.set(clientId, socket.id);
  socketToClient.set(socket.id, clientId);
  userIPs.set(clientId, ip);
  io.emit('online_count', clientSockets.size);

  const banRecord = bannedUsers.get(ip);
  if (banRecord && Date.now() < banRecord.until) {
    socket.emit('banned', banRecord);
  } else if (banRecord && Date.now() >= banRecord.until) {
    banIdToIP.delete(banRecord.banId);
    bannedUsers.delete(ip);
    userWarnings.delete(ip);
  }

  // ফ্রেন্ডদের Online / Busy / Offline স্ট্যাটাস চেক
  socket.on('check_friends_status', ({ friendIds }) => {
    const statuses = {};
    if (Array.isArray(friendIds)) {
      friendIds.forEach(fid => {
        const s = getSocketByClient(fid);
        if (!s) statuses[fid] = 'offline';
        else if (activePairs.has(fid)) statuses[fid] = 'busy';
        else statuses[fid] = 'online';
      });
    }
    socket.emit('friends_status_result', statuses);
  });

  // Seen সিগন্যাল অপরজনকে পাঠানো
  socket.on('messages_seen', () => {
    const partnerId = activePairs.get(clientId);
    if (!partnerId) return;
    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) partnerSocket.emit('partner_seen');
  });

  socket.on('submit_appeal', ({ banId, message }) => {
    const cleanMsg = (message || '').trim().slice(0, 1000);
    if (!banId || !cleanMsg) {
      socket.emit('appeal_received', { ok: false, message: 'Invalid appeal.' });
      return;
    }
    const appealText = [
      '📩 AnonGlobe Ban Appeal',
      `Ban ID: ${banId}`,
      `Country: ${userCountries.get(clientId) || 'Global'}`,
      `IP: ${ip}`,
      '--- Appeal Message ---',
      cleanMsg
    ].join('\n');
    sendTelegramAppeal(appealText, banId);
    socket.emit('appeal_received', { ok: true, message: '✅ Appeal sent! A moderator will review it soon.' });
  });

  socket.on('sync_session', ({ country }) => {
    if (country) userCountries.set(clientId, country);

    // অফলাইনে থাকাকালীন কেউ আনফ্রেন্ড করে থাকলে এখন তা সিঙ্ক করে দেওয়া
    const queued = pendingUnfriends.get(clientId);
    if (queued && queued.length > 0) {
      queued.forEach(removerId => socket.emit('removed_by_friend', { friendId: removerId }));
      pendingUnfriends.delete(clientId);
    }

    const partnerId = activePairs.get(clientId);
    if (partnerId) {
      markBack(clientId);
      socket.emit('session_resumed', { partnerCountry: userCountries.get(partnerId) || 'Global 🌍' });
    } else {
      socket.emit('session_expired');
    }
  });

  socket.on('user_away', () => markAway(clientId, 'disconnected'));
  socket.on('user_back', () => markBack(clientId));

  // ===== ফ্রেন্ড চ্যাট রিকোয়েস্ট সিস্টেম (Accept / Ignore Popup) =====
  socket.on('start_friend_chat', ({ friendId, country }) => {
    const currentBan = bannedUsers.get(ip);
    if (currentBan && Date.now() < currentBan.until) {
      socket.emit('banned', currentBan);
      return;
    }
    userCountries.set(clientId, country || 'Global 🌍');

    if (activePairs.get(clientId) === friendId) {
      socket.emit('friend_unavailable', { message: 'You are already chatting with him/her!' });
      return;
    }

    const friendSocket = getSocketByClient(friendId);
    if (!friendSocket) {
      socket.emit('friend_unavailable', { message: 'Your friend is currently offline.' });
      return;
    }

    // সরাসরি কানেক্ট না করে ফ্রেন্ডের কাছে রিকোয়েস্ট পপআপ পাঠানো
    friendSocket.emit('incoming_friend_request', {
      fromId: clientId,
      fromCountry: userCountries.get(clientId) || 'Global 🌍'
    });
    socket.emit('friend_request_sent', { friendId });
  });

    socket.on('respond_friend_request', ({ fromId, accept, unfriended }) => {
    const requesterSocket = getSocketByClient(fromId);
    if (!accept) {
      if (requesterSocket) {
        if (unfriended) {
          // সরাসরি জানিয়ে দেওয়া যে তাকে আনফ্রেন্ড করা হয়েছে, এতে ওর লিস্ট থেকেও অটো মুছে যাবে
          requesterSocket.emit('removed_by_friend', { friendId: clientId });
        } else {
          requesterSocket.emit('friend_request_declined', {
            message: 'Your friend is currently busy.'
          });
        }
      }
      return;
    }


    if (!requesterSocket) {
      socket.emit('friend_unavailable', { message: 'Your friend went offline.' });
      return;
    }

    // দুইজনের আগের চ্যাট থাকলে লিভ নেওয়া
    leaveChat(clientId, 'left');
    leaveChat(fromId, 'left');

    activePairs.set(clientId, fromId);
    activePairs.set(fromId, clientId);

    const pairKey = [clientId, fromId].sort().join('_');
    chatHistory.set(pairKey, []);
    chatMeta.set(pairKey, { counts: {}, tainted: true, offered: true, isFriend: true, declined: false, responses: {} });

    socket.emit('matched', { partnerCountry: userCountries.get(fromId) || 'Global 🌍', isFriend: true, partnerId: fromId });
    requesterSocket.emit('matched', { partnerCountry: userCountries.get(clientId) || 'Global 🌍', isFriend: true, partnerId: clientId });
  });

  // ===== Mutual Unfriend (অনলাইন ও অফলাইন—দুজনের কাছ থেকেই রিমুভ) =====
  socket.on('unfriend_user', ({ friendId }) => {
    if (!friendId) return;
    const friendSocket = getSocketByClient(friendId);
    if (friendSocket) {
      friendSocket.emit('removed_by_friend', { friendId: clientId });
    } else {
      // অফলাইনে থাকলে কিউতে রেখে দেওয়া, অনলাইনে এলেই মুছে যাবে
      const list = pendingUnfriends.get(friendId) || [];
      if (!list.includes(clientId)) {
        list.push(clientId);
        pendingUnfriends.set(friendId, list);
      }
    }
  });

  socket.on('find_partner', ({ country }) => {
    const currentBan = bannedUsers.get(ip);
    if (currentBan && Date.now() < currentBan.until) {
      socket.emit('banned', currentBan);
      return;
    }
    leaveChat(clientId, 'left');
    userCountries.set(clientId, country || 'Global 🌍');
    waitingQueue = waitingQueue.filter(id => id !== clientId && getSocketByClient(id));

    if (waitingQueue.length > 0) {
      const partnerId = waitingQueue.shift();
      activePairs.set(clientId, partnerId);
      activePairs.set(partnerId, clientId);

      const pairKey = [clientId, partnerId].sort().join('_');
      chatHistory.set(pairKey, []);
      chatMeta.set(pairKey, { counts: { [clientId]: 0, [partnerId]: 0 }, tainted: false, offered: false, isFriend: false, declined: false, responses: {} });

      const partnerSocket = getSocketByClient(partnerId);
      socket.emit('matched', { partnerCountry: userCountries.get(partnerId) || 'Global 🌍', isFriend: false, partnerId });
      if (partnerSocket) {
        partnerSocket.emit('matched', { partnerCountry: userCountries.get(clientId) || 'Global 🌍', isFriend: false, partnerId: clientId });
      }
    } else {
      waitingQueue.push(clientId);
      socket.emit('waiting');
    }
  });

  socket.on('friend_response', ({ accept }) => {
    const partnerId = activePairs.get(clientId);
    if (!partnerId) return;
    const pairKey = [clientId, partnerId].sort().join('_');
    const meta = chatMeta.get(pairKey);
    if (!meta || meta.isFriend || meta.declined) return;

    if (!accept) {
      meta.declined = true;
      socket.emit('friend_declined_silent');
      return;
    }

    meta.responses[clientId] = true;
    if (meta.responses[partnerId]) {
      meta.isFriend = true;
      meta.offered = true;
      meta.tainted = true;
      const partnerSocket = getSocketByClient(partnerId);
      socket.emit('friend_matched', { friendId: partnerId, country: userCountries.get(partnerId) || 'Global 🌍' });
      if (partnerSocket) {
        partnerSocket.emit('friend_matched', { friendId: clientId, country: userCountries.get(clientId) || 'Global 🌍' });
      }
    }
  });

  socket.on('send_message', (msg) => {
    // মেসেজ স্প্যাম আটকানোর জন্য (প্রতি সেকেন্ডে সর্বোচ্চ ৫টি মেসেজ)
    const now = Date.now();
    const lastMsgs = (msgRateLimit.get(ip) || []).filter(t => now - t < 1000);
    if (lastMsgs.length >= 5) return;
    lastMsgs.push(now);
    msgRateLimit.set(ip, lastMsgs);

    const partnerId = activePairs.get(clientId);
    if (!partnerId) {
      socket.emit('partner_disconnected', { reason: 'left' });
      return;
    }
    const currentBan = bannedUsers.get(ip);
    if (currentBan && Date.now() < currentBan.until) {
      socket.emit('banned', currentBan);
      return;
    }
    const text = (msg.text || '').trim();
    if (!text) return;

    const pairKey = [clientId, partnerId].sort().join('_');
    const meta = chatMeta.get(pairKey);
    const isFriend = meta ? meta.isFriend : false;

    const violation = findForbiddenContent(text, isFriend);
    if (violation) {
      if (meta) meta.tainted = true;
      const count = (userWarnings.get(ip) || 0) + 1;
      userWarnings.set(ip, count);
      if (count >= 3) {
        const until = Date.now() + 60 * 60 * 1000;
        const banId = generateBanId();
        const newBan = {
          until, banId,
          reason: violation.reason,
          desc: isFriend
            ? 'Phone numbers are forbidden even in friend chats.'
            : 'You kept sending forbidden links, emails, or phone numbers after the warnings.',
          word: violation.word
        };
        bannedUsers.set(ip, newBan);
        banIdToIP.set(banId, ip);
        socket.emit('banned', newBan);
        socket.emit('message_blocked', { id: msg.id });
        leaveChat(clientId, 'disconnected');
        return;
      } else {
        socket.emit('warning', {
          message: isFriend
            ? `Warning ${count}/3: Phone numbers are strictly forbidden, even between friends! (Message blocked)`
            : `Warning ${count}/3: Links, emails & phone numbers are strictly forbidden! (Message blocked)`
        });
        socket.emit('message_blocked', { id: msg.id });
        return;
      }
    }

    if (meta && !meta.isFriend && !meta.offered && !meta.tainted && !meta.declined) {
      if (isUnsafeForFriendOffer(text)) meta.tainted = true;
      meta.counts[clientId] = (meta.counts[clientId] || 0) + 1;

      const myCount = meta.counts[clientId] || 0;
      const partnerCount = meta.counts[partnerId] || 0;
      if (!meta.tainted && myCount >= 10 && partnerCount >= 10) {
        meta.offered = true;
        const partnerSocket = getSocketByClient(partnerId);
        socket.emit('friend_offer_available');
        if (partnerSocket) partnerSocket.emit('friend_offer_available');
      }
    }

    const history = chatHistory.get(pairKey) || [];
    history.push({ sender: clientId, text, time: new Date().toISOString() });
    if (history.length > 15) history.shift();
    chatHistory.set(pairKey, history);

    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) partnerSocket.emit('receive_message', msg);
  });

  // ===== নতুন: মেসেজ এডিট (Edit) =====
  socket.on('edit_message', ({ id, text }) => {
    const partnerId = activePairs.get(clientId);
    if (!partnerId) return;
    const cleanText = (text || '').trim();
    if (!cleanText) return;
    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) partnerSocket.emit('message_edited', { id, text: cleanText });
  });

  // ===== নতুন: মেসেজ রিমুভ (Remove) =====
  socket.on('remove_message', ({ id }) => {
    const partnerId = activePairs.get(clientId);
    if (!partnerId) return;
    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) partnerSocket.emit('message_removed', { id });
  });

  socket.on('react_message', (data) => {
    const partnerId = activePairs.get(clientId);
    if (!partnerId) return;
    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) partnerSocket.emit('receive_reaction', data);
  });

  socket.on('typing', (isTyping) => {
    const partnerId = activePairs.get(clientId);
    if (!partnerId) return;
    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) partnerSocket.emit('partner_typing', isTyping);
  });

  socket.on('report_user', ({ reason, note }) => {
    const partnerId = activePairs.get(clientId);
    if (!partnerId) return;
    const reportedIP = userIPs.get(partnerId) || partnerId;
    const pairKey = [clientId, partnerId].sort().join('_');
    const history = chatHistory.get(pairKey) || [];
    const lastPartnerMsg = [...history].reverse().find(m => m.sender === partnerId);

    const reportId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    pendingReports.set(reportId, {
      ip: reportedIP, clientId: partnerId,
      reason: reason || 'Reported for Rule Violation',
      lastMessage: lastPartnerMsg ? lastPartnerMsg.text.slice(0, 80) : ''
    });
    setTimeout(() => pendingReports.delete(reportId), 60 * 60 * 1000);

    const formattedHistory = history
      .map(m => `${m.sender === clientId ? 'Reporter' : 'Reported'}: ${m.text}`)
      .join('\n');

    const reportText = [
      '🚨 AnonGlobe Report',
      `Reason: ${reason || 'Not specified'}`,
      `Note: ${note || 'None'}`,
      `Reporter Country: ${userCountries.get(clientId) || 'Global'}`,
      `Reported Country: ${userCountries.get(partnerId) || 'Global'}`,
      `Reported IP: ${reportedIP}`,
      '--- Last 15 Messages ---',
      formattedHistory || '(No messages yet)'
    ].join('\n');
    sendTelegramReport(reportText, reportId);
  });

  socket.on('leave_chat', () => leaveChat(clientId, 'left'));

  socket.on('disconnect', () => {
    // ডিসকানেক্ট হলে IP কানেকশন কাউন্টার কমানো
    const leftConns = (ipConnectionCount.get(ip) || 1) - 1;
    if (leftConns <= 0) ipConnectionCount.delete(ip);
    else ipConnectionCount.set(ip, leftConns);

    socketToClient.delete(socket.id);
    if (clientSockets.get(clientId) === socket.id) {
      clientSockets.delete(clientId);
      waitingQueue = waitingQueue.filter(id => id !== clientId);
      if (activePairs.has(clientId)) markAway(clientId, 'disconnected');
    }
    io.emit('online_count', clientSockets.size);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`AnonGlobe server running on port ${PORT}`);
  pollTelegramUpdates();
  setInterval(() => {
    io.emit('online_count', clientSockets.size);
  }, 10000);
});
