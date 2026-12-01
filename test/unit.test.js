import test from 'node:test';
import assert from 'node:assert/strict';
import { bestHand, compareScore, newDeck } from '../js/eval.js';
import { buildPots, refundUncalled, distribute, Table as BaseTable } from '../js/engine.js';
import { decide, equity, BOT_STYLES } from '../js/ai.js';
// 기존 규칙 테스트는 AI 없이
class Table extends BaseTable { constructor(s) { super(s); if (!s) this.settings.aiOn = false; } }

const H = s => bestHand(s.split(' '));
const cmp = (a, b) => Math.sign(compareScore(H(a).score, H(b).score));

test('족보 카테고리', () => {
  assert.equal(H('As Ks Qs Js Ts 2d 3c').name, '스트레이트 플러시');
  assert.equal(H('9h 9d 9s 9c Kd 2c 3c').name, '포카드');
  assert.equal(H('9h 9d 9s Kc Kd 2c 3c').name, '풀하우스');
  assert.equal(H('2h 7h 9h Jh Kh Ac Ad').name, '플러시');
  assert.equal(H('5d 6c 7h 8s 9d Kc Kd').name, '스트레이트');
  assert.equal(H('Ah 2d 3c 4s 5h Kc Qd').name, '스트레이트');
  assert.equal(H('7h 7d 7s Kc 2d 4c 9c').name, '트리플');
  assert.equal(H('7h 7d Ks Kc 2d 4c 9c').name, '투페어');
  assert.equal(H('7h 7d Ks Qc 2d 4c 9c').name, '원페어');
  assert.equal(H('7h 3d Ks Qc 2d 4c 9c').name, '하이카드');
});

test('족보 비교 / 키커 / 휠', () => {
  assert.equal(cmp('Ah 2d 3c 4s 5h 9c 9d', '2h 3d 4c 5s 6h 9c 9d'), -1); // 휠 < 6하이 스트레이트
  assert.equal(cmp('Ah Ad Kc 7s 2h 3c 9d', 'Ah Ad Qc 7s 2h 3c 9d'), 1); // 키커
  assert.equal(cmp('Kh Kd 2c 2s 9h 3c 4d', 'Qh Qd Jc Js 9h 3c 4d'), 1); // 투페어 높은 쌍
  assert.equal(cmp('Kh Kd 2c 2s 9h 3c Ad', 'Kh Kd 2c 2s 9h 3c Qd'), 1); // 투페어 키커
  assert.equal(cmp('9h 9d 9s 2c 2d Ac Kc', '8h 8d 8s Ac Ad Kc Qc'), 1); // 풀하우스 트리플 우선
  assert.equal(cmp('2h 7h 9h Jh Kh 3c 3d', '2h 7h 9h Jh Qh Ac Ad'), 1); // 플러시 하이
  assert.equal(cmp('Ts Js Qs Ks As 2c 3c', '9s Ts Js Qs Ks 2c 3c'), 1); // 로열 > K하이 SF
  // 보드 플레이 → 무승부
  assert.equal(cmp('2c 3d As Ks Qs Js Ts', '4c 5d As Ks Qs Js Ts'), 0);
  assert.equal(cmp('2c 3d Ah Kd Qs Jc 9h', '2h 3s Ah Kd Qs Jc 9h'), 0);
  // 6장 플러시에서 최고 5장
  assert.equal(H('2h 4h 6h 8h Th Qh 3c').cards.length, 5);
  assert.ok(!H('2h 4h 6h 8h Th Qh 3c').cards.includes('2h'));
});

test('덱 52장 중복 없음', () => {
  const d = newDeck(); assert.equal(new Set(d).size, 52);
});

