// 친구 홀덤 — 화면 + P2P 네트워크 (PeerJS)
import { Table, MAX_SEATS, cardText } from './engine.js?v=2';
import { bestHand } from './eval.js';
import { decide, BOT_STYLES } from './ai.js?v=2';

const APP_VERSION = '1.1.0';
const params = new URLSearchParams(location.search);
const TABLE_KEY = ((params.get('t') || 'main').replace(/[^a-z0-9-]/gi, '').slice(0, 24)) || 'main';
const HOST_ID = 'blackhun-holdem-' + TABLE_KEY; // 하나뿐인 테이블의 고정 딜러 ID
const LS = k => `holdem:${TABLE_KEY}:${k}`;
const SNAP_MAX_AGE = 6 * 3600e3;
const HEARTBEAT = 3000, DEAD_AFTER = 12000, DISC_GRACE = 15000, REMOVE_AFTER = 5 * 60e3;
const PEER_OPTS = { debug: 1 };

const $ = s => document.querySelector(s);
const fmt = n => Number(n || 0).toLocaleString('ko-KR');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- 내 신원 ----------
function myToken() {
  let t = localStorage.getItem(LS('token'));
  if (!t) { t = crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now(); localStorage.setItem(LS('token'), t); }
  return t;
}
async function sha(s) {
  if (crypto.subtle) {
    const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    return [...new Uint8Array(b)].slice(0, 12).map(x => x.toString(16).padStart(2, '0')).join('');
  }
  let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return 'f' + (h >>> 0).toString(16);
}
let myName = localStorage.getItem('holdem:nick') || '';

// ---------- 상태 ----------
let mode = 'entry';     // entry | connecting | host | client
let peer = null, hostConn = null;
let table = null;       // 딜러 기기일 때만
let myId = null;
let view = null;        // 마지막으로 받은 화면 상태
let lastHostMsg = 0, lostHandling = false, retryTimer = null, attempt = 0;
const conns = new Map(); // 딜러: connectionId -> {conn, pid, seen}
let raiseOpen = false, raiseTo = 0;
let turnInfo = { key: '', start: 0 };
let readyAt = 0, botKey = '';
const BOT_DELAY = params.get('fastai') ? [150, 200] : [800, 1400];
let myHash = null;
let lastBroadcastVer = -1, lastPing = 0;
let turnLeft = null, turnTotal = null, turnRecvAt = 0;

function saveSnap(snap) {
  try { localStorage.setItem(LS('snap'), JSON.stringify({ savedAt: Date.now(), data: snap })); } catch {}
}
function loadSnap() {
  try {
    const s = JSON.parse(localStorage.getItem(LS('snap')) || 'null');
    if (s && Date.now() - s.savedAt < SNAP_MAX_AGE) return s.data;
  } catch {}
  return null;
}

// ---------- 연결 흐름 ----------
function setStatus(text) {
  const el = $('#status');
  if (!text) { el.classList.add('hidden'); return; }
  el.textContent = text; el.classList.remove('hidden');
}
function destroyPeer() {
  try { hostConn && hostConn.close(); } catch {}
  try { peer && peer.destroy(); } catch {}
  hostConn = null; peer = null;
  conns.clear();
}

async function connect() {
  clearTimeout(retryTimer);
  if (!myHash) myHash = await sha(myToken());
  lostHandling = false;
  attempt++;
  mode = 'connecting';
  setStatus('테이블에 연결하는 중…');
  updateDot();
  tryClaim();
}

// 1) 고정 ID를 잡아보면 → 성공하면 내가 딜러 기기
function tryClaim() {
  destroyPeer();
  const p = peer = new Peer(HOST_ID, PEER_OPTS);
  let settled = false;
  p.on('open', () => { settled = true; becomeHost(p); });
  p.on('error', err => {
    if (p !== peer) return;
    if (!settled && err.type === 'unavailable-id') { settled = true; joinAsClient(); return; }
    if (mode === 'host') { console.warn('host peer error', err.type); if (err.type === 'unavailable-id') stepDown(); return; }
    if (!settled) { settled = true; scheduleRetry(2500, '연결 실패 — 다시 시도 중…'); }
  });
  p.on('disconnected', () => {
    // 중계 서버와 연결만 끊김 (P2P 연결은 유지) → 같은 ID로 다시 등록
    if (mode === 'host' && p === peer && !p.destroyed) setTimeout(() => { try { p.reconnect(); } catch {} }, 1000);
  });
}

