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
    // 우리 패널의 Shadow DOM(host: data-autofill-host)만 보관합니다. (사이트가 만드는 Shadow DOM 은 기록하지 않음)
    // openShadow 옵션이면 "최악의 경우"를 흉내내려고 우리 패널의 Shadow DOM 을 일부러 open 모드로 만듭니다.
    await page.addInitScript({ content: '(function(){var o=Element.prototype.attachShadow;window.__shadows=[];Element.prototype.attachShadow=function(i){var own=this.hasAttribute&&this.hasAttribute("data-autofill-host");var init=(own&&' + (opts.openShadow ? 'true' : 'false') + ')?Object.assign({},i,{mode:"open"}):i;var r=o.call(this,init);if(own){window.__shadows.push(r);}return r;};})();' });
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
  val: function (r, sel) { return r.page.evaluate(function (q) { return window.__shadows[0].querySelector(q).value; }, sel); },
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
      // (transfer.it 는 "내용물 보기"를 자동으로 눌러 팝업을 더 일찍 열 수 있으므로, 이 테스트에서는 열기 버튼이 없는 페이지(noview)로 "저절로 늦게 뜨는 창"을 재현합니다)
      await r.goto(url(s.host, s.fx, 'delay=1000' + (s.host === 'transfer.it' ? '&noview=1' : '')));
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
    assert(r.logs.some(function (l) { return l.indexOf('이미 시도했습니다') !== -1; }), '반복 방지 로그가 없음');
    await r.goto(url('kio.ac', 'kio', 'other=1'));
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
    assertClean(r); await r.ctx.close();
  });

  // 추가) 사이트별 비밀번호는 서로 섞이지 않음
  await test('(추가) 다른 사이트용으로 저장된 비밀번호는 사용하지 않음 (mypikpak 에 kio.ac 비밀번호만 저장)', async function () {
    const r = await openPage(browser, { store: normalFor('kio.ac') });
    await r.goto(url('mypikpak.com', 'mypikpak'));
    await sleep(5500);   // (mypikpak 은 자동 입력을 페이지가 뜬 뒤 3.5초 지나서 시작합니다)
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
    await r.goto(url('transfer.it', 'transfer', 'manual=1&noview=1'));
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
    eq(await ui.css(r, '.panel', 'width'), '380px', '패널 크기가 사이트 CSS 에 영향받음');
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
    assert(all.indexOf('자동 입력') !== -1 && all.indexOf('선택 입력') !== -1 && all.indexOf('테스트 모드') !== -1 && all.indexOf('클립보드') !== -1, '섹션 구성이 없음');
    assertClean(r); await r.ctx.close();
  });

  // ============ 목록 관리 (별명 없이 비밀번호만: 추가·수정·삭제·순서) ============
  const SECRETS3 = [DUMMY, DUMMY2, 'DUMMY_TEST_PW_3'];
  const itemsOf = function (arr) { return arr.map(function (s, i) { return { id: 's' + (i + 1), secret: s }; }); };
  const autoStore = function (host, extra) { const o = { autofill_dry_run: false, autofill_auto_on: false }; o['autofill_auto_list:' + host] = itemsOf(SECRETS3); return Object.assign(o, extra || {}); };
  const seqStore = function (host, extra) { return autoStore(host, Object.assign({ autofill_auto_on: true }, extra || {})); };
  const listKeyFor = function (kind) { return kind === 'auto' ? 'autofill_auto_list:kio.ac' : 'autofill_saved_list'; };
  // HTML5 드래그 앤 드롭 시뮬레이션: 자동 입력 목록의 fromIdx 항목을 toIdx 항목의 위(before)/아래(after)에 놓습니다.
  //   dragstart → dragover → (drop) → dragend 를 순서대로 발생시키고, 중간 상태(반투명·놓을 자리 선·커서)도 함께 돌려줍니다.
  const dnd = function (r, fromIdx, toIdx, position, opts) {
    return r.page.evaluate(function (a) {
      var root = window.__shadows[0], items = root.querySelectorAll('.list-auto .item'), src = items[a.from], tgt = a.toList ? root.querySelector('.list-auto') : items[a.to];
      var dt = new DataTransfer();
      function fire(el, type, y) { var e = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientY: y }); el.dispatchEvent(e); return e; }
      var y;
      if (a.toList) { var last = items[items.length - 1].getBoundingClientRect(); y = last.bottom + 8; }
      else { var rc = tgt.getBoundingClientRect(); y = a.position === 'after' ? rc.top + rc.height * 0.75 : rc.top + rc.height * 0.25; }
      var out = {}, callsBefore = window.__gm.calls.length;
      fire(src, 'dragstart', 0);
      var cs = getComputedStyle(src);
      out.dragging = src.classList.contains('dragging'); out.opacity = cs.opacity; out.cursorWhileDragging = cs.cursor; out.dataText = dt.getData('text/plain');
      var over = fire(tgt, 'dragover', y);
      out.overPrevented = over.defaultPrevented;
      var t2 = a.toList ? items[items.length - 1] : tgt;
      out.markBefore = t2.classList.contains('drop-before'); out.markAfter = t2.classList.contains('drop-after');
      var tcs = getComputedStyle(t2);
      out.borderTop = tcs.borderTopColor; out.borderBottom = tcs.borderBottomColor;
      out.savedBeforeDrop = window.__gm.calls.length !== callsBefore;
      if (a.drop !== false) { fire(tgt, 'drop', y); }
      fire(src, 'dragend', 0);
      out.leftovers = root.querySelectorAll('.item.dragging, .item.drop-before, .item.drop-after').length;
      return out;
    }, { from: fromIdx, to: toIdx, position: position, toList: !!(opts && opts.toList), drop: opts && opts.drop });
  };
  const secretsText = function (r, kind) { return picks(r, kind); };
  const picks = function (r, kind) { return ui.texts(r, '.list-' + kind + ' .pick'); };
  const fxLog = function (r) { return r.page.evaluate(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]'); }); };
  // 로그에 어떤 문구가 나타날 때까지 기다립니다 (최대 ms)
  const waitLog = async function (r, phrase, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (r.logs.some(function (l) { return l.indexOf(phrase) !== -1; })) { return true; } await sleep(200); } return false; };
  const secretsOf = function (r, kind) { return ui.gm(r, listKeyFor(kind)).then(function (l) { return (l || []).map(function (x) { return x.secret; }); }); };

  await test('(UI) 별명 입력칸이 없음: 입력칸은 "추가" 줄에 비밀번호용 1개씩뿐이고 type=text(글자가 그대로 보임)·autocomplete=off·spellcheck=false', async function () {
    const r = await openPage(browser, { store: {} });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab');
    const info = await r.page.evaluate(function () {
      var root = window.__shadows[0];
      return { text: root.querySelectorAll('input[type=text]').length, pw: root.querySelectorAll('input[type=password]').length, addRows: ['auto', 'sel'].map(function (k) { return root.querySelector('.' + k + '-secret').parentElement.querySelectorAll('input').length; }), attrs: Array.prototype.map.call(root.querySelectorAll('input[type=text]'), function (e) { return [e.placeholder, e.getAttribute('autocomplete'), e.getAttribute('spellcheck')].join('|'); }) };
    });
    eq(info.text, 2, '입력칸 개수(추가 줄 2개뿐이어야 함)'); eq(info.pw, 0, 'type=password 입력칸이 있음(가려짐)'); eq(JSON.stringify(info.addRows), JSON.stringify([1, 1]), '추가 줄의 입력칸이 1개가 아님');
    eq(JSON.stringify(info.attrs), JSON.stringify(['비밀번호|off|false', '비밀번호|off|false']), '입력칸 속성');
    await ui.type(r, '.auto-secret', 'Abc_123-타이핑확인');
    eq(await ui.val(r, '.auto-secret'), 'Abc_123-타이핑확인', '친 글자가 그대로 보이지 않음');
    assertClean(r); await r.ctx.close();
  });

  for (const kind of ['auto', 'sel']) {
    await test('(UI) 비밀번호만으로 추가·수정·삭제 [' + (kind === 'auto' ? '자동 입력' : '선택 입력') + ']: 목록에 비밀번호가 그대로 보임, ✏️ 는 1칸만 수정, 즉시 저장·새로고침 유지', async function () {
      const r = await openPage(browser, { store: {} });
      await r.goto(url('kio.ac', 'kio', 'delay=20000'));
      await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
      await ui.click(r, '.fab');
      assert((await ui.text(r, '.list-' + kind)).indexOf('비어 있어요') !== -1, '빈 목록 문구가 없음');
      await ui.click(r, '.' + kind + '-add');
      assert((await ui.text(r, '.status')).indexOf('입력해 주세요') !== -1, '빈 비밀번호 거부 안내가 없음');
      assert(!(await ui.gm(r, listKeyFor(kind))), '빈 비밀번호가 저장됨');
      for (const sec of SECRETS3) { await ui.type(r, '.' + kind + '-secret', sec); await ui.click(r, '.' + kind + '-add'); }
      eq(await ui.val(r, '.' + kind + '-secret'), '', '추가 후 입력칸이 비워지지 않음');
      eq(JSON.stringify(await picks(r, kind)), JSON.stringify(SECRETS3), '저장된 비밀번호가 목록에 그대로 보여야 함');
      eq(JSON.stringify(await secretsOf(r, kind)), JSON.stringify(SECRETS3), '저장 내용');
      const stored = await ui.gm(r, listKeyFor(kind));
      eq(JSON.stringify(Object.keys(stored[0]).sort()), JSON.stringify(['id', 'secret']), '저장 구조에 별명 등이 포함됨');
      let shown = await ui.all(r);
      assert(SECRETS3.every(function (x) { return shown.indexOf(x) !== -1; }), '목록에 비밀번호가 그대로 표시되지 않음');
      assert(shown.indexOf('•') === -1 && shown.indexOf('👁') === -1, '마스킹/👁️ 표시가 남아 있음');
      if (kind === 'auto') { eq(JSON.stringify(await ui.texts(r, '.list-auto .num')), JSON.stringify(['1.', '2.', '3.']), '순서 번호 표기'); }
      // ✏️ 수정: 비밀번호 1칸만
      await ui.click(r, '.list-' + kind + ' .edit', 1);
      eq(await r.page.evaluate(function () { return window.__shadows[0].querySelectorAll('.edit-row input').length; }), 1, '수정 칸이 1개가 아님');
      eq(await ui.val(r, '.e-secret'), DUMMY2, '수정 칸에 현재 비밀번호가 채워지지 않음');
      eq(JSON.stringify(await r.page.evaluate(function () { var e = window.__shadows[0].querySelector('.e-secret'); return [e.type, e.getAttribute('autocomplete'), e.getAttribute('spellcheck')]; })), JSON.stringify(['text', 'off', 'false']), '수정 칸이 type=text/autocomplete=off/spellcheck=false 가 아님');
      await ui.type(r, '.e-secret', 'DUMMY_TEST_PW_EDIT'); await ui.click(r, '.e-save');
      eq(JSON.stringify(await secretsOf(r, kind)), JSON.stringify([DUMMY, 'DUMMY_TEST_PW_EDIT', 'DUMMY_TEST_PW_3']), '수정이 저장소에 즉시 반영되지 않음');
      eq(await r.page.evaluate(function () { return !!window.__shadows[0].querySelector('.e-save'); }), false, '저장 후에도 수정 상태');
      // 취소 / 빈 값 거부
      await ui.click(r, '.list-' + kind + ' .edit', 0); await ui.type(r, '.e-secret', 'zzz'); await ui.click(r, '.e-cancel');
      eq((await secretsOf(r, kind))[0], DUMMY, '취소했는데 바뀜');
      await ui.click(r, '.list-' + kind + ' .edit', 0); await ui.type(r, '.e-secret', ''); await ui.click(r, '.e-save');
      assert((await ui.text(r, '.status')).indexOf('입력해 주세요') !== -1, '빈 값 수정 거부 안내가 없음');
      eq(await r.page.evaluate(function () { return !!window.__shadows[0].querySelector('.e-save'); }), true, '거부됐는데 수정 상태가 끝남');
      eq((await secretsOf(r, kind))[0], DUMMY, '빈 값으로 저장됨');
      await ui.click(r, '.e-cancel');
      // 🗑️ 삭제 + 번호 재정렬
      await ui.click(r, '.list-' + kind + ' .del', 0);
      eq(JSON.stringify(await secretsOf(r, kind)), JSON.stringify(['DUMMY_TEST_PW_EDIT', 'DUMMY_TEST_PW_3']), '삭제가 저장소에 반영되지 않음');
      if (kind === 'auto') { eq(JSON.stringify(await ui.texts(r, '.list-auto .num')), JSON.stringify(['1.', '2.']), '삭제 후 번호가 다시 매겨지지 않음'); }
      await r.page.reload({ waitUntil: 'domcontentloaded' });
      await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
      eq((await picks(r, kind)).length, 2, '새로고침 후 목록이 유지되지 않음');
      assertClean(r); await r.ctx.close();
    });
  }

  await test('(UI) 드래그 앤 드롭: ▲▼ 버튼 없음, ⠿ 손잡이·grab 커서, 끄는 중 반투명 + 놓을 자리 위/아래 선, 놓으면 순서·번호 즉시 변경 + 저장·유지 (선택 입력은 대상 아님)', async function () {
    const r = await openPage(browser, { store: autoStore('kio.ac', { autofill_saved_list: itemsOf(SECRETS3) }) });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab');
    // 구조: ▲▼ 없음 / 손잡이 / 커서 / draggable
    const st = await r.page.evaluate(function () {
      var root = window.__shadows[0];
      return { updown: root.querySelectorAll('.up, .down').length, arrowBtns: Array.prototype.filter.call(root.querySelectorAll('button.icon'), function (b) { return /[▲▼]/.test(b.textContent); }).length,
        grips: Array.prototype.map.call(root.querySelectorAll('.list-auto .grip'), function (g) { return g.textContent; }), gripCursor: getComputedStyle(root.querySelector('.grip')).cursor,
        itemCursor: getComputedStyle(root.querySelector('.list-auto .item')).cursor, drag: Array.prototype.map.call(root.querySelectorAll('.list-auto .item'), function (i) { return i.getAttribute('draggable'); }),
        selDrag: Array.prototype.map.call(root.querySelectorAll('.list-sel .item'), function (i) { return i.getAttribute('draggable'); }), selGrips: root.querySelectorAll('.list-sel .grip').length };
    });
    eq(st.updown, 0, '▲▼ 버튼이 남아 있음'); eq(st.arrowBtns, 0, '▲▼ 글자 버튼이 남아 있음');
    eq(JSON.stringify(st.grips), JSON.stringify(['⠿', '⠿', '⠿']), '끌기 손잡이(⠿)'); eq(st.gripCursor, 'grab', '손잡이 커서'); eq(st.itemCursor, 'grab', '항목 커서');
    eq(JSON.stringify(st.drag), JSON.stringify(['true', 'true', 'true']), '자동 입력 항목이 draggable 이 아님');
    eq(JSON.stringify(st.selDrag), JSON.stringify(['false', 'false', 'false']), '선택 입력 항목이 draggable 임'); eq(st.selGrips, 0, '선택 입력에 손잡이가 있음');
    // 1번 항목을 3번 항목 "아래"로 → [2,3,1]
    const o1 = await dnd(r, 0, 2, 'after');
    eq(o1.dragging, true, '끄는 중 표시(dragging)'); eq(o1.opacity, '0.45', '끄는 중 반투명'); eq(o1.cursorWhileDragging, 'grabbing', '끄는 중 커서');
    eq(o1.overPrevented, true, '놓을 수 있는 영역으로 표시되지 않음'); eq(o1.markAfter, true, '놓을 자리 아래 선 표시'); eq(o1.markBefore, false, '위 선이 같이 표시됨');
    assert(o1.borderBottom !== 'rgba(0, 0, 0, 0)' && o1.borderBottom !== 'transparent', '놓을 자리 선이 눈에 보이지 않음: ' + o1.borderBottom);
    eq(o1.savedBeforeDrop, false, '놓기 전에 저장됨'); eq(o1.leftovers, 0, '끝난 뒤 표시가 남음');
    assert(o1.dataText.indexOf('DUMMY') === -1, '끌 때 전달하는 글자에 비밀번호가 들어 있음: ' + o1.dataText);
    eq(JSON.stringify(await secretsOf(r, 'auto')), JSON.stringify([DUMMY2, 'DUMMY_TEST_PW_3', DUMMY]), '놓은 뒤 순서가 저장되지 않음');
    eq(JSON.stringify(await ui.texts(r, '.list-auto .num')), JSON.stringify(['1.', '2.', '3.']), '번호가 다시 매겨지지 않음');
    eq(JSON.stringify(await picks(r, 'auto')), JSON.stringify([DUMMY2, 'DUMMY_TEST_PW_3', DUMMY]), '화면 순서');
    assert((await ui.text(r, '.status')).indexOf('순서를 바꿨어요') !== -1, '안내 문구가 없음');
    // 3번 항목을 1번 항목 "위"로 → [1,2,3]
    const o2 = await dnd(r, 2, 0, 'before');
    eq(o2.markBefore, true, '놓을 자리 위 선 표시'); assert(o2.borderTop !== 'rgba(0, 0, 0, 0)', '위 선이 보이지 않음');
    eq(JSON.stringify(await secretsOf(r, 'auto')), JSON.stringify(SECRETS3), '위로 옮긴 순서');
    // 자기 자신 위에 놓기 / 놓지 않고 끝내기 → 변화 없음, 표시 정리
    await dnd(r, 1, 1, 'before'); eq(JSON.stringify(await secretsOf(r, 'auto')), JSON.stringify(SECRETS3), '자기 자신에게 놓았는데 바뀜');
    const o3 = await dnd(r, 0, 2, 'after', { drop: false });
    eq(JSON.stringify(await secretsOf(r, 'auto')), JSON.stringify(SECRETS3), '놓지 않고 끝냈는데 바뀜'); eq(o3.leftovers, 0, '취소 뒤 표시가 남음');
    // 목록 아래 빈 곳에 놓으면 맨 끝으로
    await dnd(r, 0, 2, 'after', { toList: true });
    eq(JSON.stringify(await secretsOf(r, 'auto')), JSON.stringify([DUMMY2, 'DUMMY_TEST_PW_3', DUMMY]), '빈 곳에 놓았을 때 맨 끝으로 가지 않음');
    await r.page.reload({ waitUntil: 'domcontentloaded' });
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    eq(JSON.stringify(await secretsOf(r, 'auto')), JSON.stringify([DUMMY2, 'DUMMY_TEST_PW_3', DUMMY]), '새로고침 후 순서 유지');
    assertClean(r); await r.ctx.close();
  });

  await test('(UI) 드래그 앤 드롭: 실제 마우스로 끌어다 놓기 (1번을 3번 아래로)', async function () {
    const r = await openPage(browser, { store: autoStore('kio.ac') });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab');
    const pos = await r.page.evaluate(function () { var it = window.__shadows[0].querySelectorAll('.list-auto .item'); function c(e, f) { var b = e.querySelector('.grip').getBoundingClientRect(), t = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: f === 'mid' ? t.y + t.height / 2 : t.y + t.height * 0.8 }; } return { from: c(it[0], 'mid'), to: c(it[2], 'low') }; });
    await r.page.mouse.move(pos.from.x, pos.from.y); await r.page.mouse.down();
    await r.page.mouse.move(pos.from.x + 2, pos.from.y + 10, { steps: 3 });
    await r.page.mouse.move(pos.to.x, pos.to.y, { steps: 10 });
    await r.page.mouse.up();
    await sleep(300);
    eq(JSON.stringify(await secretsOf(r, 'auto')), JSON.stringify([DUMMY2, 'DUMMY_TEST_PW_3', DUMMY]), '실제 마우스 드래그로 순서가 바뀌지 않음');
    eq(JSON.stringify(await ui.texts(r, '.list-auto .num')), JSON.stringify(['1.', '2.', '3.']), '번호 재정렬');
    assertClean(r); await r.ctx.close();
  });

  await test('(UI) 드래그 직후 항목 클릭이 오작동하지 않음 (끄는 동안·놓은 직후 0.4초 클릭 무시, 이후에는 정상 입력)', async function () {
    const r = await openPage(browser, { store: autoStore('kio.ac') });
    await r.goto(url('kio.ac', 'kio', 'delay=300'));
    await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && e.getClientRects().length > 0; }, null, { timeout: 5000 });
    await ui.click(r, '.fab');
    // 끄는 도중(dragend 전) 클릭은 무시
    await r.page.evaluate(function () { var items = window.__shadows[0].querySelectorAll('.list-auto .item'); window.__dt = new DataTransfer(); items[0].dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: window.__dt })); });
    await ui.click(r, '.list-auto .pick', 1);
    await sleep(300);
    eq(await val(r), '', '끄는 도중 클릭으로 입력됨'); eq((await t(r)).submits, 0, '끄는 도중 클릭으로 제출됨');
    await r.page.evaluate(function () { window.__shadows[0].querySelector('.list-auto .item').dispatchEvent(new DragEvent('dragend', { bubbles: true })); });
    // 놓은 직후 클릭도 무시
    await dnd(r, 0, 2, 'after');
    await ui.click(r, '.list-auto .pick', 0);
    await sleep(500);
    eq(await val(r), '', '드래그 직후 클릭으로 입력됨'); eq((await t(r)).submits, 0, '드래그 직후 클릭으로 제출됨'); eq((await t(r)).input, 0, '입력 이벤트 발생');
    // 시간이 지나면 정상 입력 (순서가 바뀐 [2,3,1] 의 1번째 = DUMMY2)
    await ui.click(r, '.list-auto .pick', 0);
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
    await sleep(1500);
    eq(await val(r), DUMMY2, '시간이 지난 뒤 클릭이 입력되지 않음'); eq((await t(r)).submits, 1, '제출 횟수');
    assertClean(r); await r.ctx.close();
  });

  await test('(UI) 수정(✏️) 중에는 드래그 비활성(draggable=false)이라 입력칸 글자를 선택할 수 있고, 끝나면 다시 활성', async function () {
    const r = await openPage(browser, { store: autoStore('kio.ac') });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab');
    const dr = function () { return r.page.evaluate(function () { var root = window.__shadows[0]; var er = root.querySelector('.edit-row'), ei = root.querySelector('.e-secret'); return { items: Array.prototype.map.call(root.querySelectorAll('.list-auto .item'), function (i) { return i.getAttribute('draggable'); }), editRow: er ? er.getAttribute('draggable') : null, editInput: ei ? ei.getAttribute('draggable') : null }; }); };
    eq(JSON.stringify((await dr()).items), JSON.stringify(['true', 'true', 'true']), '처음 상태');
    await ui.click(r, '.list-auto .edit', 1);
    const d1 = await dr();
    eq(d1.editRow, 'false', '수정 줄이 draggable=false 가 아님'); eq(d1.editInput, 'false', '수정 입력칸이 draggable=false 가 아님');
    eq(JSON.stringify(d1.items), JSON.stringify(['false', 'false']), '수정 중 다른 항목이 끌 수 있는 상태임');
    // 수정 중에 끌어보려 해도 순서가 바뀌지 않음
    const o = await dnd(r, 0, 1, 'after');
    eq(o.dragging, false, '수정 중인데 끌기가 시작됨');
    eq(JSON.stringify(await secretsOf(r, 'auto')), JSON.stringify(SECRETS3), '수정 중에 순서가 바뀜');
    // 입력칸 글자 선택·수정이 가능
    await r.page.evaluate(function () { var e = window.__shadows[0].querySelector('.e-secret'); e.focus(); e.setSelectionRange(0, 5); });
    eq(await r.page.evaluate(function () { var e = window.__shadows[0].querySelector('.e-secret'); return e.selectionEnd - e.selectionStart; }), 5, '입력칸 글자를 선택할 수 없음');
    await ui.click(r, '.e-cancel');
    eq(JSON.stringify((await dr()).items), JSON.stringify(['true', 'true', 'true']), '수정이 끝났는데 다시 끌 수 없음');
    await dnd(r, 0, 2, 'after');
    eq(JSON.stringify(await secretsOf(r, 'auto')), JSON.stringify([DUMMY2, 'DUMMY_TEST_PW_3', DUMMY]), '수정 후 끌기가 동작하지 않음');
    assertClean(r); await r.ctx.close();
  });

  await test('(UI) 마스킹 완전 제거: 👁️·•••• 없음, 목록에 "1. 실제비밀번호" / "실제비밀번호"가 그대로 보임, 콘솔에는 비밀번호 출력 없음', async function () {
    const r = await openPage(browser, { store: autoStore('kio.ac', { autofill_saved_list: itemsOf(SECRETS3), autofill_dry_run: true, autofill_auto_on: true }) });
    await r.goto(url('kio.ac', 'kio'));
    await r.page.waitForFunction(function () { return getComputedStyle(document.getElementById('pw')).borderTopColor === 'rgb(0, 200, 83)'; }, null, { timeout: 5000 });
    await ui.click(r, '.fab');
    const info = await r.page.evaluate(function () {
      var root = window.__shadows[0];
      return { eyes: root.querySelectorAll('.eye').length, html: root.querySelector('.panel').textContent, autoRows: Array.prototype.map.call(root.querySelectorAll('.list-auto .item'), function (i) { return i.textContent; }), pickTitles: Array.prototype.map.call(root.querySelectorAll('.pick'), function (b) { return b.title; }) };
    });
    eq(info.eyes, 0, '👁️ 버튼이 남아 있음'); assert(info.html.indexOf('👁') === -1 && info.html.indexOf('•') === -1, '마스킹/👁️ 글자가 남아 있음');
    SECRETS3.forEach(function (x, i) { assert(info.autoRows[i].indexOf((i + 1) + '.' + x) !== -1, '자동 입력 줄에 "번호.비밀번호"가 보이지 않음: ' + info.autoRows[i]); });
    eq(JSON.stringify(await picks(r, 'sel')), JSON.stringify(SECRETS3), '선택 입력 목록 표시');
    assert(info.pickTitles.every(function (x) { return x.indexOf('DUMMY') === -1; }), '툴팁에 비밀번호가 들어 있음');
    assertClean(r); await r.ctx.close();   // 콘솔/알림창/요청에 비밀번호가 없음을 확인
  });

  for (const theme of ['light', 'dark']) {
    await test('(UI) 높이 통일 [' + theme + ']: "비밀번호" 입력칸(추가·수정)과 "추가"/"저장" 버튼이 같은 --control-height(37px) + border-box, 높이 픽셀까지 동일', async function () {
      const r = await openPage(browser, { store: autoStore('kio.ac', { autofill_saved_list: itemsOf(SECRETS3), autofill_theme: theme }) });
      await r.goto(url('kio.ac', 'kio', 'delay=20000'));
      await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
      await ui.click(r, '.fab');
      const measure = function () {
        return r.page.evaluate(function () {
          var root = window.__shadows[0];
          function m(sel) { var e = root.querySelector(sel), c = getComputedStyle(e), b = e.getBoundingClientRect(); return { h: b.height, box: c.boxSizing, ch: c.height }; }
          return { variable: getComputedStyle(root.querySelector('.wrap')).getPropertyValue('--control-height').trim(), autoIn: m('.auto-secret'), autoBtn: m('.auto-add'), selIn: m('.sel-secret'), selBtn: m('.sel-add'), edit: root.querySelector('.e-secret') ? { input: m('.e-secret'), save: m('.e-save'), cancel: m('.e-cancel') } : null, icon: m('.edit'), pick: m('.pick') };
        });
      };
      const a = await measure();
      eq(a.variable, '37px', '--control-height 값');
      [['autoIn', 'autoBtn'], ['selIn', 'selBtn']].forEach(function (pair) {
        eq(a[pair[0]].h, a[pair[1]].h, pair[0] + ' 와 ' + pair[1] + ' 높이가 다름'); eq(a[pair[0]].h, 37, pair[0] + ' 높이'); eq(a[pair[0]].box, 'border-box', pair[0] + ' box-sizing'); eq(a[pair[1]].box, 'border-box', pair[1] + ' box-sizing');
      });
      eq(a.icon.h, 37, '아이콘 버튼 높이'); assert(a.pick.h >= 37, '비밀번호 버튼 높이: ' + a.pick.h);
      await ui.click(r, '.list-auto .edit', 0);
      const e = (await measure()).edit;
      eq(e.input.h, e.save.h, '수정 입력칸과 저장 버튼 높이가 다름'); eq(e.input.h, e.cancel.h, '수정 입력칸과 취소 버튼 높이가 다름'); eq(e.input.h, 37, '수정 입력칸 높이'); eq(e.input.box, 'border-box', '수정 입력칸 box-sizing');
      assertClean(r); await r.ctx.close();
    });
  }

  await test('(UI) 호환성: 별명/label 포함·id 없음·글자만 저장·깨진 데이터가 있어도 오류 없이 비밀번호만 불러오고, 저장하면 {id, secret} 구조로 정리', async function () {
    const legacy = [{ id: 'x1', name: '기본비번1', secret: DUMMY }, { id: 'x2', label: '구버전', secret: DUMMY2 }, { secret: 'DUMMY_TEST_PW_3' }, 'DUMMY_TEST_PW_4', { id: 5, secret: 7 }, null, { id: 'bad' }, 42, { id: 'e', secret: '' }];
    const st0 = { autofill_dry_run: false, autofill_auto_on: false, autofill_saved_list: legacy, 'autofill_auto_list:kio.ac': legacy, 'autofill_auto_active:kio.ac': 'x2' };
    const r = await openPage(browser, { store: st0 });
    await r.goto(url('kio.ac', 'kio', 'delay=300'));
    await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && e.getClientRects().length > 0; }, null, { timeout: 5000 });
    await ui.click(r, '.fab');
    for (const kind of ['auto', 'sel']) {
      eq(JSON.stringify(await picks(r, kind)), JSON.stringify([DUMMY, DUMMY2, 'DUMMY_TEST_PW_3', 'DUMMY_TEST_PW_4']), kind + ' 목록에서 읽은 비밀번호(별명/label 제외)');
    }
    const shown = await ui.all(r);
    assert(['기본비번1', '구버전'].every(function (x) { return shown.indexOf(x) === -1; }), '예전 별명이 화면에 나옴');
    await ui.click(r, '.list-sel .pick', 2);   // 3번째(id 없던 항목) 클릭 → 입력
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
    eq(await val(r), 'DUMMY_TEST_PW_3', '구버전 데이터 항목이 입력되지 않음');
    await ui.click(r, '.list-auto .edit', 1); await ui.type(r, '.e-secret', 'DUMMY_TEST_PW_EDIT'); await ui.click(r, '.e-save');
    const saved = await ui.gm(r, 'autofill_auto_list:kio.ac');
    eq(saved.length, 4, '저장 개수'); eq(JSON.stringify(saved.map(function (x) { return Object.keys(x).sort().join(','); })), JSON.stringify(['id,secret', 'id,secret', 'id,secret', 'id,secret']), '저장 후 구조가 정리되지 않음');
    eq(saved[1].secret, 'DUMMY_TEST_PW_EDIT', '수정 반영');
    assertClean(r); await r.ctx.close();
    // 완전히 깨진 값(문자열/숫자)은 빈 목록으로 취급
    const r2 = await openPage(browser, { store: { autofill_saved_list: 'oops', 'autofill_auto_list:kio.ac': 123, autofill_auto_on: true, autofill_dry_run: false } });
    await r2.goto(url('kio.ac', 'kio'));
    await sleep(1800);
    await ui.click(r2, '.fab');
    assert((await ui.text(r2, '.list-sel')).indexOf('비어 있어요') !== -1 && (await ui.text(r2, '.list-auto')).indexOf('비어 있어요') !== -1, '깨진 값이 빈 목록으로 처리되지 않음');
    await ui.type(r2, '.auto-secret', DUMMY); await ui.click(r2, '.auto-add');
    eq(JSON.stringify(await secretsOf(r2, 'auto')), JSON.stringify([DUMMY]), '깨진 값 위에 추가가 안 됨');
    assertClean(r2); await r2.ctx.close();
  });

  // ============ 순차 자동 입력 (1번 → 2번 → 3번) ============
  for (const s of SITES) {
    await test('(순차) SPA: 1번 입력·제출 → 입력창이 남아 있어 2번 입력·제출 → 입력창이 사라지면 중단 (3번은 시도 안 함): ' + s.host, async function () {
      const r = await openPage(browser, { store: seqStore(s.host) });
      await r.goto(url(s.host, s.fx, 'ok=' + DUMMY2));
      await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 2; }, null, { timeout: 9000 });
      await sleep(3000);
      eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY, DUMMY2]), '시도 순서/횟수');
      eq(await r.page.$('#pw'), null, '성공했는데 입력창이 남아 있음');
      const st = await t(r);
      eq(st.submits, 2, '제출 횟수'); eq(st.wrong, 0, '잘못된 버튼 클릭');
      assert(await waitLog(r, '성공으로 보고 멈춥니다', s.host === 'transfer.it' ? 14000 : 8000), '성공 중단 로그가 없음');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(순차) 1번이 바로 성공하면 1번만 입력하고 중단', async function () {
    const r = await openPage(browser, { store: seqStore('kio.ac') });
    await r.goto(url('kio.ac', 'kio', 'ok=' + DUMMY));
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 1; }, null, { timeout: 6000 });
    await sleep(3500);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY]), '시도 순서/횟수');
    assertClean(r); await r.ctx.close();
  });
  await test('(순차) SPA 에서 모두 틀리면: 정확히 목록 개수(3번)만 시도하고 완전히 멈춤 (무한 루프 없음)', async function () {
    const r = await openPage(browser, { store: seqStore('kio.ac') });
    await r.goto(url('kio.ac', 'kio', 'ok=NOPE'));
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 3; }, null, { timeout: 12000 });
    await sleep(4500);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify(SECRETS3), '시도 순서/횟수');
    eq((await t(r)).submits, 3, '제출 횟수'); eq((await t(r)).input, 3, '입력 횟수');
    assert(r.logs.some(function (l) { return l.indexOf('마지막 번호까지 모두 시도했습니다') !== -1; }), '마지막 번호 정지 로그가 없음');
    assert((await ui.gm(r, 'autofill_dry_run')) === false, '설정이 바뀜');
    eq(JSON.parse(await r.page.evaluate(function (k) { return sessionStorage.getItem(k); }, 'autofill_seq:/f/kio?ok=NOPE')).n, 3, '진행 기록');
    assertClean(r); await r.ctx.close();
  });
  await test('(순차) 새로고침 환경: 시도 기록(sessionStorage)으로 새로고침 후 1번을 반복하지 않고 다음 번호를 이어서 입력 → 3번 성공 시 중단', async function () {
    const r = await openPage(browser, { store: seqStore('kio.ac') });
    await r.goto(url('kio.ac', 'kio', 'ok=' + SECRETS3[2] + '&reload=1'));
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 3; }, null, { timeout: 14000 });
    await sleep(3500);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify(SECRETS3), '새로고침을 건너 시도한 순서(1번이 반복되면 안 됨)');
    eq(await r.page.$('#pw'), null, '성공했는데 입력창이 남아 있음');
    assertClean(r); await r.ctx.close();
  });
  await test('(순차) 새로고침 환경에서 모두 틀리면: 정확히 3번만 시도하고, 이후 새로고침해도 완전히 멈춤', async function () {
    const r = await openPage(browser, { store: seqStore('kio.ac') });
    await r.goto(url('kio.ac', 'kio', 'ok=NOPE&reload=1'));
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 3; }, null, { timeout: 14000 });
    await sleep(4000);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify(SECRETS3), '시도 순서/횟수');
    await r.page.reload({ waitUntil: 'domcontentloaded' }); await sleep(3000);
    await r.page.reload({ waitUntil: 'domcontentloaded' }); await sleep(3000);
    eq((await fxLog(r)).length, 3, '다 시도한 뒤 새로고침했는데 다시 시도함');
    assert(r.logs.some(function (l) { return l.indexOf('모든 번호를 이미 시도했습니다') !== -1; }), '정지 로그가 없음');
    assertClean(r); await r.ctx.close();
  });
  await test('(순차) 진행 기록: 최근 기록(1개 시도)은 2번부터 이어서 / 모두 시도한 기록은 중단 / 2분 지난 기록은 1번부터 다시', async function () {
    const cases = [
      { name: '이어서', prog: { n: 1, age: 0 }, expect: [DUMMY2, 'DUMMY_TEST_PW_3'] },
      { name: '모두 시도', prog: { n: 3, age: 0 }, expect: [] },
      { name: '오래됨', prog: { n: 3, age: 130000 }, expect: SECRETS3 }
    ];
    for (const c of cases) {
      const r = await openPage(browser, { store: seqStore('kio.ac') });
      await r.page.addInitScript(function (a) { if (!sessionStorage.getItem(a.k)) { sessionStorage.setItem(a.k, JSON.stringify({ n: a.n, t: Date.now() - a.age })); } }, { k: 'autofill_seq:/f/kio?ok=NOPE', n: c.prog.n, age: c.prog.age });
      await r.goto(url('kio.ac', 'kio', 'ok=NOPE'));
      if (c.expect.length > 0) { await r.page.waitForFunction(function (n) { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= n; }, c.expect.length, { timeout: 12000 }); }
      await sleep(c.expect.length > 0 ? 3500 : 2500);
      eq(JSON.stringify(await fxLog(r)), JSON.stringify(c.expect), '[' + c.name + '] 시도 순서/횟수');
      assertClean(r); await r.ctx.close();
    }
  });
  await test('(순차) 테스트 모드 ON: 초록 테두리 + 예정 순서(1번 → 2번 → 3번)만 콘솔에 기록, 입력·제출·진행 기록 없음', async function () {
    const r = await openPage(browser, { store: seqStore('kio.ac', { autofill_dry_run: true }) });
    await r.goto(url('kio.ac', 'kio', 'ok=NOPE'));
    await r.page.waitForFunction(function () { return getComputedStyle(document.getElementById('pw')).borderTopColor === 'rgb(0, 200, 83)'; }, null, { timeout: 5000 });
    await sleep(3000);
    assert(r.logs.some(function (l) { return l.indexOf('1번 → 2번 → 3번') !== -1; }), '예정 순서 로그가 없음');
    eq(await val(r), '', '테스트 모드인데 입력됨'); eq((await t(r)).submits, 0, '테스트 모드인데 제출됨'); eq((await fxLog(r)).length, 0, '제출 기록');
    eq(await r.page.evaluate(function () { return Object.keys(sessionStorage).filter(function (k) { return k.indexOf('autofill_seq:') === 0; }).length; }), 0, '테스트 모드인데 진행 기록이 생김');
    await ui.click(r, '.fab');
    assert((await ui.text(r, '.status')).indexOf('1번 → 2번 → 3번') !== -1, '패널에 예정 순서가 없음');
    assertClean(r); await r.ctx.close();
  });
  await test('(순차) 순서를 드래그로 바꾼 뒤 자동 실행을 켜면 바뀐 순서(2번째→3번째→1번째 항목)대로 시도', async function () {
    const r = await openPage(browser, { store: autoStore('kio.ac') });
    await r.goto(url('kio.ac', 'kio', 'ok=NOPE'));
    await r.page.waitForSelector('#pw');
    await ui.click(r, '.fab');
    await dnd(r, 0, 2, 'after');                                                          // 드래그로 [2,3,1]
    await ui.click(r, '.a-auto');                                                          // 자동 실행 ON → 지금 바로 시작
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 3; }, null, { timeout: 12000 });
    await sleep(3000);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY2, 'DUMMY_TEST_PW_3', DUMMY]), '바뀐 순서대로 시도하지 않음');
    assertClean(r); await r.ctx.close();
  });
  await test('(순차) 개별 클릭은 순서와 상관없이 즉시 실행되고 진행 중인 순차 입력을 중단시킴', async function () {
    const r = await openPage(browser, { store: seqStore('kio.ac') });
    await r.goto(url('kio.ac', 'kio', 'ok=NOPE'));
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 1; }, null, { timeout: 6000 });
    await ui.click(r, '.fab'); await ui.click(r, '.list-auto .pick', 2);   // 순차 진행 중 3번 항목을 직접 클릭
    await sleep(500);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY, 'DUMMY_TEST_PW_3']), '직접 클릭 항목이 즉시 제출되지 않음');
    await sleep(4500);
    eq((await fxLog(r)).length, 2, '직접 클릭 뒤에도 순차 입력이 계속됨');
    assertClean(r); await r.ctx.close();
  });
  for (const sw of ['.a-auto', '.c-dry']) {
    await test('(순차) 진행 중에 ' + (sw === '.a-auto' ? '자동 실행을 끄면' : '테스트 모드를 켜면') + ' 즉시 중단', async function () {
      const r = await openPage(browser, { store: seqStore('kio.ac') });
      await r.goto(url('kio.ac', 'kio', 'ok=NOPE'));
      await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 1; }, null, { timeout: 6000 });
      await ui.click(r, '.fab'); await ui.click(r, sw);
      await sleep(4500);
      eq((await fxLog(r)).length, 1, '중단 후에도 계속 시도함');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(순차) 항목이 1개뿐이고 틀려도 1번만 시도 (무한 반복 없음), 자동 실행 OFF 면 시도 안 함', async function () {
    let r = await openPage(browser, { store: seqStore('kio.ac', { 'autofill_auto_list:kio.ac': itemsOf([DUMMY]) }) });
    await r.goto(url('kio.ac', 'kio', 'ok=NOPE'));
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 1; }, null, { timeout: 6000 });
    await sleep(4000);
    eq((await fxLog(r)).length, 1, '1개뿐인데 여러 번 시도함'); await r.ctx.close();
    r = await openPage(browser, { store: seqStore('kio.ac', { autofill_auto_on: false }) });
    await r.goto(url('kio.ac', 'kio', 'ok=NOPE'));
    await sleep(2500);
    eq((await fxLog(r)).length, 0, '자동 실행 OFF 인데 시도함');
    assertClean(r); await r.ctx.close();
  });

  for (const s of SITES) {
    await test('(UI) 선택 입력 목록 항목 클릭 → 그 비밀번호가 즉시 입력 + 확인 버튼 클릭 1회 (연타해도 1회): ' + s.host, async function () {
      const r = await openPage(browser, { store: listStore() });
      await r.goto(url(s.host, s.fx, 'delay=300'));
      await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && !e.disabled && e.getClientRects().length > 0; }, null, { timeout: 5000 });
      await sleep(600);
      eq(await val(r), '', '클릭 전에 자동으로 입력됨(자동 입력 OFF 인데)');
      await ui.click(r, '.fab');
      await ui.click(r, '.list-sel .pick', 1);   // "기본비번2"
      await ui.click(r, '.list-sel .pick', 1);   // 연타
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
      await sleep(1800);
      const st = await t(r);
      eq(await val(r), DUMMY2, '선택한 비밀번호가 입력되지 않음');
      eq(st.accepted, DUMMY2, '프레임워크가 값을 인정하지 않음');
      eq(st.submits, 1, '확인 버튼 클릭이 1회가 아님'); eq(st.wrong, 0, '잘못된 버튼 클릭');
      assert(st.input >= 1 && st.change >= 1, 'input/change 이벤트 없음');
      assertClean(r); await r.ctx.close();
    });
  }

  for (const s of SITES) {
    await test('(UI) 테스트 모드 ON 이면 선택 입력 항목을 눌러도 초록 테두리만 (입력/제출 없음): ' + s.host, async function () {
      const r = await openPage(browser, { store: listStore({ autofill_dry_run: true }) });
      await r.goto(url(s.host, s.fx, 'delay=300'));
      await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && !e.disabled && e.getClientRects().length > 0; }, null, { timeout: 5000 });
      await ui.click(r, '.fab');
      await ui.click(r, '.list-sel .pick', 0);
      await sleep(1500);
      eq(await r.page.$eval('#pw', function (e) { return getComputedStyle(e).borderTopColor; }), GREEN, '초록 테두리가 없음');
      eq(await val(r), '', '테스트 모드인데 입력됨');
      eq((await t(r)).submits, 0, '테스트 모드인데 제출됨');
      assert((await ui.text(r, '.status')).indexOf('테스트 모드') !== -1, '테스트 모드 안내 문구가 없음');
      assertClean(r); await r.ctx.close();
    });
  }

  await test('(UI) 비밀번호 입력창이 없을 때 항목을 누르면 누르면 안내만 하고 아무것도 안 함', async function () {
    const r = await openPage(browser, { store: listStore() });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab'); await ui.click(r, '.list-sel .pick', 0);
    await sleep(7500);   // (입력창이 늦게 뜰 수 있어서 6초 기다린 뒤에 안내합니다)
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
    await r.page.evaluate(function () { var e = window.__shadows[0].querySelector('.auto-secret'); ['keydown', 'keypress', 'keyup'].forEach(function (t) { e.dispatchEvent(new KeyboardEvent(t, { key: 'a', bubbles: true, composed: true })); }); });
    eq(await r.page.evaluate(function () { return window.__keys; }), 0, '패널의 키 입력이 사이트로 전달됨');
    assertClean(r); await r.ctx.close();
  });

  // ============ ▲▼ ✏️ 🗑️ 👁️ : 입력이 실행되면 안 됨 ============
  await test('(UI) ✏️ 🗑️ 버튼과 드래그 앤 드롭은 비밀번호를 입력/제출하지 않음 (이벤트 번짐 방지)', async function () {
    const r = await openPage(browser, { store: autoStore('kio.ac', { autofill_saved_list: itemsOf(SECRETS3) }) });
    await r.goto(url('kio.ac', 'kio', 'delay=300'));
    await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && e.getClientRects().length > 0; }, null, { timeout: 5000 });
    await ui.click(r, '.fab');
    await dnd(r, 0, 2, 'after');
    await ui.click(r, '.list-auto .edit', 0); await ui.click(r, '.e-cancel');
    await ui.click(r, '.list-auto .del', 0);
    await ui.click(r, '.list-sel .edit', 0); await ui.click(r, '.e-save');
    await ui.click(r, '.list-sel .del', 0);
    await sleep(1500);
    eq(await val(r), '', '보조 동작을 했는데 입력창에 입력됨'); eq((await t(r)).submits, 0, '보조 동작을 했는데 제출됨'); eq((await t(r)).input, 0, '입력 이벤트 발생');
    eq((await secretsOf(r, 'auto')).length, 2, '삭제 동작'); eq((await secretsOf(r, 'sel')).length, 2, '삭제 동작');
    assertClean(r); await r.ctx.close();
  });

  // ============ 클릭 즉시 입력: 자동 입력 목록 항목 ============
  for (const s of SITES) {
    await test('(UI) 자동 입력 목록 항목 클릭 → 즉시 입력 + 확인 클릭 1회 (순서와 무관하게 3번 항목도, 자동 실행 OFF 에서도, 연타해도 1회): ' + s.host, async function () {
      const r = await openPage(browser, { store: autoStore(s.host) });
      await r.goto(url(s.host, s.fx, 'delay=300'));
      await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && !e.disabled && e.getClientRects().length > 0; }, null, { timeout: 5000 });
      await sleep(600);
      eq(await val(r), '', '클릭 전에 입력됨');
      await ui.click(r, '.fab');
      await ui.click(r, '.list-auto .pick', 2); await ui.click(r, '.list-auto .pick', 2);   // 3번 항목, 연타
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 5000 });
      await sleep(1800);
      const st = await t(r);
      eq(await val(r), 'DUMMY_TEST_PW_3', '클릭한 항목의 비밀번호가 입력되지 않음'); eq(st.accepted, 'DUMMY_TEST_PW_3', '프레임워크가 값을 인정하지 않음');
      eq(st.submits, 1, '확인 클릭이 1회가 아님'); eq(st.wrong, 0, '잘못된 버튼 클릭');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(UI) 자동 입력 목록 항목 클릭 + 테스트 모드 ON: 초록 테두리만 (입력/제출 없음)', async function () {
    const r = await openPage(browser, { store: autoStore('workupload.com', { autofill_dry_run: true }) });
    await r.goto(url('workupload.com', 'workupload', 'delay=300'));
    await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && e.getClientRects().length > 0; }, null, { timeout: 5000 });
    await ui.click(r, '.fab'); await ui.click(r, '.list-auto .pick', 0);
    await sleep(1200);
    eq(await r.page.$eval('#pw', function (e) { return getComputedStyle(e).borderTopColor; }), GREEN, '초록 테두리가 없음');
    eq(await val(r), '', '테스트 모드인데 입력됨'); eq((await t(r)).submits, 0, '테스트 모드인데 제출됨');
    assertClean(r); await r.ctx.close();
  });

  // ============ 섹션 접기/펼치기 ============
  for (const [kind, other, key, otherKey] of [['auto', 'sel', 'autofill_sec_auto', 'autofill_sec_sel'], ['sel', 'auto', 'autofill_sec_sel', 'autofill_sec_auto']]) {
    await test('(UI) [' + (kind === 'auto' ? '자동 입력' : '선택 입력') + '] 제목 클릭 → 접힘/펼침 ▼▶ + 상태 저장·유지 (다른 섹션은 영향 없음)', async function () {
      const r = await openPage(browser, { store: autoStore('kio.ac', listStore()) });
      await r.goto(url('kio.ac', 'kio', 'delay=20000'));
      await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
      await ui.click(r, '.fab');
      const state = function (k) { return r.page.evaluate(function (kk) { var root = window.__shadows[0]; var b = root.querySelector('.body-' + kk), t = root.querySelector('.toggle-' + kk); return { display: getComputedStyle(b).display, text: t.textContent, expanded: t.getAttribute('aria-expanded') }; }, k); };
      let st = await state(kind);
      eq(st.display !== 'none', true, '처음에는 펼쳐져 있어야 함'); assert(/▼$/.test(st.text), '펼침 표시(▼)가 없음: ' + st.text); eq(st.expanded, 'true', 'aria-expanded');
      await ui.click(r, '.toggle-' + kind);
      st = await state(kind);
      eq(st.display, 'none', '접히지 않음'); assert(/▶$/.test(st.text), '접힘 표시(▶)가 없음: ' + st.text); eq(st.expanded, 'false', 'aria-expanded');
      eq(await ui.gm(r, key), false, '접힘 상태가 저장되지 않음');
      eq((await state(other)).display !== 'none', true, '다른 섹션까지 접힘');
      eq(await ui.gm(r, otherKey), undefined, '다른 섹션 상태가 저장됨');
      // 새로고침 후에도 접힌 채 유지
      await r.page.reload({ waitUntil: 'domcontentloaded' });
      await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
      await ui.click(r, '.fab');
      eq((await state(kind)).display, 'none', '새로고침 후 접힘 상태가 유지되지 않음');
      assert(/▶$/.test((await state(kind)).text), '새로고침 후 ▶ 표시');
      // 다시 펼치기
      await ui.click(r, '.toggle-' + kind);
      st = await state(kind);
      eq(st.display !== 'none', true, '다시 펼쳐지지 않음'); assert(/▼$/.test(st.text), '▼ 표시');
      eq(await ui.gm(r, key), true, '펼침 상태가 저장되지 않음');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(UI) 저장된 접힘 상태로 시작: 두 섹션을 모두 접어 두면 다른 대상 사이트에서도 접힌 채로 열림', async function () {
    for (const s of SITES) {
      const r = await openPage(browser, { store: { autofill_sec_auto: false, autofill_sec_sel: false } });
      await r.goto(url(s.host, s.fx, 'delay=20000'));
      await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
      await ui.click(r, '.fab');
      const d = await r.page.evaluate(function () { var root = window.__shadows[0]; return [getComputedStyle(root.querySelector('.body-auto')).display, getComputedStyle(root.querySelector('.body-sel')).display]; });
      eq(JSON.stringify(d), JSON.stringify(['none', 'none']), s.host + ' 에서 접힘 상태가 적용되지 않음');
      await r.ctx.close();
    }
  });

  // ============ 가독성: 글씨 크기 통일(--ui-font-size) / 레이아웃 ============
  for (const theme of ['light', 'dark']) {
    await test('(UI) 글씨 크기 통일 [' + theme + ']: --ui-font-size = 15px(기존 "추가" 영역 크기), 제목·버튼·목록·입력창 등 패널 안 모든 요소가 동일, 패널 폭·스크롤·오른쪽 하단 배치 유지', async function () {
      const r = await openPage(browser, { store: autoStore('kio.ac', { autofill_saved_list: itemsOf(SECRETS3), autofill_theme: theme }) });
      await r.goto(url('kio.ac', 'kio', 'delay=20000'));
      await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
      await ui.click(r, '.fab');
      await ui.click(r, '.list-sel .edit', 0);      // 수정 칸도 검사 대상에 포함
      const info = await r.page.evaluate(function () {
        var root = window.__shadows[0], panel = root.querySelector('.panel'), wrap = root.querySelector('.wrap');
        function fs(sel, idx) { return getComputedStyle(root.querySelectorAll(sel)[idx || 0]).fontSize; }
        var sizes = {}, details = [];
        Array.prototype.forEach.call(panel.querySelectorAll('*'), function (e) {
          var own = Array.prototype.some.call(e.childNodes, function (n) { return n.nodeType === 3 && n.textContent.trim(); });
          if (own || e.tagName === 'INPUT' || e.tagName === 'BUTTON') { var f = getComputedStyle(e).fontSize; sizes[f] = (sizes[f] || 0) + 1; if (f !== '15px') { details.push(e.tagName + '.' + e.className + ':' + f); } }
        });
        var pr = panel.getBoundingClientRect(), fr = root.querySelector('.fab').getBoundingClientRect(), host = document.querySelector('[data-autofill-host]').getBoundingClientRect();
        return {
          variable: getComputedStyle(wrap).getPropertyValue('--ui-font-size').trim(), sizes: sizes, details: details,
          addInput: fs('.auto-secret'), addBtn: fs('.auto-add'),
          samples: { toggle: fs('.toggle-auto'), clip: fs('.clip'), pick: fs('.pick'), num: fs('.num'), head: fs('.title'), theme: fs('.theme'), icon: fs('.edit'), grip: fs('.grip'), edit: fs('.e-secret'), status: fs('.status'), label: fs('label.sw span'), selInput: fs('.sel-secret') },
          panelW: pr.width, panelRight: pr.right, fabRight: fr.right, overflowY: getComputedStyle(panel).overflowY, maxH: getComputedStyle(panel).maxHeight,
          rightGap: window.innerWidth - host.right, bottomGap: window.innerHeight - host.bottom, theme: wrap.getAttribute('data-theme'),
          rowsFit: Array.prototype.every.call(root.querySelectorAll('.row'), function (row) { return row.scrollWidth <= row.clientWidth + 1; }),
          pickW: root.querySelector('.list-auto .pick').getBoundingClientRect().width
        };
      });
      eq(info.theme, theme, '테마');
      eq(info.variable, '15px', '--ui-font-size 값');
      eq(info.addInput, '15px', '"추가" 영역 입력칸 크기'); eq(info.addBtn, '15px', '"추가" 버튼 크기');
      Object.keys(info.samples).forEach(function (k) { eq(info.samples[k], '15px', k + ' 글씨 크기가 통일되지 않음'); });
      eq(JSON.stringify(Object.keys(info.sizes)), JSON.stringify(['15px']), '패널 안에 15px 이 아닌 글씨가 있음: ' + info.details.join(', '));
      eq(info.panelW, 380, '패널 폭'); eq(info.overflowY, 'auto', '세로 스크롤'); eq(info.maxH, '640px', '패널 최대 높이(화면 높이 - 80px)');
      assert(Math.abs(info.panelRight - info.fabRight) <= 1, '패널이 오른쪽 정렬이 아님');
      assert(Math.abs(info.rightGap - 16) <= 1 && Math.abs(info.bottomGap - 16) <= 1, '오른쪽 하단 배치가 깨짐');
      eq(info.rowsFit, true, '한 줄이 패널 폭을 넘침'); assert(info.pickW >= 80, '비밀번호 버튼이 너무 좁음: ' + info.pickW);
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(UI) 항목이 많아도(자동 20 + 선택 20) 패널은 화면 안에 머물고 안에서 스크롤됨, 줄이 폭을 넘치지 않음, 긴 비밀번호는 줄바꿈되어 전부 보임', async function () {
    const many = []; for (let i = 1; i <= 20; i++) { many.push({ id: 'm' + i, secret: DUMMY + '_' + 'x'.repeat(30) + i }); }
    const st0 = { autofill_dry_run: false, autofill_auto_on: false, autofill_saved_list: many }; st0['autofill_auto_list:kio.ac'] = many;
    const r = await openPage(browser, { store: st0, viewport: { width: 400, height: 600 } });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    await ui.click(r, '.fab');
    const info = await r.page.evaluate(function () {
      var root = window.__shadows[0], p = root.querySelector('.panel'), b = p.getBoundingClientRect();
      var rows = Array.prototype.map.call(root.querySelectorAll('.row'), function (row) { return row.scrollWidth <= row.clientWidth + 1; });
      var longPick = root.querySelector('.list-sel .pick');
      return { top: b.top, left: b.left, right: b.right, vw: window.innerWidth, scrollable: p.scrollHeight > p.clientHeight, rowsFit: rows.every(Boolean), horiz: p.scrollWidth <= p.clientWidth + 1, wraps: longPick.scrollHeight > 40, fullText: longPick.textContent.length };
    });
    assert(info.top >= 0 && info.left >= 0 && info.right <= info.vw, '패널이 화면 밖으로 나감');
    eq(info.scrollable, true, '항목이 많은데 패널 안에서 스크롤되지 않음'); eq(info.rowsFit, true, '항목 줄이 패널 폭을 넘침'); eq(info.horiz, true, '가로로 넘침');
    eq(info.wraps, true, '긴 비밀번호가 줄바꿈되지 않음'); assert(info.fullText > 40, '긴 비밀번호가 전부 표시되지 않음');
    assertClean(r); await r.ctx.close();
  });
  await test('(UI) 미니멀: 긴 안내문/설명(.hint)·배지가 없고, 빈 패널의 글자 수가 적음', async function () {
    const r = await openPage(browser, { store: {} });
    await r.goto(url('kio.ac', 'kio', 'delay=20000'));
    await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
    const info = await r.page.evaluate(function () { var root = window.__shadows[0]; return { hints: root.querySelectorAll('.hint, .badge').length, len: root.querySelector('.panel').textContent.length }; });
    eq(info.hints, 0, '설명/배지 요소가 남아 있음'); assert(info.len <= 130, '패널 글자가 너무 많음: ' + info.len);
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
    [['panel', '.panel', '.panel'], ['status', '.status', '.status'], ['pick', '.pick', '.pick'], ['btn', '.add', '.add'], ['icon', '.icon', '.icon'], ['clip', '.clip', '.clip'], ['theme', '.theme', '.theme'], ['close', '.close', '.close'], ['input', '.auto-secret', '.auto-secret'], ['toggle', '.toggle-auto', '.panel'], ['empty', '.empty', '.panel']].forEach(function (p) {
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
      return { docCss: docStyle ? docStyle.textContent : null, shadowCss: shadowCss, fams: fams, family: getComputedStyle(panel).fontFamily, inputFamily: getComputedStyle(window.__shadows[0].querySelector('.auto-secret')).fontFamily, buttonFamily: getComputedStyle(window.__shadows[0].querySelector('.clip')).fontFamily, panelW: b.width, panelH: b.height, bodyFamily: getComputedStyle(document.body).fontFamily };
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

  // ============ transfer.it 실제 구조 재현 테스트 ============
  // (실제 원인: 팝업의 눈 모양 아이콘을 누르면 입력창이 type=password → type=text 로 바뀜. 그 밖에 지연·페이드·재마운트·Shadow DOM·iframe·fixed 상황도 함께 검증)
  const deepInfo = function (r) {
    return r.page.evaluate(function () {
      var out = [];
      function walk(root, where) {
        var e = root.querySelector('#pw'); if (e) { out.push({ where: where, value: e.value, type: e.type }); }
        Array.prototype.forEach.call(root.querySelectorAll('*'), function (el) {
          if (el.shadowRoot && !el.hasAttribute('data-autofill-host')) { walk(el.shadowRoot, where + '>shadow'); }
          if (el.tagName === 'IFRAME' && el.contentDocument) { walk(el.contentDocument, where + '>iframe'); }
        });
      }
      walk(document, 'doc'); return out;
    });
  };
  const TMODES = [
    { name: '기본', q: '' },
    { name: '처음부터 type=text (눈 아이콘으로 바뀐 상태)', q: 'typetext=1&eye=1' },
    { name: '열린 Shadow DOM 안', q: 'shadow=1' },
    { name: '같은 출처 iframe 안', q: 'iframe=1' },
    { name: '팝업이 계속 다시 그려짐(재마운트)', q: 'remount=4' },
    { name: '서서히 나타남(opacity 0→1)', q: 'fade=800' },
    { name: '입력창이 position: fixed', q: 'fixed=1' },
    { name: '버튼 클릭 3초 뒤에 늦게 뜸', q: 'lateopen=3000' }
  ];
  const tq = function (m, extra) { return [extra, m.q].filter(Boolean).join('&'); };

  await test('(transfer) 눈 모양 아이콘을 누르면 type 이 text 로 바뀌어도(실제 원인) 입력창을 찾아 입력·제출, 다시 눌러 password 로 돌아와도 동작', async function () {
    for (const back of [false, true]) {
      const r = await openPage(browser, { store: listStore() });
      await r.goto(url('transfer.it', 'transfer', 'manual=1&eye=1'));
      await r.page.waitForSelector('#dl');
      await r.page.click('#dl');
      await r.page.waitForSelector('#pw', { state: 'visible' });
      await r.page.evaluate(function () { window.__allowEye = true; document.querySelector('.js-toggle-pass').click(); });
      eq((await deepInfo(r))[0].type, 'text', '눈 아이콘을 눌렀는데 type 이 text 로 바뀌지 않음(테스트 장치 점검)');
      if (back) { await r.page.evaluate(function () { document.querySelector('.js-toggle-pass').click(); }); eq((await deepInfo(r))[0].type, 'password', 'password 로 돌아오지 않음'); }
      await ui.click(r, '.fab'); await ui.click(r, '.list-sel .pick', 1);
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 8000 });
      await sleep(800);
      eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY2]), '입력·제출 결과');
      assert((await ui.text(r, '.status')).indexOf('찾지 못') === -1, '"찾지 못했어요" 안내가 뜸');
      const st = await t(r); eq(st.wrong, 0, '잘못된 버튼 클릭'); eq(st.accepted, DUMMY2, '프레임워크가 값을 인정하지 않음');
      assertClean(r); await r.ctx.close();
    }
  });

  for (const m of TMODES) {
    await test('(transfer) 선택 입력 클릭 [' + m.name + ']: 입력창·확인 버튼을 찾아 입력+제출 1회, "찾지 못했어요" 없음', async function () {
      const r = await openPage(browser, { store: listStore() });
      await r.goto(url('transfer.it', 'transfer', tq(m, 'manual=1')));
      await r.page.waitForSelector('#dl');
      await r.page.click('#dl');                       // 사용자가 Download all 클릭
      await ui.click(r, '.fab'); await ui.click(r, '.list-sel .pick', 1);   // 팝업이 뜨기 전/도중에 눌러도 기다렸다가 처리
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 9000 });
      await sleep(1600);
      eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY2]), '입력·제출 결과(1회, 올바른 값)');
      assert((await ui.text(r, '.status')).indexOf('찾지 못') === -1, '"찾지 못했어요" 안내가 뜸: ' + (await ui.text(r, '.status')));
      eq((await t(r)).wrong, 0, '잘못된 버튼(닫기/취소/Download all) 클릭');
      eq(await r.page.evaluate(function () { return document.getElementById('it-set-link-password').value; }), '', '숨은 Set password 칸에 값이 입력됨');
      assertClean(r); await r.ctx.close();
    });
  }
  for (const m of TMODES) {
    await test('(transfer) 클립보드 바로 입력 [' + m.name + ']: 공백 제거 후 입력+제출 1회', async function () {
      const r = await openPage(browser, { store: { autofill_dry_run: false, autofill_auto_on: false }, clip: { mode: 'text', text: '  DUMMY_TEST_PW_CLIP \n' } });
      await r.goto(url('transfer.it', 'transfer', tq(m, 'manual=1')));
      await r.page.waitForSelector('#dl');
      await r.page.click('#dl');
      await ui.click(r, '.fab'); await ui.click(r, '.clip');
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 9000 });
      await sleep(1600);
      eq(JSON.stringify(await fxLog(r)), JSON.stringify(['DUMMY_TEST_PW_CLIP']), '입력·제출 결과');
      eq((await t(r)).wrong, 0, '잘못된 버튼 클릭');
      assertClean(r); await r.ctx.close();
    });
  }
  for (const m of TMODES) {
    await test('(transfer) 순차 자동 입력 [' + m.name + ']: 1번 입력·제출 → 입력창이 남아 2번 → 성공(입력창 사라짐)하면 중단', async function () {
      const r = await openPage(browser, { store: seqStore('transfer.it') });
      await r.goto(url('transfer.it', 'transfer', tq(m, 'ok=' + DUMMY2)));
      await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 2; }, null, { timeout: 13000 });
      await sleep(3200);
      eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY, DUMMY2]), '시도 순서/횟수 (3번은 시도하면 안 됨)');
      eq((await deepInfo(r)).length, 0, '성공했는데 입력창이 남아 있음');
      eq((await t(r)).wrong, 0, '잘못된 버튼 클릭');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(transfer) 확인 버튼이 없고 Enter 키로만 제출되는 팝업: 선택 입력 클릭·순차 자동 입력 모두 Enter(keydown/keypress/keyup, keyCode 13)로 제출', async function () {
    let r = await openPage(browser, { store: listStore() });
    await r.goto(url('transfer.it', 'transfer', 'manual=1&enter=1'));
    await r.page.waitForSelector('#dl'); await r.page.click('#dl');
    await ui.click(r, '.fab'); await ui.click(r, '.list-sel .pick', 1);
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 8000 });
    await sleep(800);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY2]), '선택 입력 Enter 제출 결과');
    const k = await r.page.evaluate(function () { return window.__t.keys; });
    eq(JSON.stringify([k.keydown, k.keypress, k.keyup]), JSON.stringify([1, 1, 1]), 'keydown/keypress/keyup 이 한 번씩 전달되어야 함');
    eq(JSON.stringify(k.codes), JSON.stringify([[13, 13]]), 'keyCode/which 가 13 이 아님');
    assertClean(r); await r.ctx.close();
    r = await openPage(browser, { store: seqStore('transfer.it') });
    await r.goto(url('transfer.it', 'transfer', 'enter=1&ok=' + DUMMY2));
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 2; }, null, { timeout: 13000 });
    await sleep(3000);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY, DUMMY2]), '순차 입력 Enter 제출 결과');
    assertClean(r); await r.ctx.close();
  });
  await test('(transfer) Shadow DOM 안의 입력창에도 input 이벤트가 composed 로 전달됨 (문서 쪽 리스너가 받음)', async function () {
    const r = await openPage(browser, { store: listStore() });
    await r.goto(url('transfer.it', 'transfer', 'manual=1&shadow=1'));
    await r.page.waitForSelector('#dl'); await r.page.click('#dl');
    await ui.click(r, '.fab'); await ui.click(r, '.list-sel .pick', 1);
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 8000 });
    eq(await r.page.evaluate(function () { return window.__t.composed === true; }), true, 'input 이벤트가 Shadow DOM 밖으로 전달되지 않음(composed 아님)');
    assertClean(r); await r.ctx.close();
  });
  for (const verifyMs of [2200, 4500]) {
    await test('(transfer) 실제 동작 재현: 비밀번호 검사 중 팝업이 ' + (verifyMs / 1000) + '초간 숨겨졌다가 틀리면 에러와 함께 다시 나타남 → 틀린 1번 뒤 2번을 이어서 시도, 맞으면 사라진 채 유지되어 성공 중단', async function () {
      const r = await openPage(browser, { store: seqStore('transfer.it') });
      await r.goto(url('transfer.it', 'transfer', 'verify=' + verifyMs + '&ok=' + DUMMY2));
      await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 2; }, null, { timeout: 25000 });
      assert(await waitLog(r, '입력창이 다시 나타났습니다', 1000) || r.logs.some(function (l) { return l.indexOf('입력창이 다시 나타났습니다') !== -1; }), '숨겨졌다 다시 나타난 입력창을 "틀림"으로 인식한 로그가 없음');
      assert(await waitLog(r, '사라진 채로 유지되어 성공으로 보고 멈춥니다', 14000), '성공 확정 로그가 없음');
      eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY, DUMMY2]), '시도 순서/횟수 (3번을 시도하면 안 됨)');
      assert(!r.logs.some(function (l) { return l.indexOf('마지막 번호까지') !== -1; }), '성공했는데 마지막 번호 정지 로그가 남');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(transfer) 검사 중 팝업이 숨겨지는 사이트에서 모두 틀리면: 정확히 3번만 시도하고 완전히 멈춤', async function () {
    const r = await openPage(browser, { store: seqStore('transfer.it') });
    await r.goto(url('transfer.it', 'transfer', 'verify=2200&ok=NOPE'));
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 3; }, null, { timeout: 30000 });
    assert(await waitLog(r, '마지막 번호까지 모두 시도했습니다', 12000), '마지막 번호 정지 로그가 없음');
    await sleep(3000);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify(SECRETS3), '시도 순서/횟수');
    assertClean(r); await r.ctx.close();
  });
  // ============ transfer.it: 링크를 열기만 해도 "내용물 보기"를 자동으로 눌러 비밀번호를 푸는 동작 ============
  // (실제 사이트: 링크를 열면 비밀번호 창이 없고, View content/Download all 을 눌러야 창이 뜸 → 사용자가 "내용물 보기"를 눌러야만 풀리던 문제)
  await test('(transfer) 링크만 열면: 자동 실행 ON 일 때 스크립트가 "View content"를 스스로 눌러 팝업을 열고 1번(틀림) → 2번(맞음) 순서로 입력·제출 (Download all 은 누르지 않음)', async function () {
    const r = await openPage(browser, { store: seqStore('transfer.it') });
    await r.goto(url('transfer.it', 'transfer', 'manual=1&ok=' + DUMMY2));
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 2; }, null, { timeout: 16000 });
    await sleep(2500);
    const st = await t(r);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY, DUMMY2]), '시도 순서/횟수');
    eq(st.autoOpened, 1, '스크립트가 View content 를 누른 횟수'); eq(st.userOpened || 0, 0, '사용자 클릭이 섞임(테스트 점검)');
    eq(st.wrong, 0, 'Download all/닫기 등 잘못된 버튼이 눌림');
    assert(r.logs.some(function (l) { return l.indexOf('비밀번호 창을 열기 위해 버튼을 눌렀습니다') !== -1; }), '열기 로그가 없음');
    assertClean(r); await r.ctx.close();
  });
  for (const v of [
    { name: '한국어 글자 + 클래스(내용물 보기)', q: 'ko=1' },
    { name: '한국어 글자만(클래스 없음)', q: 'ko=1&noclass=1' },
    { name: '영어 글자만(클래스 없음)', q: 'noclass=1' },
    { name: '팝업이 1.5초 뒤에 늦게 뜸', q: 'lateopen=1500' },
    { name: '입력창이 Shadow DOM 안', q: 'shadow=1' }
  ]) {
    await test('(transfer) 열기 버튼 자동 클릭 [' + v.name + ']: 버튼을 찾아 눌러 팝업을 열고 입력·제출', async function () {
      const r = await openPage(browser, { store: seqStore('transfer.it') });
      await r.goto(url('transfer.it', 'transfer', 'manual=1&ok=' + DUMMY + '&' + v.q));
      await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 1; }, null, { timeout: 14000 });
      await sleep(2000);
      eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY]), '입력·제출 결과');
      eq((await t(r)).autoOpened, 1, '열기 버튼을 누른 횟수'); eq((await t(r)).wrong, 0, '잘못된 버튼 클릭');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(transfer) 테스트 모드: "내용물 보기" 버튼에 초록 테두리만 표시하고 누르지 않음 (팝업·입력·제출 없음)', async function () {
    const r = await openPage(browser, { store: seqStore('transfer.it', { autofill_dry_run: true }) });
    await r.goto(url('transfer.it', 'transfer', 'manual=1'));
    await r.page.waitForFunction(function () { return getComputedStyle(document.getElementById('vc')).borderTopColor === 'rgb(0, 200, 83)'; }, null, { timeout: 8000 });
    await sleep(2500);
    const st = await t(r);
    eq(st.autoOpened || 0, 0, '테스트 모드인데 버튼을 눌렀음'); eq(st.submits, 0, '제출됨'); eq(await r.page.$('#pw'), null, '팝업이 열림');
    assert(r.logs.some(function (l) { return l.indexOf('자동으로 누를 버튼을 감지했습니다') !== -1; }), '감지 로그가 없음');
    eq(await r.page.$eval('#dl', function (e) { return getComputedStyle(e).borderTopColor !== 'rgb(0, 200, 83)'; }), true, 'Download all 에 초록 테두리가 표시됨');
    assertClean(r); await r.ctx.close();
  });
  await test('(transfer) 자동 실행 OFF 이거나 자동 입력 목록이 비어 있으면 열기 버튼을 누르지 않음', async function () {
    for (const store of [autoStore('transfer.it'), seqStore('transfer.it', { 'autofill_auto_list:transfer.it': [] })]) {
      const r = await openPage(browser, { store: store });
      await r.goto(url('transfer.it', 'transfer', 'manual=1'));
      await sleep(3500);
      eq((await t(r)).autoOpened || 0, 0, '조건이 안 맞는데 버튼을 눌렀음'); eq(await r.page.$('#pw'), null, '팝업이 열림');
      assertClean(r); await r.ctx.close();
    }
  });
  await test('(transfer) 테스트 모드 ON + 자동 실행 OFF: 열기 버튼에 초록 테두리도 표시하지 않음 (예정 동작이 없으므로)', async function () {
    const r = await openPage(browser, { store: autoStore('transfer.it', { autofill_dry_run: true, autofill_auto_on: false }) });
    await r.goto(url('transfer.it', 'transfer', 'manual=1'));
    await r.page.waitForSelector('#vc');
    await sleep(3000);
    eq(await r.page.$eval('#vc', function (e) { return getComputedStyle(e).borderTopColor === 'rgb(0, 200, 83)'; }), false, '자동 실행 OFF 인데 열기 버튼에 초록 테두리가 표시됨');
    eq((await t(r)).autoOpened || 0, 0, '버튼을 눌렀음');
    assertClean(r); await r.ctx.close();
  });
  await test('(transfer) 이미 모든 번호를 시도한 주소(기록 있음)에서는 열기 버튼을 다시 누르지 않음', async function () {
    const r = await openPage(browser, { store: seqStore('transfer.it') });
    await r.page.addInitScript(function (a) { if (!sessionStorage.getItem(a.k)) { sessionStorage.setItem(a.k, JSON.stringify({ n: a.n, t: Date.now() })); } }, { k: 'autofill_seq:/f/transfer?manual=1', n: 3 });
    await r.goto(url('transfer.it', 'transfer', 'manual=1'));
    await sleep(3500);
    eq((await t(r)).autoOpened || 0, 0, '이미 다 시도했는데 버튼을 눌렀음'); eq((await fxLog(r)).length, 0, '입력됨');
    assertClean(r); await r.ctx.close();
  });
  await test('(transfer) 버튼을 눌러도 팝업이 안 뜨는 경우: 같은 주소에서 최대 2번(처음 + 6초 뒤)만 누르고 멈춤 (무한 반복 없음)', async function () {
    const r = await openPage(browser, { store: seqStore('transfer.it') });
    await r.goto(url('transfer.it', 'transfer', 'manual=1&openfail=1'));
    await r.page.waitForFunction(function () { return (window.__t.autoOpened || 0) >= 1; }, null, { timeout: 8000 });
    eq((await t(r)).autoOpened, 1, '처음 누른 횟수');
    await sleep(4000); eq((await t(r)).autoOpened, 1, '6초 전에 다시 눌렀음');
    await r.page.waitForFunction(function () { return (window.__t.autoOpened || 0) >= 2; }, null, { timeout: 8000 });
    await sleep(9000);
    eq((await t(r)).autoOpened, 2, '2번을 넘겨 계속 눌렀음');
    assertClean(r); await r.ctx.close();
  });
  await test('(transfer) 직접 클릭 경로: 비밀번호 창이 없을 때 선택 입력 항목을 누르면 잠시 뒤 "내용물 보기"를 눌러 창을 열고 입력·제출 (자동 실행 OFF 여도)', async function () {
    const r = await openPage(browser, { store: listStore() });
    await r.goto(url('transfer.it', 'transfer', 'manual=1'));
    await r.page.waitForSelector('#vc');
    await sleep(1200);
    eq((await t(r)).autoOpened || 0, 0, '자동 실행 OFF 인데 로드 때 눌렀음');
    await ui.click(r, '.fab'); await ui.click(r, '.list-sel .pick', 1);
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 12000 });
    await sleep(1200);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY2]), '입력·제출 결과');
    eq((await t(r)).autoOpened, 1, '열기 버튼을 누른 횟수'); eq((await t(r)).wrong, 0, '잘못된 버튼 클릭');
    assert((await ui.text(r, '.status')).indexOf('찾지 못') === -1, '"찾지 못했어요" 안내가 뜸');
    assertClean(r); await r.ctx.close();
  });
  await test('(transfer) 직접 클릭 경로 + 테스트 모드: 열기 버튼을 누르지 않음', async function () {
    const r = await openPage(browser, { store: listStore({ autofill_dry_run: true }) });
    await r.goto(url('transfer.it', 'transfer', 'manual=1'));
    await r.page.waitForSelector('#vc');
    await ui.click(r, '.fab'); await ui.click(r, '.list-sel .pick', 0);
    await sleep(4000);
    eq((await t(r)).autoOpened || 0, 0, '테스트 모드인데 버튼을 눌렀음'); eq((await t(r)).submits, 0, '제출됨');
    assertClean(r); await r.ctx.close();
  });

  await test('(transfer) 사용자가 나중에(5초 뒤) Download all 을 눌러도 자동 입력이 계속 기다렸다가 동작 (감시 10분)', async function () {
    const r = await openPage(browser, { store: seqStore('transfer.it') });
    await r.goto(url('transfer.it', 'transfer', 'manual=1&noview=1&ok=' + DUMMY));
    await r.page.waitForSelector('#dl');
    await sleep(5000);
    eq((await fxLog(r)).length, 0, '팝업이 뜨기 전에 입력됨');
    await r.page.click('#dl');
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 1; }, null, { timeout: 9000 });
    await sleep(2500);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY]), '시도 순서/횟수');
    assertClean(r); await r.ctx.close();
  });
  await test('(transfer) 테스트 모드: Shadow DOM / iframe / type=text 팝업에서도 초록 테두리만 (입력·제출 없음)', async function () {
    for (const q of ['shadow=1', 'iframe=1', 'typetext=1&eye=1']) {
      const r = await openPage(browser, { store: seqStore('transfer.it', { autofill_dry_run: true }) });
      await r.goto(url('transfer.it', 'transfer', q));
      await r.page.waitForFunction(function () {
        function find(root) { var e = root.querySelector('#pw'); if (e) { return e; } var all = root.querySelectorAll('*'); for (var i = 0; i < all.length; i++) { var x = all[i]; if (x.shadowRoot && !x.hasAttribute('data-autofill-host')) { var f = find(x.shadowRoot); if (f) { return f; } } if (x.tagName === 'IFRAME' && x.contentDocument) { var g = find(x.contentDocument); if (g) { return g; } } } return null; }
        var e = find(document); return e && (e.ownerDocument.defaultView || window).getComputedStyle(e).borderTopColor === 'rgb(0, 200, 83)';
      }, null, { timeout: 8000 });
      await sleep(1500);
      eq((await deepInfo(r))[0].value, '', q + ': 테스트 모드인데 입력됨'); eq((await t(r)).submits, 0, q + ': 테스트 모드인데 제출됨');
      assert(r.logs.some(function (l) { return l.indexOf('1번 → 2번 → 3번') !== -1; }), q + ': 예정 순서 로그가 없음');
      assertClean(r); await r.ctx.close();
    }
  });

  // ---- 우리 패널의 입력칸을 사이트 비밀번호 창으로 잘못 잡지 않음 (패널을 일부러 open Shadow DOM 으로 만들어도) ----
  for (const openShadow of [false, true]) {
    for (const [host, fx, q, tweak] of [['transfer.it', 'transfer', 'manual=1&noview=1', 'name'], ['mypikpak.com', 'mypikpak', 'delay=60000', 'placeholder']]) {
      await test('(transfer) 우리 패널 입력칸을 웹페이지 비밀번호 창으로 잘못 잡지 않음 [' + host + ', 패널 Shadow DOM ' + (openShadow ? 'open(최악의 경우)' : 'closed') + ']', async function () {
        const r = await openPage(browser, { store: listStore(), openShadow: openShadow });
        await r.goto(url(host, fx, q));
        await r.page.waitForSelector('[data-autofill-host]', { state: 'attached' });
        await ui.click(r, '.fab');
        // 우리 패널의 입력칸이 사이트 규칙의 선택자와 "똑같이 보이도록" 일부러 속성을 바꿉니다.
        await r.page.evaluate(function (a) {
          Array.prototype.forEach.call(window.__shadows[0].querySelectorAll('input[type=text]'), function (e) { if (a === 'name') { e.setAttribute('name', 'msg-dialog-input'); } else { e.setAttribute('placeholder', 'Please enter the password'); } });
        }, tweak);
        await ui.click(r, '.list-sel .pick', 0);
        await sleep(7500);
        assert((await ui.text(r, '.status')).indexOf('찾지 못') !== -1, '사이트에 입력창이 없는데 패널 입력칸을 잡았음(안내 없음): ' + (await ui.text(r, '.status')));
        eq(await ui.val(r, '.sel-secret'), '', '패널 입력칸에 값이 입력됨'); eq(await ui.val(r, '.auto-secret'), '', '패널 입력칸에 값이 입력됨');
        eq((await t(r)).submits, 0, '제출됨');
        assert((await ui.css(r, '.sel-secret', 'borderTopColor')) !== 'rgb(0, 200, 83)', '패널 입력칸에 초록 테두리가 표시됨');
        // 자동 감시(테스트 모드)도 패널 입력칸을 잡지 않음
        await ui.click(r, '.c-dry');
        await sleep(1500);
        assert((await ui.css(r, '.sel-secret', 'borderTopColor')) !== 'rgb(0, 200, 83)', '테스트 모드가 패널 입력칸을 감지함');
        assertClean(r); await r.ctx.close();
      });
    }
  }

  // ============ 팍팍(mypikpak): 화면 언어와 무관한 탐색 + 서버 렌더링 후 화면 다시 붙이기(hydration) 대응 ============
  // (실제 원인: 한국어 화면에서 안내 글자가 "비밀번호를 입력해주세요" 인데 영어 글자("password")로만 찾았고, 일찍 넣은 값이 화면 다시 붙이기로 지워짐)
  const PLANGS = [{ k: 'ko', n: '한국어' }, { k: 'ja', n: '일본어' }, { k: 'zh', n: '중국어' }, { k: 'en', n: '영어' }];
  const pwaitInput = function (r) { return r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && !e.disabled && e.getClientRects().length > 0; }, null, { timeout: 8000 }); };
  for (const l of PLANGS) {
    await test('(팍팍) 선택 입력 클릭 [' + l.n + ' 화면]: 입력창·확인 버튼을 찾아 입력+제출 1회, "찾지 못했어요" 없음, 쿠키/로그인 버튼은 누르지 않음', async function () {
      const r = await openPage(browser, { store: listStore() });
      await r.goto(url('mypikpak.com', 'mypikpak', 'lang=' + l.k));
      await pwaitInput(r);
      await ui.click(r, '.fab'); await ui.click(r, '.list-sel .pick', 1);
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 8000 });
      await sleep(1200);
      eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY2]), '입력·제출 결과');
      assert((await ui.text(r, '.status')).indexOf('찾지 못') === -1, '"찾지 못했어요" 안내가 뜸');
      eq((await t(r)).wrong, 0, '쿠키/로그인 등 잘못된 버튼 클릭');
      assertClean(r); await r.ctx.close();
    });
  }
  for (const l of PLANGS) {
    await test('(팍팍) 클립보드 바로 입력 [' + l.n + ' 화면]: 공백 제거 후 입력+제출 1회', async function () {
      const r = await openPage(browser, { store: { autofill_dry_run: false, autofill_auto_on: false }, clip: { mode: 'text', text: '  DUMMY_TEST_PW_CLIP \n' } });
      await r.goto(url('mypikpak.com', 'mypikpak', 'lang=' + l.k));
      await pwaitInput(r);
      await ui.click(r, '.fab'); await ui.click(r, '.clip');
      await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 8000 });
      await sleep(1000);
      eq(JSON.stringify(await fxLog(r)), JSON.stringify(['DUMMY_TEST_PW_CLIP']), '입력·제출 결과');
      eq((await t(r)).wrong, 0, '잘못된 버튼 클릭');
      assertClean(r); await r.ctx.close();
    });
  }
  for (const l of PLANGS) {
    await test('(팍팍) 순차 자동 입력 [' + l.n + ' 화면]: 1번(틀림) → 입력창이 남아 2번(맞음) → 입력창이 사라지면 성공 중단', async function () {
      const r = await openPage(browser, { store: seqStore('mypikpak.com') });
      await r.goto(url('mypikpak.com', 'mypikpak', 'lang=' + l.k + '&ok=' + DUMMY2));
      await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 2; }, null, { timeout: 20000 });
      await sleep(3500);
      eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY, DUMMY2]), '시도 순서/횟수');
      eq(await r.page.$('#pw'), null, '성공했는데 입력창이 남아 있음'); eq((await t(r)).wrong, 0, '잘못된 버튼 클릭');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(팍팍) 자동 입력은 페이지가 뜬 뒤 3.5초가 지나서 시작 (그 전에는 입력하지 않음)', async function () {
    const r = await openPage(browser, { store: seqStore('mypikpak.com') });
    await r.goto(url('mypikpak.com', 'mypikpak', 'lang=ko&ok=' + DUMMY));
    await pwaitInput(r);
    await sleep(1200);
    eq((await fxLog(r)).length, 0, '너무 일찍 입력됨'); eq(await r.page.evaluate(function () { return document.getElementById('pw').value; }), '', '너무 일찍 값이 들어감');
    await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 1; }, null, { timeout: 10000 });
    eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY]), '입력·제출 결과');
    assertClean(r); await r.ctx.close();
  });
  for (const hy of [2500, 5000]) {
    await test('(팍팍) 화면 다시 붙이기(hydration, ' + (hy / 1000) + '초 뒤)로 값이 지워져도 자동 입력이 값을 다시 넣어 확인 버튼을 켜고 정확한 값으로 제출', async function () {
      const r = await openPage(browser, { store: seqStore('mypikpak.com') });
      await r.goto(url('mypikpak.com', 'mypikpak', 'lang=ko&hydrate=' + hy + '&ok=' + DUMMY2));
      await r.page.waitForFunction(function () { return JSON.parse(sessionStorage.getItem('__fx_submits') || '[]').length >= 2; }, null, { timeout: 25000 });
      await sleep(3500);
      eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY, DUMMY2]), '제출 순간의 값이 올바르지 않음(빈 값이 제출됨)');
      eq(await r.page.evaluate(function () { return window.__t.hydrated === true; }), true, '화면 다시 붙이기가 일어나지 않음(테스트 장치 점검)');
      assertClean(r); await r.ctx.close();
    });
  }
  await test('(팍팍) 직접 클릭이 화면 다시 붙이기 전(1초)에 일어나도: 지워진 값을 다시 넣고 확인 버튼이 켜진 뒤 제출', async function () {
    const r = await openPage(browser, { store: listStore() });
    await r.goto(url('mypikpak.com', 'mypikpak', 'lang=ko&hydrate=2500'));
    await pwaitInput(r);
    await ui.click(r, '.fab'); await ui.click(r, '.list-sel .pick', 1);
    await r.page.waitForFunction(function () { return window.__t.submits >= 1; }, null, { timeout: 10000 });
    await sleep(800);
    eq(JSON.stringify(await fxLog(r)), JSON.stringify([DUMMY2]), '제출 순간의 값');
    assertClean(r); await r.ctx.close();
  });
  await test('(팍팍) 테스트 모드: 한국어 화면에서도 입력창에 초록 테두리만 (기다리지 않고 바로, 입력·제출 없음)', async function () {
    const r = await openPage(browser, { store: seqStore('mypikpak.com', { autofill_dry_run: true }) });
    await r.goto(url('mypikpak.com', 'mypikpak', 'lang=ko'));
    await r.page.waitForFunction(function () { var e = document.getElementById('pw'); return e && getComputedStyle(e).borderTopColor === 'rgb(0, 200, 83)'; }, null, { timeout: 3000 });
    await sleep(1500);
    eq(await r.page.evaluate(function () { return document.getElementById('pw').value; }), '', '테스트 모드인데 입력됨'); eq((await t(r)).submits, 0, '제출됨');
    assert(r.logs.some(function (l) { return l.indexOf('1번 → 2번 → 3번') !== -1; }), '예정 순서 로그가 없음');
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
