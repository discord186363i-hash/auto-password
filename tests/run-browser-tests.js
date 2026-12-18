// [2차 검증] 가상 브라우저(Playwright + Chromium)에서 autofill.user.js 를 실제로 주입해 실행하는 자동 테스트
// 실제 인터넷에는 접속하지 않고, 가짜 사이트 HTML(tests/fixtures)을 4개 도메인 주소처럼 보이게 만들어 사용합니다.
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { buildMock } = require('./gm-mock.js');

const DUMMY = 'DUMMY_TEST_PW'; // 테스트에는 이 가짜 문자열만 사용합니다.
const SRC = fs.readFileSync(process.env.AUTOFILL_PATH || path.join(__dirname, '..', 'autofill.user.js'), 'utf8');
const COMMON = fs.readFileSync(path.join(__dirname, 'fixtures', 'common.js'), 'utf8');
const SITES = [
  { host: 'kio.ac', fx: 'kio' },
  { host: 'transfer.it', fx: 'transfer' },
  { host: 'workupload.com', fx: 'workupload' },
  { host: 'mypikpak.com', fx: 'mypikpak' }
];
const GREEN = 'rgb(0, 200, 83)';

// ---------- 아주 작은 테스트 러너 ----------
const results = [];
async function test(name, fn) {
  if (process.env.ONLY && name.indexOf(process.env.ONLY) === -1) { return; } // 일부 테스트만 돌리고 싶을 때 (예: ONLY='(UI)')
  const t0 = Date.now();
  try { await fn(); results.push({ name, pass: true, ms: Date.now() - t0 }); console.log('PASS  ' + name); }
  catch (e) { results.push({ name, pass: false, ms: Date.now() - t0, err: e.message }); console.log('FAIL  ' + name + '\n      → ' + e.message.split('\n')[0]); }
}
function assert(cond, msg) { if (!cond) { throw new Error(msg); } }
function eq(a, b, msg) { if (a !== b) { throw new Error(msg + ' (기대: ' + JSON.stringify(b) + ', 실제: ' + JSON.stringify(a) + ')'); } }
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

// ---------- 페이지 열기 도우미 ----------
// 가짜 사이트를 열고(GM 모킹 + userscript 주입), 로그/요청/알림창 기록을 함께 돌려줍니다.
async function openPage(browser, opts) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: opts.viewport || { width: 1280, height: 720 } });
  const page = await ctx.newPage();
  const rec = { logs: [], errors: [], requests: [], dialogs: [], ctx: ctx, page: page };
  page.on('console', function (m) { rec.logs.push(m.text()); });
  page.on('pageerror', function (e) { rec.errors.push(String(e)); });
  page.on('request', function (r) { rec.requests.push(r.url()); });
  rec.promptAnswer = DUMMY; // prompt() 창에 자동으로 입력해 줄 값 (null 이면 취소)
  page.on('dialog', async function (d) {
    rec.dialogs.push(d.type() + ':' + d.message());
    if (d.type() === 'prompt') { if (rec.promptAnswer === null) { await d.dismiss(); } else { await d.accept(rec.promptAnswer); } }
    else { await d.accept(); }
  });
  // 어떤 주소로 열어도 /f/<이름> 이면 가짜 HTML 을 돌려주고, 그 외 요청은 404 (외부 통신은 전혀 나가지 않음)
  await page.route('**/*', async function (route) {
    const u = new URL(route.request().url());
    const m = u.pathname.match(/^\/f\/(\w+)$/);
    if (m && fs.existsSync(path.join(__dirname, 'fixtures', m[1] + '.html'))) {
      const html = fs.readFileSync(path.join(__dirname, 'fixtures', m[1] + '.html'), 'utf8').replace('<!--COMMON-->', '<script>' + COMMON + '</script>');
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    } else { await route.fulfill({ status: 404, body: 'not found' }); }
  });
  if (opts.inject !== false) {
    // 패널은 "닫힌" Shadow DOM 이라 밖에서 못 들여다봅니다. 테스트에서만 attachShadow 를 가로채 root 를 보관합니다.
    await page.addInitScript({ content: '(function(){var o=Element.prototype.attachShadow;window.__shadows=[];Element.prototype.attachShadow=function(i){var r=o.call(this,i);window.__shadows.push(r);return r;};})();' });
    // 클립보드 모킹: navigator.clipboard.readText 를 가짜로 바꿔, 읽은 횟수를 세고 성공/빈값/거부/미지원 상황을 흉내냅니다.
    if (opts.clip) {
      await page.addInitScript({ content: '(function(){window.__clip=' + JSON.stringify({ mode: opts.clip.mode, text: opts.clip.text || '', calls: 0 }) + ';' +
        'var api={readText:function(){window.__clip.calls++;var m=window.__clip.mode;' +
        'if(m==="reject"){return Promise.reject(new DOMException("denied","NotAllowedError"));}' +
        'if(m==="empty"){return Promise.resolve("");}' +
        'return Promise.resolve(window.__clip.text);}};' +
        'Object.defineProperty(navigator,"clipboard",{configurable:true,get:function(){return window.__clip.mode==="missing"?undefined:api;}});})();' });
    }
    await page.addInitScript({ content: buildMock(opts.store || {}) });
    // 템퍼몽키 @run-at document-idle 처럼, 문서가 준비된 뒤 스크립트를 실행합니다.
    await page.addInitScript({ content: '(function(){var run=function(){\n' + SRC + '\n};if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",run);}else{run();}})();' });
  }
  rec.goto = async function (url) { rec.t0 = Date.now(); await page.goto(url, { waitUntil: 'domcontentloaded' }); };
  return rec;
}
const url = function (host, fx, q) { return 'https://' + host + '/f/' + fx + (q ? '?' + q : ''); };
// 비밀번호는 사이트별로 저장됩니다. (키: autofill_password:<도메인>)
const pwKey = function (host) { return 'autofill_password:' + host; };
const normalFor = function (host) { const o = { autofill_dry_run: false, autofill_auto_on: true }; o[pwKey(host)] = DUMMY; return o; }; // 일반 모드 + 가짜 비밀번호
// 막힌 주소 테스트용: 4개 사이트 + 그 주소의 도메인 모두에 비밀번호가 저장돼 있어도 실행되지 않아야 합니다.
const normalForAll = function (u) { const o = { autofill_dry_run: false, autofill_auto_on: true }; SITES.forEach(function (x) { o[pwKey(x.host)] = DUMMY; }); o[pwKey(new URL(u).hostname)] = DUMMY; return o; };
const dryFor = function (host) { const o = { autofill_dry_run: true, autofill_auto_on: true }; o[pwKey(host)] = DUMMY; return o; };    // 테스트 모드 ON