// 2) 이미 딜러가 있으면 → 접속
function joinAsClient() {
  destroyPeer();
  const p = peer = new Peer(PEER_OPTS);
  let gotState = false;
  const timeout = setTimeout(() => { if (!gotState && p === peer) hostLost('timeout'); }, 12000);
  p.on('open', () => {
    const c = hostConn = p.connect(HOST_ID, { reliable: true });
    c.on('open', () => c.send({ t: 'join', name: myName, token: myToken() }));
    c.on('data', msg => {
      if (c !== hostConn) return;
      lastHostMsg = Date.now();
      if (msg.t === 'state') {
        if (!gotState) { gotState = true; clearTimeout(timeout); mode = 'client'; attempt = 0; setStatus(''); }
        onView(msg.view, msg.turn);
      } else if (msg.t === 'toast') toast(msg.text);
      else if (msg.t === 'bye') { hostLost('bye'); }
    });
    c.on('close', () => { if (c === hostConn) hostLost('close'); });
    c.on('error', () => { if (c === hostConn) hostLost('error'); });
  });
  p.on('error', err => {
    if (p !== peer) return;
    if (err.type === 'peer-unavailable' || err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error' || err.type === 'webrtc') hostLost(err.type);
  });
}

// 딜러와 연결이 끊김 → 다음 딜러 정하기 (좌석 순서대로 차례로 ID 선점 시도)
function hostLost(reason) {
  if (lostHandling || mode === 'entry' || mode === 'host') return;
  lostHandling = true;
  console.log('host lost:', reason);
  destroyPeer();
  mode = 'connecting';
  updateDot();
  let delay = 800 + Math.random() * 600;
  if (view) {
    const order = view.players.filter(p => p.connected && p.seat != null && p.id !== view.hostId).sort((a, b) => a.seat - b.seat).map(p => p.id);
    const idx = order.indexOf(view.me);
    delay = idx >= 0 ? 300 + idx * 1500 : 300 + order.length * 1500 + Math.random() * 1000;
    if (view.snapshot) saveSnap(view.snapshot);
  }
  if (attempt > 2) delay += Math.min(8000, attempt * 1000);
  scheduleRetry(delay, '딜러 연결이 끊겼어요 — 다시 연결 중…');
}
function scheduleRetry(ms, text) {
  setStatus(text);
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { if (mode !== 'entry') connect(); }, ms);
}

// ---------- 딜러 기기 ----------
function becomeHost(p) {
  mode = 'host'; attempt = 0; setStatus('');
  const snap = (view && view.snapshot) || loadSnap();
  table = new Table(snap);
  if (snap && snap.players && snap.players.some(x => x.stack > 0)) table.addLog('딜러 기기가 바뀌었어요 (진행 중이던 판은 무효, 칩은 돌려받음)');
  const me = table.join(myHash, myName);
  myId = me.id;
  p.on('connection', conn => {
    const rec = { conn, pid: null, seen: Date.now() };
    conns.set(conn.connectionId, rec);
    conn.on('data', msg => onClientMsg(rec, msg));
    conn.on('close', () => onClientGone(rec));
    conn.on('error', () => onClientGone(rec));
  });
  readyAt = 0;
  broadcast(true);
  updateDot();
}
function stepDown() {
  // 다른 기기가 ID를 가져갔음 → 손님으로 전환
  for (const r of conns.values()) try { r.conn.send({ t: 'bye' }); r.conn.close(); } catch {}
  table = null; mode = 'connecting';
  scheduleRetry(500, '딜러 기기 전환 중…');
}

async function onClientMsg(rec, msg) {
  if (mode !== 'host' || !msg || typeof msg !== 'object') return;
  rec.seen = Date.now();
  if (msg.t === 'join') {
    const hash = await sha(String(msg.token || ''));
    // 같은 사람이 다른 창으로 들어오면 이전 연결은 닫기
    for (const [k, r] of conns) if (r !== rec && r.pid && table.get(r.pid)?.tokenHash === hash) { try { r.conn.send({ t: 'toast', text: '다른 창에서 접속했어요' }); r.conn.close(); } catch {} conns.delete(k); }
    const p = table.join(hash, msg.name);
    rec.pid = p.id;
    broadcast(true);
    return;
  }
  if (!rec.pid) return;
  handleAction(rec.pid, msg, text => { try { rec.conn.send({ t: 'toast', text }); } catch {} });
}
function onClientGone(rec) {
  if (!conns.has(rec.conn.connectionId)) return;
  conns.delete(rec.conn.connectionId);
  if (mode === 'host' && rec.pid && ![...conns.values()].some(r => r.pid === rec.pid)) { table.disconnect(rec.pid); broadcast(); }
}

