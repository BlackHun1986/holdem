// 7명 접속: 6명 착석 + 1명 관전(대기) 확인, 한 판 진행, 꽉 찬 테이블 스크린샷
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
const url = `${base}?t=full${Date.now().toString(36)}`;
const SHOTS = path.join(ROOT, 'shots');
const names = ['민수', '지영', '철수', '영희', '동현', '수진', '태호'];
const browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });

async function disableAI(page) {
  await page.click('#btnSettings');
  await page.uncheck('input[name=aiOn]');
  await page.click('#setForm button[type=submit]');
  await page.waitForFunction(() => !window.__holdem.view.settings.aiOn && !window.__holdem.view.players.some(p => p.bot && p.seat != null), null, { timeout: 60000 });
}
const pages = [];
try {
  for (const n of names) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    page.on('pageerror', e => console.log(n, 'PAGE ERROR', e.message));
    await page.goto(url); await page.fill('#nick', n); await page.click('#enterBtn');
    await page.waitForFunction(() => window.__holdem?.view && ['host', 'client'].includes(window.__holdem.mode), null, { timeout: 30000 });
    pages.push(page);
    if (pages.length === 1) await disableAI(page);
  }
  const last = await pages[6].evaluate(() => window.__holdem.view);
  assert.equal(last.players.filter(p => p.seat != null).length, 6, '6명 착석');
  assert.equal(last.waitingPos, 1, '7번째는 대기 1번');
  console.log('6 seated + spectator waiting #1 OK');
  // 플랍까지 진행 (모두 콜/체크)
  const t0 = Date.now(); let shot = false;
  while (!shot && Date.now() - t0 < 90000) {
    for (const pg of pages.slice(0, 6)) {
      const v = await pg.evaluate(() => window.__holdem.view);
      if (v.hand && v.hand.no >= 2 && v.hand.board.length >= 3 && v.legal && !shot) {
        await pg.waitForTimeout(500);
        await pg.screenshot({ path: path.join(SHOTS, 'table_6players_390x844.png') });
        await pages[6].screenshot({ path: path.join(SHOTS, 'spectator_390x844.png') });
        shot = true; break;
      }
      if (v.legal) { await pg.click(v.legal.canCheck ? '[data-act="check"]' : '[data-act="call"]'); await pg.waitForTimeout(150); }
    }
    await new Promise(r => setTimeout(r, 200));
  }
  assert.ok(shot, '플랍까지 진행');
  // 관전자는 카드가 없어야 함
  const sv = await pages[6].evaluate(() => window.__holdem.view);
  assert.equal(sv.hand.myHole, null);
  // 한 명 나가면 관전자가 다음 판에 앉음
  await pages[5].evaluate(() => { window.confirm = () => true; document.querySelector('#btnLeave').click(); });
  // 남은 사람 콜/체크로 판 끝내기
  const t1 = Date.now(); let seated = false;
  while (!seated && Date.now() - t1 < 90000) {
    for (const pg of pages.slice(0, 5)) {
      const v = await pg.evaluate(() => window.__holdem.view);
      if (v && v.legal) { await pg.click(v.legal.canCheck ? '[data-act="check"]' : '[data-act="call"]').catch(() => {}); await pg.waitForTimeout(150); }
    }
    const s = await pages[6].evaluate(() => window.__holdem.view);
    seated = s.players.find(p => p.id === s.me).seat != null;
    await new Promise(r => setTimeout(r, 200));
  }
  assert.ok(seated, '자리가 나면 관전자 착석');
  console.log('spectator got seat after someone left OK');
  console.log('FULL TABLE PASS');
} catch (e) { console.error('FAIL', e); process.exitCode = 1; }
finally { await browser.close(); server && server.close(); }
