import { Game } from './engine.js';
const $ = id => document.getElementById(id);
const ICE = { config: { iceServers: [
  { urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:global.stun.twilio.com:3478' },
  { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
] } };
const PFX = 'pkrnight-';
const rid = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[b % 31]).join('');
let role = null, room = '', peer = null, game = null, conns = new Map(), secrets = {}, pidCounter = 1;
let hostConn = null, myId = null, state = null, autoNext = true, nextTimer = null, sound = true;
let lastKey = '', lastTurnMe = false, leaving = false;

// ---------- storage / home ----------
const store = { get: k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set: (k, v) => localStorage.setItem(k, JSON.stringify(v)), del: k => localStorage.removeItem(k) };
$('name').value = localStorage.getItem('pk-name') || '';
const qRoom = new URLSearchParams(location.search).get('room');
if (qRoom) $('code').value = qRoom.toUpperCase();
const saved = store.get('pk-host');
if (saved) { $('resume').classList.remove('hidden'); $('resume').textContent = `Resume my table (${saved.room})`; }
const nameVal = () => { const n = $('name').value.trim(); if (n) localStorage.setItem('pk-name', n); return n; };
const homeErr = m => $('homeErr').textContent = m || '';

$('create').onclick = () => { const n = nameVal(); if (!n) return homeErr('Enter your name'); startHost(rid(5), n, null); };
$('resume').onclick = () => { const n = nameVal() || 'Host'; startHost(saved.room, n, saved); };
$('join').onclick = () => { const n = nameVal(); const c = $('code').value.trim().toUpperCase(); if (!n) return homeErr('Enter your name'); if (c.length < 4) return homeErr('Enter the table code'); startClient(c, n); };
$('leave').onclick = () => {
  if (!confirm(role === 'host' ? 'Close the table for everyone?' : 'Leave the table?')) return;
  leaving = true;
  if (role === 'host') { store.del('pk-host'); } else { store.del('pk-join'); try { hostConn.send({ t: 'leave' }); } catch {} }
  location.href = location.pathname;
};
$('copy').onclick = async () => {
  const url = `${location.origin}${location.pathname}?room=${room}`;
  try { await navigator.clipboard.writeText(url); $('copy').textContent = 'Copied!'; } catch { prompt('Invite link', url); }
  setTimeout(() => $('copy').textContent = 'Copy invite link', 1500);
};
$('soundBtn').onclick = () => { sound = !sound; $('soundBtn').textContent = sound ? '🔊' : '🔇'; };
$('chatForm').onsubmit = e => { e.preventDefault(); const m = $('chatIn').value.trim(); if (!m) return; $('chatIn').value = ''; send({ t: 'chat', m }); };

function showGame() { $('home').classList.add('hidden'); $('game').classList.remove('hidden'); $('roomLabel').textContent = 'Table ' + room; }

// ---------- host ----------
function startHost(code, name, restore) {
  role = 'host'; room = code; homeErr('');
  peer = new Peer(PFX + code, ICE);
  peer.on('error', err => {
    if (err.type === 'unavailable-id') { homeErr('That table is still registered. Wait 20 seconds and try Resume again.'); }
    else homeErr('Connection problem: ' + err.type);
  });
  peer.on('open', () => {
    if (restore) { game = new Game(restore.game); secrets = restore.secrets; pidCounter = restore.pidCounter; myId = restore.myId; autoNext = restore.autoNext !== false;
      game.players.forEach(p => { p.connected = p.id === myId; });
      if (game.phase !== 'lobby' && game.phase !== 'showdown') { game.phase = 'showdown'; game.results = { pots: [], showdown: false }; game.say('Host reconnected. Hand cancelled.'); }
    } else {
      game = new Game(); myId = 'host'; secrets = {}; pidCounter = 1;
      game.addPlayer(myId, name);
    }
    showGame(); hostPush();
  });
  peer.on('connection', conn => {
    conn.on('data', m => hostMsg(conn, m));
    conn.on('close', () => hostDrop(conn));
    conn.on('error', () => hostDrop(conn));
  });
}
function persist() { store.set('pk-host', { room, game: game.toJSON(), secrets, pidCounter, myId, autoNext }); }
function hostDrop(conn) {
  for (const [pid, c] of conns) if (c === conn) {
    conns.delete(pid);
    const p = game.byId(pid); if (p) { p.connected = false; game.say(`${p.name} disconnected`);
      const i = game.idx(pid); if (game.toAct === i && game.phase !== 'showdown') { const L = game.legal(pid); game.act(pid, L && L.toCall === 0 ? 'check' : 'fold'); } }
    hostPush();
  }
}
function hostMsg(conn, m) {
  if (m.t === 'join') {
    let pid = secrets[m.token];
    if (pid && game.byId(pid)) { const p = game.byId(pid); p.connected = true; p.name = (m.name || p.name).slice(0, 14); game.say(`${p.name} reconnected`); }
    else {
      if (game.players.length >= 9) { conn.send({ t: 'err', m: 'Table is full (9 players)' }); return; }
      pid = 'p' + (pidCounter++); secrets[m.token] = pid; game.addPlayer(pid, m.name || 'Player');
    }
    const old = conns.get(pid); if (old && old !== conn) { try { old.close(); } catch {} }
    conns.set(pid, conn); conn._pid = pid;
    conn.send({ t: 'joined', pid });
    hostPush(); return;
  }
  const pid = conn._pid; if (!pid || conns.get(pid) !== conn) return;
  hostAct(pid, m);
}
function hostAct(pid, m) {
  let err = null;
  if (m.t === 'act') err = game.act(pid, m.a, m.amt);
  else if (m.t === 'rebuy') { if (!game.rebuy(pid)) err = 'Cannot rebuy right now'; }
  else if (m.t === 'chat') { const p = game.byId(pid); game.chat.push({ n: p.name, m: String(m.m).slice(0, 140) }); if (game.chat.length > 60) game.chat.shift(); }
  else if (m.t === 'leave') { conns.delete(pid); game.removePlayer(pid); }
  else if (pid === myId) {
    if (m.t === 'deal') { clearTimeout(nextTimer); game.startHand(); }
    else if (m.t === 'settings') { const s = Math.max(1, Math.floor(+m.sb)), b = Math.max(s, Math.floor(+m.bb)), st = Math.max(b * 2, Math.floor(+m.stack)); if (isFinite(s + b + st)) { game.sb = s; game.bb = b; game.startStack = st; game.say(`Settings: blinds ${s}/${b}, buy-in ${st}`); } }
    else if (m.t === 'auto') autoNext = !!m.v;
    else if (m.t === 'forcefold') { const p = game.players[game.toAct]; if (p) game.act(p.id, 'fold'); }
    else if (m.t === 'kick') { const c = conns.get(m.pid); if (c) { c.send({ t: 'err', m: 'The host removed you from the table' }); } game.removePlayer(m.pid); conns.delete(m.pid); }
  }
  if (err && pid !== myId) conns.get(pid)?.send({ t: 'err', m: err });
  if (err && pid === myId) toast(err);
  hostPush();
}
function hostPush() {
  if (game.phase === 'showdown' && autoNext && !nextTimer) {
    const h = game.handNo;
    nextTimer = setTimeout(() => { nextTimer = null; if (game.phase === 'showdown' && game.handNo === h) { game.startHand(); hostPush(); } }, 8000);
  }
  if (game.phase !== 'showdown' && nextTimer) { clearTimeout(nextTimer); nextTimer = null; }
  for (const [pid, c] of conns) { try { c.send({ t: 'state', s: game.view(pid) }); } catch {} }
  persist();
  render(game.view(myId));
}

// ---------- client ----------
function startClient(code, name) {
  role = 'client'; room = code; homeErr('');
  let token = localStorage.getItem('pk-token-' + code); if (!token) { token = rid(16); localStorage.setItem('pk-token-' + code, token); }
  peer = new Peer(undefined, ICE);
  let opened = false;
  const connect = () => {
    if (leaving) return;
    hostConn = peer.connect(PFX + code, { reliable: true });
    let gotHello = false;
    const timer = setTimeout(() => { if (!gotHello) { try { hostConn.close(); } catch {} if (!opened) homeErr('Could not reach that table. Check the code and that the host is online.'); } }, 12000);
    hostConn.on('open', () => hostConn.send({ t: 'join', name, token }));
    hostConn.on('data', m => {
      gotHello = true; clearTimeout(timer);
      if (m.t === 'joined') { myId = m.pid; if (!opened) { opened = true; showGame(); } setStatus(''); }
      else if (m.t === 'state') { if (!opened) { opened = true; showGame(); } render(m.s); }
      else if (m.t === 'err') { toast(m.m); if (!opened) homeErr(m.m); }
    });
    hostConn.on('close', () => { if (leaving) return; setStatus('Reconnecting...'); setTimeout(connect, 2000); });
    hostConn.on('error', () => {});
  };
  peer.on('open', connect);
  peer.on('error', err => { if (err.type === 'peer-unavailable') { if (!opened) homeErr('No table with that code is online.'); else { setStatus('Host offline. Retrying...'); setTimeout(connect, 3000); } } else if (!opened) homeErr('Connection problem: ' + err.type); });
  peer.on('disconnected', () => { try { peer.reconnect(); } catch {} });
}
function send(m) { if (role === 'host') hostAct(myId, m); else if (hostConn && hostConn.open) hostConn.send(m); }

// ---------- audio ----------
let actx;
function beep(f = 660, d = .12, v = .05) {
  if (!sound) return;
  try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); const o = actx.createOscillator(), g = actx.createGain(); o.frequency.value = f; g.gain.value = v; o.connect(g); g.connect(actx.destination); o.start(); o.stop(actx.currentTime + d); } catch {}
}
function toast(m) { setStatus(m); setTimeout(() => setStatus(''), 3000); }
function setStatus(m) { $('status').textContent = m || (state ? statusText(state) : ''); }
function statusText(s) { return s.phase === 'lobby' ? 'Waiting to start' : `Hand #${s.handNo} · blinds ${s.sb}/${s.bb}`; }