function handleAction(pid, msg, reply) {
  if (msg.t === 'ping') return;
  if (msg.t === 'act') {
    const r = table.act(pid, msg.action, msg.amount);
    if (!r.ok) reply(r.error);
  } else if (msg.t === 'rebuy') {
    if (!table.rebuy(pid)) reply('지금은 리바이할 수 없어요');
  } else if (msg.t === 'leave') {
    table.removePlayer(pid);
  } else if (msg.t === 'settings' && pid === myId) {
    table.updateSettings(msg.settings);
  } else if (msg.t === 'resetChips' && pid === myId) {
    table.resetChips();
  }
  broadcast();
}

function turnState() {
  const h = table.hand;
  if (!h || !h.toAct) return null;
  const key = `${h.no}|${h.street}|${h.toAct}|${h.currentBet}`;
  if (key !== turnInfo.key) turnInfo = { key, start: Date.now() };
  const p = table.get(h.toAct);
  let total = table.settings.timer * 1000;
  if (p && !p.connected) total = total ? Math.min(total, DISC_GRACE) : DISC_GRACE;
  if (!total) return null;
  return { left: Math.max(0, turnInfo.start + total - Date.now()), total };
}

function broadcast(force) {
  if (mode !== 'host' || !table) return;
  if (!force && table.ver === lastBroadcastVer) return;
  lastBroadcastVer = table.ver;
  const turn = turnState();
  for (const r of conns.values()) {
    if (!r.pid) continue;
    try { r.conn.send({ t: 'state', view: { ...table.viewFor(r.pid), hostId: myId }, turn }); } catch {}
  }
  const v = { ...table.viewFor(myId), hostId: myId };
  saveSnap(v.snapshot);
  onView(v, turn);
}

function hostTick() {
  if (mode !== 'host' || !table) return;
  const now = Date.now();
  // 하트비트
  if (now - lastPing > HEARTBEAT) {
    lastPing = now;
    for (const r of conns.values()) try { r.conn.send({ t: 'ping' }); } catch {}
  }
  for (const r of [...conns.values()]) {
    if (now - r.seen > DEAD_AFTER) { try { r.conn.close(); } catch {} onClientGone(r); }
  }
  // 오래 끊긴 사람 자리 정리 (칩은 보관)
  for (const p of [...table.players]) {
    if (!p.connected && p.discAt && now - p.discAt > REMOVE_AFTER) table.removePlayer(p.id);
  }
  // AI 차례: 잠깐 생각하는 척한 뒤 행동
  const h = table.hand;
  const bot = h && h.toAct && table.get(h.toAct);
  if (bot && bot.bot) {
    const key = `${h.no}|${h.street}|${h.toAct}|${h.currentBet}`;
    if (botKey !== key) {
      botKey = key;
      const id = h.toAct;
      const delay = BOT_DELAY[0] + Math.random() * BOT_DELAY[1];
      setTimeout(() => {
        if (botKey !== key || mode !== 'host' || !table) return;
        const ctx = table.botContext(id);
        if (!ctx) return;
        let d;
        try { d = decide(ctx, BOT_STYLES.find(s => s.key === ctx.style)); } catch (e) { console.warn(e); }
        const r = d ? table.act(id, d.action, d.amount) : { ok: false };
        if (!r.ok) table.autoAct(id);
        broadcast();
      }, delay);
    }
  } else botKey = '';
  // 차례 시간 초과
  const ts = turnState();
  if (ts && ts.left <= 0) table.autoAct(table.hand.toAct);
  // 다음 판 자동 시작 (판이 끝나면 결과를 잠깐 보여준 뒤)
  if (!table.inProgress() && table.canStart()) {
    if (!readyAt) readyAt = now;
    const h = table.hand;
    const wait = h && h.street === 'done' ? (h.results && h.results.uncontested ? 3500 : 6500) : 2500;
    if (now - readyAt > wait) { table.startHand(); readyAt = 0; }
  } else readyAt = 0;
  broadcast();
}
setInterval(hostTick, 400);
setInterval(() => {
  if (mode === 'client' && hostConn) {
    try { hostConn.send({ t: 'ping' }); } catch {}
    if (Date.now() - lastHostMsg > DEAD_AFTER) hostLost('heartbeat');
  }
}, HEARTBEAT);

// 내 액션 보내기 (딜러면 바로 처리)
function send(msg) {
  if (mode === 'host') handleAction(myId, msg, toast);
  else if (mode === 'client' && hostConn) { try { hostConn.send(msg); } catch { toast('전송 실패'); } }
  else toast('연결 중이에요');
}

// ---------- 화면 ----------
function onView(v, turn) {
  const prev = view;
  view = v; myId = v.me;
  if (mode === 'client' && v.snapshot) saveSnap(v.snapshot);
  if (turn) { turnLeft = turn.left; turnTotal = turn.total; turnRecvAt = Date.now(); } else { turnLeft = null; }
  const myTurnNow = v.hand && v.hand.toAct === v.me;
  const myTurnBefore = prev && prev.hand && prev.hand.toAct === prev.me && prev.hand.street === v.hand?.street && prev.hand.no === v.hand?.no;
  if (myTurnNow && !myTurnBefore) { navigator.vibrate?.(120); raiseOpen = false; }
  if (!myTurnNow) raiseOpen = false;
  render();
}

