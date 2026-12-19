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

// মেমরি স্টোরেজ
let waitingQueue = [];
const activePairs = new Map();     // socket.id -> partnerSocket.id
const chatHistory = new Map();     // pairKey -> [last 15 messages]
const userWarnings = new Map();    // ip -> count
const bannedUsers = new Map();     // ip -> unbanTimestamp
const userCountries = new Map();   // socket.id -> country
const userIPs = new Map();         // socket.id -> ip
const pendingReports = new Map();  // reportId -> { ip, socketId }

// টেলিগ্রাম API রিকোয়েস্ট হেল্পার (IPv4 ফোর্স করা)
function telegramRequest(method, body = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const options = {
      hostname: 'api.telegram.org',
      port: 443,
      path: `/bot${TELEGRAM_BOT_TOKEN}/${method}`,
      method: 'POST',
      family: 4, // IPv4 ফোর্স করা হলো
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

        // শুধু অ্যাডমিন (আপনার Chat ID) থেকেই অ্যাকশন নেওয়া যাবে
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

          // ইউজার অনলাইনে থাকলে সাথে সাথে ব্যান স্ক্রিন দেখিয়ে চ্যাট কেটে দেওয়া
          for (const [sId, sIp] of userIPs.entries()) {
            if (sIp === target.ip) {
              const s = io.sockets.sockets.get(sId);
              if (s) {
                s.emit('banned', { until });
                leaveChat(s, 'disconnected');
              }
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

        // বাটন সরিয়ে স্ট্যাটাস আপডেট করে দেওয়া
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

// লিংক, ইমেইল এবং ফোন নাম্বার ডিটেকশন
function containsForbiddenInfo(text) {
  const urlRegex = /(https?:\/\/|www\.|[a-zA-Z0-9-]+\.(com|net|org|io|me|xyz|info|bd|co|app|link))/i;
  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/i;
  const phoneRegex = /(\+?\d[\d\s\-()]{7,}\d)/;
  return urlRegex.test(text) || emailRegex.test(text) || phoneRegex.test(text);
}

// ইউজার IP বের করা
function getUserIP(socket) {
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  if (forwarded) return forwarded.split(',')[0].trim();
  return socket.handshake.address || socket.id;
}

// চ্যাট ছাড়ার হ্যান্ডলার
function leaveChat(socket, reason = 'left') {
  waitingQueue = waitingQueue.filter(s => s.id !== socket.id);
  const partnerId = activePairs.get(socket.id);

  if (partnerId) {
    const pairKey = [socket.id, partnerId].sort().join('_');
    chatHistory.delete(pairKey);

    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('partner_disconnected', { reason });
    }

    activePairs.delete(partnerId);
    activePairs.delete(socket.id);
  }
}

app.get('/', (req, res) => {
  res.send('AnonGlobe Backend is running!');
});

io.on('connection', (socket) => {
  const ip = getUserIP(socket);
  userIPs.set(socket.id, ip);
  io.emit('online_count', io.engine.clientsCount);

  // ব্যান চেক
  const banUntil = bannedUsers.get(ip);
  if (banUntil && Date.now() < banUntil) {
    socket.emit('banned', { until: banUntil });
  } else if (banUntil && Date.now() >= banUntil) {
    bannedUsers.delete(ip);
    userWarnings.delete(ip);
  }

  // পার্টনার খোঁজা
  socket.on('find_partner', ({ country }) => {
    const currentBan = bannedUsers.get(ip);
    if (currentBan && Date.now() < currentBan) {
      socket.emit('banned', { until: currentBan });
      return;
    }

    leaveChat(socket, 'left');
    userCountries.set(socket.id, country || 'Global 🌍');
    waitingQueue = waitingQueue.filter(s => s.connected && s.id !== socket.id);

    if (waitingQueue.length > 0) {
      const partner = waitingQueue.shift();
      activePairs.set(socket.id, partner.id);
      activePairs.set(partner.id, socket.id);

      const pairKey = [socket.id, partner.id].sort().join('_');
      chatHistory.set(pairKey, []);

      socket.emit('matched', { partnerCountry: userCountries.get(partner.id) || 'Global 🌍' });
      partner.emit('matched', { partnerCountry: userCountries.get(socket.id) || 'Global 🌍' });
    } else {
      waitingQueue.push(socket);
      socket.emit('waiting');
    }
  });

  // মেসেজ পাঠানো (৩ বার ওয়ার্নিংয়ের পর ১ ঘণ্টা ব্যান)
  socket.on('send_message', (msg) => {
    const partnerId = activePairs.get(socket.id);
    if (!partnerId) return;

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
        leaveChat(socket, 'disconnected');
        return;
      } else {
        socket.emit('warning', {
          message: `Warning ${count}/3: Links, emails & phone numbers are strictly forbidden! 3rd violation = 1 hour ban.`
        });
      }
    }

    const pairKey = [socket.id, partnerId].sort().join('_');
    const history = chatHistory.get(pairKey) || [];
    history.push({ sender: socket.id, text, time: new Date().toISOString() });
    if (history.length > 15) history.shift();
    chatHistory.set(pairKey, history);

    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('receive_message', msg);
    }
  });

  // রিঅ্যাকশন
  socket.on('react_message', (data) => {
    const partnerId = activePairs.get(socket.id);
    if (!partnerId) return;
    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('receive_reaction', data);
    }
  });

  // টাইপিং ইন্ডিকেটর
  socket.on('typing', (isTyping) => {
    const partnerId = activePairs.get(socket.id);
    if (!partnerId) return;
    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) {
      partnerSocket.emit('partner_typing', isTyping);
    }
  });

  // ইউজার রিপোর্ট (অ্যাকশন বাটনসহ)
  socket.on('report_user', ({ reason, note }) => {
    const partnerId = activePairs.get(socket.id);
    if (!partnerId) return;

    const reportedIP = userIPs.get(partnerId) || partnerId;
    const reportId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    pendingReports.set(reportId, { ip: reportedIP, socketId: partnerId });

    // ১ ঘণ্টা পর মেমরি থেকে রিপোর্ট আইডি পরিষ্কার করা
    setTimeout(() => pendingReports.delete(reportId), 60 * 60 * 1000);

    const pairKey = [socket.id, partnerId].sort().join('_');
    const history = chatHistory.get(pairKey) || [];
    const formattedHistory = history
      .map(m => `${m.sender === socket.id ? 'Reporter' : 'Reported'}: ${m.text}`)
      .join('\n');

    const reportText = [
      '🚨 AnonGlobe Report',
      `Reason: ${reason || 'Not specified'}`,
      `Note: ${note || 'None'}`,
      `Reporter Country: ${userCountries.get(socket.id) || 'Global'}`,
      `Reported Country: ${userCountries.get(partnerId) || 'Global'}`,
      `Reported IP: ${reportedIP}`,
      '--- Last 15 Messages ---',
      formattedHistory || '(No messages yet)'
    ].join('\n');

    sendTelegramReport(reportText, reportId);
  });

  socket.on('leave_chat', () => leaveChat(socket, 'left'));

  socket.on('disconnect', () => {
    leaveChat(socket, 'disconnected');
    userCountries.delete(socket.id);
    userIPs.delete(socket.id);
    io.emit('online_count', io.engine.clientsCount);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`AnonGlobe server running on port ${PORT}`);
  pollTelegramUpdates(); // টেলিগ্রাম বাটন লিসেনার চালু
});
