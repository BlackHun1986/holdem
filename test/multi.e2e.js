// 3명이 각자 브라우저(컨텍스트)로 실제 PeerJS 중계 서버를 통해 접속해서 여러 판을 끝까지 진행
// 사용: node test/multi.e2e.js [baseUrl]   (기본: 로컬 서버를 직접 띄움)
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
let base = process.argv[2];
let server;
if (!base) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
  server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(ROOT, p);
    if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  }).listen(0);
  base = `http://localhost:${server.address().port}/`;
}
const KEY = 'e2e' + Date.now().toString(36);
const url = `${base}?t=${KEY}`;
const SHOTS = path.join(ROOT, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });
const players = [];
async function addPlayer(name) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ko-KR' });
  const page = await ctx.newPage();
  page.on('pageerror', e => log(name, 'PAGE ERROR', e.message));
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') log(name, 'console', m.text().slice(0, 200)); });
  page.on('dialog', d => d.accept());
  await page.goto(url);
  if (players.length === 0) await page.screenshot({ path: path.join(SHOTS, 'lobby_390x844.png') });
  await page.fill('#nick', name);
  await page.click('#enterBtn');
  const p = { name, ctx, page };
  players.push(p);
  await page.waitForFunction(() => window.__holdem && window.__holdem.view && ['host', 'client'].includes(window.__holdem.mode), null, { timeout: 30000 });
  log(name, 'joined as', await page.evaluate(() => window.__holdem.mode));
  return p;
}

async function disableAI(page) {
  await page.click('#btnSettings');
  await page.uncheck('input[name=aiOn]');
  await page.click('#setForm button[type=submit]');
  await page.waitForFunction(() => !window.__holdem.view.settings.aiOn && !window.__holdem.view.players.some(p => p.bot && p.seat != null), null, { timeout: 60000 });
}
const views = () => Promise.all(players.filter(p => !p.closed).map(p => p.page.evaluate(() => JSON.parse(JSON.stringify(window.__holdem.view)))));
async function hostPage() {
  for (const p of players) if (!p.closed && await p.page.evaluate(() => window.__holdem.mode) === 'host') return p;
  return null;
}

let rebuys = 0, epoch = 0;
let showdowns = 0, splitSeen = 0, sidePotSeen = 0, handsDone = new Set();
let shotMid = false;
// 한 단계: 차례인 사람이 행동
async function step(strategy) {
  for (const p of players) {
    if (p.closed) continue;
    const rb = await p.page.$('[data-act="rebuy"]');
    if (rb) { await rb.click(); await p.page.waitForSelector('[data-act="rebuy"]', { state: 'detached', timeout: 10000 }); rebuys++; log(p.name, '리바이'); continue; }
    const v = await p.page.evaluate(() => window.__holdem.view);
    if (!v || !v.legal) continue;
    const L = v.legal;
    // 화면 중간 스크린샷 (플랍 이후, 내 차례)
    if (!shotMid && v.hand.board.length >= 3 && v.hand.pot > 0) {
      await p.page.waitForTimeout(400);
      await p.page.screenshot({ path: path.join(SHOTS, 'table_midhand_390x844.png') });
      shotMid = true;
      log('screenshot mid-hand by', p.name);
    }
    const r = strategy(v, p);
    if (r === 'raise' && L.canRaise && L.maxTo > L.minTo) {
      await p.page.click('[data-act="raiseOpen"]');
      if (!fs.existsSync(path.join(SHOTS, 'table_raise_390x844.png'))) await p.page.screenshot({ path: path.join(SHOTS, 'table_raise_390x844.png') });
      await p.page.click('[data-to]:nth-child(2)'); // ½팟
      await p.page.click('[data-act="raiseGo"]');
    } else if (r === 'allin') {
      if (await p.page.$('[data-act="raiseOpen"]')) { await p.page.click('[data-act="raiseOpen"]'); await p.page.click('.quick [data-to]:last-child'); await p.page.click('[data-act="raiseGo"]'); }
      else if (await p.page.$('[data-act="allin"]')) await p.page.click('[data-act="allin"]');
      else await p.page.click(L.canCheck ? '[data-act="check"]' : '[data-act="call"]');
    } else if (r === 'fold' && !L.canCheck) await p.page.click('[data-act="fold"]');
    else await p.page.click(L.canCheck ? '[data-act="check"]' : '[data-act="call"]');
    await p.page.waitForTimeout(150);
    return true;
  }
  return false;
}

async function checkInvariants(total) {
  const hp = await hostPage();
  const t = await hp.page.evaluate(() => {
    const t = window.__holdem.table;
    return { stacks: t.players.map(p => p.stack), pot: t.inProgress() ? t.potTotal() : 0, hole: t.hand ? t.hand.hole : {}, street: t.hand?.street, no: t.hand?.no, bank: Object.values(t.bank).reduce((a, b) => a + b.stack, 0) };
  });
  const sum = t.stacks.reduce((a, b) => a + b, 0) + t.pot + t.bank;
  assert.equal(sum, total + rebuys * 1000, `칩 합계 ${sum} != ${total} + 리바이`);
  // 손님 화면에는 다른 사람 카드가 쇼다운 전에는 없어야 함
  for (const p of players) {
    if (p.closed) continue;
    const v = await p.page.evaluate(() => window.__holdem.view);
    if (!v.hand || v.hand.street === 'done' || v.hand.no !== t.no) continue;
    const json = JSON.stringify({ ...v, snapshot: undefined, log: undefined });
    for (const [pid, cards] of Object.entries(t.hole)) {
      if (pid === v.me) continue;
      for (const c of cards) if (!v.hand.board.includes(c)) assert.ok(!json.includes(`"${c}"`), `${p.name} 화면에 ${pid}의 카드 ${c} 노출`);
    }
  }
  return t;
}