const SUIT = { s: '♠', h: '♥', d: '♦', c: '♣' };
let prevKeys = new Set(), curKeys = new Set();
function cardHTML(c, cls = '', key = '') {
  // 새로 나타난 카드만 애니메이션 (화면 갱신마다 깜빡이지 않게)
  const k = key + ':' + (c || 'back');
  curKeys.add(k);
  if (!prevKeys.has(k)) cls += ' new';
  if (!c) return `<div class="card back ${cls}"></div>`;
  const r = c[0] === 'T' ? '10' : c[0];
  const red = c[1] === 'h' || c[1] === 'd';
  return `<div class="card ${red ? 'red' : 'black'} suit-${c[1]} ${cls}" data-card="${c}"><span class="cr">${r}</span><span class="cs">${SUIT[c[1]]}</span></div>`;
}

// 6석 배치: 0=나(아래, 테이블에는 안 그림), 시계방향
const SLOTS = [
  { x: 50, y: 97 }, { x: 14, y: 79 }, { x: 14, y: 22 }, { x: 50, y: 9 }, { x: 86, y: 22 }, { x: 86, y: 79 },
];
// 다른 사람 수에 따라 쓰는 자리 (시계방향 순서 유지)
const LAYOUT = { 1: [3], 2: [2, 4], 3: [2, 3, 4], 4: [1, 2, 4, 5], 5: [1, 2, 3, 4, 5], 6: [0, 1, 2, 3, 4, 5] }; // 6 = 관전자 화면
const CENTER = { x: 50, y: 50 };

