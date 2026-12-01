// 홀덤 테이블 엔진 (딜러 기기에서만 실행). 순수 로직 — 네트워크/타이머 없음.
import { newDeck, shuffle, bestHand, compareScore } from './eval.js';

export const MAX_SEATS = 6;
export const DEFAULT_SETTINGS = { startChips: 1000, sb: 10, bb: 20, timer: 30, allowRebuy: true, aiOn: true, aiCount: 3 };
import { BOT_STYLES } from './ai.js?v=2';

const SUIT_SYM = { s: '♠', h: '♥', d: '♦', c: '♣' };
export function cardText(c) { return (c[0] === 'T' ? '10' : c[0]) + SUIT_SYM[c[1]]; }

// 팟 계산: committed {id: 금액}, live Set(폴드 안 한 id). 반환 [{amount, eligible:[id]}]
export function buildPots(committed, liveIds) {
  const live = new Set(liveIds);
  const ids = Object.keys(committed).filter(id => committed[id] > 0);
  const levels = [...new Set(ids.filter(id => live.has(id)).map(id => committed[id]))].sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  for (const lvl of levels) {
    let amount = 0;
    for (const id of ids) amount += Math.max(0, Math.min(committed[id], lvl) - prev);
    const eligible = ids.filter(id => live.has(id) && committed[id] >= lvl);
    if (amount > 0) {
      const last = pots[pots.length - 1];
      if (last && last.eligible.length === eligible.length && last.eligible.every(e => eligible.includes(e))) last.amount += amount;
      else pots.push({ amount, eligible });
    }
    prev = lvl;
  }
  // 최고 라이브 레벨 위로 폴드한 사람이 넣은 칩(이론상 없음)은 마지막 팟에 더함
  let extra = 0;
  for (const id of ids) extra += Math.max(0, committed[id] - prev);
  if (extra && pots.length) pots[pots.length - 1].amount += extra;
  return pots;
}

// 콜 안 된 초과 베팅 돌려주기. committed를 수정하고 {id, amount} 반환
export function refundUncalled(committed) {
  const ids = Object.keys(committed).sort((a, b) => committed[b] - committed[a]);
  if (ids.length === 0) return null;
  const top = ids[0], second = ids.length > 1 ? committed[ids[1]] : 0;
  const diff = committed[top] - second;
  if (diff > 0) { committed[top] -= diff; return { id: top, amount: diff }; }
  return null;
}

// 팟 분배. order: 딜러 왼쪽부터 시계방향 id 순서 (나머지 칩 배분용)
// hands: {id: score배열}
export function distribute(pots, hands, order) {
  const won = {};
  const potResults = [];
  for (const pot of pots) {
    const cands = pot.eligible.filter(id => hands[id]);
    let best = null, winners = [];
    for (const id of cands) {
      const c = best ? compareScore(hands[id], best) : 1;
      if (c > 0) { best = hands[id]; winners = [id]; } else if (c === 0) winners.push(id);
    }
    if (winners.length === 0) winners = pot.eligible.slice(0, 1);
    winners.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const share = Math.floor(pot.amount / winners.length);
    let rem = pot.amount - share * winners.length;
    for (const w of winners) {
      const amt = share + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
      won[w] = (won[w] || 0) + amt;
    }
    potResults.push({ amount: pot.amount, winners });
  }
  return { won, potResults };
}

export class Table {
  constructor(snapshot) {
    this.settings = { ...DEFAULT_SETTINGS };
    this.players = []; // {id,name,tokenHash,stack,seat,connected,waiting,leaving,discAt}
    this.bank = {}; // tokenHash -> {name, stack}  (자리를 비운 사람의 칩 보관)
    this.handNo = 0;
    this.dealerSeat = -1;
    this.hand = null;
    this.log = [];
    this.ver = 0;
    this.seq = 0;
    this.rand = null;
    if (snapshot) this.restore(snapshot);
  }

