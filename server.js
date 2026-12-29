/* Сервер «Шар-Боя»: отдаёт игру, друзья по ID, комнаты и дуэли 1 на 1 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { createSim } = require('./sim');

const PORT = process.env.PORT || 3000;
const page = fs.readFileSync(path.join(__dirname, 'index.html'));
const pageGz = zlib.gzipSync(page);

/* ---------- хранилище игроков ---------- */
const players = new Map();      // id -> {id, key, name, friends:[], requests:[]}
const FILE = path.join(__dirname, 'data.json');
let pool = null;

async function loadStore() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
    pool.on('error', e => console.error('База:', e.message));
    await pool.query('CREATE TABLE IF NOT EXISTS players (id text PRIMARY KEY, data jsonb NOT NULL)');
    const { rows } = await pool.query('SELECT data FROM players');
    for (const row of rows) players.set(row.data.id, row.data);
    console.log('База подключена, игроков:', players.size);
  } else {
    try { for (const p of JSON.parse(fs.readFileSync(FILE, 'utf8'))) players.set(p.id, p); } catch (e) {}
    console.log('ВНИМАНИЕ: DATABASE_URL не задан, друзья пропадут после перезапуска сервера');
  }
}
function savePlayer(p) {
  if (pool) {
    pool.query('INSERT INTO players(id, data) VALUES($1, $2) ON CONFLICT (id) DO UPDATE SET data = $2', [p.id, JSON.stringify(p)])
      .catch(e => console.error('Не сохранилось:', e.message));
  } else {
    fs.writeFile(FILE, JSON.stringify([...players.values()]), () => {});
  }
}

/* ---------- вспомогательное ---------- */
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const cleanName = s => String(s || '').replace(/[^0-9A-Za-zА-Яа-яЁё _-]/g, '').trim().slice(0, 12);
function newId() { let id; do { id = String(crypto.randomInt(100000, 1000000)); } while (players.has(id)); return id; }