function render() {
  const v = view; if (!v) return;
  curKeys = new Set();
  $('#entry').classList.add('hidden');
  $('#table').classList.remove('hidden');
  $('#btnSettings').classList.toggle('hidden', mode !== 'host');
  updateDot();
  const h = v.hand;
  const me = v.players.find(p => p.id === v.me);
  const mySeat = me && me.seat != null ? me.seat : 0;
  const seated = v.players.filter(p => p.seat != null);
  const winners = new Set(h && h.results ? Object.keys(h.results.won || {}) : []);
  const shown = (h && h.results && h.results.shown) || {};
  const done = h && h.street === 'done';

  // 상단
  $('#topTitle').textContent = `친구 홀덤 · ${fmt(v.settings.sb)}/${fmt(v.settings.bb)}`;

  // 좌석: 내 자리 다음부터 시계방향으로 보기 좋게 배치
  const others = seated.filter(p => p.id !== v.me).sort((a, b) => ((a.seat - mySeat + MAX_SEATS) % MAX_SEATS) - ((b.seat - mySeat + MAX_SEATS) % MAX_SEATS));
  const slotOf = {};
  const lay = LAYOUT[others.length] || [];
  others.forEach((p, i) => { slotOf[p.id] = SLOTS[lay[i]]; });
  if (!slotOf[v.me]) slotOf[v.me] = SLOTS[0];
  let html = '';
  for (const p of seated) {
    if (p.id === v.me) continue;
    const slot = slotOf[p.id];
    const cls = ['seat'];
    if (h && h.toAct === p.id) cls.push('turn');
    if (p.folded) cls.push('folded');
    if (!p.connected) cls.push('away');
    if (p.bot) cls.push('bot');
    if (done && winners.has(p.id)) cls.push('winner');
    if (slot.x < 30) cls.push('left'); else if (slot.x > 70) cls.push('right');
    const tags = [];
    if (p.bot) tags.push('<b class="tag ai">AI</b>');
    if (h && h.dealerId === p.id) tags.push('<b class="tag d">D</b>');
    if (h && h.sbId === p.id && !done) tags.push('<b class="tag">SB</b>');
    if (h && h.bbId === p.id && !done) tags.push('<b class="tag">BB</b>');
    let cards = '';
    if (shown[p.id]) cards = `<div class="mini-cards show">${shown[p.id].cards.map((c, i) => cardHTML(c, 'sm', p.id + i)).join('')}</div>`;
    else if (p.inHand && !p.folded && !done) cards = `<div class="mini-cards">${cardHTML(null, 'sm', h.no + p.id + 'a')}${cardHTML(null, 'sm', h.no + p.id + 'b')}</div>`;
    const status = !p.connected ? '연결 끊김' : done && p.won ? `+${fmt(p.won)}` : shown[p.id] ? shown[p.id].name : (p.last || (p.inHand ? '' : (p.stack > 0 ? '다음 판부터' : '칩 없음')));
    html += `<div class="${cls.join(' ')}" style="left:${slot.x}%;top:${slot.y}%" data-pid="${p.id}">
      ${cards}
      <div class="plate"><div class="avatar ${p.bot ? 'bot' : ''}">${p.bot ? '🤖' : esc(p.name[0] || '?')}</div>
        <div class="pinfo"><div class="pname">${esc(p.name)}</div><div class="pstack">${p.allIn && !done ? '올인' : fmt(p.stack)}</div></div>
        <div class="tags">${tags.join('')}</div></div>
      <div class="pstatus">${esc(status)}</div>
      ${h && h.toAct === p.id ? '<div class="tbar"><i></i></div>' : ''}
    </div>`;
  }
  // 베팅 칩 (중앙 쪽으로)
  for (const p of seated) {
    if (!p.inHand || !p.bet || !slotOf[p.id]) continue;
    const slot = slotOf[p.id];
    const k = p.id === v.me ? 0.62 : 0.5;
    const x = slot.x + (CENTER.x - slot.x) * k, y = p.id === v.me ? 74 : slot.y < 15 ? 24 : slot.y + (CENTER.y - slot.y) * 0.42;
    html += `<div class="bet" style="left:${x}%;top:${y}%"><span class="chip"></span>${fmt(p.bet)}</div>`;
  }
  $('#seats').innerHTML = html;

  // 중앙
  const board = h ? h.board : [];
  const winCards = new Set();
  if (done && h.results && !h.results.uncontested && h.results.pots[0]) for (const w of h.results.pots[0].winners) (shown[w]?.best || []).forEach(c => winCards.add(c));
  let b = '';
  for (let i = 0; i < 5; i++) {
    const c = board[i];
    const win = c && winCards.has(c);
    b += c ? cardHTML(c, 'lg' + (win ? ' hi' : ''), 'b' + h.no) : '<div class="card slot lg"></div>';
  }
  $('#board').innerHTML = b;
  $('#pot').innerHTML = h && h.pot ? `<span class="chip"></span> 팟 ${fmt(h.pot)}` : '';
  $('#handInfo').textContent = h ? `${h.no}번째 판 · ${{ preflop: '프리플랍', flop: '플랍', turn: '턴', river: '리버', showdown: '쇼다운', done: '판 종료' }[h.street]}` : '';
  let banner = '';
  if (done && h.results) {
    banner = h.results.pots.map((pr, i) => {
      const names = pr.winners.map(w => (v.players.find(p => p.id === w) || { name: '?' }).name);
      const hn = !h.results.uncontested && shown[pr.winners[0]] ? ` · ${shown[pr.winners[0]].name}` : '';
      const label = h.results.pots.length > 1 ? (i === 0 ? '메인 ' : `사이드${i} `) : '';
      return `<div>${label}${esc(names.join(', '))} ${pr.winners.length > 1 ? '나눔' : '승리'} +${fmt(pr.amount)}${hn}</div>`;
    }).join('');
  }
  $('#banner').innerHTML = banner;

  // 대기 안내
  const wb = $('#waitBox');
  const activeCount = seated.filter(p => p.connected && p.stack > 0).length;
  if (!h || (done && activeCount < 2)) {
    wb.classList.remove('hidden');
    wb.innerHTML = activeCount < 2
      ? `<div class="wtitle">친구를 기다리는 중…</div><div class="wsub">링크를 보내면 바로 들어올 수 있어요</div><div class="row"><button class="btn primary" data-act="invite">초대 링크 보내기</button>${mode === 'host' && (!v.settings.aiOn || !v.settings.aiCount) ? '<button class="btn" data-act="aiPlay">🤖 AI와 하기</button>' : ''}</div>`
      : `<div class="wtitle">곧 시작해요</div>`;
  } else wb.classList.add('hidden');

  renderMe(v, me, h);
  prevKeys = curKeys;
  updateTimers();
}

