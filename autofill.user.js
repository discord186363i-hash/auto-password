// ==UserScript==
// @name         자동 비밀번호 입력 (kio.ac / transfer.it / workupload.com / mypikpak.com)
// @namespace    local.auto-password
// @version      1.0.0
// @description  지정된 4개 사이트의 비밀번호 입력창에 저장된 비밀번호를 자동으로 입력합니다. 외부 통신 없음.
// @match        https://kio.ac/*
// @match        https://transfer.it/*
// @match        https://workupload.com/*
// @match        https://mypikpak.com/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

// ─────────────────────────────────────────────────────────────
// 이 스크립트가 하는 일 (요약)
//  1) 허용된 4개 사이트인지 한 번 더 확인합니다. (아니면 아무것도 안 하고 종료)
//  2) 템퍼몽키 메뉴에 "비밀번호 설정 / 삭제 / 테스트 모드 전환" 3개를 등록합니다.
//  3) 비밀번호 입력창을 찾습니다. 늦게 나타나는 입력창은 MutationObserver 로 기다립니다.
//  4) 테스트 모드(기본값 ON): 초록 테두리 + 콘솔 로그만 남기고 아무것도 입력하지 않습니다.
//     일반 모드(OFF): 비밀번호를 입력하고 제출 버튼을 딱 1번 누릅니다.
//  ※ 비밀번호는 코드에 적혀 있지 않고, 브라우저 내부 저장소(GM_setValue)에만 저장됩니다.
//  ※ 비밀번호는 콘솔 로그/알림창에 절대 출력하지 않습니다.
// ─────────────────────────────────────────────────────────────