test('사이드 팟: 3명 서로 다른 올인', () => {
  const pots = buildPots({ a: 100, b: 300, c: 300 }, ['a', 'b', 'c']);
  assert.deepEqual(pots, [{ amount: 300, eligible: ['a', 'b', 'c'] }, { amount: 400, eligible: ['b', 'c'] }]);
  const pots2 = buildPots({ a: 50, b: 200, c: 500, d: 500 }, ['a', 'b', 'c', 'd']);
  assert.deepEqual(pots2.map(p => p.amount), [200, 450, 600]);
  assert.deepEqual(pots2[2].eligible, ['c', 'd']);
});

test('사이드 팟: 폴드한 사람 칩 포함', () => {
  const pots = buildPots({ a: 100, b: 250, c: 400, f: 300 }, ['a', 'b', 'c']);
  // 레벨 100: 400, 레벨 250: 150*3=450, 레벨 400: 150(c) + 50(f) = 200
  assert.deepEqual(pots.map(p => p.amount), [400, 450, 200]);
  assert.equal(pots.reduce((s, p) => s + p.amount, 0), 1050);
});

test('콜 안 된 베팅 환불', () => {
  const c = { a: 100, b: 500 };
  assert.deepEqual(refundUncalled(c), { id: 'b', amount: 400 });
  assert.deepEqual(c, { a: 100, b: 100 });
  assert.equal(refundUncalled({ a: 100, b: 100 }), null);
});

test('분배: 나눔 팟과 홀수 칩', () => {
  const pots = [{ amount: 301, eligible: ['a', 'b', 'c'] }];
  const s = { a: [5, 10], b: [5, 10], c: [1, 3] };
  const { won } = distribute(pots, s, ['b', 'c', 'a']);
  assert.deepEqual(won, { b: 151, a: 150 });
});

test('분배: 짧은 올인이 메인만 이김', () => {
  const pots = buildPots({ a: 100, b: 300, c: 300 }, ['a', 'b', 'c']);
  const { won } = distribute(pots, { a: [8, 14], b: [1, 5], c: [2, 3] }, ['a', 'b', 'c']);
  assert.deepEqual(won, { a: 300, c: 400 });
});

// ---- 테이블 시뮬레이션 ----
function mkTable(stacks, deckTop) {
  const t = new Table();
  t.updateSettings({ sb: 10, bb: 20, startChips: 1000 });
  const ids = stacks.map((s, i) => { const p = t.join('h' + i, 'P' + i); p.stack = s; return p.id; });
  // deckTop: 앞에서부터 뽑힐 카드 순서 → pop()이므로 뒤집기
  let deck;
  if (deckTop) { const rest = newDeck().filter(c => !deckTop.includes(c)); deck = [...rest, ...deckTop.slice().reverse()]; }
  t.startHand(deck);
  return { t, ids };
}
const chips = t => t.players.reduce((s, p) => s + p.stack, 0) + (t.hand && t.hand.street !== 'done' ? t.potTotal() : 0);

test('블라인드와 첫 액션 (3인, 헤즈업)', () => {
  let { t, ids } = mkTable([1000, 1000, 1000]);
  const h = t.hand;
  assert.equal(h.dealerId, ids[0]); assert.equal(h.sbId, ids[1]); assert.equal(h.bbId, ids[2]);
  assert.equal(h.toAct, ids[0]);
  ({ t, ids } = mkTable([1000, 1000]));
  assert.equal(t.hand.sbId, t.hand.dealerId);
  assert.equal(t.hand.toAct, t.hand.sbId);
});

test('BB 옵션, 체크 다운, 칩 보존', () => {
  const { t, ids } = mkTable([1000, 1000, 1000]);
  const [d, sb, bb] = ids;
  t.act(d, 'call'); t.act(sb, 'call');
  assert.equal(t.hand.toAct, bb); // BB 옵션
  assert.ok(t.legal(bb).canRaise);
  t.act(bb, 'check');
  assert.equal(t.hand.street, 'flop');
  assert.equal(t.hand.toAct, sb); // 플랍은 SB부터
  for (let s = 0; s < 3; s++) for (const id of [sb, bb, d]) t.act(id, 'check');
  assert.equal(t.hand.street, 'done');
  assert.equal(chips(t), 3000);
});