function renderMe(v, me, h) {
  const done = h && h.street === 'done';
  const info = $('#meInfo');
  if (!me || me.seat == null) {
    info.innerHTML = `<div class="me-name">${esc(me ? me.name : myName)}</div><div class="me-hint">관전 중 · 대기 ${v.waitingPos || '-'}번째</div>`;
    $('#myCards').innerHTML = '';
    const botsSeated = v.players.some(p => p.bot && p.seat != null);
    $('#actions').innerHTML = `<div class="idle">자리가 꽉 찼어요 (${MAX_SEATS}명)<br>${botsSeated ? '이번 판이 끝나면 AI가 자리를 비켜줘요' : '자리가 나면 자동으로 앉아요'}</div>`;
    $('#me').classList.remove('myturn', 'winner', 'raising'); return;
  }
  const tags = [];
  if (h && h.dealerId === me.id) tags.push('<b class="tag d">D</b>');
  if (h && h.sbId === me.id && !done) tags.push('<b class="tag">SB</b>');
  if (h && h.bbId === me.id && !done) tags.push('<b class="tag">BB</b>');
  const myShown = h && h.results && h.results.shown && h.results.shown[me.id];
  let hint = '';
  if (h && h.myHole && !me.folded) {
    if (h.board.length >= 3) hint = bestHand([...h.myHole, ...h.board]).name;
    else if (h.myHole[0][0] === h.myHole[1][0]) hint = '포켓 페어';
  }
  if (done && me.won) hint = `+${fmt(me.won)} 획득!`;
  info.innerHTML = `<div class="me-name">${esc(me.name)} ${tags.join('')}</div>
    <div class="me-stack"><span class="chip"></span>${fmt(me.stack)}</div>
    <div class="me-hint ${done && me.won ? 'win' : ''}">${esc(me.folded ? '폴드' : hint)}</div>`;
  const cards = h && h.myHole ? h.myHole : null;
  $('#myCards').innerHTML = cards ? cards.map(c => cardHTML(c, 'xl' + (me.folded ? ' dim' : '') + (myShown && done && me.won && myShown.best.includes(c) ? ' hi' : ''), 'm' + h.no)).join('')
    : '<div class="card slot xl"></div><div class="card slot xl"></div>';
  $('#me').classList.toggle('raising', !!(raiseOpen && v.legal));
  $('#me').classList.toggle('myturn', !!(h && h.toAct === me.id));
  $('#me').classList.toggle('winner', !!(done && me.won));

  // 액션 버튼
  const L = v.legal;
  const A = $('#actions');
  if (L) {
    if (raiseOpen && L.canRaise) {
      raiseTo = Math.min(Math.max(raiseTo || L.minTo, L.minTo), L.maxTo);
      const potAfterCall = L.pot + L.toCall;
      const q = f => Math.min(L.maxTo, Math.max(L.minTo, Math.round(L.currentBet + potAfterCall * f)));
      A.innerHTML = `<div class="raise-box">
        <div class="raise-top"><button class="btn step" data-act="minus">−</button>
          <div class="raise-amt"><small>${L.isBet ? '벳' : '레이즈'}</small><b id="raiseAmt">${fmt(raiseTo)}</b></div>
          <button class="btn step" data-act="plus">+</button></div>
        <input type="range" id="raiseRange" min="${L.minTo}" max="${L.maxTo}" step="1" value="${raiseTo}">
        <div class="quick">
          <button class="btn q" data-to="${L.minTo}">최소</button>
          <button class="btn q" data-to="${q(0.5)}">½팟</button>
          <button class="btn q" data-to="${q(1)}">팟</button>
          <button class="btn q" data-to="${L.maxTo}">올인</button></div>
        <div class="row"><button class="btn ghost" data-act="cancel">취소</button><button class="btn raise" data-act="raiseGo">${raiseTo >= L.maxTo ? '올인' : (L.isBet ? '벳' : '레이즈')} ${fmt(raiseTo)}</button></div>
      </div>`;
    } else {
      const callLabel = L.canCheck ? '체크' : (L.toCall >= me.stack ? `올인 ${fmt(L.toCall)}` : `콜 ${fmt(L.toCall)}`);
      const raiseBtn = L.canRaise
        ? (L.maxTo <= L.minTo ? `<button class="btn raise" data-act="allin">올인 ${fmt(L.maxTo)}</button>`
          : `<button class="btn raise" data-act="raiseOpen">${L.isBet ? '벳' : '레이즈'}</button>`)
        : '';
      A.innerHTML = `<div class="row act-row">
        <button class="btn fold" data-act="fold">폴드</button>
        <button class="btn call" data-act="${L.canCheck ? 'check' : 'call'}">${callLabel}</button>
        ${raiseBtn}</div><div class="tbar me-tbar"><i></i></div>`;
    }
  } else {
    let msg = '';
    if (h && !done && me.inHand && !me.folded) {
      const who = v.players.find(p => p.id === h.toAct);
      msg = me.allIn ? '올인! 결과를 기다려요' : who ? `${esc(who.name)} 님 차례` : '';
    } else if (h && !done && !me.inHand) msg = '다음 판부터 참여해요';
    else if (done) msg = '다음 판 준비 중…';
    const rebuy = v.settings.allowRebuy && me.stack === 0 && (!h || done || !me.inHand || me.folded)
      ? `<button class="btn primary" data-act="rebuy">리바이 (${fmt(v.settings.startChips)})</button>` : '';
    if (me.stack === 0 && !rebuy && (!h || done)) msg = '칩이 없어요';
    A.innerHTML = `<div class="idle">${msg}</div>${rebuy}`;
  }
}

