const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

// টেলিগ্রাম বট কনফিগারেশন
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "8952723564:AAHPEytBkCLcR1l6M4VW-qMA0Q7btHSqvvs";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "5663722482";

const AWAY_GRACE_MS = 45 * 1000; // ৪৫ সেকেন্ড অপেক্ষা করবে

// মেমরি স্টোরেজ (clientId ভিত্তিক, যাতে মিনিমাইজ করে ফিরলেও চ্যাট না কাটে)
let waitingQueue = [];             // [clientId]
const activePairs = new Map();     // clientId -> partnerClientId
const clientSockets = new Map();   // clientId -> socket.id
const socketToClient = new Map();  // socket.id -> clientId
const awayTimers = new Map();      // clientId -> setTimeout handle
const clientAwayState = new Map(); // clientId -> boolean

const chatHistory = new Map();     // pairKey -> [last 15 messages]
const userWarnings = new Map();    // ip -> count
const bannedUsers = new Map();     // ip -> unbanTimestamp
const userCountries = new Map();   // clientId -> country
const userIPs = new Map();         // clientId -> ip
const pendingReports = new Map();  // reportId -> { ip, clientId }

// টেলিগ্রাম API রিকোয়েস্ট হেল্পার (IPv4 ফোর্স করা)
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
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve({ ok: false, raw: data });
        }
      });
    });

    req.on('error', (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

// টেলিগ্রামে রিপোর্ট ও অ্যাকশন বাটন পাঠানো
async function sendTelegramReport(text, reportId) {
  try {
    const cleanText = text.replace(/<[^>]*>/g, '');
    const replyMarkup = reportId ? {
      inline_keyboard: [
        [
          { text: '🚫 Ban 1 Hour', callback_data: `ban1h:${reportId}` },
          { text: '⛔ Ban 24 Hours', callback_data: `ban24h:${reportId}` }
        ],
        [
          { text: '✅ Ignore', callback_data: `ignore:${reportId}` }
        ]
      ]
    } : undefined;

    const result = await telegramRequest('sendMessage', {
      chat_id: TELEGRAM_CHAT_ID,
      text: cleanText,
      reply_markup: replyMarkup
    });
    console.log('Telegram Response:', result);
  } catch (err) {
    console.error('Telegram Error:', err);
  }
}

// টেলিগ্রাম বাটন ক্লিক শোনার জন্য পোলিং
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
          await telegramRequest('answerCallbackQuery', {
            callback_query_id: cq.id,
            text: 'Unauthorized!'
          });
          continue;
        }

        const [action, reportId] = cq.data.split(':');
        const target = pendingReports.get(reportId);
        let statusText = '';

        if (!target) {
          statusText = '⚠️ Report expired or already handled.';
        } else if (action === 'ban1h' || action === 'ban24h') {
          const hours = action === 'ban24h' ? 24 : 1;
          const until = Date.now() + hours * 60 * 60 * 1000;
          bannedUsers.set(target.ip, until);

          for (const [cId, cIp] of userIPs.entries()) {
            if (cIp === target.ip) {
              const s = getSocketByClient(cId);
              if (s) s.emit('banned', { until });
              leaveChat(cId, 'disconnected');
            }
          }

          pendingReports.delete(reportId);
          statusText = `✅ User banned for ${hours} hour${hours > 1 ? 's' : ''}!`;
        } else if (action === 'ignore') {
          pendingReports.delete(reportId);
          statusText = '✅ Report ignored.';
        }

        await telegramRequest('answerCallbackQuery', {
          callback_query_id: cq.id,
          text: statusText
        });

        if (cq.message && cq.message.chat && cq.message.message_id) {
          await telegramRequest('editMessageText', {
            chat_id: cq.message.chat.id,
            message_id: cq.message.message_id,
            text: `${cq.message.text}\n\n[ACTION TAKEN]: ${statusText}`
          });
        }
      }
    }
  } catch (err) {
    console.error('Telegram Poll Error:', err.message);
  } finally {
    setTimeout(pollTelegramUpdates, 2000);
  }
}

function containsForbiddenInfo(text) {
  const urlRegex = /(https?:\/\/|www\.|[a-zA-Z0-9-]+\.(com|net|org|io|me|xyz|info|bd|co|app|link))/i;
  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/i;
  const phoneRegex = /(\+?\d[\d\s\-()]{7,}\d)/;
  return urlRegex.test(text) || emailRegex.test(text) || phoneRegex.test(text);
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
  if (timer) {
    clearTimeout(timer);
    awayTimers.delete(clientId);
  }
}

function markAway(clientId, partnerReason = 'disconnected') {
  const partnerId = activePairs.get(clientId);
  if (!partnerId) return;

  if (!clientAwayState.get(clientId)) {
    clientAwayState.set(clientId, true);
    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('partner_away');
    }
  }

  clearAwayTimer(clientId);
  const timer = setTimeout(() => {
    leaveChat(clientId, partnerReason);
  }, AWAY_GRACE_MS);
  awayTimers.set(clientId, timer);
}

function markBack(clientId) {
  clearAwayTimer(clientId);
  const wasAway = clientAwayState.get(clientId);
  clientAwayState.set(clientId, false);

  const partnerId = activePairs.get(clientId);
  if (partnerId && wasAway) {
    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('partner_back');
    }
  }
}

// চ্যাট ছাড়ার হ্যান্ডলার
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

    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('partner_disconnected', { reason });
    }

    activePairs.delete(partnerId);
    activePairs.delete(clientId);
  }
}

app.get('/', (req, res) => {
  res.send('AnonGlobe Backend is running!');
});

