'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const REPORT_LIMIT = 3;
const BAN_MS = 30 * 60 * 1000;

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

app.disable('x-powered-by');
app.set('trust proxy', true);

const siteUrl = (req) =>
  (process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');

app.get('/healthz', (_req, res) => res.send('ok'));

app.get('/api/ice', (_req, res) => {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (process.env.TURN_URL) {
    iceServers.push({ urls: process.env.TURN_URL, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
  }
  res.json({ iceServers });
});

// Serve text files with %SITE_URL% filled in
const templated = (file, type) => (req, res) => {
  fs.readFile(path.join(PUBLIC, file), 'utf8', (err, txt) => {
    if (err) return res.status(404).end();
    res.type(type).send(txt.replace(/%SITE_URL%/g, siteUrl(req)));
  });
};
app.get(['/', '/index.html'], templated('index.html', 'html'));
app.get('/terms.html', templated('terms.html', 'html'));
app.get('/sitemap.xml', templated('sitemap.xml', 'xml'));
app.get('/robots.txt', templated('robots.txt', 'text'));
app.use(express.static(PUBLIC, { index: false }));

/* ---------- matching ---------- */
const waiting = new Map();     // code ('' = public) -> socket id waiting for a partner
const partners = new Map();    // socket id -> { room, peer }
const reports = new Map();     // ip -> count
const bans = new Map();        // ip -> expiry
let roomSeq = 0;

// Purge expired bans so the map doesn't grow forever
setInterval(() => {
  const now = Date.now();
  for (const [ip, until] of bans) if (until <= now) bans.delete(ip);
}, 10 * 60 * 1000).unref();

// Behind Caddy/a load balancer every socket's address is the proxy's, so bans
// would hit everyone. With TRUST_PROXY=1 use the real client IP from Caddy.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const ipOf = (s) => {
  if (TRUST_PROXY) {
    const xff = s.handshake.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  }
  return s.handshake.address;
};
// Display names are shown to strangers: strip control chars and angle brackets, cap the length.
const cleanName = (n) =>
  (typeof n === 'string' ? n : '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20) || 'Stranger';
/* ---------- bad-word filter ---------- */
// Edit these lists to taste. SUBSTR words are caught anywhere inside a word (so "f.u.c.k" and "sh1t" work).
// EXACT words are only caught as a whole word, so "Classic" or "Dickens" are not blocked.
const BAD_SUBSTR = ['fuck', 'shit', 'bitch', 'cunt', 'whore', 'slut', 'nigger', 'nigga', 'faggot', 'asshole', 'pussy', 'porn', 'bastard', 'retard'];
const BAD_EXACT = new Set(['ass', 'cum', 'tit', 'tits', 'fag', 'sex', 'sexy', 'dick', 'cock', 'rape', 'nude', 'nudes', 'anal']);
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };
const norm = (w) => w.toLowerCase().replace(/[0134578@$!]/g, (c) => LEET[c] || c).replace(/[^a-z]/g, '');
const isBadToken = (tok) => {
  const n = norm(tok);
  return !!n && (BAD_EXACT.has(n) || BAD_SUBSTR.some((w) => n.includes(w)));
};
const isBadName = (name) =>
  name.split(/\s+/).some(isBadToken) || BAD_SUBSTR.some((w) => norm(name).includes(w));
const maskBadWords = (text) =>
  text.split(/(\s+)/).map((tok) => (isBadToken(tok) ? '*'.repeat(tok.length) : tok)).join('');

const broadcastOnline = () => io.emit('online', io.engine.clientsCount);

function unpair(socket, notify = true) {
  const code = socket.data.code || '';
  if (waiting.get(code) === socket.id) waiting.delete(code);
  const p = partners.get(socket.id);
  if (!p) return;
  partners.delete(socket.id);
  partners.delete(p.peer);
  socket.leave(p.room);
  const other = io.sockets.sockets.get(p.peer);
  if (other) {
    other.leave(p.room);
    if (notify) other.emit('partner-left');
  }
}

io.on('connection', (socket) => {
  broadcastOnline();

  socket.on('join', (opts) => {
    const raw = opts && typeof opts.code === 'string' ? opts.code : '';
    const code = raw.replace(/[^a-zA-Z0-9]/g, '').slice(0, 24).toLowerCase();
    const until = bans.get(ipOf(socket));
    if (until && until > Date.now()) return socket.emit('banned');
    const name = cleanName(opts && opts.name);
    if (isBadName(name)) return socket.emit('bad-name');
    unpair(socket, true);
    socket.data.code = code;
    socket.data.name = name;
    const wid = waiting.get(code);
    const other = wid && wid !== socket.id ? io.sockets.sockets.get(wid) : null;
    if (other) {
      waiting.delete(code);
      const room = `room-${++roomSeq}`;
      partners.set(socket.id, { room, peer: other.id });
      partners.set(other.id, { room, peer: socket.id });
      socket.join(room); other.join(room);
      other.emit('matched', { room, initiator: true, partnerName: socket.data.name });
      socket.emit('matched', { room, initiator: false, partnerName: other.data.name });
    } else {
      waiting.set(code, socket.id);
      socket.emit('waiting');
    }
  });

  socket.on('signal', (m) => {
    const p = partners.get(socket.id);
    if (!p || !m || m.room !== p.room) return;
    socket.to(p.room).emit('signal', m);
  });

  socket.on('chat', (t) => {
    const p = partners.get(socket.id);
    if (!p || typeof t !== 'string') return;
    const text = t.trim().slice(0, 500);
    if (text) socket.to(p.room).emit('chat', maskBadWords(text));
  });

  socket.on('report', () => {
    const p = partners.get(socket.id);
    if (p) {
      const target = io.sockets.sockets.get(p.peer);
      if (target) {
        const ip = ipOf(target);
        const n = (reports.get(ip) || 0) + 1;
        reports.set(ip, n);
        if (n >= REPORT_LIMIT) { bans.set(ip, Date.now() + BAN_MS); reports.delete(ip); }
      }
    }
    unpair(socket, true);
    socket.emit('reported');
  });

  socket.on('leave', () => unpair(socket, true));
  socket.on('disconnect', () => { unpair(socket, true); setTimeout(broadcastOnline, 0); });
});

server.listen(PORT, () => console.log(`Sehwas running on http://localhost:${PORT}`));