function updateTimers() {
  const bars = document.querySelectorAll('.tbar i');
  if (turnLeft == null) { bars.forEach(b => (b.style.width = '0')); return; }
  const left = Math.max(0, turnLeft - (Date.now() - turnRecvAt));
  const pct = (left / turnTotal) * 100;
  bars.forEach(b => { b.style.width = pct + '%'; b.parentElement.classList.toggle('low', left < 6000); });
}
setInterval(updateTimers, 200);

function updateDot() {
  const d = $('#connDot');
  d.className = 'dot ' + (mode === 'host' ? 'host' : mode === 'client' ? 'ok' : 'wait');
  d.title = mode === 'host' ? '이 기기가 딜러예요' : mode === 'client' ? '연결됨' : '연결 중';
}

function toast(text) {
  const t = $('#toast');
  t.textContent = text; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), 2200);
}

// ---------- 시트(초대, 기록, 설정) ----------
function shareUrl() { return location.origin + location.pathname + (TABLE_KEY !== 'main' ? `?t=${TABLE_KEY}` : ''); }
function openSheet(html) { $('#sheetBody').innerHTML = html; $('#sheet').classList.remove('hidden'); }
function closeSheet() { $('#sheet').classList.add('hidden'); }
function openInvite() {
  const url = shareUrl();
  let qr = '';
  try { const q = qrcode(0, 'M'); q.addData(url); q.make(); qr = q.createSvgTag({ cellSize: 5, margin: 2, scalable: true }); } catch {}
  openSheet(`<h2>친구 초대</h2><p class="wsub">링크를 열고 닉네임만 넣으면 바로 같은 테이블에 앉아요</p>
    <div class="qr">${qr}</div><div class="url">${esc(url)}</div>
    <div class="row">${navigator.share ? '<button class="btn primary" data-act="share">공유하기</button>' : ''}<button class="btn" data-act="copy">링크 복사</button></div>`);
}
async function doShare() {
  try { await navigator.share({ title: '친구 홀덤', text: '홀덤 한 판 해요! 닉네임만 넣고 들어와요 🃏', url: shareUrl() }); } catch {}
}
async function doCopy() {
  try { await navigator.clipboard.writeText(shareUrl()); toast('링크를 복사했어요'); }
  catch { prompt('이 링크를 복사하세요', shareUrl()); }
}
function openLog() {
  const items = (view?.log || []).slice().reverse().map(l => `<li>${esc(l)}</li>`).join('');
  openSheet(`<h2>기록</h2><ul class="log">${items || '<li>아직 기록이 없어요</li>'}</ul>`);
}
function openSettings() {
  const s = view.settings;
  openSheet(`<h2>테이블 설정</h2><p class="wsub">이 기기가 지금 딜러예요. 바뀐 설정은 다음 판부터 적용돼요.</p>
    <form id="setForm" class="setform">
      <label>시작 칩 <input name="startChips" type="number" inputmode="numeric" value="${s.startChips}"></label>
      <label>스몰 블라인드 <input name="sb" type="number" inputmode="numeric" value="${s.sb}"></label>
      <label>빅 블라인드 <input name="bb" type="number" inputmode="numeric" value="${s.bb}"></label>
      <label>차례 시간(초, 0=끔) <input name="timer" type="number" inputmode="numeric" value="${s.timer}"></label>
      <label class="chk"><input name="allowRebuy" type="checkbox" ${s.allowRebuy ? 'checked' : ''}> 리바이 허용</label>
      <label class="chk"><input name="aiOn" type="checkbox" ${s.aiOn ? 'checked' : ''}> 🤖 AI 플레이어 (사람 자리가 모자라면 비켜줘요)</label>
      <label>AI 수 (0~${MAX_SEATS - 1}) <input name="aiCount" type="number" inputmode="numeric" min="0" max="${MAX_SEATS - 1}" value="${s.aiCount}"></label>
      <button class="btn primary" type="submit">저장</button>
    </form>
    <button class="btn danger" data-act="resetChips">모든 칩 초기화</button>
    <p class="ver">버전 ${APP_VERSION}</p>`);
  $('#setForm').addEventListener('submit', e => {
    e.preventDefault();
    const f = new FormData(e.target);
    send({ t: 'settings', settings: { startChips: f.get('startChips'), sb: f.get('sb'), bb: f.get('bb'), timer: f.get('timer'), allowRebuy: f.get('allowRebuy') === 'on', aiOn: f.get('aiOn') === 'on', aiCount: f.get('aiCount') } });
    closeSheet(); toast('설정을 저장했어요');
  });
}