io.on('connection', (socket) => {
  const ip = getUserIP(socket);
  const clientId = (socket.handshake.auth && socket.handshake.auth.clientId) || socket.id;

  clientSockets.set(clientId, socket.id);
  socketToClient.set(socket.id, clientId);
  userIPs.set(clientId, ip);

  io.emit('online_count', io.engine.clientsCount);

  // ব্যান চেক
  const banUntil = bannedUsers.get(ip);
  if (banUntil && Date.now() < banUntil) {
    socket.emit('banned', { until: banUntil });
  } else if (banUntil && Date.now() >= banUntil) {
    bannedUsers.delete(ip);
    userWarnings.delete(ip);
  }

  // রিকানেক্ট হলে আগের চ্যাট সিঙ্ক করা
  socket.on('sync_session', ({ country }) => {
    if (country) userCountries.set(clientId, country);
    const partnerId = activePairs.get(clientId);
    if (partnerId) {
      markBack(clientId);
      socket.emit('session_resumed', {
        partnerCountry: userCountries.get(partnerId) || 'Global 🌍'
      });
    } else {
      socket.emit('session_expired');
    }
  });

  // মিনিমাইজ করলে / ফিরে এলে
  socket.on('user_away', () => markAway(clientId, 'disconnected'));
  socket.on('user_back', () => markBack(clientId));

  // পার্টনার খোঁজা
  socket.on('find_partner', ({ country }) => {
    const currentBan = bannedUsers.get(ip);
    if (currentBan && Date.now() < currentBan) {
      socket.emit('banned', { until: currentBan });
      return;
    }

    leaveChat(clientId, 'left');
    userCountries.set(clientId, country || 'Global 🌍');

    // কিউ থেকে অফলাইন বা নিজের আইডি বাদ দেওয়া
    waitingQueue = waitingQueue.filter(id => id !== clientId && getSocketByClient(id));

    if (waitingQueue.length > 0) {
      const partnerId = waitingQueue.shift();
      activePairs.set(clientId, partnerId);
      activePairs.set(partnerId, clientId);

      const pairKey = [clientId, partnerId].sort().join('_');
      chatHistory.set(pairKey, []);

      const partnerSocket = getSocketByClient(partnerId);
      socket.emit('matched', { partnerCountry: userCountries.get(partnerId) || 'Global 🌍' });
      if (partnerSocket) {
        partnerSocket.emit('matched', { partnerCountry: userCountries.get(clientId) || 'Global 🌍' });
      }
    } else {
      waitingQueue.push(clientId);
      socket.emit('waiting');
    }
  });

  // মেসেজ পাঠানো
  socket.on('send_message', (msg) => {
    const partnerId = activePairs.get(clientId);
    if (!partnerId) {
      socket.emit('partner_disconnected', { reason: 'left' });
      return;
    }

    const currentBan = bannedUsers.get(ip);
    if (currentBan && Date.now() < currentBan) {
      socket.emit('banned', { until: currentBan });
      return;
    }

    const text = (msg.text || '').trim();
    if (!text) return;

    if (containsForbiddenInfo(text)) {
      const count = (userWarnings.get(ip) || 0) + 1;
      userWarnings.set(ip, count);

      if (count >= 3) {
        const until = Date.now() + 60 * 60 * 1000;
        bannedUsers.set(ip, until);
        socket.emit('banned', { until });
        leaveChat(clientId, 'disconnected');
        return;
      } else {
        socket.emit('warning', {
          message: `Warning ${count}/3: Links, emails & phone numbers are strictly forbidden! 3rd violation = 1 hour ban.`
        });
      }
    }

    const pairKey = [clientId, partnerId].sort().join('_');
    const history = chatHistory.get(pairKey) || [];
    history.push({ sender: clientId, text, time: new Date().toISOString() });
    if (history.length > 15) history.shift();
    chatHistory.set(pairKey, history);

    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('receive_message', msg);
    }
  });

  // রিঅ্যাকশন
  socket.on('react_message', (data) => {
    const partnerId = activePairs.get(clientId);
    if (!partnerId) return;
    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('receive_reaction', data);
    }
  });

  // টাইপিং ইন্ডিকেটর
  socket.on('typing', (isTyping) => {
    const partnerId = activePairs.get(clientId);
    if (!partnerId) return;
    const partnerSocket = getSocketByClient(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('partner_typing', isTyping);
    }
  });

  // ইউজার রিপোর্ট
  socket.on('report_user', ({ reason, note }) => {
    const partnerId = activePairs.get(clientId);
    if (!partnerId) return;

    const reportedIP = userIPs.get(partnerId) || partnerId;
    const reportId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    pendingReports.set(reportId, { ip: reportedIP, clientId: partnerId });

    setTimeout(() => pendingReports.delete(reportId), 60 * 60 * 1000);

    const pairKey = [clientId, partnerId].sort().join('_');
    const history = chatHistory.get(pairKey) || [];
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

  // নিজে থেকে Next / Stop চাপলে সাথে সাথেই left দেখাবে
  socket.on('leave_chat', () => leaveChat(clientId, 'left'));

  // ব্রাউজার মিনিমাইজ বা নেট চলে গেলে সাথে সাথে না কেটে ৪৫ সেকেন্ড অপেক্ষা করবে
  socket.on('disconnect', () => {
    socketToClient.delete(socket.id);
    if (clientSockets.get(clientId) === socket.id) {
      clientSockets.delete(clientId);
      waitingQueue = waitingQueue.filter(id => id !== clientId);
      if (activePairs.has(clientId)) {
        markAway(clientId, 'disconnected');
      }
    }
    io.emit('online_count', io.engine.clientsCount);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`AnonGlobe server running on port ${PORT}`);
  pollTelegramUpdates();
});