// 모든 테스트에서 공통으로 확인하는 안전 조건: 비밀번호 노출 없음 / 외부 통신 없음 / 오류 없음
function assertClean(rec) {
  rec.logs.concat(rec.dialogs).forEach(function (t) { assert(t.indexOf(DUMMY) === -1, '비밀번호가 로그/알림창에 노출됨: ' + t); });
  rec.requests.forEach(function (r) {
    const u = new URL(r);
    assert(/^\/f\/\w+$/.test(u.pathname) || u.pathname === '/favicon.ico', '예상 밖의 네트워크 요청: ' + r);
  });
  eq(rec.errors.length, 0, '페이지 오류 발생: ' + rec.errors.join(' | '));
}
const t = function (rec) { return rec.page.evaluate(function () { return window.__t; }); };
// 패널(닫힌 Shadow DOM) 조작 도우미들
const ui = {
  has: function (r) { return r.page.evaluate(function () { return !!document.querySelector('[data-autofill-host]'); }); },
  click: function (r, sel, idx) { return r.page.evaluate(function (a) { var e = window.__shadows[0].querySelectorAll(a[0])[a[1] || 0]; if (!e) { throw new Error('패널 요소 없음: ' + a[0]); } e.click(); }, [sel, idx || 0]); },
  type: function (r, sel, text) { return r.page.evaluate(function (a) { var e = window.__shadows[0].querySelector(a[0]); e.value = a[1]; e.dispatchEvent(new Event('input', { bubbles: true })); }, [sel, text]); },
  text: function (r, sel) { return r.page.evaluate(function (s) { return window.__shadows[0].querySelector(s).textContent; }, sel); },
  texts: function (r, sel) { return r.page.evaluate(function (s) { return Array.prototype.map.call(window.__shadows[0].querySelectorAll(s), function (e) { return e.textContent; }); }, sel); },
  css: function (r, sel, prop) { return r.page.evaluate(function (a) { return getComputedStyle(window.__shadows[0].querySelector(a[0]))[a[1]]; }, [sel, prop]); },
  rect: function (r, sel) { return r.page.evaluate(function (s) { var b = window.__shadows[0].querySelector(s).getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; }, sel); },
  all: function (r) { return r.page.evaluate(function () { return window.__shadows[0].textContent; }); },
  gm: function (r, k) { return r.page.evaluate(function (key) { return window.__gm.get(key); }, k); }
};
const DUMMY2 = 'DUMMY_TEST_PW_2';
const listStore = function (extra) { const o = { autofill_dry_run: false, autofill_auto_on: false, autofill_saved_list: [{ id: 'x1', name: '기본비번1', secret: DUMMY }, { id: 'x2', name: '기본비번2', secret: DUMMY2 }] }; return Object.assign(o, extra || {}); };
const val = function (rec, sel) { return rec.page.$eval(sel || '#pw', function (e) { return e.value; }); };