test('최소 레이즈 규칙과 리레이즈', () => {
  const { t, ids } = mkTable([1000, 1000, 1000]);
  const [d, sb, bb] = ids;
  assert.equal(t.legal(d).minTo, 40);
  assert.equal(t.act(d, 'raise', 30).ok, false);
  assert.equal(t.act(d, 'raise', 60).ok, true); // +40
  assert.equal(t.legal(sb).minTo, 100);
  t.act(sb, 'raise', 150); // +90
  assert.equal(t.legal(bb).minTo, 240);
  t.act(bb, 'fold'); t.act(d, 'fold');
  assert.equal(t.hand.street, 'done');
  assert.equal(t.get(sb).stack, 1000 + 20 + 60);
  assert.equal(chips(t), 3000);
});

test('미완성 올인 레이즈는 액션 재오픈 안 함', () => {
  const { t, ids } = mkTable([1000, 1000, 130]);
  const [d, sb, bb] = ids;
  t.act(d, 'raise', 100);   // +80
  t.act(sb, 'call');
  t.act(bb, 'allin');       // 130 (+30, 미완성)
  assert.equal(t.hand.toAct, d);
  const L = t.legal(d);
  assert.equal(L.toCall, 30);
  assert.equal(L.canRaise, false);
  t.act(d, 'call'); t.act(sb, 'call');
  assert.equal(t.hand.street, 'flop');
});

test('올인 런아웃과 사이드 팟 (고정 덱)', () => {
  // 순서: hole 라운드1 [d? 딜러왼쪽부터] ...
  // ring = [sb(P1), bb(P2), d(P0)]
  const top = ['Ah', '2c', 'Kd',  // 1라운드: P1, P2, P0
               'Ad', '7d', 'Kc',  // 2라운드
               '3s', 'As', '8h', 'Qs', '4d', // 번, 플랍3장.. (번+3)
               '5s', 'Jc',        // 번, 턴
               '6s', '9c'];       // 번, 리버
  // 덱: 번 3s, 플랍 As 8h Qs → 아님: 번 후 3장 pop 순서
  const { t, ids } = mkTable([1000, 300, 100], top);
  const [d, sb, bb] = ids; // d=P0(1000) KK, sb=P1(300) AA, bb=P2(100) 72
  assert.deepEqual(t.hand.hole[sb], ['Ah', 'Ad']);
  t.act(d, 'raise', 1000);
  t.act(sb, 'call');
  t.act(bb, 'call');
  assert.equal(t.hand.street, 'done');
  assert.equal(t.hand.board.length, 5);
  // 보드 As 8h Qs Jc 9c: P1 AAA 트리플 → 메인(300) + 사이드1(400) 획득, P0는 남은 700 환불
  assert.equal(t.get(sb).stack, 700);
  assert.equal(t.get(bb).stack, 0);
  assert.equal(t.get(d).stack, 700);
  assert.equal(chips(t), 1400);
});

test('나눔 팟 (보드 플레이)', () => {
  const top = ['2c', '3c', '4c', '2d', '3d', '4d', '5h', 'As', 'Ks', 'Qs', '6h', 'Js', '7h', 'Ts'];
  const { t, ids } = mkTable([500, 500, 500], top);
  const [d, sb, bb] = ids;
  t.act(d, 'allin'); t.act(sb, 'allin'); t.act(bb, 'allin');
  assert.equal(t.hand.results.pots.length, 1);
  assert.equal(t.hand.results.pots[0].winners.length, 3);
  assert.deepEqual(ids.map(i => t.get(i).stack), [500, 500, 500]);
});