  // ---------- 상태 보존 / 이전 ----------
  snapshot() {
    const h = this.hand;
    const live = h && h.street !== 'done';
    return {
      settings: { ...this.settings }, handNo: this.handNo, dealerSeat: this.dealerSeat, seq: this.seq,
      bank: JSON.parse(JSON.stringify(this.bank)), ver: this.ver,
      players: this.players.map(p => ({
        id: p.id, name: p.name, tokenHash: p.tokenHash, seat: p.seat, waiting: p.waiting, bot: p.bot || null,
        // 진행 중인 판은 무효 처리 → 이번 판에 넣은 칩을 돌려준 금액으로 저장
        stack: p.stack + (live && h.committed[p.id] ? h.committed[p.id] : 0),
      })),
    };
  }
  restore(s) {
    this.settings = { ...DEFAULT_SETTINGS, ...s.settings };
    this.handNo = s.handNo || 0; this.dealerSeat = s.dealerSeat ?? -1; this.seq = s.seq || 0;
    this.bank = s.bank || {}; this.ver = s.ver || 0;
    this.players = (s.players || []).map(p => ({ ...p, connected: !!p.bot, leaving: false, discAt: p.bot ? null : Date.now() }));
    this.hand = null;
  }

  addLog(text) { this.log.push(text); if (this.log.length > 60) this.log.shift(); }
  get(id) { return this.players.find(p => p.id === id); }
  bump() { this.ver++; }

  // ---------- 입장 / 퇴장 ----------
  join(tokenHash, name) {
    name = String(name || '').trim().slice(0, 12) || '플레이어';
    let p = this.players.find(x => x.tokenHash === tokenHash);
    if (p) {
      p.connected = true; p.discAt = null; p.leaving = false; p.name = name;
      this.addLog(`${name} 다시 접속`);
    } else {
      const banked = this.bank[tokenHash];
      p = { id: 'p' + (++this.seq), name, tokenHash, stack: banked ? banked.stack : this.settings.startChips,
            seat: null, connected: true, waiting: true, leaving: false, discAt: null };
      delete this.bank[tokenHash];
      this.players.push(p);
      this.addLog(`${name} 입장`);
    }
    this.fillSeats();
    if (!this.inProgress()) this.syncBots();
    this.bump();
    return p;
  }
  disconnect(id) {
    const p = this.get(id); if (!p || !p.connected) return;
    p.connected = false; p.discAt = Date.now();
    this.addLog(`${p.name} 연결 끊김`);
    this.bump();
  }
  // 오래 끊긴 사람/나간 사람 정리: 칩은 bank에 보관
  removePlayer(id) {
    const p = this.get(id); if (!p) return;
    const h = this.hand;
    if (h && h.street !== 'done' && h.inHand.includes(id) && !h.folded[id]) {
      p.leaving = true;
      this.forceFold(id);
      return; // 판이 끝난 뒤 정리
    }
    if (p.stack > 0 && !p.bot) this.bank[p.tokenHash] = { name: p.name, stack: p.stack };
    this.players = this.players.filter(x => x !== p);
    this.addLog(p.bot ? `🤖 ${p.name} 자리를 비켜줌` : `${p.name} 퇴장`);
    this.fillSeats();
    this.bump();
  }
  fillSeats() {
    const taken = new Set(this.players.filter(p => p.seat != null).map(p => p.seat));
    for (const p of this.players) {
      if (p.seat == null && p.connected && !p.bot) {
        let s = 0; while (s < MAX_SEATS && taken.has(s)) s++;
        if (s >= MAX_SEATS) break;
        p.seat = s; p.waiting = false; taken.add(s);
      }
    }
  }
  waitingList() { return this.players.filter(p => p.seat == null); }

  rebuy(id) {
    const p = this.get(id);
    if (!p || !this.settings.allowRebuy || p.seat == null) return false;
    const h = this.hand;
    if (h && h.street !== 'done' && h.inHand.includes(id) && !h.folded[id]) return false;
    if (p.stack >= this.settings.startChips) return false;
    p.stack = this.settings.startChips;
    this.addLog(`${p.name} 리바이 (${this.settings.startChips})`);
    this.bump();
    return true;
  }
  updateSettings(s) {
    const n = (v, d, min, max) => { v = Math.round(Number(v)); return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d; };
    const cur = this.settings;
    const bb = n(s.bb ?? cur.bb, cur.bb, 2, 1e6);
    this.settings = {
      startChips: n(s.startChips ?? cur.startChips, cur.startChips, bb * 2, 1e8),
      bb, sb: n(s.sb ?? cur.sb, cur.sb, 1, bb),
      timer: n(s.timer ?? cur.timer, cur.timer, 0, 300),
      allowRebuy: s.allowRebuy ?? cur.allowRebuy,
      aiOn: s.aiOn ?? cur.aiOn,
      aiCount: n(s.aiCount ?? cur.aiCount, cur.aiCount, 0, MAX_SEATS - 1),
    };
    if (!this.inProgress()) this.syncBots();
    this.addLog(`설정 변경: 블라인드 ${this.settings.sb}/${this.settings.bb}, 시작 칩 ${this.settings.startChips}`);
    this.bump();
  }
  resetChips() {
    for (const p of this.players) p.stack = this.settings.startChips;
    this.bank = {};
    // (AI 칩도 함께 초기화)
    this.addLog(`모든 칩을 ${this.settings.startChips}로 초기화`);
    this.bump();
  }

