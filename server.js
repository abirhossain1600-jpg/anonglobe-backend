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

// টেলিগ্রাম বট কনফিগারেশন (Environment variable না থাকলে ডিফল্ট ভ্যালু ব্যবহার করবে)
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "8952723564:AAHPEytBkCLcR1l6M4VW-qMA0Q7btHSqvvs";
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "5663722482";

// মেমরি স্টোরেজ
let waitingQueue = [];
const activePairs = new Map();     // socket.id -> partnerSocket.id
const chatHistory = new Map();     // pairKey -> [last 15 messages]
const userWarnings = new Map();    // ip -> count
const bannedUsers = new Map();     // ip -> unbanTimestamp
const userCountries = new Map();   // socket.id -> country

// টেলিগ্রামে রিপোর্ট পাঠানোর ফাংশন (IPv4 ফোর্স করা, যাতে Render-এ টাইমআউট না হয়)
function sendTelegramReport(text) {
  const cleanText = text.replace(/<[^>]*>/g, '');
  const payload = JSON.stringify({
    chat_id: TELEGRAM_CHAT_ID,
    text: cleanText
  });

  const options = {
    hostname: 'api.telegram.org',
    port: 443,
    path: `/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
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
    res.on('end', () => console.log('Telegram Response:', data));
  });

  req.on('error', (err) => {
    console.error('Telegram Error:', err);
  });

  req.write(payload);
  req.end();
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

// চ্যাট ছাড়ার হ্যান্ডলার (left vs disconnected আলাদা করার জন্য)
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

    // কিউ থেকে পুরনো বা ডিসকানেক্টেড সকেট বাদ দেওয়া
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

  // মেসেজ পাঠানো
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

    // লিংক / ইমেইল / নাম্বার চেক ও ওয়ার্নিং সিস্টেম
    if (containsForbiddenInfo(text)) {
      const count = (userWarnings.get(ip) || 0) + 1;
      userWarnings.set(ip, count);

      if (count >= 2) {
        const until = Date.now() + 60 * 60 * 1000; // ১ ঘণ্টা ব্যান
        bannedUsers.set(ip, until);
        socket.emit('banned', { until });
        leaveChat(socket, 'disconnected');
        return;
      } else {
        socket.emit('warning', {
          message: 'Warning 1/2: Links, emails & phone numbers are strictly forbidden! Next violation = 1 hour ban.'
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

  // রিঅ্যাকশন পাঠানো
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

  // ইউজার রিপোর্ট
  socket.on('report_user', ({ reason, note }) => {
    const partnerId = activePairs.get(socket.id);
    if (!partnerId) return;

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
      '--- Last 15 Messages ---',
      formattedHistory || '(No messages yet)'
    ].join('\n');

    sendTelegramReport(reportText);
  });

  // নিজে থেকে Next / Stop চাপলে
  socket.on('leave_chat', () => leaveChat(socket, 'left'));

  // ইন্টারনেট চলে গেলে বা ব্রাউজার/ট্যাব বন্ধ করে দিলে
  socket.on('disconnect', () => {
    leaveChat(socket, 'disconnected');
    userCountries.delete(socket.id);
    io.emit('online_count', io.engine.clientsCount);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`AnonGlobe server running on port ${PORT}`);
});