test('무작위 수천 판: 칩 보존 & 진행 보장', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let g = 0; g < 40; g++) {
    const n = 2 + (g % 5);
    const t = new Table(); t.rand = rnd;
    for (let i = 0; i < n; i++) { const p = t.join('x' + i, 'P' + i); p.stack = 50 + Math.floor(rnd() * 2000); }
    const total = chips(t);
    for (let hand = 0; hand < 60 && t.startHand(); hand++) {
      let guard = 0;
      while (t.inProgress()) {
        const id = t.hand.toAct; assert.ok(id, 'toAct 없음');
        const L = t.legal(id); const r = rnd();
        if (r < 0.15 && !L.canCheck) t.act(id, 'fold');
        else if (r < 0.7) t.act(id, 'call');
        else if (r < 0.85 && L.canRaise) assert.ok(t.act(id, 'raise', L.minTo + Math.floor(rnd() * (L.maxTo - L.minTo + 1))).ok);
        else t.act(id, r < 0.93 ? 'allin' : 'check');
        assert.ok(++guard < 500);
        assert.equal(chips(t), total);
      }
      assert.equal(chips(t), total);
      for (const p of t.players) assert.ok(p.stack >= 0);
    }
  }
});

test('호스트 이전: 진행 중인 판 무효 → 칩 환불 스냅샷', () => {
  const { t, ids } = mkTable([1000, 1000, 1000]);
  t.act(ids[0], 'raise', 200);
  const snap = JSON.parse(JSON.stringify(t.snapshot()));
  assert.deepEqual(snap.players.map(p => p.stack), [1000, 1000, 1000]);
  const t2 = new Table(snap);
  assert.equal(t2.players.length, 3);
  assert.ok(t2.players.every(p => !p.connected));
  const back = t2.join('h1', 'P1');
  assert.equal(back.id, ids[1]);
  assert.equal(back.stack, 1000);
});

test('6석 제한과 대기열', () => {
  const t = new Table();
  for (let i = 0; i < 8; i++) t.join('w' + i, 'P' + i);
  assert.equal(t.players.filter(p => p.seat != null).length, 6);
  assert.equal(t.waitingList().length, 2);
  t.removePlayer(t.players[0].id);
  assert.equal(t.waitingList().length, 1);
  // 나간 사람 칩은 보관 → 다시 오면 그대로
  t.join('w0', 'P0');
  assert.equal(t.players.find(p => p.tokenHash === 'w0').stack, 1000);
});

test('리바이', () => {
  const { t, ids } = mkTable([1000, 20, 1000]);
  // bb가 20으로 올인
  t.act(ids[0], 'fold'); t.act(ids[1], 'fold');
  assert.equal(t.inProgress(), false);
  t.get(ids[2]).stack = 0;
  assert.equal(t.rebuy(ids[2]), true);
  assert.equal(t.get(ids[2]).stack, 1000);
});

// ---- AI ----
const AITable = BaseTable;
test('혼자 들어오면 AI가 자리를 채움 (기본 3명)', () => {
  const t = new AITable();
  t.join('human1', '나');
  assert.equal(t.bots().length, 3);
  assert.ok(t.bots().every(b => b.seat != null && b.connected));
  assert.ok(t.canStart());
  assert.ok(t.startHand());
  assert.equal(t.hand.inHand.length, 4);
});

test('사람만 있는 AI 없는 테이블은 시작 안 함 / AI만으로는 시작 안 함', () => {
  const t = new AITable();
  const me = t.join('human1', '나');
  t.disconnect(me.id);
  assert.equal(t.canStart(), false);
});

test('AI 수 설정 0~5, 끄기', () => {
  const t = new AITable();
  t.join('h', '나');
  t.updateSettings({ aiCount: 5 }); assert.equal(t.bots().length, 5);
  t.updateSettings({ aiCount: 9 }); assert.equal(t.bots().length, 5);
  t.updateSettings({ aiOn: false }); assert.equal(t.bots().length, 0);
  t.updateSettings({ aiOn: true, aiCount: 1 }); assert.equal(t.bots().length, 1);
});