  // ---------- 판 진행 ----------
  inProgress() { return !!(this.hand && this.hand.street !== 'done'); }
  eligibleForHand() {
    return this.players.filter(p => p.seat != null && p.connected && p.stack > 0).sort((a, b) => a.seat - b.seat);
  }
  // 좌석 순서로 fromSeat 다음 사람부터 시계방향 정렬
  clockwise(ids, fromSeat) {
    const ps = ids.map(id => this.get(id)).sort((a, b) => a.seat - b.seat);
    const after = ps.filter(p => p.seat > fromSeat), before = ps.filter(p => p.seat <= fromSeat);
    return [...after, ...before].map(p => p.id);
  }

  canStart() {
    const e = this.eligibleForHand();
    return !this.inProgress() && e.length >= 2 && e.some(p => !p.bot);
  }

  // ---------- AI 자리 관리 (판과 판 사이에만) ----------
  humans() { return this.players.filter(p => !p.bot); }
  bots() { return this.players.filter(p => p.bot); }
  syncBots() {
    if (this.inProgress()) return;
    const humansConnected = this.humans().filter(p => p.connected);
    // 사람이 앉을 자리 우선: 자리 차지 중인 사람 + 대기 중인 사람
    const humanNeed = this.humans().filter(p => p.seat != null || p.connected).length;
    let want = this.settings.aiOn && humansConnected.length > 0 ? this.settings.aiCount : 0;
    want = Math.max(0, Math.min(want, MAX_SEATS - humanNeed));
    const bots = this.bots();
    // 많으면 빼기 (나중에 들어온 AI부터)
    for (const b of bots.slice(want).reverse()) this.removePlayer(b.id);
    this.fillSeats();
    // 모자라면 추가
    const used = new Set(this.bots().map(b => b.bot.style));
    let have = this.bots().length;
    while (have < want) {
      const taken = new Set(this.players.filter(p => p.seat != null).map(p => p.seat));
      let seat = 0; while (seat < MAX_SEATS && taken.has(seat)) seat++;
      if (seat >= MAX_SEATS) break;
      const style = BOT_STYLES.find(s => !used.has(s.key)) || BOT_STYLES[have % BOT_STYLES.length];
      used.add(style.key);
      const id = 'b' + (++this.seq);
      this.players.push({ id, name: style.name, tokenHash: 'bot:' + id, stack: this.settings.startChips, seat,
        connected: true, waiting: false, leaving: false, discAt: null, bot: { style: style.key } });
      this.addLog(`🤖 ${style.name}(${style.desc}) 착석`);
      have++;
    }
    // 칩이 떨어진 AI는 자동 리바이 (AI 칩은 사람 칩과 별개)
    for (const b of this.bots()) if (b.stack <= 0) { b.stack = this.settings.startChips; this.addLog(`🤖 ${b.name} 리바이`); }
  }

