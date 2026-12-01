// 혼자 AI와 여러 판 → 설정으로 AI 5명 → 친구 입장 시 AI가 비켜줌 → 딜러 이전 후 AI 유지
// 사용: node test/ai.e2e.js [baseUrl]
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
let base = process.argv[2], server;
if (!base) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };
  server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname); if (p.endsWith('/')) p += 'index.html';
    const f = path.join(ROOT, p);
    if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
  }).listen(0);
  base = `http://localhost:${server.address().port}/`;
}
const KEY = 'ai' + Date.now().toString(36);
const SHOTS = path.join(ROOT, 'shots');
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });

async function open(name, extra = '') {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on('pageerror', e => log(name, 'PAGE ERROR', e.message));
  page.on('dialog', d => d.accept());
  await page.goto(`${base}?t=${KEY}${extra}`);
  await page.fill('#nick', name); await page.click('#enterBtn');
  await page.waitForFunction(() => window.__holdem?.view && ['host', 'client'].includes(window.__holdem.mode), null, { timeout: 30000 });
  return { name, ctx, page };
}
const V = p => p.page.evaluate(() => JSON.parse(JSON.stringify(window.__holdem.view)));

// 사람 차례면 콜/체크. 판이 끝날 때마다 기록
async function playUntil(humans, cond, label, timeout = 150000) {
  const t0 = Date.now(); const seen = new Set(); let showdowns = 0;
  const handStart = {};
  while (Date.now() - t0 < timeout) {
    for (const h of humans) {
      const rb = await h.page.$('[data-act="rebuy"]');
      if (rb) { await rb.click().catch(() => {}); log(h.name, '리바이'); await h.page.waitForTimeout(500); for (const k in handStart) delete handStart[k]; }
      const v = await V(h);
      if (v.legal) { await h.page.click(v.legal.canCheck ? '[data-act="check"]' : '[data-act="call"]').catch(() => {}); await h.page.waitForTimeout(100); }
      // 남의 카드 비노출 (쇼다운 전)
      const host = await hostOf(humans);
      const tb = await host.page.evaluate(() => { const t = window.__holdem.table; return t.hand ? { no: t.hand.no, hole: t.hand.hole, street: t.hand.street, total: t.players.reduce((s, p) => s + p.stack, 0) + (t.inProgress() ? t.potTotal() : 0) } : null; });
      if (tb && v.hand && v.hand.no === tb.no && tb.street !== 'done') {
        const json = JSON.stringify({ ...v, snapshot: undefined, log: undefined });
        for (const [pid, cards] of Object.entries(tb.hole)) if (pid !== v.me) for (const c of cards) if (!v.hand.board.includes(c)) assert.ok(!json.includes(`"${c}"`), `${h.name} 화면에 ${pid} 카드 노출`);
      }
      if (tb && tb.street !== 'done') { // 한 판 안에서는 칩 합계 일정 (리바이 제외)
        if (handStart[tb.no] == null) handStart[tb.no] = tb.total; else assert.equal(tb.total, handStart[tb.no], `판 #${tb.no} 칩 합계 변화`);
      }
      if (v.hand && v.hand.street === 'done' && !seen.has(v.hand.no)) {
        seen.add(v.hand.no);
        if (!v.hand.results.uncontested) showdowns++;
        log(`${label} #${v.hand.no}: ${v.hand.results.uncontested ? '무혈' : '쇼다운'}`, v.players.filter(p => p.seat != null).map(p => `${p.bot ? '🤖' : ''}${p.name}:${p.stack}`).join(' '));
      }
    }
    if (await cond({ seen, showdowns })) return { seen, showdowns };
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(label + ' 시간 초과');
}
async function hostOf(list) { for (const p of list) if (!p.closed && await p.page.evaluate(() => window.__holdem.mode) === 'host') return p; return null; }

try {
  // 1) 혼자 입장 → AI 3명 자동 착석
  const me = await open('민수');
  let v = await V(me);
  const bots = v.players.filter(p => p.bot);
  assert.equal(bots.length, 3, 'AI 3명');
  log('solo: bots', bots.map(b => b.name).join(','));
  let shotMid = false, shotDone = false;
  const r1 = await playUntil([me], async ({ seen, showdowns }) => {
    const v = await V(me);
    if (!shotMid && v.hand && v.hand.board.length >= 3 && v.hand.street !== 'done' && v.hand.myHole && !v.players.find(p => p.id === v.me).folded) {
      await me.page.waitForTimeout(350); await me.page.screenshot({ path: path.join(SHOTS, 'solo_ai_midhand_390x844.png') }); shotMid = true;
    }
    if (!shotDone && v.hand && v.hand.street === 'done' && !v.hand.results.uncontested) {
      await me.page.waitForTimeout(350); await me.page.screenshot({ path: path.join(SHOTS, 'solo_ai_showdown_390x844.png') }); shotDone = true;
    }
    return seen.size >= 5 && showdowns >= 3 && shotMid && shotDone;
  }, 'solo');
  log('solo hands', r1.seen.size, 'showdowns', r1.showdowns);

  // 2) 설정에서 AI 5명 → 자리 꽉 참
  await me.page.click('#btnSettings');
  await me.page.fill('input[name=aiCount]', '5');
  await me.page.click('#setForm button[type=submit]');
  // 판이 끝나야 AI가 추가됨
  await playUntil([me], async () => (await V(me)).players.filter(p => p.bot && p.seat != null).length === 5, 'fill5');
  log('5 bots seated');

  // 3) 판 진행 중에 친구 입장 → 대기 → 판 끝나면 AI 한 명이 비켜줌
  await me.page.waitForFunction(() => window.__holdem.table.inProgress(), null, { timeout: 30000 });
  const friend = await open('지영');
  let fv = await V(friend);
  const friendWaitedFirst = fv.players.find(p => p.id === fv.me).seat == null;
  log('friend joined; waiting first:', friendWaitedFirst, 'pos', fv.waitingPos);
  if (friendWaitedFirst) await friend.page.screenshot({ path: path.join(SHOTS, 'friend_waiting_ai_full_390x844.png') });
  await playUntil([me, friend], async () => {
    const v = await V(friend);
    return v.players.find(p => p.id === v.me).seat != null && v.hand && v.hand.myHole;
  }, 'displace');
  v = await V(friend);
  assert.equal(v.players.filter(p => p.bot && p.seat != null).length, 4, 'AI 하나가 비켜줌');
  assert.ok(v.log.some(l => l.includes('자리를 비켜줌')));
  log('friend seated, bots now 4');

  // 4) 딜러(민수) 나감 → 지영이 딜러, AI도 이어받아 계속
  await me.ctx.close(); me.closed = true;
  const t0 = Date.now();
  while (await friend.page.evaluate(() => window.__holdem.mode) !== 'host') { assert.ok(Date.now() - t0 < 60000, '이전 시간 초과'); await new Promise(r => setTimeout(r, 500)); }
  log('friend became host after', Date.now() - t0, 'ms');
  const tb = await friend.page.evaluate(() => window.__holdem.table.bots().map(b => [b.name, b.stack, b.connected]));
  assert.equal(tb.length, 4); assert.ok(tb.every(b => b[2]));
  const startNo = (await V(friend)).hand?.no || 0;
  await playUntil([friend], async ({ seen }) => [...seen].some(n => n > startNo + 1), 'migrated');
  await friend.page.screenshot({ path: path.join(SHOTS, 'ai_after_migration_390x844.png') });
  log('AI E2E PASS');
} catch (e) {
  console.error('AI E2E FAIL', e); process.exitCode = 1;
} finally { await browser.close(); server && server.close(); }