async function playHands(n, total, strategy, label) {
  const target = handsDone.size + n;
  const t0 = Date.now();
  while (handsDone.size < target) {
    assert.ok(Date.now() - t0 < 120000, label + ' 시간 초과');
    const acted = await step(strategy);
    const vs = await views();
    for (const v of vs) {
      const h = v.hand;
      if (h && h.street === 'done' && !handsDone.has(epoch + ':' + h.no)) {
        handsDone.add(epoch + ':' + h.no);
        const r = h.results;
        if (!r.uncontested) showdowns++;
        if (r.pots.some(pp => pp.winners.length > 1)) splitSeen++;
        if (r.pots.length > 1) sidePotSeen++;
        log(`${label} hand #${h.no} 끝: ${r.uncontested ? '무혈 승리' : '쇼다운'} pots=${JSON.stringify(r.pots.map(pp => [pp.amount, pp.winners.length]))}`, 'stacks', v.players.map(p => `${p.name}:${p.stack}`).join(' '));
        if (!r.uncontested && !fs.existsSync(path.join(SHOTS, 'table_showdown_390x844.png'))) {
          const pg = players.find(pp => !pp.closed).page;
          await pg.waitForTimeout(300);
          await pg.screenshot({ path: path.join(SHOTS, 'table_showdown_390x844.png') });
        }
      }
    }
    await checkInvariants(total);
    if (!acted) await new Promise(r => setTimeout(r, 300));
  }
}

try {
  const first = await addPlayer('민수');
  // 이 테스트는 사람 3명끼리 (AI 끔)
  await disableAI(first.page);
  await addPlayer('지영');
  await addPlayer('철수');
  const total = 3000;
  // 1) 체크/콜 위주 + 가끔 레이즈 → 쇼다운 여러 번
  let k = 0;
  await playHands(3, total, (v) => (++k % 7 === 0 ? 'raise' : 'call'), 'A');
  // 2) 올인 섞기 → 사이드 팟/런아웃
  await playHands(2, total, (v, p) => (p.name === '철수' ? 'allin' : (p.name === '지영' ? 'call' : 'call')), 'B');
  log('showdowns', showdowns, 'splits', splitSeen, 'sidepots', sidePotSeen);
  assert.ok(showdowns >= 2, '쇼다운이 2번 이상 있어야 함');

  // 3) 새로고침 재접속: 손님 한 명 새로고침
  const before = await views();
  const guest = players.find(p => p.name === '철수');
  const gv = before.find(v => v.players.find(pp => pp.id === v.me).name === '철수');
  const myId = gv.me;
  await guest.page.reload();
  await guest.page.waitForFunction(() => window.__holdem?.view && window.__holdem.mode !== 'connecting', null, { timeout: 40000 });
  const after = await guest.page.evaluate(() => window.__holdem.view);
  assert.equal(after.me, myId, '새로고침 후 같은 자리로 복귀');
  log('reload rejoin OK as', after.me, 'mode', await guest.page.evaluate(() => window.__holdem.mode));

  // 4) 딜러 기기(호스트) 나감 → 다른 사람이 이어받음, 칩 유지
  const hp = await hostPage();
  const snapStacks = await hp.page.evaluate(() => window.__holdem.table.snapshot().players.map(p => [p.name, p.stack]));
  log('host is', hp.name, 'closing. snapshot stacks', JSON.stringify(snapStacks));
  await hp.ctx.close(); hp.closed = true; epoch++;
  const t0 = Date.now();
  let newHost = null;
  while (!newHost && Date.now() - t0 < 60000) { await new Promise(r => setTimeout(r, 1000)); newHost = await hostPage(); }
  assert.ok(newHost, '새 딜러 기기가 생겨야 함');
  log('new host:', newHost.name, 'after', Date.now() - t0, 'ms');
  const remaining = players.filter(p => !p.closed);
  for (const p of remaining) await p.page.waitForFunction(() => ['host', 'client'].includes(window.__holdem.mode), null, { timeout: 60000 });
  const migrated = await newHost.page.evaluate(() => window.__holdem.table.snapshot().players.map(p => [p.name, p.stack]));
  log('after migration stacks', JSON.stringify(migrated));
  assert.deepEqual(migrated.map(x => x[1]).reduce((a, b) => a + b, 0), total + rebuys * 1000, '이전 후에도 칩 합계 유지');
  // 남은 2명이 계속 진행
  await playHands(2, total, () => 'call', 'C');
  await remaining[0].page.screenshot({ path: path.join(SHOTS, 'table_after_migration_390x844.png') });
  log('E2E PASS');
} catch (e) {
  console.error('E2E FAIL', e);
  for (const p of players) if (!p.closed) await p.page.screenshot({ path: path.join(SHOTS, `fail_${p.name}.png`) }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
  server && server.close();
}