  startHand(deck) {
    if (this.inProgress()) return false;
    // 끝난 판에서 나가기로 한 사람 정리
    for (const p of this.players.filter(x => x.leaving)) { p.leaving = false; this.removePlayer(p.id); }
    this.fillSeats();
    this.syncBots();
    if (!this.canStart()) { this.bump(); return false; }
    const elig = this.eligibleForHand();
    if (elig.length < 2) { this.hand = null; return false; }
    // 딜러 버튼 이동
    const nextDealer = elig.find(p => p.seat > this.dealerSeat) || elig[0];
    this.dealerSeat = nextDealer.seat;
    const ids = elig.map(p => p.id);
    const ring = this.clockwise(ids, this.dealerSeat); // 딜러 왼쪽부터, 딜러가 마지막
    const { sb, bb } = this.settings;
    let sbId, bbId;
    if (ids.length === 2) { sbId = nextDealer.id; bbId = ring[0]; }
    else { sbId = ring[0]; bbId = ring[1]; }
    this.handNo++;
    const d = deck ? deck.slice() : shuffle(newDeck(), this.rand);
    const h = this.hand = {
      no: this.handNo, dealerSeat: this.dealerSeat, dealerId: nextDealer.id, sbId, bbId,
      deck: d, board: [], street: 'preflop', inHand: ring, hole: {},
      bet: {}, committed: {}, folded: {}, allIn: {}, acted: {},
      currentBet: 0, minRaise: bb, toAct: null, results: null, lastAction: {},
    };
    for (const id of ring) { h.bet[id] = 0; h.committed[id] = 0; }
    // 카드 2장씩 (딜러 왼쪽부터)
    for (let r = 0; r < 2; r++) for (const id of ring) (h.hole[id] ||= []).push(h.deck.pop());
    this.addLog(`— ${h.no}번째 판 시작 (딜러 ${this.get(nextDealer.id).name}) —`);
    this.post(sbId, sb, 'SB');
    this.post(bbId, bb, 'BB');
    h.currentBet = Math.max(bb, h.bet[sbId]);
    h.minRaise = bb;
    // 프리플랍 첫 액션: 헤즈업은 SB(딜러), 아니면 BB 다음
    h.toAct = this.findNext(bbId);
    if (!h.toAct) this.endStreet();
    this.bump();
    return true;
  }

  post(id, amt, label) {
    const h = this.hand, p = this.get(id);
    const pay = Math.min(amt, p.stack);
    p.stack -= pay; h.bet[id] += pay; h.committed[id] += pay;
    if (p.stack === 0) h.allIn[id] = true;
    h.lastAction[id] = `${label} ${pay}`;
    this.addLog(`${p.name}: ${label} ${pay}`);
  }

  canActCount(exceptId) {
    const h = this.hand;
    return h.inHand.filter(id => id !== exceptId && !h.folded[id] && !h.allIn[id]).length;
  }
  needsAct(id) {
    const h = this.hand;
    if (h.folded[id] || h.allIn[id]) return false;
    if (h.bet[id] < h.currentBet) return true;
    if (h.acted[id]) return false;
    // 아무도 더 행동할 수 없다면 체크 물어볼 필요 없음
    return this.canActCount(id) > 0;
  }
  findNext(afterId) {
    const h = this.hand;
    const i = h.inHand.indexOf(afterId);
    for (let k = 1; k <= h.inHand.length; k++) {
      const id = h.inHand[(i + k) % h.inHand.length];
      if (this.needsAct(id)) return id;
    }
    return null;
  }

  legal(id) {
    const h = this.hand;
    if (!h || h.street === 'done' || h.toAct !== id) return null;
    const p = this.get(id);
    const toCall = Math.min(h.currentBet - h.bet[id], p.stack);
    const maxTo = h.bet[id] + p.stack;
    const canRaise = !h.acted[id] && maxTo > h.currentBet && this.canActCount(id) > 0;
    const minTo = Math.min(h.currentBet + h.minRaise, maxTo);
    return { canCheck: toCall === 0, toCall, canRaise, minTo, maxTo, currentBet: h.currentBet, myBet: h.bet[id],
             isBet: h.currentBet === 0, pot: this.potTotal() };
  }
  potTotal() { const h = this.hand; return h ? Object.values(h.committed).reduce((a, b) => a + b, 0) : 0; }

