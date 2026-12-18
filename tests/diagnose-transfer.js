// [임시 진단 도구] 실제 transfer.it 페이지를 열어, 비밀번호 창이 뜬 뒤의 "실제 DOM 구조"를 출력합니다.
// 사용법: node tests/diagnose-transfer.js <URL> [누를 버튼 글자]   (autofill.user.js 와 무관, 본체에는 영향 없음)
// - 일반 DOM / 열린 Shadow DOM / 동일 출처 iframe 을 모두 훑어서 입력창·버튼을 찾습니다.
// - 다운로드는 받지 않도록 차단합니다. 비밀번호는 입력하지 않습니다.
'use strict';
const { chromium } = require('playwright');
const url = process.argv[2];
const clickText = process.argv[3] || 'Download all';

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ acceptDownloads: false, viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const samples = [];
  async function snapshot(label) {
    const info = await page.evaluate(function () {
      // 열린 Shadow DOM 과 동일 출처 iframe 까지 재귀적으로 입력창을 모읍니다.
      var found = [];
      function walk(root, path) {
        var inputs = root.querySelectorAll ? root.querySelectorAll('input') : [];
        Array.prototype.forEach.call(inputs, function (e) {
          var cs = getComputedStyle(e), r = e.getBoundingClientRect();
          var cur = e, fixedAnc = false, depth = 0, anc = [];
          while (cur && depth < 8) { var c = cur.nodeType === 1 ? getComputedStyle(cur) : null; if (c && c.position === 'fixed') { fixedAnc = true; } if (cur.nodeType === 1) { anc.push(cur.tagName.toLowerCase() + (cur.id ? '#' + cur.id : '') + (typeof cur.className === 'string' && cur.className ? '.' + cur.className.split(' ')[0] : '')); } cur = cur.parentNode || cur.host; depth++; }
          var clone = e.cloneNode(false); clone.removeAttribute('value');
          found.push({ path: path, html: clone.outerHTML.slice(0, 260), type: e.type, visibleByRects: e.getClientRects().length > 0, offsetParentNull: e.offsetParent === null, display: cs.display, visibility: cs.visibility, opacity: cs.opacity, w: Math.round(r.width), h: Math.round(r.height), disabled: e.disabled, readOnly: e.readOnly, hasForm: !!e.form, fixedAncestor: fixedAnc, ancestors: anc.slice(0, 6) });
        });
        Array.prototype.forEach.call(root.querySelectorAll ? root.querySelectorAll('*') : [], function (el) {
          if (el.shadowRoot) { walk(el.shadowRoot, path + ' > #shadow(' + el.tagName.toLowerCase() + ')'); }
          if (el.tagName === 'IFRAME') { try { if (el.contentDocument) { walk(el.contentDocument, path + ' > iframe[' + (el.src || el.id || '') + ']'); } else { found.push({ path: path, note: 'iframe(접근 불가)', src: el.src }); } } catch (x) { found.push({ path: path, note: 'iframe(다른 출처)', src: el.src }); } }
        });
      }
      walk(document, 'document');
      var passwordish = found.filter(function (f) { return f.html && /pass/i.test(f.html + f.type); });
      var dialog = document.querySelector('.it-dialog, [role=dialog], dialog');
      return { passwordish: passwordish, dialogHtml: dialog ? dialog.outerHTML.replace(/\s+/g, ' ').replace(/ class="[^"]{60,}"/g, ' class="…"').slice(0, 1800) : null, shadowHosts: Array.prototype.filter.call(document.querySelectorAll('*'), function (e) { return e.shadowRoot; }).map(function (e) { return e.tagName.toLowerCase(); }), iframes: document.querySelectorAll('iframe').length, totalInputs: found.length };
    });
    samples.push({ label: label, info: info });
  }
  await page.waitForTimeout(4000);
  await snapshot('페이지 로드 4초 후 (버튼 누르기 전)');
  await page.getByText(clickText, { exact: true }).first().click({ timeout: 8000 }).catch(function (e) { console.log('버튼 클릭 실패:', e.message.split('\n')[0]); });
  for (const ms of [300, 1500, 4000]) { await page.waitForTimeout(ms === 300 ? 300 : ms === 1500 ? 1200 : 2500); await snapshot('버튼 클릭 ' + ms + 'ms 후'); }
  console.log(JSON.stringify(samples, null, 1));
  await browser.close();
})();