// ---------- render ----------
const SUIT = { s: '♠', h: '♥', d: '♦', c: '♣' };
function cardEl(c, cls = '') {
  if (c === '??') return `<div class="pc back ${cls}"></div>`;
  const r = c[0] === 'T' ? '10' : c[0];
  return `<div class="pc ${'hd'.includes(c[1]) ? 'r' : ''} ${cls}"><span>${r}</span><span class="s">${SUIT[c[1]]}</span></div>`;
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function render(s) {
  const prev = state; state = s; myId = s.me || myId;
  if (!$('game').classList.contains('hidden') === false) showGame();
  const n = s.players.length; const mi = Math.max(0, s.players.findIndex(p => p.id === myId));
  const winners = new Set((s.results ? s.results.pots : []).flatMap(p => p.winners));
  const bestCards = new Set((s.results && s.results.pots[0] && s.results.pots[0].best) || []);
  $('seats').innerHTML = s.players.map((p, i) => {
    const k = (i - mi + n) % n; const ang = Math.PI / 2 + k * 2 * Math.PI / n;
    const x = 50 + 43 * Math.cos(ang), y = 50 + 41 * Math.sin(ang);
    const turn = s.toAct === i && s.phase !== 'showdown';
    const showCards = p.hole.length ? `<div class="cards">${p.hole.map(c => cardEl(c, 'sm' + (p.folded ? ' dim' : ''))).join('')}</div>` : '';
    return `<div class="seat ${turn ? 'turn' : ''} ${p.folded && p.inHand ? 'folded' : ''} ${winners.has(p.id) ? 'win' : ''}" style="left:${x}%;top:${y}%">
      ${showCards}<div class="box">${s.dealer === i ? '<div class="dbtn">D</div>' : ''}
      <div class="nm ${p.connected ? '' : 'off'}">${esc(p.name)}${p.id === myId ? ' (you)' : ''}</div>
      <div class="ch">${p.chips}${p.allIn ? ' · all in' : ''}</div>
      <div class="la">${esc(p.handName || p.lastAct || (!p.connected ? 'offline' : (!p.inHand && s.phase !== 'lobby' ? 'sitting out' : '')))}</div>
      ${p.bet ? `<div class="bet">${p.bet}</div>` : ''}</div></div>`;
  }).join('');
  $('board').innerHTML = [0, 1, 2, 3, 4].map(i => s.board[i] ? cardEl(s.board[i], bestCards.size && !bestCards.has(s.board[i]) ? 'dim' : (bestCards.has(s.board[i]) ? 'win' : '')) : '<div class="pc" style="opacity:.12"></div>').join('');
  $('potLabel').textContent = s.pot ? `Pot ${s.pot}` : '';
  $('resultLabel').innerHTML = s.results ? s.results.pots.map(r => {
    const names = r.winners.map(id => esc((s.players.find(p => p.id === id) || {}).name || '?')).join(' & ');
    return `🏆 ${names} +${r.amount}${r.hand ? ' · ' + r.hand : ''}`;
  }).join('<br>') : '';
  $('status').textContent = statusText(s);
  $('log').innerHTML = s.log.map(l => `<div>${esc(l)}</div>`).join(''); $('log').scrollTop = 1e9;
  $('chat').innerHTML = s.chat.map(c => `<div><b>${esc(c.n)}</b> ${esc(c.m)}</div>`).join(''); $('chat').scrollTop = 1e9;
  const myTurn = !!s.legal;
  if (myTurn && !lastTurnMe) { beep(880, .15, .08); if (navigator.vibrate) navigator.vibrate(120); document.title = '▶ Your turn · Poker Night'; }
  if (!myTurn) document.title = 'Poker Night';
  lastTurnMe = myTurn;
  if (prev && s.board.length > prev.board.length) beep(440, .06, .04);
  actions(s); hostPanel(s);
}

function actions(s) {
  const me = s.players.find(p => p.id === myId); const L = s.legal;
  const key = [s.handNo, s.phase, s.toAct, s.currentBet, L && L.minTo, L && L.maxTo, me && me.chips, s.pot > 0 ? 1 : 0, role === 'host' ? s.players.length : 0].join('|');
  if (key === lastKey) return; lastKey = key;
  const f = $('actions');
  if (L) {
    let h = `<button class="btn-fold" id="aFold">Fold</button><button class="btn-call myturn" id="aCall">${L.toCall ? 'Call ' + L.toCall : 'Check'}</button>`;
    if (L.canRaise) h += `<span class="raise"><button id="qMin" class="small">Min</button><button id="qHalf" class="small">½ pot</button><button id="qPot" class="small">Pot</button><button id="qAll" class="small">All in</button>
      <input type="range" id="rRange" min="${L.minTo}" max="${L.maxTo}" value="${L.minTo}"><input type="number" id="rNum" min="${L.minTo}" max="${L.maxTo}" value="${L.minTo}"><button class="btn-raise" id="aRaise">${s.currentBet ? 'Raise to' : 'Bet'}</button></span>`;
    f.innerHTML = h;
    $('aFold').onclick = () => send({ t: 'act', a: 'fold' });
    $('aCall').onclick = () => send({ t: 'act', a: 'call' });
    if (L.canRaise) {
      const cl = v => Math.max(L.minTo, Math.min(L.maxTo, Math.round(v)));
      const set = v => { v = cl(v); $('rRange').value = v; $('rNum').value = v; };
      $('rRange').oninput = e => set(+e.target.value); $('rNum').onchange = e => set(+e.target.value);
      $('qMin').onclick = () => set(L.minTo); $('qAll').onclick = () => set(L.maxTo);
      $('qHalf').onclick = () => set(s.currentBet + (s.pot + L.toCall) * .5); $('qPot').onclick = () => set(s.currentBet + (s.pot + L.toCall));
      $('aRaise').onclick = () => send({ t: 'act', a: 'raise', amt: +$('rNum').value });
    }
    return;
  }
  let h = '';
  if (me && me.chips === 0 && (!me.inHand || s.phase === 'showdown' || s.phase === 'lobby')) h += `<button id="aRebuy" class="primary">Rebuy ${s.startStack}</button>`;
  if (role === 'host' && (s.phase === 'lobby' || s.phase === 'showdown')) h += `<button id="aDeal" class="primary">${s.phase === 'lobby' ? 'Deal first hand' : 'Next hand now'}</button>`;
  if (!h) h = `<span class="sub" style="color:var(--mut)">${s.phase === 'lobby' ? 'Waiting for the host to deal' : s.phase === 'showdown' ? 'Next hand starting soon...' : (me && me.folded ? 'You are out of this hand' : 'Waiting for others')}</span>`;
  f.innerHTML = h;
  if ($('aRebuy')) $('aRebuy').onclick = () => send({ t: 'rebuy' });
  if ($('aDeal')) $('aDeal').onclick = () => send({ t: 'deal' });
}

function hostPanel(s) {
  const el = $('hostPanel');
  if (role !== 'host') { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  if (el.dataset.n === String(s.players.length + ':' + s.phase) && el.contains(document.activeElement)) return;
  if (el.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
  el.dataset.n = s.players.length + ':' + s.phase;
  el.innerHTML = `<div class="h">Host controls</div>
  <div class="row">SB<input id="hSb" type="number" value="${s.sb}"> BB<input id="hBb" type="number" value="${s.bb}"></div>
  <div class="row">Buy-in<input id="hSt" type="number" value="${s.startStack}"><button class="small" id="hSave">Save</button></div>
  <label style="flex-direction:row;align-items:center;gap:8px"><input type="checkbox" id="hAuto" style="width:auto" ${autoNext ? 'checked' : ''}>Auto-deal next hand</label>
  <div class="row"><button class="small" id="hFold" ${s.toAct < 0 ? 'disabled' : ''}>Fold stuck player</button></div>
  ${s.players.filter(p => p.id !== myId).map(p => `<div class="row" style="justify-content:space-between;align-items:center"><span>${esc(p.name)}</span><button class="small" data-kick="${p.id}">Remove</button></div>`).join('')}`;
  $('hSave').onclick = () => send({ t: 'settings', sb: $('hSb').value, bb: $('hBb').value, stack: $('hSt').value });
  $('hAuto').onchange = e => { send({ t: 'auto', v: e.target.checked }); };
  $('hFold').onclick = () => send({ t: 'forcefold' });
  el.querySelectorAll('[data-kick]').forEach(b => b.onclick = () => { if (confirm('Remove this player?')) send({ t: 'kick', pid: b.dataset.kick }); });
}