  // action: fold | check | call | raise(amount=총 베팅액) | allin
  act(id, action, amount) {
    const h = this.hand;
    const L = this.legal(id);
    if (!L) return { ok: false, error: '내 차례가 아니에요' };
    const p = this.get(id);
    if (action === 'allin') {
      if (L.canRaise) { action = 'raise'; amount = L.maxTo; } else action = L.toCall > 0 ? 'call' : 'check';
    }
    if (action === 'check' && !L.canCheck) action = 'call';
    let text;
    switch (action) {
      case 'fold':
        h.folded[id] = true; text = '폴드'; break;
      case 'check':
        text = '체크'; break;
      case 'call': {
        const pay = L.toCall;
        if (pay === 0) { text = '체크'; break; }
        p.stack -= pay; h.bet[id] += pay; h.committed[id] += pay;
        if (p.stack === 0) { h.allIn[id] = true; text = `올인 콜 ${h.bet[id]}`; } else text = `콜 ${h.bet[id]}`;
        break;
      }
      case 'raise': {
        if (!L.canRaise) return { ok: false, error: '레이즈할 수 없어요' };
        let to = Math.floor(Number(amount));
        if (!Number.isFinite(to)) return { ok: false, error: '금액 오류' };
        to = Math.min(to, L.maxTo);
        if (to < L.minTo) return { ok: false, error: `최소 ${L.minTo}` };
        const raiseSize = to - h.currentBet;
        const pay = to - h.bet[id];
        p.stack -= pay; h.bet[id] = to; h.committed[id] += pay;
        if (raiseSize >= h.minRaise) {
          h.minRaise = raiseSize;
          for (const o of h.inHand) if (o !== id) h.acted[o] = false; // 풀 레이즈 → 다시 행동권
        }
        const wasBet = h.currentBet === 0;
        h.currentBet = to;
        if (p.stack === 0) { h.allIn[id] = true; text = `올인 ${to}`; }
        else text = wasBet ? `벳 ${to}` : `레이즈 ${to}`;
        break;
      }
      default: return { ok: false, error: '알 수 없는 액션' };
    }
    h.acted[id] = true;
    h.lastAction[id] = text;
    this.addLog(`${p.name}: ${text}`);
    this.advance(id);
    this.bump();
    return { ok: true };
  }

  // 시간 초과 / 연결 끊김: 체크 가능하면 체크, 아니면 폴드
  autoAct(id) {
    const L = this.legal(id);
    if (!L) return false;
    return this.act(id, L.canCheck ? 'check' : 'fold').ok;
  }
  forceFold(id) {
    const h = this.hand;
    if (!h || h.street === 'done' || h.folded[id] || !h.inHand.includes(id)) return;
    if (h.toAct === id) { this.act(id, 'fold'); return; }
    h.folded[id] = true; h.lastAction[id] = '폴드';
    this.addLog(`${this.get(id).name}: 폴드`);
    const live = h.inHand.filter(x => !h.folded[x]);
    if (live.length === 1) this.finishUncontested(live[0]);
    else if (h.toAct && !this.needsAct(h.toAct)) this.advance(h.toAct);
    this.bump();
  }

  advance(lastId) {
    const h = this.hand;
    const live = h.inHand.filter(id => !h.folded[id]);
    if (live.length === 1) return this.finishUncontested(live[0]);
    const next = this.findNext(lastId);
    if (next) { h.toAct = next; return; }
    this.endStreet();
  }

  endStreet() {
    const h = this.hand;
    for (const id of h.inHand) { h.bet[id] = 0; h.acted[id] = false; }
    h.currentBet = 0; h.minRaise = this.settings.bb;
    h.toAct = null;
    const ableCount = this.canActCount(null);
    if (h.street === 'river') return this.showdown();
    this.dealNext();
    if (ableCount <= 1) {
      while (h.street !== 'river') this.dealNext();
      return this.showdown();
    }
    h.toAct = this.findNext(h.inHand[h.inHand.length - 1]); // 딜러 다음부터
    if (!h.toAct) this.endStreet();
  }
  dealNext() {
    const h = this.hand;
    h.deck.pop(); // 번 카드
    if (h.street === 'preflop') { h.board.push(h.deck.pop(), h.deck.pop(), h.deck.pop()); h.street = 'flop'; }
    else if (h.street === 'flop') { h.board.push(h.deck.pop()); h.street = 'turn'; }
    else if (h.street === 'turn') { h.board.push(h.deck.pop()); h.street = 'river'; }
    const name = { flop: '플랍', turn: '턴', river: '리버' }[h.street];
    this.addLog(`${name}: ${h.board.map(cardText).join(' ')}`);
    for (const id of h.inHand) if (!h.folded[id]) h.lastAction[id] = h.allIn[id] ? '올인' : '';
  }

