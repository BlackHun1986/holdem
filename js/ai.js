// AI 플레이어 (딜러 기기에서 실행). 자기 카드 + 공개된 보드만 보고 판단한다.
import { newDeck, bestHand, compareScore } from './eval.js';

export const BOT_STYLES = [
  { key: 'rock',  name: '바위',   desc: '신중함',     callMargin: 0.07,  raiseRel: 2.0, bluff: 0.03, slow: 0.05, size: 0.6 },
  { key: 'fire',  name: '불꽃',   desc: '공격적',     callMargin: -0.05, raiseRel: 1.3, bluff: 0.16, slow: 0.0,  size: 0.9 },
  { key: 'fox',   name: '여우',   desc: '변칙적',     callMargin: 0.0,   raiseRel: 1.6, bluff: 0.11, slow: 0.25, size: 0.75 },
  { key: 'turtle',name: '거북',   desc: '잘 따라옴',  callMargin: -0.09, raiseRel: 2.3, bluff: 0.02, slow: 0.1,  size: 0.5 },
  { key: 'eagle', name: '독수리', desc: '노련함',     callMargin: 0.03,  raiseRel: 1.45, bluff: 0.08, slow: 0.1, size: 0.7 },
];

// 몬테카를로 승률: 상대 카드는 모르는 카드에서 무작위로 뽑음
export function equity(hole, board, opponents, iters = 220, rand = Math.random) {
  const known = new Set([...hole, ...board]);
  const rest = newDeck().filter(c => !known.has(c));
  opponents = Math.max(1, opponents);
  let score = 0;
  const need = 5 - board.length;
  for (let it = 0; it < iters; it++) {
    // 부분 셔플
    const d = rest.slice();
    const take = need + opponents * 2;
    for (let i = 0; i < take; i++) { const j = i + Math.floor(rand() * (d.length - i)); [d[i], d[j]] = [d[j], d[i]]; }
    const fullBoard = board.concat(d.slice(0, need));
    const mine = bestHand(hole.concat(fullBoard)).score;
    let best = 1, ties = 0;
    for (let o = 0; o < opponents; o++) {
      const oh = [d[need + o * 2], d[need + o * 2 + 1]];
      const c = compareScore(mine, bestHand(oh.concat(fullBoard)).score);
      if (c < 0) { best = 0; break; }
      if (c === 0) ties++;
    }
    if (best) score += ties ? 1 / (ties + 1) : 1;
  }
  return score / iters;
}

// state: {hole, board, legal, pot, opponents(폴드 안 한 상대 수), bb, stack, street}
export function decide(state, style, rand = Math.random) {
  const { hole, board, legal: L, opponents, bb } = state;
  const st = style || BOT_STYLES[4];
  const eq = equity(hole, board, opponents, board.length ? 220 : 160, rand);
  const fair = 1 / (opponents + 1);
  const rel = eq / fair; // 1 = 평균, 2 = 평균의 두 배
  const pot = L.pot;
  const potOdds = L.toCall > 0 ? L.toCall / (pot + L.toCall) : 0;
  const r = rand();
  const step = Math.max(1, Math.floor(bb / 2));
  const raiseTo = frac => {
    let to = Math.round((L.currentBet + (pot + L.toCall) * frac) / step) * step;
    to = Math.max(L.minTo, Math.min(L.maxTo, to));
    if (to > L.maxTo * 0.8) to = L.maxTo; // 거의 올인이면 올인
    return to;
  };
  const out = { eq: +eq.toFixed(3) };
  // 아주 강함 → 레이즈 (가끔 슬로플레이)
  if (L.canRaise && rel >= st.raiseRel && !(r < st.slow && board.length < 5)) {
    const monster = rel >= st.raiseRel * 1.5 || eq > 0.85;
    return { ...out, action: 'raise', amount: raiseTo(monster ? st.size + 0.4 * rand() : st.size * (0.6 + 0.6 * rand())) };
  }
  if (L.toCall === 0) {
    // 블러프 벳 (상대가 적을수록 자주)
    if (L.canRaise && r < st.bluff * (opponents <= 1 ? 1.6 : 1) && state.street !== 'preflop') return { ...out, action: 'raise', amount: raiseTo(0.5 + 0.3 * rand()) };
    if (L.canRaise && rel >= st.raiseRel * 0.85 && r < 0.5) return { ...out, action: 'raise', amount: raiseTo(st.size * 0.7) };
    return { ...out, action: 'check' };
  }
  // 콜할 가치: 승률이 팟 오즈보다 높으면 (스타일 여유값 반영)
  const callBig = L.toCall >= state.stack * 0.5; // 큰 콜은 더 신중하게
  const need = potOdds + st.callMargin + (callBig ? 0.08 : 0);
  if (eq >= need) return { ...out, action: 'call' };
  // 가끔 블러프 레이즈
  if (L.canRaise && r < st.bluff * 0.4 && L.toCall <= bb * 4) return { ...out, action: 'raise', amount: raiseTo(0.7) };
  // 싸면 가끔 따라감
  if (L.toCall <= bb && rand() < 0.3) return { ...out, action: 'call' };
  return { ...out, action: 'fold' };
}