const online = new Map();       // id -> ws
const rooms = new Map();        // код -> комната
const send = (ws, msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const note = (ws, text) => send(ws, { t: 'note', text });

function card(id) {
  const p = players.get(id);
  return { id, name: p ? p.name : '?', online: online.has(id) };
}
function sendFriends(id) {
  const p = players.get(id), ws = online.get(id);
  if (p && ws) send(ws, { t: 'friends', friends: p.friends.map(card), requests: p.requests.map(card) });
}
const notifyFriends = id => { const p = players.get(id); if (p) p.friends.forEach(sendFriends); };

/* ---------- комнаты ---------- */
function roomState(room) {
  room.members.forEach((ws, i) => send(ws, {
    t: 'room', code: room.code, you: i, map: room.map, playing: !!room.timer,
    members: room.members.map(m => ({ id: m.id, name: players.get(m.id).name, brawler: m.brawler }))
  }));
}
function stopMatch(room, winner) {
  if (!room.timer) return;
  clearInterval(room.timer);
  room.timer = null;
  room.members.forEach((ws, i) => send(ws, { t: 'end', result: winner === 2 ? 'draw' : winner === i ? 'win' : 'lose' }));
}
function leaveRoom(ws) {
  const room = ws.room;
  if (!room) return;
  const i = room.members.indexOf(ws);
  if (room.timer) stopMatch(room, 1 - i);
  room.members.splice(i, 1);
  ws.room = null;
  send(ws, { t: 'left' });
  if (!room.members.length) rooms.delete(room.code);
  else roomState(room);
}
function startMatch(room) {
  if (room.timer || room.members.length !== 2) return;
  if (!room.sim) room.sim = createSim();
  const [a, b] = room.members;
  room.sim.start(a.brawler, b.brawler, room.map);
  const msg = { t: 'start', map: room.map, brawlers: [a.brawler, b.brawler], names: room.members.map(m => players.get(m.id).name) };
  room.members.forEach((ws, i) => send(ws, { ...msg, you: i }));
  let last = Date.now();
  room.timer = setInterval(() => {
    try {
      const now = Date.now();
      let dt = Math.min(0.2, (now - last) / 1000);
      last = now;
      while (dt > 0.0005) { const s = Math.min(dt, 1 / 40); room.sim.step(s); dt -= s; }
      const data = JSON.stringify({ t: 'state', s: room.sim.snapshot() });
      for (const ws of room.members) if (ws.readyState === 1 && ws.bufferedAmount < 100000) ws.send(data);
      const w = room.sim.winner();
      if (w >= 0) { stopMatch(room, w); roomState(room); }
    } catch (e) {
      console.error('Ошибка в бою:', e);
      stopMatch(room, 2);
      room.sim = null;
    }
  }, 50);
}

/* ---------- сообщения от игроков ---------- */
function handle(ws, m) {
  if (m.t === 'hello') {
    if (ws.id) return;
    let p = players.get(String(m.id));
    let key = String(m.key || '');
    if (!p || p.key !== hash(key)) {
      if (players.size >= 5000) return note(ws, 'Сервер заполнен');
      const id = newId();
      key = crypto.randomBytes(24).toString('hex');
      p = { id, key: hash(key), name: cleanName(m.name) || 'Игрок ' + id.slice(-4), friends: [], requests: [] };
      players.set(id, p);
      savePlayer(p);
    }
    const old = online.get(p.id);
    if (old) { leaveRoom(old); old.close(4000, 'other device'); }
    ws.id = p.id;
    online.set(p.id, ws);
    send(ws, { t: 'welcome', id: p.id, key, name: p.name });
    sendFriends(p.id);
    notifyFriends(p.id);
    return;
  }
  const me = players.get(ws.id);
  if (!me) return;
  const other = players.get(String(m.id));
  const room = ws.room;
  const index = room ? room.members.indexOf(ws) : -1;

  switch (m.t) {
    case 'name': {
      const name = cleanName(m.name);
      if (!name) return;
      me.name = name; savePlayer(me);
      send(ws, { t: 'welcome', id: me.id, name });
      notifyFriends(me.id);
      if (room) roomState(room);
      break;
    }
    case 'add': {
      if (!other || other === me) return note(ws, 'Игрок с таким ID не найден');
      if (me.friends.includes(other.id)) return note(ws, 'Вы уже друзья');
      if (me.requests.includes(other.id)) return accept(ws, me, other);
      if (!other.requests.includes(me.id)) {
        if (other.requests.length >= 30) return note(ws, 'У игрока слишком много заявок');
        other.requests.push(me.id); savePlayer(other); sendFriends(other.id);
      }
      note(ws, 'Заявка отправлена');
      break;
    }
    case 'accept': if (other && me.requests.includes(other.id)) accept(ws, me, other); break;
    case 'decline': me.requests = me.requests.filter(x => x !== String(m.id)); savePlayer(me); sendFriends(me.id); break;
    case 'remove': {
      me.friends = me.friends.filter(x => x !== String(m.id)); savePlayer(me); sendFriends(me.id);
      if (other) { other.friends = other.friends.filter(x => x !== me.id); savePlayer(other); sendFriends(other.id); }
      break;
    }
    case 'create': {
      leaveRoom(ws);
      if (rooms.size >= 12) return note(ws, 'Свободных комнат нет, попробуй позже');
      let code; do { code = String(crypto.randomInt(1000, 10000)); } while (rooms.has(code));
      const r = { code, members: [ws], map: 'duel', timer: null, sim: null };
      rooms.set(code, r);
      ws.room = r; ws.brawler = String(m.brawler || 'sharmen');
      roomState(r);
      if (m.invite) invite(ws, me, String(m.invite), r);
      break;
    }
    case 'join': {
      const r = rooms.get(String(m.code));
      if (!r) return note(ws, 'Комната не найдена');
      if (r === room) return;
      if (r.members.length >= 2) return note(ws, 'В комнате уже 2 игрока');
      leaveRoom(ws);
      r.members.push(ws);
      ws.room = r; ws.brawler = String(m.brawler || 'sharmen');
      roomState(r);
      break;
    }
    case 'invite': if (room) invite(ws, me, String(m.id), room); break;
    case 'leave': leaveRoom(ws); break;
    case 'brawler': if (room && !room.timer) { ws.brawler = String(m.brawler); roomState(room); } break;
    case 'map': if (room && index === 0 && !room.timer) { room.map = m.map === 'duelWinter' ? 'duelWinter' : 'duel'; roomState(room); } break;
    case 'start': if (room && index === 0) { startMatch(room); roomState(room); } break;
    case 'move': if (room && room.timer) room.sim.move(index, Number(m.x), Number(m.z)); break;
    case 'atk': if (room && room.timer) room.sim.attack(index, m.yaw, m.d); break;
    case 'ult': if (room && room.timer) room.sim.ult(index, m.x, m.z); break;
  }
}
function accept(ws, me, other) {
  me.requests = me.requests.filter(x => x !== other.id);
  other.requests = other.requests.filter(x => x !== me.id);
  if (!me.friends.includes(other.id)) me.friends.push(other.id);
  if (!other.friends.includes(me.id)) other.friends.push(me.id);
  savePlayer(me); savePlayer(other);
  sendFriends(me.id); sendFriends(other.id);
  note(ws, 'Теперь вы друзья');
}
function invite(ws, me, friendId, room) {
  if (!me.friends.includes(friendId)) return;
  const friend = online.get(friendId);
  if (!friend) return note(ws, 'Друг сейчас не в игре');
  send(friend, { t: 'invite', from: me.name, code: room.code });
  note(ws, 'Приглашение отправлено');
}

/* ---------- запуск ---------- */
const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.end('ok'); return; }
  const gz = /gzip/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...(gz ? { 'content-encoding': 'gzip' } : {}) });
  res.end(gz ? pageGz : page);
});
const wss = new WebSocketServer({ server, maxPayload: 2048 });
wss.on('connection', ws => {
  ws.alive = true;
  let count = 0, second = 0;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', data => {
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) { second = now; count = 0; }
    if (++count > 80) return;               // защита от спама
    try { const m = JSON.parse(data); if (m && typeof m === 'object') handle(ws, m); }
    catch (e) { console.error('Плохое сообщение:', e.message); }
  });
  ws.on('error', () => {});
  ws.on('close', () => {
    leaveRoom(ws);
    if (ws.id && online.get(ws.id) === ws) { online.delete(ws.id); notifyFriends(ws.id); }
  });
});
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 25000);

loadStore()
  .then(() => server.listen(PORT, () => console.log('Шар-Бой запущен, порт', PORT)))
  .catch(e => { console.error('Не удалось запустить:', e.message); process.exit(1); });