test('사람이 와서 자리가 없으면 판이 끝난 뒤 AI가 비켜줌', () => {
  const t = new AITable();
  t.updateSettings({ aiCount: 5 });
  t.join('h1', '나');
  assert.equal(t.players.filter(p => p.seat != null).length, 6);
  t.startHand();
  const newbie = t.join('h2', '친구');
  assert.equal(newbie.seat, null); // 판 진행 중 → 대기
  assert.equal(t.bots().length, 5);
  // 판 끝내기
  let g = 0; while (t.inProgress() && g++ < 200) t.autoAct(t.hand.toAct);
  t.startHand();
  assert.notEqual(t.get(newbie.id).seat, null);
  assert.equal(t.bots().length, 4);
  assert.ok(t.hand.inHand.includes(newbie.id));
});

test('AI는 판 사이에 비어 있으면 바로 비켜줌', () => {
  const t = new AITable();
  t.updateSettings({ aiCount: 5 });
  t.join('h1', '나');
  const p2 = t.join('h2', '친구');
  assert.notEqual(p2.seat, null);
  assert.equal(t.bots().length, 4);
});

test('AI 정보 제한: botContext에는 남의 카드가 없음', () => {
  const t = new AITable();
  const me = t.join('h1', '나');
  t.startHand();
  let guard = 0;
  while (t.inProgress() && guard++ < 100) {
    const id = t.hand.toAct;
    const ctx = t.botContext(id);
    if (ctx) {
      const json = JSON.stringify(ctx);
      for (const [pid, cards] of Object.entries(t.hand.hole)) if (pid !== id) for (const c of cards) if (!ctx.board.includes(c)) assert.ok(!json.includes(c), '남의 카드 노출');
      const d = decide(ctx, BOT_STYLES.find(s => s.key === ctx.style));
      assert.ok(t.act(id, d.action, d.amount).ok, 'AI 액션은 항상 유효 ' + JSON.stringify(d));
    } else t.autoAct(id);
  }
  assert.equal(t.botContext(me.id), null);
});

test('AI 승률 계산 상식', () => {
  assert.ok(equity(['As', 'Ad'], [], 1, 400) > 0.75);
  assert.ok(equity(['7c', '2d'], [], 1, 400) < 0.42);
  assert.ok(equity(['As', 'Ks'], ['Qs', 'Js', 'Ts'], 3, 100) > 0.99);
});

test('AI끼리+사람 수백 판: 칩 보존, 항상 유효한 액션, 호스트 이전 후 AI 유지', () => {
  let seed = 11; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const t = new AITable(); t.rand = rnd;
  t.updateSettings({ aiCount: 4 });
  const me = t.join('h1', '나');
  let botRebuys = 0;
  const total = () => t.players.reduce((s, p) => s + p.stack, 0) + (t.inProgress() ? t.potTotal() : 0) + Object.values(t.bank).reduce((a, b) => a + b.stack, 0);
  let base = total();
  const styles = new Set();
  for (let hand = 0; hand < 60; hand++) {
    const before = total();
    const started = t.startHand();
    const rb = total() - before; // AI 자동 리바이만 칩을 늘림
    assert.equal(rb % 1000, 0); botRebuys += rb / 1000; base += rb;
    if (!started) { if (t.get(me.id).stack === 0) { t.rebuy(me.id); base += 1000; } continue; }
    let g = 0;
    while (t.inProgress() && g++ < 300) {
      const id = t.hand.toAct;
      const ctx = t.botContext(id);
      if (ctx) { styles.add(ctx.style); const d = decide(ctx, BOT_STYLES.find(s => s.key === ctx.style), rnd); assert.ok(t.act(id, d.action, d.amount).ok); }
      else t.act(id, 'call');
    }
    assert.equal(total(), base);
  }
  assert.equal(styles.size, 4);
  assert.ok(botRebuys >= 0);
  // 이전
  const t2 = new AITable(JSON.parse(JSON.stringify(t.snapshot())));
  assert.equal(t2.bots().length, 4);
  assert.ok(t2.bots().every(b => b.connected));
  const me2 = t2.join('h1', '나');
  assert.equal(me2.id, me.id);
  if (me2.stack === 0) t2.rebuy(me2.id);
  assert.ok(t2.startHand());
});