(async function main() {
  const browser = await chromium.launch();

  // 0) 테스트 장치 자체 점검: 가짜 React 입력창이 "서툰 방식"은 거부하는지 (그래야 (c) 테스트가 의미 있음)
  await test('[0] 장치 점검: 서툰 입력 방식(el.value=)은 React 가짜 입력창이 무시함', async function () {
    const r = await openPage(browser, { inject: false });
    await r.goto(url('kio.ac', 'kio'));
    await r.page.waitForSelector('#pw');
    await r.page.evaluate(function (v) { var el = document.getElementById('pw'); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, DUMMY);
    eq((await t(r)).accepted, null, '서툰 방식인데 값이 인정됨');
    await r.ctx.close();
  });

  // (a) 허용 도메인에서만 동작
  for (const s of SITES) {
    await test('(a) 허용 도메인에서 동작: ' + s.host, async function () {
      const r = await openPage(browser, { store: normalFor(s.host) });
      await r.goto(url(s.host, s.fx));
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
      eq(await val(r), DUMMY, '입력된 값이 다름');
      assert(r.page && (await r.page.evaluate(function () { return window.__gm.menus.length; })) === 2, '메뉴 2개 등록 안 됨');
      assert(await ui.has(r), '🔑 아이콘이 생성되지 않음');
      eq((await t(r)).wrong, 0, '누르면 안 되는 버튼(닫기/로그인 등)이 눌림');
      assertClean(r); await r.ctx.close();
    });
  }
  const blocked = [
    'https://evil-kio.ac/f/kio', 'https://kio.ac.evil.com/f/kio', 'https://www.kio.ac/f/kio', 'https://notkio.ac/f/kio',
    'https://sub.transfer.it/f/transfer', 'https://workupload.com.evil.net/f/workupload', 'https://example.com/f/mypikpak', 'http://kio.ac/f/kio'
  ];
  for (const u of blocked) {
    await test('(a) 허용 안 된 주소에서는 전혀 실행 안 됨: ' + u.replace('/f/', ' /f/'), async function () {
      const r = await openPage(browser, { store: normalForAll(u) });
      await r.goto(u);
      await r.page.waitForSelector('#pw', { state: 'attached', timeout: 5000 });
      await sleep(1800);
      eq(await val(r), '', '허용 안 된 주소인데 값이 입력됨');
      eq((await t(r)).submits, 0, '허용 안 된 주소인데 제출됨');
      const info = await r.page.evaluate(function () { return { calls: window.__gm.calls.length, menus: window.__gm.menus.length, border: getComputedStyle(document.getElementById('pw')).borderTopColor }; });
      eq(info.calls, 0, 'GM 함수가 호출됨(스크립트가 동작함)');
      eq(info.menus, 0, '메뉴가 등록됨');
      assert(!(await ui.has(r)), '허용 안 된 주소에 🔑 아이콘이 생성됨');
      assert(info.border !== GREEN, '초록 테두리가 표시됨');
      assertClean(r); await r.ctx.close();
    });
  }

  // (b) 1초 뒤 동적으로 나타나는 입력창
  for (const s of SITES) {
    await test('(b) 1초 뒤 나타나는 입력창 감지·입력: ' + s.host, async function () {
      const r = await openPage(browser, { store: normalFor(s.host) });
      await r.goto(url(s.host, s.fx, 'delay=1000'));
      await sleep(300);
      const early = await r.page.evaluate(function () { return Array.prototype.map.call(document.querySelectorAll('input[type=password]'), function (e) { return e.value; }); });
      assert(early.every(function (v) { return v === ''; }), '0.3초 시점에 이미 값이 입력됨(지연 상황이 재현 안 됨)');
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 6000 });
      assert(Date.now() - r.t0 >= 900, '입력창이 생기기 전에 입력된 것으로 보임');
      eq(await val(r), DUMMY, '지연 입력창에 값이 안 들어감');
      assertClean(r); await r.ctx.close();
    });
  }

  // (c) React/Vue 방식 이벤트
  for (const s of SITES) {
    await test('(c) input/change 이벤트 + 프레임워크가 값을 인정: ' + s.host, async function () {
      const r = await openPage(browser, { store: normalFor(s.host) });
      await r.goto(url(s.host, s.fx));
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
      const st = await t(r);
      assert(st.input >= 1, 'input 이벤트가 호출되지 않음');
      assert(st.change >= 1, 'change 이벤트가 호출되지 않음');
      eq(st.accepted, DUMMY, '프레임워크가 값을 인정하지 않음');
      assertClean(r); await r.ctx.close();
    });
  }

  // (d) 테스트 모드
  for (const s of SITES) {
    for (const mode of ['명시적 ON', '저장값 없음(기본 ON)']) {
      await test('(d) 테스트 모드 - 초록 테두리 + 입력/제출 안 함 [' + mode + ']: ' + s.host, async function () {
        const r = await openPage(browser, { store: mode === '명시적 ON' ? dryFor(s.host) : (function () { const o = {}; o[pwKey(s.host)] = DUMMY; return o; })() });
        await r.goto(url(s.host, s.fx, 'delay=500'));
        await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && !e.disabled && getComputedStyle(e).borderTopColor === 'rgb(0, 200, 83)'; }, null, { timeout: 6000 });
        await sleep(1500);
        const info = await r.page.evaluate(function () {
          var e = document.getElementById('pw'); var cs = getComputedStyle(e);
          var d = document.getElementById('decoy');
          return { color: cs.borderTopColor, width: cs.borderTopWidth, decoy: d ? getComputedStyle(d).borderTopColor : null };
        });
        eq(info.color, GREEN, '테두리 색이 초록이 아님');
        eq(info.width, '3px', '테두리 두께가 다름');
        assert(info.decoy === null || info.decoy !== GREEN, '숨겨진 가짜 입력창이 표시됨');
        eq(await val(r), '', '테스트 모드인데 값이 입력됨');
        eq((await t(r)).submits, 0, '테스트 모드인데 제출 버튼이 눌림');
        eq((await t(r)).input, 0, '테스트 모드인데 입력 이벤트 발생');
        assert(r.logs.some(function (l) { return l.indexOf('[자동입력]') !== -1 && l.indexOf('테스트 모드') !== -1; }), '콘솔 로그가 남지 않음');
        assertClean(r); await r.ctx.close();
      });
    }
  }

  // (e) 일반 모드: 딱 1회, 무한 루프 없음 (화면이 계속 바뀌는 churn 상황 포함)
  for (const s of SITES) {
    await test('(e) 일반 모드 입력·제출 딱 1회 (화면 계속 변경 중에도): ' + s.host, async function () {
      const r = await openPage(browser, { store: normalFor(s.host) });
      await r.goto(url(s.host, s.fx, 'delay=500&churn=1'));
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 6000 });
      await sleep(3500); // churn(2초) 이후까지 충분히 기다리며 추가 실행이 없는지 관찰
      const st = await t(r);
      eq(st.submits, 1, '제출 횟수가 1이 아님');
      eq(st.wrong, 0, '누르면 안 되는 버튼이 눌림');
      eq(st.input, 1, 'input 이벤트가 1회가 아님(반복 입력)');
      eq(st.change, 1, 'change 이벤트가 1회가 아님(반복 입력)');
      const filled = await r.page.evaluate(function (d) { return Array.prototype.filter.call(document.querySelectorAll('input'), function (e) { return e.value === d; }).length; }, DUMMY);
      eq(filled, 1, '값이 들어간 입력창이 1개가 아님');
      const total = await r.page.evaluate(function () { return document.querySelectorAll('input').length; });
      assert(total >= 20, 'churn 상황이 재현되지 않음(입력창 ' + total + '개)');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(e) 제출 버튼 없는 form 은 form 제출로 1회 처리: kio.ac', async function () {
    const r = await openPage(browser, { store: normalFor('kio.ac') });
    await r.goto(url('kio.ac', 'kio', 'nobtn=1'));
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
    await sleep(1500);
    eq((await t(r)).submits, 1, '제출 횟수가 1이 아님');
    assertClean(r); await r.ctx.close();
  });
  await test('(e) 새로고침(비밀번호 틀림 상황)해도 같은 주소에선 재입력 안 함 + 다른 주소는 정상 동작', async function () {
    const r = await openPage(browser, { store: normalFor('kio.ac') });
    await r.goto(url('kio.ac', 'kio'));
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
    await r.page.reload({ waitUntil: 'domcontentloaded' });
    await sleep(2000);
    eq(await val(r), '', '새로고침 후 다시 입력됨');
    eq((await t(r)).submits, 0, '새로고침 후 다시 제출됨');
    assert(r.logs.some(function (l) { return l.indexOf('반복하지 않습니다') !== -1; }), '반복 방지 로그가 없음');
    await r.goto(url('kio.ac', 'kio', 'other=1'));
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
    assertClean(r); await r.ctx.close();
  });

  // 추가) 사이트별 비밀번호는 서로 섞이지 않음
  await test('(추가) 다른 사이트용으로 저장된 비밀번호는 사용하지 않음 (mypikpak 에 kio.ac 비밀번호만 저장)', async function () {
    const r = await openPage(browser, { store: normalFor('kio.ac') });
    await r.goto(url('mypikpak.com', 'mypikpak'));
    await sleep(2000);
    eq(await val(r), '', '다른 사이트 비밀번호가 입력됨');
    eq((await t(r)).submits, 0, '제출됨');
    assert(r.logs.some(function (l) { return l.indexOf('저장된 비밀번호가 없습니다') !== -1; }), '안내 로그 없음');
    assertClean(r); await r.ctx.close();
  });

  // 추가) 비밀번호 미설정
  await test('(추가) 저장된 비밀번호가 없으면 입력/제출 안 함', async function () {
    const r = await openPage(browser, { store: { autofill_dry_run: false, autofill_auto_on: true } });
    await r.goto(url('kio.ac', 'kio'));
    await sleep(1800);
    eq(await val(r), '', '값이 입력됨');
    eq((await t(r)).submits, 0, '제출됨');
    assert(r.logs.some(function (l) { return l.indexOf('저장된 비밀번호가 없습니다') !== -1; }), '안내 로그 없음');
    assertClean(r); await r.ctx.close();
  });

  // 추가) transfer.it: 사용자가 "Download all" 을 누른 뒤에 뜨는 팝업 (스크립트가 대신 누르면 안 됨)
  await test('(추가) transfer.it: 사용자가 Download all 을 누른 뒤 뜨는 팝업에 입력·OK 1회', async function () {
    const r = await openPage(browser, { store: normalFor('transfer.it') });
    await r.goto(url('transfer.it', 'transfer', 'manual=1'));
    await r.page.waitForSelector('#dl');
    await sleep(2000);
    eq(await r.page.$('#pw'), null, '사용자가 누르기 전에 팝업이 열림(스크립트가 대신 눌렀을 가능성)');
    eq((await t(r)).wrong, 0, '스크립트가 Download all 을 눌렀음');
    eq(await r.page.$eval('#it-set-link-password', function (e) { return e.value; }), '', '숨은 Set password 칸에 값이 입력됨');
    await r.page.click('#dl'); // 사용자가 직접 클릭
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
    await sleep(1500);
    const st = await t(r);
    eq(await val(r), DUMMY, '팝업 입력창에 값이 안 들어감');
    eq(st.submits, 1, '제출 횟수가 1이 아님');
    eq(st.wrong, 0, '취소/닫기/눈 버튼 등 잘못된 버튼이 눌림');
    eq(await r.page.$eval('#it-set-link-password', function (e) { return e.value; }), '', '숨은 Set password 칸에 값이 입력됨');
    assertClean(r); await r.ctx.close();
  });

  // 추가) 계정 로그인/회원가입 폼에는 절대 입력하지 않음
  for (const fx of ['login', 'signup']) {
    await test('(추가) 계정 ' + fx + ' 폼에는 입력/제출/표시 안 함 (일반 모드 + 테스트 모드)', async function () {
      for (const store of [normalFor('mypikpak.com'), dryFor('mypikpak.com')]) {
        const r = await openPage(browser, { store: store });
        await r.goto(url('mypikpak.com', fx));
        await r.page.waitForSelector('#pw', { state: 'attached' });
        await sleep(1500);
        eq(await val(r), '', '로그인 폼에 값이 입력됨');
        eq((await t(r)).submits, 0, '로그인 폼이 제출됨');
        const color = await r.page.$eval('#pw', function (e) { return getComputedStyle(e).borderTopColor; });
        assert(color !== GREEN, '로그인 폼에 초록 테두리가 표시됨');
        assertClean(r); await r.ctx.close();
      }
    });
  }

  // ============ 패널(🔑) UI 테스트 ============
  await test('(UI) 🔑 아이콘: 오른쪽 하단(right 16px / bottom 16px) 고정, 평소 작고 반투명 → 마우스 올리면 선명', async function () {
    const r = await openPage(browser, { store: {} });
    await r.goto(url('kio.ac', 'kio'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    const h = await r.page.evaluate(function () { var e = document.querySelector('[data-autofill-host]'); var b = e.getBoundingClientRect(); var cs = getComputedStyle(e); return { rightGap: window.innerWidth - b.right, bottomGap: window.innerHeight - b.bottom, pos: cs.position, right: cs.right, bottom: cs.bottom, left: e.style.left }; });
    eq(h.pos, 'fixed', '위치 방식');
    eq(h.right, '16px', 'right 값'); eq(h.bottom, '16px', 'bottom 값'); eq(h.left, '', 'left 가 지정되어 있음');
    assert(Math.abs(h.rightGap - 16) <= 1, '오른쪽 간격: ' + h.rightGap);
    assert(Math.abs(h.bottomGap - 16) <= 1, '아래쪽 간격: ' + h.bottomGap);
    eq(await ui.text(r, '.fab'), '🔑', '아이콘 모양');
    const box = await ui.rect(r, '.fab');
    assert(box.w <= 40 && box.h <= 40, '아이콘이 너무 큼');
    eq(await ui.css(r, '.fab', 'borderRadius'), '50%', '원형이 아님');
    eq(await ui.css(r, '.fab', 'opacity'), '0.45', '평소 투명도');
    await r.page.mouse.move(box.x + box.w / 2, box.y + box.h / 2);
    await sleep(450);
    eq(await ui.css(r, '.fab', 'opacity'), '1', '마우스를 올렸을 때 선명해지지 않음');
    await r.page.mouse.move(100, 100);
    await sleep(450);
    eq(await ui.css(r, '.fab', 'opacity'), '0.45', '마우스를 치우면 다시 투명해져야 함');
    assertClean(r); await r.ctx.close();
  });

  for (const vp of [{ width: 1280, height: 720 }, { width: 320, height: 560 }]) {
    await test('(UI) 패널은 오른쪽 정렬 + 위로 펼쳐지고 화면 밖으로 잘리지 않음 (화면 너비 ' + vp.width + 'px)', async function () {
      const r = await openPage(browser, { store: {}, viewport: vp });
      await r.goto(url('kio.ac', 'kio', 'delay=20000'));
      await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
      await ui.click(r, '.fab');
      const f = await ui.rect(r, '.fab'), p = await ui.rect(r, '.panel');
      assert(Math.abs((p.x + p.w) - (f.x + f.w)) <= 1, '패널의 오른쪽 끝이 아이콘과 맞지 않음');
      assert(p.y + p.h <= f.y + 1, '패널이 아이콘 위쪽으로 펼쳐지지 않음');
      assert(p.x >= 0 && p.x + p.w <= vp.width, '패널이 화면 가로 밖으로 잘림: x=' + p.x + ' w=' + p.w);
      assert(p.y >= 0, '패널이 화면 위로 잘림');
      eq(await ui.css(r, '.panel', 'right'), '0px', '패널 right 값');
      assertClean(r); await r.ctx.close();
    });
  }

  await test('(UI) 사이트 CSS 가 모든 요소를 숨기려 해도(!important) 아이콘·패널은 영향 없음 (Shadow DOM 분리)', async function () {
    const r = await openPage(browser, { store: {} });
    await r.goto(url('kio.ac', 'kio', 'evilcss=1&delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    const box = await ui.rect(r, '.fab');
    assert(box.w > 20 && box.h > 20, '사이트 CSS 때문에 아이콘이 사라짐');
    eq(await ui.css(r, '.fab', 'visibility'), 'visible', 'visibility');
    assert((await ui.css(r, '.fab', 'fontSize')) !== '40px', '사이트 CSS 가 아이콘 글꼴을 바꿈');
    await ui.click(r, '.fab');
    eq(await ui.css(r, '.panel', 'display'), 'block', '패널이 열리지 않음');
    eq(await ui.css(r, '.panel', 'width'), '300px', '패널 크기가 사이트 CSS 에 영향받음');
    assertClean(r); await r.ctx.close();
  });

  await test('(UI) 아이콘 클릭 → 패널 열림, 다시 클릭/닫기(X) → 접힘', async function () {
    const r = await openPage(browser, { store: {} });
    await r.goto(url('workupload.com', 'workupload', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    eq(await ui.css(r, '.panel', 'display'), 'none', '처음에는 접혀 있어야 함');
    await ui.click(r, '.fab');
    eq(await ui.css(r, '.panel', 'display'), 'block', '클릭했는데 안 열림');
    await ui.click(r, '.fab');
    eq(await ui.css(r, '.panel', 'display'), 'none', '다시 클릭했는데 안 접힘');
    await ui.click(r, '.fab');
    await ui.click(r, '.close');
    eq(await ui.css(r, '.panel', 'display'), 'none', '닫기(X)를 눌렀는데 안 접힘');
    const all = await ui.all(r);
    assert(all.indexOf('A. 자동 입력') !== -1 && all.indexOf('B. 선택 입력') !== -1 && all.indexOf('테스트 모드') !== -1, '구역 A/B/하단 구성이 없음');
    assertClean(r); await r.ctx.close();
  });

  await test('(UI) 구역 A: 사이트별 비밀번호 저장(입력칸 비움·화면 미노출) + 자동 입력/테스트 모드 스위치 저장', async function () {
    const r = await openPage(browser, { store: {} });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab');
    eq(await r.page.evaluate(function () { return window.__shadows[0].querySelector('.a-pw').type; }), 'password', '비밀번호 칸이 가려지지 않음');
    await ui.click(r, '.a-save');
    assert((await ui.text(r, '.status')).indexOf('입력해 주세요') !== -1, '빈 값 저장 안내가 없음');
    assert(!(await ui.gm(r, 'autofill_password:kio.ac')), '빈 값이 저장됨');
    await ui.type(r, '.a-pw', DUMMY);
    await ui.click(r, '.a-save');
    eq(await ui.gm(r, 'autofill_password:kio.ac'), DUMMY, '사이트별 키로 저장되지 않음');
    eq(await r.page.evaluate(function () { return window.__shadows[0].querySelector('.a-pw').value; }), '', '저장 후 입력칸이 비워지지 않음');
    assert((await ui.all(r)).indexOf(DUMMY) === -1, '패널 화면에 비밀번호가 보임');
    assert((await ui.text(r, '.status')).indexOf('kio.ac') !== -1, '저장 안내 문구 없음');
    await ui.click(r, '.a-auto');
    eq(await ui.gm(r, 'autofill_auto_on'), true, '자동 입력 ON 저장');
    await ui.click(r, '.a-auto');
    eq(await ui.gm(r, 'autofill_auto_on'), false, '자동 입력 OFF 저장');
    await ui.click(r, '.c-dry');
    eq(await ui.gm(r, 'autofill_dry_run'), false, '테스트 모드 OFF 저장');
    await ui.click(r, '.c-dry');
    eq(await ui.gm(r, 'autofill_dry_run'), true, '테스트 모드 ON 저장');
    await ui.click(r, '.a-clear');
    assert(!(await ui.gm(r, 'autofill_password:kio.ac')), '삭제 실패');
    assert(!(await ui.gm(r, 'autofill_password:transfer.it')), '다른 사이트 키가 생김');
    assertClean(r); await r.ctx.close();
  });

  await test('(UI) 구역 A 실제 흐름: 테스트 모드(초록 테두리) → 패널에서 저장·자동 ON·테스트 OFF → 즉시 입력+제출 1회', async function () {
    const r = await openPage(browser, { store: {} });
    await r.goto(url('kio.ac', 'kio'));
    await r.page.waitForFunction(function () { return getComputedStyle(document.getElementById('pw')).borderTopColor === 'rgb(0, 200, 83)'; }, null, { timeout: 5000 });
    eq(await val(r), '', '테스트 모드인데 입력됨');
    await ui.click(r, '.fab');
    await ui.type(r, '.a-pw', DUMMY); await ui.click(r, '.a-save');
    await ui.click(r, '.a-auto');   // 자동 입력 ON (아직 테스트 모드 ON 이라 입력 안 함)
    await sleep(800);
    eq(await val(r), '', '테스트 모드 ON 인데 자동 입력됨');
    eq((await t(r)).submits, 0, '테스트 모드 ON 인데 제출됨');
    await ui.click(r, '.c-dry');    // 테스트 모드 OFF → 실제 입력
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
    await sleep(2000);
    const st = await t(r);
    eq(await val(r), DUMMY, '자동 입력 실패');
    eq(st.submits, 1, '제출이 1회가 아님'); eq(st.input, 1, '입력 이벤트가 1회가 아님'); eq(st.wrong, 0, '잘못된 버튼 클릭');
    assert((await r.page.$eval('#pw', function (e) { return getComputedStyle(e).borderTopColor; })) !== 'rgb(0, 200, 83)', '테스트 모드를 껐는데 초록 테두리가 남음');
    assert((await r.page.evaluate(function () { return document.documentElement.outerHTML; })).indexOf(DUMMY) === -1, '사이트 HTML 에 비밀번호 글자가 노출됨');
    assertClean(r); await r.ctx.close();
  });

  await test('(UI) 구역 A: 자동 입력이 OFF 이면 비밀번호가 저장돼 있어도 자동으로 입력하지 않음', async function () {
    const r = await openPage(browser, { store: { autofill_dry_run: false, autofill_auto_on: false, 'autofill_password:kio.ac': DUMMY } });
    await r.goto(url('kio.ac', 'kio'));
    await r.page.waitForSelector('#pw');
    await sleep(2000);
    eq(await val(r), '', '자동 입력이 OFF 인데 입력됨');
    eq((await t(r)).submits, 0, '자동 입력이 OFF 인데 제출됨');
    assertClean(r); await r.ctx.close();
  });

  await test('(UI) 구역 B: 별명+비밀번호 추가/삭제, 버튼에는 별명만 표시(비밀번호 미노출), 잘못된 입력 거부', async function () {
    const r = await openPage(browser, { store: {} });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab');
    assert((await ui.text(r, '.blist')).indexOf('없어요') !== -1, '빈 목록 안내가 없음');
    await ui.type(r, '.b-name', 'A비번'); await ui.type(r, '.b-secret', DUMMY); await ui.click(r, '.b-add');
    await ui.type(r, '.b-secret', DUMMY2); await ui.click(r, '.b-add'); // 별명 비움 → 자동 이름
    const names = await ui.texts(r, '.blist .pick');
    eq(JSON.stringify(names), JSON.stringify(['A비번', '비번2']), '버튼 이름');
    const shown = await ui.all(r);
    assert(shown.indexOf(DUMMY) === -1 && shown.indexOf(DUMMY2) === -1, '화면에 비밀번호가 노출됨');
    const stored = await ui.gm(r, 'autofill_saved_list');
    eq(stored.length, 2, '저장된 개수');
    eq(stored[0].secret, DUMMY, '저장 내용');
    await ui.type(r, '.b-name', '빈값'); await ui.click(r, '.b-add');
    eq((await ui.gm(r, 'autofill_saved_list')).length, 2, '비밀번호가 빈 항목이 추가됨');
    assert((await ui.text(r, '.status')).indexOf('입력해 주세요') !== -1, '거부 안내가 없음');
    await ui.click(r, '.blist .del', 0); // 첫 항목 삭제
    eq(JSON.stringify(await ui.texts(r, '.blist .pick')), JSON.stringify(['비번2']), '삭제 후 목록');
    eq((await ui.gm(r, 'autofill_saved_list')).length, 1, '삭제 후 저장 개수');
    assertClean(r); await r.ctx.close();
  });

  for (const s of SITES) {
    await test('(UI) 구역 B: 목록 버튼 클릭 → 그 비밀번호가 즉시 입력 + 확인 버튼 클릭 1회 (연타해도 1회): ' + s.host, async function () {
      const r = await openPage(browser, { store: listStore() });
      await r.goto(url(s.host, s.fx, 'delay=300'));
      await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && !e.disabled && e.getClientRects().length > 0; }, null, { timeout: 5000 });
      await sleep(600);
      eq(await val(r), '', '클릭 전에 자동으로 입력됨(자동 입력 OFF 인데)');
      await ui.click(r, '.fab');
      await ui.click(r, '.blist .pick', 1);   // "기본비번2"
      await ui.click(r, '.blist .pick', 1);   // 연타
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
      await sleep(1800);
      const st = await t(r);
      eq(await val(r), DUMMY2, '선택한 비밀번호가 입력되지 않음');
      eq(st.accepted, DUMMY2, '프레임워크가 값을 인정하지 않음');
      eq(st.submits, 1, '확인 버튼 클릭이 1회가 아님'); eq(st.wrong, 0, '잘못된 버튼 클릭');
      assert(st.input >= 1 && st.change >= 1, 'input/change 이벤트 없음');
      assert((await ui.all(r)).indexOf(DUMMY2) === -1, '패널에 비밀번호가 보임');
      assertClean(r); await r.ctx.close();
    });
  }

  for (const s of SITES) {
    await test('(UI) 테스트 모드 ON 이면 구역 B 버튼을 눌러도 초록 테두리만 (입력/제출 없음): ' + s.host, async function () {
      const r = await openPage(browser, { store: listStore({ autofill_dry_run: true }) });
      await r.goto(url(s.host, s.fx, 'delay=300'));
      await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && !e.disabled && e.getClientRects().length > 0; }, null, { timeout: 5000 });
      await ui.click(r, '.fab');
      await ui.click(r, '.blist .pick', 0);
      await sleep(1500);
      eq(await r.page.$eval('#pw', function (e) { return getComputedStyle(e).borderTopColor; }), GREEN, '초록 테두리가 없음');
      eq(await val(r), '', '테스트 모드인데 입력됨');
      eq((await t(r)).submits, 0, '테스트 모드인데 제출됨');
      assert((await ui.text(r, '.status')).indexOf('테스트 모드') !== -1, '테스트 모드 안내 문구가 없음');
      assertClean(r); await r.ctx.close();
    });
  }

  await test('(UI) 구역 B: 비밀번호 입력창이 없을 때 누르면 안내만 하고 아무것도 안 함', async function () {
    const r = await openPage(browser, { store: listStore() });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab'); await ui.click(r, '.blist .pick', 0);
    await sleep(500);
    assert((await ui.text(r, '.status')).indexOf('찾지 못') !== -1, '안내 문구가 없음');
    eq((await t(r)).submits, 0, '제출됨');
    assertClean(r); await r.ctx.close();
  });

  await test('(UI) 패널 안에서 키를 눌러도 사이트의 단축키/이벤트로 전달되지 않음', async function () {
    const r = await openPage(browser, { store: {} });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await r.page.evaluate(function () { window.__keys = 0; document.addEventListener('keydown', function () { window.__keys++; }); document.addEventListener('keyup', function () { window.__keys++; }); });
    await ui.click(r, '.fab');
    await r.page.evaluate(function () { var e = window.__shadows[0].querySelector('.a-pw'); ['keydown', 'keypress', 'keyup'].forEach(function (t) { e.dispatchEvent(new KeyboardEvent(t, { key: 'a', bubbles: true, composed: true })); }); });
    eq(await r.page.evaluate(function () { return window.__keys; }), 0, '패널의 키 입력이 사이트로 전달됨');
    assertClean(r); await r.ctx.close();
  });

  // ============ 👁️ 보기/숨기기 ============
  await test('(UI) 👁️ 보기/숨기기: 평소 ••••••, 클릭 시 실제 비밀번호 표시 ↔ 다시 가림 (자동 입력·제출 안 됨), 패널을 닫으면 다시 가림', async function () {
    const r = await openPage(browser, { store: listStore({ 'autofill_password:kio.ac': DUMMY }) });
    await r.goto(url('kio.ac', 'kio', 'delay=300'));
    await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && e.getClientRects().length > 0; }, null, { timeout: 5000 });
    await ui.click(r, '.fab');
    const MASK = '••••••';
    eq(JSON.stringify(await ui.texts(r, '.a-secret')), JSON.stringify([MASK]), '구역 A 처음에는 가려져 있어야 함');
    eq(JSON.stringify(await ui.texts(r, '.blist .secret-line')), JSON.stringify([MASK, MASK]), '구역 B 처음에는 가려져 있어야 함');
    let all = await ui.all(r);
    assert(all.indexOf(DUMMY) === -1 && all.indexOf(DUMMY2) === -1, '처음부터 비밀번호가 화면에 보임');
    await ui.click(r, '.b-eye', 1);
    eq(JSON.stringify(await ui.texts(r, '.blist .secret-line')), JSON.stringify([MASK, DUMMY2]), '두 번째 항목만 보여야 함');
    await ui.click(r, '.b-eye', 1);
    eq(JSON.stringify(await ui.texts(r, '.blist .secret-line')), JSON.stringify([MASK, MASK]), '다시 가려지지 않음');
    await ui.click(r, '.a-eye');
    eq(JSON.stringify(await ui.texts(r, '.a-secret')), JSON.stringify([DUMMY]), '구역 A 비밀번호가 보이지 않음');
    await ui.click(r, '.a-eye');
    eq(JSON.stringify(await ui.texts(r, '.a-secret')), JSON.stringify([MASK]), '구역 A 다시 가려지지 않음');
    await ui.click(r, '.b-eye', 0); await ui.click(r, '.a-eye');   // 둘 다 펼친 채로 닫기
    await ui.click(r, '.close'); await ui.click(r, '.fab');
    all = await ui.all(r);
    assert(all.indexOf(DUMMY) === -1 && all.indexOf(DUMMY2) === -1, '패널을 닫았다 열었는데 비밀번호가 계속 보임');
    const st = await t(r);
    await sleep(800);
    eq(await val(r), '', '👁️ 를 눌렀는데 입력창에 입력됨');
    eq(st.submits, 0, '👁️ 를 눌렀는데 제출됨'); eq((await t(r)).submits, 0, '👁️ 를 눌렀는데 제출됨(지연)');
    eq(st.input, 0, '👁️ 를 눌렀는데 입력 이벤트 발생');
    assertClean(r); await r.ctx.close();
  });

  await test('(UI) 삭제 버튼을 눌러도 입력/제출은 실행되지 않음 (이벤트 번짐 없음)', async function () {
    const r = await openPage(browser, { store: listStore() });
    await r.goto(url('kio.ac', 'kio', 'delay=300'));
    await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && e.getClientRects().length > 0; }, null, { timeout: 5000 });
    await ui.click(r, '.fab');
    await ui.click(r, '.blist .del', 0);
    await sleep(1200);
    eq((await ui.gm(r, 'autofill_saved_list')).length, 1, '삭제 안 됨');
    eq(await val(r), '', '삭제를 눌렀는데 입력됨');
    eq((await t(r)).submits, 0, '삭제를 눌렀는데 제출됨');
    assertClean(r); await r.ctx.close();
  });

  // ============ 구역 A 원클릭 ============
  for (const s of SITES) {
    await test('(UI) 구역 A: [▶ 저장된 비밀번호로 입력] 클릭 → 즉시 입력 + 확인 클릭 1회 (자동 입력 OFF 상태에서도): ' + s.host, async function () {
      const st0 = { autofill_dry_run: false, autofill_auto_on: false }; st0[pwKey(s.host)] = DUMMY;
      const r = await openPage(browser, { store: st0 });
      await r.goto(url(s.host, s.fx, 'delay=300'));
      await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && !e.disabled && e.getClientRects().length > 0; }, null, { timeout: 5000 });
      await sleep(600);
      eq(await val(r), '', '클릭 전에 입력됨');
      await ui.click(r, '.fab');
      await ui.click(r, '.a-run'); await ui.click(r, '.a-run');   // 연타해도 1회
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
      await sleep(1800);
      const st = await t(r);
      eq(await val(r), DUMMY, '입력되지 않음'); eq(st.accepted, DUMMY, '프레임워크가 값을 인정하지 않음');
      eq(st.submits, 1, '확인 클릭이 1회가 아님'); eq(st.wrong, 0, '잘못된 버튼 클릭');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(UI) 구역 A 원클릭: 테스트 모드 ON 이면 초록 테두리만 / 저장된 비밀번호가 없으면 안내만', async function () {
    const st0 = { autofill_dry_run: true, autofill_auto_on: false }; st0[pwKey('workupload.com')] = DUMMY;
    const r = await openPage(browser, { store: st0 });
    await r.goto(url('workupload.com', 'workupload', 'delay=300'));
    await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && e.getClientRects().length > 0; }, null, { timeout: 5000 });
    await ui.click(r, '.fab'); await ui.click(r, '.a-run');
    await sleep(1200);
    eq(await r.page.$eval('#pw', function (e) { return getComputedStyle(e).borderTopColor; }), GREEN, '초록 테두리가 없음');
    eq(await val(r), '', '테스트 모드인데 입력됨'); eq((await t(r)).submits, 0, '테스트 모드인데 제출됨');
    await ui.click(r, '.a-clear'); await ui.click(r, '.a-run');
    assert((await ui.text(r, '.status')).indexOf('아직 없어요') !== -1, '저장 없음 안내가 없음');
    assertClean(r); await r.ctx.close();
  });

  // ============ 클립보드 ============
  const CLIP_RAW = '  \n\t DUMMY_TEST_PW_CLIP \r\n  ';
  for (const s of SITES) {
    await test('(UI) 클립보드 바로 입력: 클릭 때만 읽고, 앞뒤 공백/줄바꿈 제거 후 즉시 입력 + 확인 1회: ' + s.host, async function () {
      const r = await openPage(browser, { store: { autofill_dry_run: false, autofill_auto_on: false }, clip: { mode: 'text', text: CLIP_RAW } });
      await r.goto(url(s.host, s.fx, 'delay=300'));
      await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && !e.disabled && e.getClientRects().length > 0; }, null, { timeout: 5000 });
      await sleep(800);
      eq(await r.page.evaluate(function () { return window.__clip.calls; }), 0, '페이지를 열었을 뿐인데 클립보드를 읽음');
      eq(await val(r), '', '클릭 전에 입력됨');
      await ui.click(r, '.fab'); await ui.click(r, '.clip'); await ui.click(r, '.clip');
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
      await sleep(1800);
      const st = await t(r);
      eq(await val(r), 'DUMMY_TEST_PW_CLIP', '공백이 제거된 값이 입력되지 않음');
      eq(st.submits, 1, '확인 클릭이 1회가 아님'); eq(st.wrong, 0, '잘못된 버튼 클릭');
      assert((await r.page.evaluate(function () { return window.__clip.calls; })) >= 1, '클릭했는데 클립보드를 읽지 않음');
      assert((await ui.all(r)).indexOf('DUMMY_TEST_PW_CLIP') === -1, '패널에 클립보드 내용이 보임');
      assertClean(r); await r.ctx.close();
    });
  }
  for (const c of [
    { name: '비어 있음', clip: { mode: 'empty' }, msg: '비어 있거나' },
    { name: '공백만 있음', clip: { mode: 'text', text: ' \n\t  ' }, msg: '비어 있거나' },
    { name: '권한 거부(NotAllowedError)', clip: { mode: 'reject' }, msg: '접근 권한' },
    { name: '브라우저가 지원하지 않음', clip: { mode: 'missing' }, msg: '쓸 수 없어요' },
    { name: '너무 긴 글', clip: { mode: 'text', text: 'x'.repeat(500) }, msg: '너무 길어요' }
  ]) {
    await test('(UI) 클립보드 오류 처리 - ' + c.name + ': 멈추지 않고 한국어 안내, 입력/제출 없음', async function () {
      const r = await openPage(browser, { store: { autofill_dry_run: false, autofill_auto_on: false }, clip: c.clip });
      await r.goto(url('kio.ac', 'kio', 'delay=300'));
      await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && e.getClientRects().length > 0; }, null, { timeout: 5000 });
      await ui.click(r, '.fab'); await ui.click(r, '.clip');
      await sleep(900);
      assert((await ui.text(r, '.status')).indexOf(c.msg) !== -1, '안내 문구가 없음: ' + (await ui.text(r, '.status')));
      eq(await val(r), '', '입력됨'); eq((await t(r)).submits, 0, '제출됨');
      // 오류 뒤에도 패널은 계속 동작해야 함
      await ui.click(r, '.fab'); eq(await ui.css(r, '.panel', 'display'), 'none', '오류 뒤 패널이 먹통');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(UI) 클립보드 + 테스트 모드 ON: 초록 테두리만 (입력/제출 없음)', async function () {
    const r = await openPage(browser, { store: { autofill_dry_run: true }, clip: { mode: 'text', text: 'DUMMY_TEST_PW_CLIP' } });
    await r.goto(url('kio.ac', 'kio', 'delay=300'));
    await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && e.getClientRects().length > 0; }, null, { timeout: 5000 });
    await ui.click(r, '.fab'); await ui.click(r, '.clip');
    await sleep(1200);
    eq(await r.page.$eval('#pw', function (e) { return getComputedStyle(e).borderTopColor; }), GREEN, '초록 테두리가 없음');
    eq(await val(r), '', '테스트 모드인데 입력됨'); eq((await t(r)).submits, 0, '테스트 모드인데 제출됨');
    assertClean(r); await r.ctx.close();
  });
  await test('(UI) 자동 입력이 동작하는 동안에도 클립보드는 읽지 않음', async function () {
    const r = await openPage(browser, { store: normalFor('kio.ac'), clip: { mode: 'text', text: 'DUMMY_TEST_PW_CLIP' } });
    await r.goto(url('kio.ac', 'kio'));
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
    await sleep(1500);
    eq(await r.page.evaluate(function () { return window.__clip.calls; }), 0, '자동 입력 중 클립보드를 읽음');
    eq(await val(r), DUMMY, '자동 입력 실패');
    assertClean(r); await r.ctx.close();
  });

  // ============ 테마 ============
  const CONTRAST = function () {
    function lum(c) { var m = c.match(/[\d.]+/g).map(Number).slice(0, 3).map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]; }
    var root = window.__shadows[0]; var out = {};
    [['panel', '.panel', '.panel'], ['status', '.status', '.status'], ['pick', '.a-run', '.a-run'], ['btn', '.a-save', '.a-save'], ['clip', '.clip', '.clip'], ['hint', '.hint', '.panel'], ['secret-line', '.secret-line', '.panel'], ['theme', '.theme', '.theme'], ['input', '.a-pw', '.a-pw'], ['h4', 'h4', '.panel']].forEach(function (p) {
      var fg = lum(getComputedStyle(root.querySelector(p[1])).color), bg = lum(getComputedStyle(root.querySelector(p[2])).backgroundColor);
      var hi = Math.max(fg, bg), lo = Math.min(fg, bg); out[p[0]] = (hi + 0.05) / (lo + 0.05);
    });
    return out;
  };
  await test('(UI) 테마: 기본 라이트 → ☀️/🌙 버튼으로 다크 전환·저장·유지, 두 모드 모두 글자 대비 4.5:1 이상', async function () {
    const r = await openPage(browser, { store: listStore() });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab');
    eq(await r.page.evaluate(function () { return window.__shadows[0].querySelector('.wrap').getAttribute('data-theme'); }), 'light', '기본 테마');
    eq(await ui.text(r, '.theme'), '☀️ 라이트', '라이트 버튼 글자');
    eq(await ui.css(r, '.panel', 'backgroundColor'), 'rgb(255, 255, 255)', '라이트 배경색');
    const light = await r.page.evaluate(CONTRAST);
    Object.keys(light).forEach(function (k) { assert(light[k] >= 4.5, '라이트 모드 대비 부족: ' + k + ' ' + light[k].toFixed(2)); });
    await ui.click(r, '.theme');
    eq(await ui.text(r, '.theme'), '🌙 다크', '다크 버튼 글자');
    eq(await ui.css(r, '.panel', 'backgroundColor'), 'rgb(29, 31, 36)', '다크 배경색');
    eq(await ui.gm(r, 'autofill_theme'), 'dark', '다크 설정이 저장되지 않음');
    const dark = await r.page.evaluate(CONTRAST);
    Object.keys(dark).forEach(function (k) { assert(dark[k] >= 4.5, '다크 모드 대비 부족: ' + k + ' ' + dark[k].toFixed(2)); });
    // 새로고침해도 유지
    await r.page.reload({ waitUntil: 'domcontentloaded' });
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab');
    eq(await ui.text(r, '.theme'), '🌙 다크', '새로고침 후 테마가 유지되지 않음');
    eq(await ui.css(r, '.panel', 'backgroundColor'), 'rgb(29, 31, 36)', '새로고침 후 배경색');
    await ui.click(r, '.theme');
    eq(await ui.gm(r, 'autofill_theme'), 'light', '라이트로 되돌린 설정이 저장되지 않음');
    eq(await ui.css(r, '.panel', 'backgroundColor'), 'rgb(255, 255, 255)', '라이트 복귀 배경색');
    assertClean(r); await r.ctx.close();
  });
  await test('(UI) 테마: 저장된 다크 설정은 다른 대상 사이트에서도 적용 (GM 저장소는 사이트 공통)', async function () {
    for (const s of SITES) {
      const r = await openPage(browser, { store: { autofill_theme: 'dark' } });
      await r.goto(url(s.host, s.fx, 'delay=20000'));
      await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
      eq(await ui.text(r, '.theme'), '🌙 다크', s.host + ' 에서 다크가 적용되지 않음');
      await r.ctx.close();
    }
  });

  // ============ 폰트 ============
  await test('(UI) 폰트: @font-face(local, url 없음)가 문서·Shadow DOM 양쪽에 있고, font-family 에 Hakgyoansim + sans-serif 대체가 있음', async function () {
    const r = await openPage(browser, { store: {} });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab');
    const info = await r.page.evaluate(function () {
      var docStyle = document.getElementById('autofill-font-face');
      var shadowCss = window.__shadows[0].querySelector('style').textContent;
      var fams = []; document.fonts.forEach(function (f) { fams.push(f.family); });
      var panel = window.__shadows[0].querySelector('.panel'), fab = window.__shadows[0].querySelector('.fab');
      var b = panel.getBoundingClientRect();
      return { docCss: docStyle ? docStyle.textContent : null, shadowCss: shadowCss, fams: fams, family: getComputedStyle(panel).fontFamily, inputFamily: getComputedStyle(window.__shadows[0].querySelector('.a-pw')).fontFamily, buttonFamily: getComputedStyle(window.__shadows[0].querySelector('.clip')).fontFamily, panelW: b.width, panelH: b.height, bodyFamily: getComputedStyle(document.body).fontFamily };
    });
    assert(info.docCss && info.docCss.indexOf('@font-face') !== -1, '문서에 @font-face 가 없음');
    assert(info.shadowCss.indexOf('@font-face') !== -1, 'Shadow DOM 에 @font-face 가 없음');
    [info.docCss, info.shadowCss].forEach(function (css) {
      assert(css.indexOf('local("Hakgyoansim Geurimilgi OTF R")') !== -1 && css.indexOf('local("학교안심 그림일기 OTF R")') !== -1 && css.indexOf('local("학교안심 그림일기")') !== -1 && css.indexOf('local("HakgyoansimGeurimilgiOTF")') !== -1, '폰트 이름 후보가 빠짐');
      assert(!/url\s*\(/.test(css) && css.indexOf('@import') === -1, '외부 폰트 주소가 있음');
    });
    assert(info.fams.some(function (f) { return f.indexOf('Hakgyoansim Geurimilgi OTF R') !== -1; }), 'document.fonts 에 폰트가 등록되지 않음: ' + info.fams.join('|'));
    [info.family, info.inputFamily, info.buttonFamily].forEach(function (f) {
      assert(f.indexOf('Hakgyoansim Geurimilgi OTF R') !== -1 && /sans-serif\s*$/.test(f), 'font-family 가 이상함: ' + f);
    });
    assert(info.panelW > 200 && info.panelH > 100, '폰트가 없을 때 패널이 깨짐(크기 ' + info.panelW + 'x' + info.panelH + ')');
    assert(info.bodyFamily.indexOf('Hakgyoansim') === -1, '사이트 본문 글꼴이 바뀜');
    assertClean(r); await r.ctx.close();
  });

  await test('(추가) 템퍼몽키 메뉴 2개: 패널 열기/닫기 + 테스트 모드 전환(패널 스위치와 동기화)', async function () {
    const r = await openPage(browser, { store: {} });
    await r.goto(url('transfer.it', 'transfer', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    const names = await r.page.evaluate(function () { return window.__gm.menus.map(function (m) { return m.name; }); });
    eq(names.length, 2, '메뉴 개수');
    assert(names[0].indexOf('패널') !== -1 && names[1].indexOf('테스트 모드') !== -1 && names[1].indexOf('현재: ON') !== -1, '메뉴 이름: ' + names.join(','));
    const run = function (i) { return r.page.evaluate(function (n) { window.__gm.menus[n].fn(); }, i); };
    await run(0); eq(await ui.css(r, '.panel', 'display'), 'block', '메뉴로 패널이 안 열림');
    await run(0); eq(await ui.css(r, '.panel', 'display'), 'none', '메뉴로 패널이 안 닫힘');
    await run(1); eq(await ui.gm(r, 'autofill_dry_run'), false, '테스트 모드 OFF 전환');
    eq(await r.page.evaluate(function () { return window.__shadows[0].querySelector('.c-dry').checked; }), false, '패널 스위치가 동기화되지 않음');
    await run(1); eq(await ui.gm(r, 'autofill_dry_run'), true, '테스트 모드 ON 전환');
    assertClean(r); await r.ctx.close();
  });

  await browser.close();

  const failed = results.filter(function (x) { return !x.pass; });
  console.log('\n[2차 검증] ' + results.length + '개 테스트 중 FAIL ' + failed.length + '개');
  process.exit(failed.length === 0 ? 0 : 1);
})().catch(function (e) { console.error('테스트 실행 중 치명적 오류:', e); process.exit(2); });