  finishUncontested(winnerId) {
    const h = this.hand;
    const committed = { ...h.committed };
    const ref = refundUncalled(committed);
    if (ref) this.get(ref.id).stack += ref.amount;
    const total = Object.values(committed).reduce((a, b) => a + b, 0);
    this.get(winnerId).stack += total;
    h.results = { uncontested: true, pots: [{ amount: total, winners: [winnerId] }], won: { [winnerId]: total }, shown: {} };
    this.addLog(`${this.get(winnerId).name} 승리 +${total}`);
    this.closeHand();
  }

  showdown() {
    const h = this.hand;
    h.street = 'showdown';
    const committed = { ...h.committed };
    const ref = refundUncalled(committed);
    if (ref) this.get(ref.id).stack += ref.amount;
    const live = h.inHand.filter(id => !h.folded[id]);
    const pots = buildPots(committed, live);
    const hands = {}, shown = {};
    for (const id of live) {
      const b = bestHand([...h.hole[id], ...h.board]);
      hands[id] = b.score;
      shown[id] = { cards: h.hole[id], name: b.name, best: b.cards };
    }
    const { won, potResults } = distribute(pots, hands, h.inHand);
    for (const [id, amt] of Object.entries(won)) this.get(id).stack += amt;
    h.results = { uncontested: false, pots: potResults, won, shown };
    for (const id of live) this.addLog(`${this.get(id).name}: ${h.hole[id].map(cardText).join(' ')} (${shown[id].name})`);
    potResults.forEach((pr, i) => {
      const label = potResults.length > 1 ? (i === 0 ? '메인 팟' : `사이드 팟 ${i}`) : '팟';
      this.addLog(`${label} ${pr.amount} → ${pr.winners.map(w => this.get(w).name).join(', ')}${pr.winners.length > 1 ? ' (나눔)' : ''}`);
    });
    this.closeHand();
  }

  closeHand() {
    const h = this.hand;
    h.street = 'done'; h.toAct = null;
    for (const id of h.inHand) { h.bet[id] = 0; }
  }

  // AI가 볼 수 있는 정보만 (자기 카드 + 공개 보드 + 베팅 상황)
  botContext(id) {
    const h = this.hand, p = this.get(id);
    if (!h || !p || !p.bot || h.toAct !== id) return null;
    return { hole: h.hole[id].slice(), board: h.board.slice(), legal: this.legal(id), street: h.street,
      opponents: h.inHand.filter(x => x !== id && !h.folded[x]).length, bb: this.settings.bb, stack: p.stack, style: p.bot.style };
  }

  // ---------- 화면용 상태 ----------
  viewFor(viewerId) {
    const h = this.hand;
    const players = this.players.map(p => {
      const o = { id: p.id, name: p.name, seat: p.seat, stack: p.stack, connected: p.connected, waiting: p.seat == null, bot: !!p.bot };
      if (h && h.inHand.includes(p.id)) {
        Object.assign(o, { inHand: true, bet: h.bet[p.id], committed: h.committed[p.id], folded: !!h.folded[p.id],
          allIn: !!h.allIn[p.id], last: h.lastAction[p.id] || '' });
        if (h.results && h.results.won[p.id]) o.won = h.results.won[p.id];
      }
      return o;
    });
    let hand = null;
    if (h) {
      hand = { no: h.no, board: h.board, street: h.street, dealerId: h.dealerId, sbId: h.sbId, bbId: h.bbId,
        toAct: h.toAct, currentBet: h.currentBet, pot: this.potTotal(),
        myHole: h.hole[viewerId] || null, results: h.results ? { ...h.results } : null };
      if (hand.results && hand.results.shown) {
        // 이긴 패의 5장 표시를 위해 그대로 전송 (쇼다운 때만 존재)
      }
    }
    const me = this.get(viewerId);
    return {
      me: viewerId, ver: this.ver, settings: this.settings, players, hand, log: this.log.slice(-30),
      legal: this.legal(viewerId),
      waitingPos: me && me.seat == null ? this.waitingList().filter(p => !p.bot).indexOf(me) + 1 : 0,
      snapshot: this.snapshot(),
    };
  }
}