// ---------- 이벤트 ----------
document.addEventListener('click', e => {
  const t = e.target.closest('[data-act],[data-to]');
  if (!t) return;
  const L = view && view.legal;
  if (t.dataset.to) { raiseTo = Number(t.dataset.to); render(); return; }
  switch (t.dataset.act) {
    case 'fold': send({ t: 'act', action: 'fold' }); break;
    case 'check': send({ t: 'act', action: 'check' }); break;
    case 'call': send({ t: 'act', action: 'call' }); break;
    case 'allin': send({ t: 'act', action: 'allin' }); break;
    case 'raiseOpen': raiseOpen = true; raiseTo = L ? L.minTo : 0; render(); break;
    case 'cancel': raiseOpen = false; render(); break;
    case 'minus': raiseTo = Math.max(L.minTo, raiseTo - view.settings.bb); render(); break;
    case 'plus': raiseTo = Math.min(L.maxTo, raiseTo + view.settings.bb); render(); break;
    case 'raiseGo': raiseOpen = false; send({ t: 'act', action: 'raise', amount: raiseTo }); break;
    case 'rebuy': send({ t: 'rebuy' }); break;
    case 'invite': openInvite(); break;
    case 'aiPlay': send({ t: 'settings', settings: { aiOn: true, aiCount: view.settings.aiCount || 3 } }); break;
    case 'share': doShare(); break;
    case 'copy': doCopy(); break;
    case 'resetChips': if (confirm('모든 사람의 칩을 시작 칩으로 되돌릴까요?')) { send({ t: 'resetChips' }); closeSheet(); } break;
  }
});
document.addEventListener('input', e => {
  if (e.target.id === 'raiseRange') {
    raiseTo = Number(e.target.value);
    $('#raiseAmt').textContent = fmt(raiseTo);
    const L = view.legal;
    const go = document.querySelector('[data-act="raiseGo"]');
    if (go) go.textContent = `${raiseTo >= L.maxTo ? '올인' : (L.isBet ? '벳' : '레이즈')} ${fmt(raiseTo)}`;
  }
});
$('#btnInvite').onclick = openInvite;
$('#btnLog').onclick = openLog;
$('#btnSettings').onclick = openSettings;
$('#sheetClose').onclick = closeSheet;
$('#sheet').addEventListener('click', e => { if (e.target.id === 'sheet') closeSheet(); });
$('#btnLeave').onclick = () => {
  if (!confirm('테이블에서 나갈까요? 칩은 기억해 둘게요.')) return;
  leave();
};
function leave() {
  if (mode === 'host') {
    table.removePlayer(myId); broadcast(true);
    for (const r of conns.values()) try { r.conn.send({ t: 'bye' }); } catch {}
  } else send({ t: 'leave' });
  setTimeout(() => {
    destroyPeer(); table = null; mode = 'entry'; view = null; clearTimeout(retryTimer);
    $('#table').classList.add('hidden'); $('#entry').classList.remove('hidden'); localStorage.removeItem(LS('auto'));
  }, 400);
}
// 딜러 기기가 창을 닫으면 ID를 바로 풀어서 다른 사람이 이어받게
window.addEventListener('pagehide', () => {
  if (mode === 'host') { for (const r of conns.values()) try { r.conn.send({ t: 'bye' }); } catch {} }
  try { peer && peer.destroy(); } catch {}
});

$('#nick').value = myName;
$('#entryForm').addEventListener('submit', e => {
  e.preventDefault();
  const n = $('#nick').value.trim();
  if (!n) return;
  myName = n.slice(0, 12);
  localStorage.setItem('holdem:nick', myName);
  localStorage.setItem(LS('auto'), '1');
  requestWakeLock();
  $('#entry').classList.add('hidden'); $('#table').classList.remove('hidden');
  connect();
});
// 새로고침하면 자동으로 다시 입장
if (myName && localStorage.getItem(LS('auto')) === '1') {
  $('#entry').classList.add('hidden'); $('#table').classList.remove('hidden');
  connect();
}

let wakeLock = null;
async function requestWakeLock() { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (mode !== 'entry') requestWakeLock();
    if (mode === 'client' && Date.now() - lastHostMsg > DEAD_AFTER) hostLost('resume');
  }
});

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').then(reg => {
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w && w.addEventListener('statechange', () => { if (w.state === 'activated' && navigator.serviceWorker.controller && mode === 'entry') location.reload(); });
    });
  }).catch(() => {});
}

// 테스트/디버그용
window.__holdem = { get mode() { return mode; }, get view() { return view; }, get table() { return table; }, HOST_ID };