(function () {
  'use strict';

  // ===== 설정값 (필요할 때만 수정하세요) =====

  // 이 스크립트가 동작해도 되는 사이트 목록입니다. (@match 와 반드시 같아야 합니다)
  const ALLOWED_HOSTS = ['kio.ac', 'transfer.it', 'workupload.com', 'mypikpak.com'];

  // 사이트마다 입력창/제출 버튼 생김새가 달라서, 확인된 구조를 사이트별로 적어 둡니다.
  //  - inputSelector : 비밀번호 입력창을 찾는 CSS 선택자
  //  - submitSelector: 제출 버튼을 찾는 CSS 선택자 ('' 이면 일반적인 버튼 규칙 사용)
  //  - submitText    : 버튼 글자로 찾을 때 쓰는 글자 목록 (비어 있으면 사용 안 함)
  //  - allowNewPassword: true 면 autocomplete="new-password" 입력창도 허용 (이 사이트 비밀번호 창이 그렇게 만들어져 있을 때만)
  //  - watchLimitMs  : 입력창이 나타나기를 기다리는 최대 시간(ms). 사용자가 버튼을 눌러야 창이 뜨는 사이트는 길게 잡음
  const SITE_RULES = {
    'kio.ac': { inputSelector: 'input[type="password"]', submitSelector: 'button[data-submit="true"]', submitText: [], allowNewPassword: false, watchLimitMs: 60000 },
    // transfer.it: "Download all" 을 누르면 뜨는 팝업의 입력창(msg-dialog-input)과 확인(OK) 버튼.
    // 업로드 화면에 숨어 있는 "Set password" 입력창은 이름이 달라서 일부러 제외됩니다.
    'transfer.it': {
      inputSelector: 'input[type="password"][name="msg-dialog-input"]',
      submitSelector: 'button.js-positive-btn',
      submitText: [],
      allowNewPassword: true,
      watchLimitMs: 600000
    },
    'workupload.com': { inputSelector: 'input[type="password"]', submitSelector: 'button[type="submit"]', submitText: [], allowNewPassword: false, watchLimitMs: 60000 },
    // mypikpak 은 비밀번호 칸이 일반 글자 칸(type="text")이라서 placeholder 글자로 찾습니다.
    'mypikpak.com': {
      inputSelector: 'input[type="password"], input[type="text"][placeholder*="password" i]',
      submitSelector: '',
      submitText: ['View File(s)'],
      allowNewPassword: false,
      watchLimitMs: 60000
    }
  };

  // 브라우저 내부 저장소에 쓰는 이름표(키)입니다.
  const KEY_PASSWORD_PREFIX = 'autofill_password:'; // 사이트별 비밀번호 (뒤에 사이트 주소가 붙음)
  const KEY_DRY_RUN = 'autofill_dry_run';   // 테스트 모드 ON/OFF (저장된 값이 없으면 ON)

  const LOG_PREFIX = '[자동입력]';       // 콘솔 로그 맨 앞에 붙는 말머리
  const SUBMIT_DELAY_MS = 300;           // 입력 후 제출 버튼을 누르기 전 기다리는 시간(0.3초)
  const SUBMIT_MAX_TRIES = 5;            // 제출 버튼이 비활성일 때 다시 확인하는 최대 횟수
  const RETRY_GUARD_MS = 30000;          // 같은 주소에서 30초 안에 다시 자동 입력하지 않음
  const GUARD_KEY_PREFIX = 'autofill_guard:'; // 새로고침 반복 입력 방지용 표시 이름

  // ===== 1. 도메인 검사 =====

  // 지금 접속한 주소(hostname)가 허용 목록에 "정확히" 있는지 확인합니다.
  // (예: evil-kio.ac, www.kio.ac, kio.ac.evil.com 은 모두 불허)
  function isAllowedHost(hostname) {
    return ALLOWED_HOSTS.indexOf(hostname) !== -1;
  }

  // [보안 장치] 이 줄이 두 번째 도메인 잠금입니다. (첫 번째 잠금은 맨 위 @match)
  // 허용된 사이트가 아니거나 https 가 아니면 여기서 바로 끝냅니다.
  if (!isAllowedHost(location.hostname) || location.protocol !== 'https:') {
    return;
  }

  // ===== 2. 상태 변수 =====

  let finished = false;       // true 가 되면 더 이상 아무것도 하지 않음 (1회 실행 안전장치)
  let observer = null;        // 화면 변화를 지켜보는 감시자(MutationObserver)
  let scanTimer = null;       // 너무 자주 검사하지 않도록 쓰는 타이머
  let watchTimer = null;      // 감시 제한 시간 타이머
  const processed = new WeakSet(); // 이미 처리한 입력창 목록

  // ===== 3. 로그 / 표시 도우미 =====

  // 콘솔에 로그를 남깁니다. (비밀번호는 절대 넘기지 않습니다)
  function log(message) {
    console.log(LOG_PREFIX, message);
  }

  // 입력창을 사람이 알아보기 쉬운 짧은 설명(태그, id, name)으로 바꿉니다. 값은 포함하지 않습니다.
  function describeElement(el) {
    let text = el.tagName.toLowerCase();
    if (el.id) { text += '#' + el.id; }
    if (el.getAttribute('name')) { text += '[name=' + el.getAttribute('name') + ']'; }
    return text;
  }

  // 테스트 모드에서 감지된 입력창에 초록색 테두리를 표시합니다.
  function highlightInput(el) {
    el.style.setProperty('border', '3px solid #00c853', 'important');
    el.style.setProperty('outline', '2px solid #00c853', 'important');
  }

  // ===== 4. 저장소(메뉴) 관련 =====

  // 지금 사이트 전용 비밀번호 저장 이름표를 만듭니다. (예: autofill_password:kio.ac)
  function passwordKey() {
    return KEY_PASSWORD_PREFIX + location.hostname;
  }

  // 지금 사이트의 규칙(입력창/버튼 찾는 방법)을 돌려줍니다.
  function currentRule() {
    return SITE_RULES[location.hostname];
  }

  // 테스트 모드가 켜져 있는지 확인합니다. (저장된 값이 없으면 안전하게 ON)
  function isDryRun() {
    return GM_getValue(KEY_DRY_RUN, true) !== false;
  }

  // 메뉴 "비밀번호 설정/변경": 입력창을 띄워 비밀번호를 받아 브라우저 내부에만 저장합니다.
  function setPasswordFromMenu() {
    const typed = window.prompt(location.hostname + ' 에서 쓸 비밀번호를 입력하세요. (이 사이트 전용, 이 브라우저 안에만 저장됩니다)');
    if (typed === null) { return; }          // 취소를 누르면 아무것도 바꾸지 않음
    if (typed === '') {
      window.alert('빈 비밀번호는 저장할 수 없습니다.');
      return;
    }
    GM_setValue(passwordKey(), typed);
    window.alert('비밀번호를 저장했습니다.');
  }

  // 메뉴 "비밀번호 삭제": 저장된 비밀번호를 지웁니다.
  function clearPasswordFromMenu() {
    GM_setValue(passwordKey(), '');
    window.alert(location.hostname + ' 의 저장된 비밀번호를 삭제했습니다.');
  }

  // 메뉴 "테스트 모드 ON/OFF 전환": 현재 상태를 반대로 바꿉니다.
  function toggleDryRunFromMenu() {
    const next = !isDryRun();
    GM_setValue(KEY_DRY_RUN, next);
    window.alert('테스트 모드를 ' + (next ? 'ON' : 'OFF') + ' 으로 바꿨습니다. 페이지를 새로고침하면 적용됩니다.');
  }

  // 템퍼몽키 아이콘 메뉴에 3개 항목을 등록합니다.
  function registerMenus() {
    GM_registerMenuCommand('비밀번호 설정/변경 (' + location.hostname + ')', setPasswordFromMenu);
    GM_registerMenuCommand('비밀번호 삭제 (' + location.hostname + ')', clearPasswordFromMenu);
    GM_registerMenuCommand('테스트 모드 ON/OFF 전환 (현재: ' + (isDryRun() ? 'ON' : 'OFF') + ')', toggleDryRunFromMenu);
  }

  // ===== 5. 새로고침 반복 입력 방지 =====

  // 같은 주소에서 방금(30초 안에) 이미 입력했는지 확인합니다.
  // 비밀번호가 틀려서 페이지가 새로고침되어도 계속 재시도하지 않게 막는 장치입니다.
  function recentlyFilled() {
    try {
      const saved = Number(window.sessionStorage.getItem(GUARD_KEY_PREFIX + location.pathname + location.search));
      return saved > 0 && Date.now() - saved < RETRY_GUARD_MS;
    } catch (e) {
      return false;
    }
  }

  // "이 주소에서 방금 입력했음" 이라고 현재 시각을 기록합니다.
  function markFilled() {
    try {
      window.sessionStorage.setItem(GUARD_KEY_PREFIX + location.pathname + location.search, String(Date.now()));
    } catch (e) {
      // 저장이 막혀 있어도 동작에는 문제 없으므로 무시합니다.
    }
  }

  // ===== 6. 입력창 찾기 =====

  // 입력창이 실제로 화면에 보이는지 확인합니다. (숨겨진 가짜 입력창 제외)
  function isVisible(el) {
    if (!el.isConnected) { return false; }
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') { return false; }
    return el.getClientRects().length > 0;
  }

  // "계정 로그인/회원가입 폼"처럼 보이는지 확인합니다.
  // 공유 링크용 비밀번호를 계정 로그인 창에 잘못 넣어 로그인 실패·계정 잠김이 생기는 것을 막기 위한 안전장치입니다.
  // (같은 폼 안에 이메일/아이디 입력칸이 보이거나, 새 비밀번호 입력칸이면 로그인·가입 폼으로 판단)
  function looksLikeAccountForm(el) {
    const auto = (el.getAttribute('autocomplete') || '').toLowerCase();
    // (사이트 규칙에서 허용한 경우는 예외로 통과)
    if (auto.indexOf('new-password') !== -1 && !currentRule().allowNewPassword) { return true; }
    if (!el.form) { return false; }
    const others = el.form.querySelectorAll('input[type="email"], input[type="text"], input[type="tel"], input:not([type])');
    for (let i = 0; i < others.length; i++) {
      if (isVisible(others[i])) { return true; }
    }
    return false;
  }

  // 입력창이 지금 사용 가능한 상태인지 확인합니다. (비활성/읽기전용/이미 처리됨/로그인 폼 제외)
  function isUsable(el) {
    return !el.disabled && !el.readOnly && !processed.has(el) && isVisible(el) && !looksLikeAccountForm(el);
  }

  // 페이지에서 사용 가능한 첫 번째 비밀번호 입력창을 찾습니다. 없으면 null.
  function findPasswordInput() {
    // type="password" 인 모든 입력창을 모은 뒤, 사용 가능한 첫 번째만 고릅니다.
    const list = document.querySelectorAll(currentRule().inputSelector);
    for (let i = 0; i < list.length; i++) {
      if (isUsable(list[i])) { return list[i]; }
    }
    return null;
  }

  // 비밀번호 입력창 근처의 "제출 버튼"을 찾습니다. 못 찾으면 null.
  // 사이트별 규칙(선택자/버튼 글자)이 있으면 그것만 사용해서, 닫기 버튼 같은 엉뚱한 버튼을 누르지 않게 합니다.
  function findSubmitButton(input) {
    // 이 사이트에 맞는 규칙을 가져옵니다.
    const rule = currentRule();
    // 사이트별 전용 규칙이 있는지 여부 (있으면 더 엄격하게 찾음)
    const hasSpecificRule = !!rule.submitSelector || rule.submitText.length > 0;
    const genericSelector = 'button[type="submit"], input[type="submit"], button:not([type]), [role="button"]';
    const selector = rule.submitSelector || genericSelector;
    // 입력창이 <form> 안에 있으면 그 form 안에서만, 아니면 부모 방향으로 올라가며(규칙이 있으면 최대 8단계, 없으면 5단계) 찾습니다.
    const maxDepth = hasSpecificRule ? 8 : 5;
    // 시작 위치: form 이 있으면 form, 없으면 입력창의 바로 윗 칸
    let node = input.form ? input.form : input.parentElement;
    for (let depth = 0; node && depth < maxDepth; depth++) {
      // 현재 영역에서 버튼을 찾아보고, 찾으면 바로 돌려줍니다.
      const found = pickButton(node, selector, rule.submitText, hasSpecificRule && !rule.submitSelector);
      if (found) { return found; }
      if (input.form) { break; }
      node = node.parentElement;
    }
    return null;
  }

  // 한 영역(scope) 안에서 버튼 하나를 고릅니다.
  // 글자 목록(texts)이 있으면 그 글자를 가진 버튼을 찾고, 없으면 선택자(selector)에 맞는 첫 버튼을 고릅니다.
  function pickButton(scope, selector, texts, textOnly) {
    if (texts.length > 0) {
      // 눌릴 수 있는 모든 버튼 후보를 모읍니다.
      const all = scope.querySelectorAll('button, [role="button"], input[type="submit"]');
      for (let i = 0; i < all.length; i++) {
        const label = (all[i].textContent || all[i].value || '').trim().toLowerCase();
        for (let j = 0; j < texts.length; j++) {
          if (label === texts[j].toLowerCase()) { return all[i]; }
        }
      }
      // 글자로만 찾기로 한 사이트에서 못 찾았다면, 엉뚱한 버튼을 누르지 않도록 포기합니다.
      if (textOnly) { return null; }
    }
    return scope.querySelector(selector);
  }

  // ===== 7. 값 입력 / 제출 =====

  // React/Vue 같은 프레임워크도 값이 바뀐 걸 알아채도록 "원래 방식(native setter)"으로 값을 넣고
  // input / change 이벤트를 직접 발생시킵니다.
  function fillInput(el, value) {
    // 일반적인 el.value = '...' 방식은 React 가 "값이 안 바뀌었다"고 착각할 수 있어서,
    // 브라우저가 원래 가진 value 입력 기능(native setter)을 직접 꺼내 씁니다.
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    el.focus();                   // 사용자가 클릭한 것처럼 입력창을 선택
    nativeSetter.call(el, value); // 값 입력
    // 아래 두 이벤트가 "값이 바뀌었어요!" 라는 신호입니다. (거품처럼 위로 전달되게 bubbles: true)
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // 제출 버튼을 누릅니다. 버튼이 아직 비활성이면 잠시 후 다시 확인합니다. (최대 5번)
  function trySubmit(input, attempt) {
    if (!input.isConnected) {
      log('입력창이 사라져서 제출을 건너뜁니다.');
      return;
    }
    const button = findSubmitButton(input);
    // 버튼을 못 찾은 경우
    if (!button) {
      // 버튼이 없으면 form 자체 제출을 시도합니다.
      if (input.form && typeof input.form.requestSubmit === 'function') {
        input.form.requestSubmit();
        log('제출 버튼이 없어 form 제출을 실행했습니다.');
      } else {
        log('제출 버튼을 찾지 못했습니다. 직접 눌러 주세요.');
      }
      return;
    }
    // 버튼이 아직 눌릴 수 없는 상태(회색)라면 조금 기다렸다가 다시 확인합니다.
    if (button.disabled || button.getAttribute('aria-disabled') === 'true') {
      if (attempt < SUBMIT_MAX_TRIES) {
        setTimeout(function () { trySubmit(input, attempt + 1); }, SUBMIT_DELAY_MS);
      } else {
        log('제출 버튼이 계속 비활성이라 누르지 않았습니다.');
      }
      return;
    }
    button.click(); // 사람이 누른 것과 같은 클릭 (딱 1번)
    log('제출 버튼을 눌렀습니다.');
  }

  // ===== 8. 감시 종료 / 입력창 처리 =====

  // 모든 감시를 멈추고 "이 페이지에서는 끝났다" 고 표시합니다. (1회 실행 보장)
  function finish() {
    finished = true;
    if (observer) { observer.disconnect(); observer = null; }
    if (scanTimer !== null) { clearTimeout(scanTimer); scanTimer = null; }
    if (watchTimer !== null) { clearTimeout(watchTimer); watchTimer = null; }
  }

  // 찾아낸 비밀번호 입력창 하나를 처리합니다. (테스트 모드면 표시만, 일반 모드면 입력+제출)
  function handleTarget(el) {
    finish();            // 가장 먼저 "끝" 표시를 해서 두 번 실행되는 일을 막습니다.
    processed.add(el);

    // ── 테스트 모드 ──
    // 테스트 모드: 초록 테두리 + 로그만. 입력도 제출도 하지 않습니다.
    if (isDryRun()) {
      highlightInput(el);
      log('[테스트 모드] 비밀번호 입력창을 감지했습니다: ' + describeElement(el));
      log('[테스트 모드] 입력과 제출은 하지 않았습니다.');
      return;
    }

    // ── 일반 모드 ──
    // 일반 모드: 저장된 비밀번호가 있어야 진행합니다.
    const savedPw = GM_getValue(passwordKey(), '');
    if (!savedPw) {
      log('저장된 비밀번호가 없습니다. 템퍼몽키 메뉴에서 먼저 설정해 주세요.');
      return;
    }
    if (recentlyFilled()) {
      log('방금 같은 주소에서 이미 입력했으므로 반복하지 않습니다.');
      return;
    }
    markFilled();             // 새로고침 반복 입력을 막기 위해 먼저 기록
    fillInput(el, savedPw);   // 비밀번호 입력 (값은 로그에 남기지 않음)
    log('비밀번호 입력을 완료했습니다: ' + describeElement(el));
    setTimeout(function () { trySubmit(el, 1); }, SUBMIT_DELAY_MS);
  }

  // 지금 화면에서 입력창을 찾아보고, 있으면 처리합니다.
  function scanAndHandle() {
    if (finished) { return; }
    const target = findPasswordInput();
    if (target) { handleTarget(target); }
  }

  // 화면이 여러 번 바뀌어도 0.05초에 한 번만 검사하도록 모아서 실행합니다.
  function scheduleScan() {
    if (finished || scanTimer !== null) { return; }
    scanTimer = setTimeout(function () {
      scanTimer = null;
      scanAndHandle();
    }, 50);
  }

  // ===== 9. 시작 =====

  // 메뉴를 등록하고, 입력창을 바로 찾아보고, 없으면 화면 변화를 지켜봅니다.
  function start() {
    registerMenus();   // 1) 메뉴 등록
    scanAndHandle();   // 2) 입력창이 이미 있으면 바로 처리
    // 3) 이미 처리했으면 감시할 필요 없음
    if (finished) { return; }
    // MutationObserver: 페이지 모양이 바뀔 때마다 알려주는 감시자입니다.
    // (React/Vue 사이트는 입력창을 나중에 그리기 때문에 이 감시가 필요합니다)
    observer = new MutationObserver(scheduleScan);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['type', 'style', 'class', 'hidden', 'disabled', 'readonly']
    });
    // 사이트별 제한 시간(기본 60초)이 지나도 입력창이 안 나오면 감시를 그만둡니다. (무한 감시 방지)
    watchTimer = setTimeout(function () {
      if (!finished) {
        finish();
        log('입력창이 나타나지 않아 감시를 종료했습니다.');
      }
    }, currentRule().watchLimitMs);
  }

  start();
})();
