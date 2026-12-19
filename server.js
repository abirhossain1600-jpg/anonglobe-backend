const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.get('/', (req, res) => res.send('AnonGlobe Server is Running!'));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// === আপনার টেলিগ্রাম বট টোকেন ও চ্যাট আইডি ===
const TELEGRAM_BOT_TOKEN = "8952723564:AAHPEytBkCLcR1l6M4VW-qMA0Q7btHSqvvs";
const TELEGRAM_CHAT_ID = "5663722482";

let waitingQueue = [];
let activePairs = new Map();
let bannedUsers = new Map();
let userStrikes = new Map();
let chatHistory = new Map(); // শুধু RAM-এ শেষ ১৫টি মেসেজ (রিপোর্ট প্রুফের জন্য)

const spamRegex = /(https?:\/\/|www\.|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|\b[a-zA-Z0-9-]+\.(com|net|org|io|me|xyz|info|bd)\b|[\d০-৯][\d০-৯\s\-\(\)]{6,}[\d০-৯])/i;

async function sendTelegramReport(text) {
  try {
    await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text: text,
        parse_mode: 'HTML'
      })
    });
  } catch (err) {
    console.error("Telegram Error:", err);
  }
}

function matchUsers() {
  while (waitingQueue.length >= 2) {
    const user1 = waitingQueue.shift();
    const user2 = waitingQueue.shift();

    if (!user1.connected || !user2.connected) {
      if (user1.connected) waitingQueue.unshift(user1);
      if (user2.connected) waitingQueue.unshift(user2);
      continue;
    }

    activePairs.set(user1.id, user2.id);
    activePairs.set(user2.id, user1.id);

    user1.emit('matched', { partnerCountry: user2.data.country });
    user2.emit('matched', { partnerCountry: user1.data.country });
  }
}

function leaveChat(socket) {
  waitingQueue = waitingQueue.filter(s => s.id !== socket.id);
  const partnerId = activePairs.get(socket.id);
  if (partnerId) {
    const pairKey = [socket.id, partnerId].sort().join('_');
    chatHistory.delete(pairKey); // চ্যাট শেষ হলেই মেসেজ মুছে যাবে

    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) partnerSocket.emit('partner_disconnected');

    activePairs.delete(partnerId);
    activePairs.delete(socket.id);
  }
}

io.on('connection', (socket) => {
  const ip = (socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || '').split(',')[0].trim();

  const banUntil = bannedUsers.get(ip);
  if (banUntil && Date.now() < banUntil) {
    socket.emit('banned', { until: banUntil });
    socket.disconnect();
    return;
  }

  io.emit('online_count', io.engine.clientsCount);

  socket.on('find_partner', ({ country }) => {
    leaveChat(socket);
    socket.data.country = country || 'Unknown 🌍';
    waitingQueue.push(socket);
    socket.emit('waiting');
    matchUsers();
  });

  socket.on('send_message', (msg) => {
    const partnerId = activePairs.get(socket.id);
    if (!partnerId) return;

    if (spamRegex.test(msg.text)) {
      const strikes = (userStrikes.get(socket.id) || 0) + 1;
      userStrikes.set(socket.id, strikes);

      if (strikes >= 2) {
        const expire = Date.now() + 60 * 60 * 1000;
        bannedUsers.set(ip, expire);
        leaveChat(socket);
        socket.emit('banned', { until: expire });
        socket.disconnect();
      } else {
        socket.emit('warning', { message: 'Warning 1/2: Links, emails & phone numbers are strictly forbidden! Next violation = 1 hour ban.' });
      }
      return;
    }

    const pairKey = [socket.id, partnerId].sort().join('_');
    if (!chatHistory.has(pairKey)) chatHistory.set(pairKey, []);
    const logs = chatHistory.get(pairKey);
    logs.push(`[${socket.data.country}]: ${msg.text}`);
    if (logs.length > 15) logs.shift();

    const partnerSocket = io.sockets.sockets.get(partnerId);
    if (partnerSocket) partnerSocket.emit('receive_message', msg);
  });

  socket.on('react_message', (data) => {
    const partnerId = activePairs.get(socket.id);
    if (partnerId) io.to(partnerId).emit('receive_reaction', data);
  });

  socket.on('typing', (isTyping) => {
    const partnerId = activePairs.get(socket.id);
    if (partnerId) io.to(partnerId).emit('partner_typing', isTyping);
  });

  socket.on('report_user', (data) => {
    const partnerId = activePairs.get(socket.id);
    const partnerSocket = partnerId ? io.sockets.sockets.get(partnerId) : null;
    const partnerIp = partnerSocket ? (partnerSocket.handshake.headers['x-forwarded-for'] || partnerSocket.handshake.address || '').split(',')[0].trim() : 'Unknown';

    const pairKey = partnerId ? [socket.id, partnerId].sort().join('_') : null;
    const recentMsgs = pairKey && chatHistory.has(pairKey)
      ? chatHistory.get(pairKey).join('\n')
      : 'No recent messages.';

    const reportMsg = `🚨 <b>New Report!</b>\n<b>Reason:</b> ${data.reason}\n<b>Note:</b> ${data.note || 'None'}\n<b>Reporter:</b> ${socket.data.country}\n<b>Reported IP:</b> <code>${partnerIp}</code>\n\n<b>Last Messages (Proof):</b>\n${recentMsgs}`;
    sendTelegramReport(reportMsg);
  });

  socket.on('leave_chat', () => leaveChat(socket));
  socket.on('disconnect', () => {
    leaveChat(socket);
    io.emit('online_count', io.engine.clientsCount);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
