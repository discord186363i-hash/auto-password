// ==UserScript==
// @name         자동 비밀번호 입력 (kio.ac / transfer.it / workupload.com / mypikpak.com)
// @namespace    local.auto-password
// @version      2.0.0
// @description  지정된 4개 사이트에서 왼쪽 하단 🔑 패널로 비밀번호를 자동/선택 입력합니다. 외부 통신 없음.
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
//  2) 화면 왼쪽 하단에 🔑 아이콘을 띄웁니다. (Shadow DOM 으로 사이트 디자인과 완전히 분리)
//     누르면 패널이 열립니다.
//       [자동 입력] 이 사이트 전용 비밀번호 목록(1. 2. 3. ... 항목을 끌어다 놓아 순서 변경). 자동 실행 ON 이면
//                   1번 → 2번 → 3번 순서로 입력·제출하다가, 입력창이 사라지면 성공으로 보고 멈춥니다.
//                   마지막 번호까지 시도하면 반드시 멈춥니다. (새로고침돼도 sessionStorage 로 이어서 진행)
//       [선택 입력] 자주 쓰는 비밀번호 목록 (모든 사이트 공통)
//       두 목록 모두: 비밀번호 버튼(저장된 글자가 그대로 보임) 클릭 = 즉시 입력 + 확인 클릭, ✏️ 수정 / 🗑️ 삭제, 접기/펼치기
//       [하단]  테스트 모드(기본 ON): 초록 테두리만 표시하고 입력/제출은 하지 않음
//  3) 비밀번호 입력창이 늦게 나타나도 MutationObserver 로 기다렸다가 찾습니다.
//  ※ 비밀번호는 코드에 적혀 있지 않고, 브라우저 내부 저장소(GM_setValue)에만 저장됩니다.
//  ※ 비밀번호는 콘솔 로그에 절대 출력하지 않습니다. (패널 목록에는 저장된 글자가 그대로 보이니 화면 노출에 주의하세요)
//  ※ 외부로 데이터를 보내는 기능은 하나도 쓰지 않습니다.
// ─────────────────────────────────────────────────────────────

(function () {
  'use strict';

  // ===== 설정값 (필요할 때만 수정하세요) =====

  // 이 스크립트가 동작해도 되는 사이트 목록입니다. (@match 와 반드시 같아야 합니다)
  const ALLOWED_HOSTS = ['kio.ac', 'transfer.it', 'workupload.com', 'mypikpak.com'];

  // 사이트마다 입력창/제출 버튼 생김새가 달라서, 확인된 구조를 사이트별로 적어 둡니다.
  //  - inputSelectors : 비밀번호 입력창을 찾는 CSS 선택자 목록 (앞에 있을수록 우선순위가 높음)
  //  - submitSelectors: 제출 버튼을 찾는 CSS 선택자 목록 (비어 있으면 일반적인 버튼 규칙 사용)
  //  - submitText     : 버튼 글자로 찾을 때 쓰는 글자 목록 (비어 있으면 사용 안 함)
  //  - allowNewPassword: true 면 autocomplete="new-password" 입력창도 허용 (이 사이트 비밀번호 창이 그렇게 만들어져 있을 때만)
  //  - watchLimitMs   : 입력창이 나타나기를 기다리는 최대 시간(ms). 사용자가 버튼을 눌러야 창이 뜨는 사이트는 길게 잡음
  //  - openSelectors / openText: 비밀번호 창을 "열어 주는" 버튼(선택자 / 버튼 글자). 링크를 열어도 창이 안 뜨고 버튼을 눌러야 뜨는 사이트용
  //                     (자동 실행이 ON 일 때만 자동으로 눌러 줍니다. 다운로드를 시작하는 버튼은 절대 넣지 않습니다)
  //  - settleMs       : 페이지가 뜬 뒤 이 시간(ms)이 지나야 "자동" 입력을 시작함. 서버가 만든 화면을 브라우저가 다시 붙이는(hydration) 사이트에서
  //                     너무 일찍 넣은 값이 지워지는 것을 막기 위함 (직접 클릭에는 적용 안 함)
  //  - seqGraceMs     : 순차 입력에서 제출 뒤 입력창이 사라졌을 때, "성공"으로 확정하기 전에 다시 나타나는지 기다리는 시간(ms).
  //                     (transfer.it 은 비밀번호를 검사하는 동안 팝업을 잠깐 숨겼다가, 틀리면 에러와 함께 다시 보여 주기 때문)
  const SITE_RULES = {
    'kio.ac': { inputSelectors: ['input[type="password"]'], submitSelectors: ['button[data-submit="true"]'], submitText: [], openSelectors: [], openText: [], allowNewPassword: false, watchLimitMs: 60000, settleMs: 0, seqGraceMs: 3000 },
    // transfer.it: "Download all" 을 누르면 뜨는 팝업의 입력창(name="msg-dialog-input")과 확인(OK) 버튼.
    // ⚠ 팝업의 눈 모양(비밀번호 보기) 아이콘을 누르면 입력창이 type="password" → type="text" 로 바뀌므로, type 이 아니라 name 으로 먼저 찾습니다.
    // 업로드 화면에 숨어 있는 "Set password" 입력창은 이름이 달라서 일부러 제외됩니다.
    'transfer.it': {
      inputSelectors: [
        'input[name="msg-dialog-input"]',
        '.msg-dialog input[type="password"]',
        '.msg-dialog input[type="text"][placeholder*="assword" i]'
      ],
      submitSelectors: [
        'button.js-positive-btn',
        '.msg-dialog footer button:not(.js-negative-btn):not(.js-close)'
      ],
      submitText: [],
      // 링크를 열면 비밀번호 창이 없고, "View content"(내용물 보기)를 눌러야 창이 뜹니다. ("Download all" 은 다운로드가 시작되므로 누르지 않음)
      openSelectors: ['button.js-view-content'],
      openText: ['View content', '내용물 보기'],
      allowNewPassword: true,
      watchLimitMs: 600000,
      settleMs: 0,
      seqGraceMs: 8000
    },
    'workupload.com': { inputSelectors: ['input[type="password"]'], submitSelectors: ['button[type="submit"]'], submitText: [], openSelectors: [], openText: [], allowNewPassword: false, watchLimitMs: 60000, settleMs: 0, seqGraceMs: 3000 },
    // mypikpak: 비밀번호 칸이 일반 글자 칸(type="text")이고, 화면 언어(한국어/영어/일본어/중국어...)에 따라 안내 글자가 달라집니다.
    // 그래서 글자(placeholder)가 아니라 언어와 무관한 구조로 먼저 찾습니다.
    //  - 입력창: ".passcode-input" 안의 칸 / 4~10자 제한(minlength=4, maxlength=10)이 있는 글자 칸
    //  - 확인 버튼: 클래스 "pp-primary-button" (쿠키 허용 같은 다른 파란 버튼에는 없음)
    // 마지막의 영어 placeholder 와 버튼 글자는 구조가 바뀌었을 때를 위한 대비책입니다.
    'mypikpak.com': {
      inputSelectors: [
        'input[type="password"]',
        '.passcode-input input.el-input__inner',
        'input[type="text"][minlength="4"][maxlength="10"]',
        'input[type="text"][placeholder*="password" i]'
      ],
      submitSelectors: ['.need-passcode button.pp-primary-button', 'button.pp-primary-button'],
      submitText: ['View File(s)', '파일 보기'],
      openSelectors: [],
      openText: [],
      allowNewPassword: false,
      watchLimitMs: 60000,
      settleMs: 3500,
      seqGraceMs: 3000
    }
  };

  // 브라우저 내부 저장소에 쓰는 이름표(키)입니다.
  const KEY_PASSWORD_PREFIX = 'autofill_password:'; // (예전 버전) 사이트별 단일 비밀번호 — 새 목록으로 자동 이전됨
  const KEY_AUTO_LIST_PREFIX = 'autofill_auto_list:';     // 사이트별 자동 입력 비밀번호 목록 (뒤에 사이트 주소가 붙음)
  const KEY_DRY_RUN = 'autofill_dry_run';           // 테스트 모드 ON/OFF (저장된 값이 없으면 ON)
  const KEY_AUTO_ON = 'autofill_auto_on';           // 자동 입력 ON/OFF (저장된 값이 없으면 OFF)
  const KEY_LIST = 'autofill_saved_list';           // 선택 입력용 비밀번호 목록 (별명 + 비밀번호)
  const KEY_SEC_AUTO = 'autofill_sec_auto';         // [자동 입력] 섹션 열림/닫힘 (저장된 값이 없으면 열림)
  const KEY_SEC_SEL = 'autofill_sec_sel';           // [선택 입력] 섹션 열림/닫힘 (저장된 값이 없으면 열림)
  const KEY_THEME = 'autofill_theme';               // 패널 색상 테마 ('light' 또는 'dark', 기본 light)

  const LOG_PREFIX = '[자동입력]';       // 콘솔 로그 맨 앞에 붙는 말머리
  const SUBMIT_DELAY_MS = 300;           // 입력 후 제출 버튼을 누르기 전 기다리는 시간(0.3초)
  const SCAN_POLL_MS = 700;              // 입력창을 기다리는 동안 이 간격(0.7초)으로도 다시 확인 (Shadow DOM/iframe 안의 변화는 감시자가 못 보므로)
  const DEEP_THROTTLE_MS = 300;          // 열린 Shadow DOM/iframe 까지 훑는 탐색은 자동 감시 중 이 간격(0.3초)에 한 번만
  const MANUAL_WAIT_MS = 6000;           // 직접 클릭했는데 입력창이 아직 없으면 이 시간(6초)까지 기다리며 다시 찾음 (transfer.it 팝업은 클릭 후 1~2초 뒤에 뜸)
  const MANUAL_OPEN_AFTER_MS = 2500;     // 직접 클릭 후 이 시간(2.5초)이 지나도 창이 안 보이면, "창 열기 버튼"을 한 번 눌러 줌
  const OPEN_KEY_PREFIX = 'autofill_open:'; // 창 열기 버튼을 몇 번 눌렀는지 sessionStorage 에 기록하는 이름표 (뒤에 현재 주소가 붙음)
  const OPEN_RETRY_MS = 6000;            // 창 열기 버튼을 눌렀는데 창이 안 뜨면, 이 시간(6초) 뒤에 딱 한 번만 다시 누름 (최대 2번)
  const MANUAL_POLL_MS = 150;            // 기다리는 동안 다시 찾는 간격
  const SUBMIT_MAX_TRIES = 12;           // 제출 버튼이 비활성일 때 값을 다시 넣고 확인하는 최대 횟수 (12번 × 0.3초 = 약 3.6초)
  const SEQ_KEY_PREFIX = 'autofill_seq:'; // 순차 자동 입력 진행 상황을 기록하는 sessionStorage 이름표 (뒤에 현재 주소가 붙음)
  const SEQ_WAIT_MS = 1400;              // 한 번 입력·제출한 뒤 결과를 기다리는 시간(1.4초) — 입력창이 사라졌는지 확인
  const SEQ_POLL_MS = 250;               // 입력창이 사라진 뒤 "다시 나타나는지" 확인하는 간격(0.25초)
  const SEQ_TTL_MS = 120000;             // 진행 기록 유효 시간(2분). 이 시간이 지나면 처음(1번)부터 다시 시작 가능
  // 아래 2개는 목록의 안전한 개수/길이 제한입니다. (자동 입력은 목록 개수를 넘어 시도하지 않음)
  const LIST_MAX_ITEMS = 20;             // 선택 입력 목록에 넣을 수 있는 최대 개수
  const SECRET_MAX_LENGTH = 200;         // 비밀번호 최대 글자 수
  const DRAG_CLICK_BLOCK_MS = 400;       // 드래그가 끝난 뒤 이 시간(0.4초) 안의 클릭은 무시 (실수로 비밀번호가 입력되는 것 방지)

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

  // 아래 변수들은 스크립트가 지금 무슨 상태인지 기억하는 메모장입니다.
  let autoDone = false;       // true 면 "자동 입력 감시"는 이번 라운드에서 끝났다는 뜻 (1회 실행 안전장치)
  let observer = null;        // 화면 변화를 지켜보는 감시자(MutationObserver)
  let scanTimer = null;       // 너무 자주 검사하지 않도록 쓰는 타이머
  let pollTimer = null;       // 입력창을 기다리는 동안 주기적으로 다시 확인하는 타이머
  let deepRootsCache = [];    // 마지막으로 찾은 "열린 Shadow DOM / 동일 출처 iframe" 목록
  let deepScanAt = 0;         // 그 목록을 만든 시각
  let watchTimer = null;      // 감시 제한 시간 타이머
  let manualBusy = false;     // 선택 입력 처리 중이면 true (연타로 두 번 실행되는 것을 막음)
  let seqToken = 0;           // 순차 자동 입력의 "현재 번호표". 바뀌면 진행 중이던 순차 입력은 즉시 중단됨
  const highlighted = [];     // 초록 테두리를 표시한 입력창 목록 (테스트 모드를 끌 때 원래대로 돌리기 위함)
  let ui = null;              // 패널 화면 요소 모음 (buildUi 가 채움)
  let dragState = null;       // 지금 끌고 있는 자동 입력 항목 정보 (없으면 null)
  let lastDragEndAt = 0;      // 마지막으로 드래그가 끝난 시각 (직후의 실수 클릭을 막는 데 사용)
  let editingId = null;       // ✏️ 로 수정 중인 항목의 id (없으면 null)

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
    if (highlighted.indexOf(el) === -1) { highlighted.push(el); }
  }

  // 테스트 모드를 끄면 표시했던 초록 테두리를 모두 지웁니다.
  function clearHighlights() {
    while (highlighted.length > 0) {
      const el = highlighted.pop();
      el.style.removeProperty('border');
      el.style.removeProperty('outline');
    }
  }

  // 패널 맨 위 "상태 줄"에 안내 문구를 보여 줍니다. (비밀번호는 절대 넣지 않음)
  function setStatus(message) {
    if (ui) { ui.status.textContent = message; }
  }

  // ===== 4. 저장소 관련 =====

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

  // 자동 입력이 켜져 있는지 확인합니다. (저장된 값이 없으면 OFF)
  function isAutoOn() {
    return GM_getValue(KEY_AUTO_ON, false) === true;
  }

  // ── 자동 입력 목록 (사이트별) ──

  // 이 사이트 전용 "자동 입력 목록" 저장 이름표입니다. (예: autofill_auto_list:kio.ac)
  function autoListKey() {
    return KEY_AUTO_LIST_PREFIX + location.hostname;
  }

  // 저장소에서 꺼낸 목록을 안전한 형태 {id, secret} 로 정리합니다.
  // 예전 버전(별명/label 포함, id 없음, 글자만 저장 등)의 데이터도 오류 없이 읽고, 비밀번호만 가져옵니다.
  function cleanItems(raw) {
    if (!Array.isArray(raw)) { return []; }
    const result = [];
    raw.forEach(function (item, index) {
      // 비밀번호 글자만 저장돼 있던 경우
      if (typeof item === 'string') {
        if (item) { result.push({ id: 'n' + index, secret: item }); }
        return;
      }
      // 객체가 아니거나 비밀번호가 없으면 건너뜁니다. (별명/label 은 읽지 않고 버림)
      if (!item || typeof item !== 'object' || typeof item.secret !== 'string' || !item.secret) { return; }
      result.push({ id: (typeof item.id === 'string' && item.id) ? item.id : 'n' + index, secret: item.secret });
    });
    return result;
  }

  // 선택 입력용 비밀번호 목록(모든 사이트 공통)을 꺼냅니다. 형태가 이상하면 빈 목록으로 취급합니다.
  function getList() {
    return cleanItems(GM_getValue(KEY_LIST, []));
  }

  // 선택 입력 목록을 저장합니다. (브라우저 내부 저장소에만 저장)
  function saveList(list) {
    GM_setValue(KEY_LIST, list);
  }

  // 자동 입력 목록(이 사이트 전용, 순서가 곧 입력 순서)을 꺼냅니다.
  // 예전 버전에서 저장한 "단일 비밀번호"가 있으면 목록의 첫 항목으로 한 번만 옮겨 담습니다.
  function getAutoList() {
    // 이 사이트의 자동 입력 목록을 저장소에서 꺼냅니다. (아직 없으면 null)
    const raw = GM_getValue(autoListKey(), null);
    if (Array.isArray(raw)) { return cleanItems(raw); }
    // 예전 단일 비밀번호가 있는지 확인합니다.
    const legacy = GM_getValue(passwordKey(), '');
    if (!legacy) { return []; }
    // 목록으로 옮기고, 예전 값은 비웁니다.
    const migrated = [{ id: 'a-legacy', secret: legacy }];
    GM_setValue(autoListKey(), migrated);
    GM_setValue(passwordKey(), '');
    return migrated;
  }

  // 자동 입력 목록을 저장합니다.
  function saveAutoList(list) {
    GM_setValue(autoListKey(), list);
  }

  // 자동 입력 목록에서 항목(id)을 다른 항목(targetId)의 위(before) 또는 아래(after)로 옮깁니다.
  // 순서가 실제로 바뀌면 바로 저장하고 true 를 돌려줍니다. (드래그 앤 드롭의 "놓기"에서 사용)
  function reorderItem(id, targetId, position) {
    if (id === targetId) { return false; }
    const list = getAutoList();
    // 끌어 온 항목의 현재 위치를 찾습니다.
    let from = -1;
    list.forEach(function (item, i) { if (item.id === id) { from = i; } });
    if (from < 0) { return false; }
    // 바뀌기 전 순서를 글자로 기억해 두었다가, 나중에 실제로 바뀌었는지 비교합니다.
    const before = list.map(function (item) { return item.id; }).join(',');
    // 끌어 온 항목을 목록에서 빼고, 놓은 자리 기준으로 다시 끼워 넣습니다.
    const moved = list.splice(from, 1)[0];
    let to = -1;
    list.forEach(function (item, i) { if (item.id === targetId) { to = i; } });
    // 놓을 기준 항목이 사라졌다면 아무것도 하지 않습니다.
    if (to < 0) { return false; }
    list.splice(position === 'after' ? to + 1 : to, 0, moved);
    // 순서가 그대로면 저장하지 않습니다.
    if (list.map(function (item) { return item.id; }).join(',') === before) { return false; }
    saveAutoList(list);
    return true;
  }

  // "auto"(자동 입력) 또는 "sel"(선택 입력) 목록을 꺼내고 저장하는 함수 한 쌍을 돌려줍니다.
  function listApi(kind) {
    return kind === 'auto' ? { get: getAutoList, save: saveAutoList } : { get: getList, save: saveList };
  }

  // 섹션(접기/펼치기) 열림 상태를 확인합니다. (저장된 값이 없으면 열림)
  function isSectionOpen(key) {
    return GM_getValue(key, true) !== false;
  }

  // 섹션 열림/닫힘 상태를 저장합니다. (다음 접속 때도 유지)
  function setSectionOpen(key, open) {
    GM_setValue(key, open);
  }

  // ===== 5. 새로고침 반복 입력 방지 =====

  // 이 주소(경로+쿼리) 전용 "순차 자동 입력 진행 기록" 이름표를 만듭니다.
  function seqKey() {
    return SEQ_KEY_PREFIX + location.pathname + location.search;
  }

  // 이 주소에서 지금까지 몇 번째까지 시도했는지(=다음에 시도할 번호의 위치) 읽습니다.
  // 기록이 없거나 너무 오래됐거나(2분) 이상하면 0(처음부터)입니다. 기록에는 비밀번호가 들어 있지 않습니다.
  function readSeqProgress() {
    try {
      const raw = window.sessionStorage.getItem(seqKey());
      if (!raw) { return 0; }
      const info = JSON.parse(raw);
      if (!info || typeof info.n !== 'number' || typeof info.t !== 'number') { return 0; }
      if (Date.now() - info.t > SEQ_TTL_MS) { return 0; }
      return Math.max(0, Math.floor(info.n));
    } catch (e) {
      return 0;
    }
  }

  // "n 개를 시도했음" 이라고 기록합니다. (페이지가 새로고침돼도 이어서 진행하기 위함)
  function writeSeqProgress(n) {
    try {
      window.sessionStorage.setItem(seqKey(), JSON.stringify({ n: n, t: Date.now() }));
    } catch (e) {
      // 저장이 막혀 있어도 동작에는 문제 없으므로 무시합니다.
    }
  }

  // ===== 6. 입력창 찾기 =====

  // 입력창이 실제로 화면에 보이는지 확인합니다. (숨겨진 가짜 입력창 제외)
  // offsetParent 에 의존하지 않고, 계산된 스타일(display/visibility/opacity)과 실제 크기(width·height > 0)로 판단합니다.
  // (position: fixed 모달 안의 입력창도 정확히 "보임"으로 판단하고, 다른 문서(iframe) 안의 요소도 그 문서의 기준으로 판단)
  function isVisible(el) {
    if (!el.isConnected) { return false; }
    const win = el.ownerDocument.defaultView || window;
    // 입력창 자신부터 위쪽 조상(최대 12단계)까지 숨김 스타일이 있는지 확인합니다. (Shadow DOM 경계는 host 로 넘어감)
    let node = el;
    for (let depth = 0; node && depth < 12; depth++) {
      if (node.nodeType === 11) { node = node.host; continue; }
      if (node.nodeType !== 1) { break; }
      const style = win.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') { return false; }
      if (parseFloat(style.opacity) === 0) { return false; }
      node = node.parentNode;
    }
    // 실제로 화면에서 차지하는 크기가 있어야 보이는 것입니다.
    // (getBoundingClientRect: 화면에서의 실제 위치와 크기)
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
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

  // 이 요소가 "우리 패널(🔑)" 안쪽 요소인지 확인합니다. 우리 패널의 입력칸을 사이트 비밀번호 창으로 착각하지 않기 위한 장치입니다.
  function isOwnElement(el) {
    // 요소가 속한 "뿌리"를 확인합니다. Shadow DOM 안이면 그 Shadow DOM 을 가진 host 요소가 있습니다.
    const root = el.getRootNode ? el.getRootNode() : null;
    return !!(root && root.host && root.host.hasAttribute && root.host.hasAttribute('data-autofill-host'));
  }

  // 입력창이 지금 사용 가능한 상태인지 확인합니다. (우리 패널/비활성/읽기전용/로그인 폼 제외)
  function isUsable(el) {
    return !isOwnElement(el) && !el.disabled && !el.readOnly && isVisible(el) && !looksLikeAccountForm(el);
  }

  // 후보 목록에서 사용 가능한 첫 번째 입력창을 고릅니다. 없으면 null.
  function firstUsable(list) {
    for (let i = 0; i < list.length; i++) {
      if (isUsable(list[i])) { return list[i]; }
    }
    return null;
  }

  // 웹페이지 안의 "열린 Shadow DOM"과 "같은 출처 iframe" 문서를 재귀적으로 모읍니다. (최대 6단계)
  // 우리 패널(data-autofill-host)은 제외합니다. 다른 출처 iframe 은 브라우저 보안상 읽을 수 없어 건너뜁니다.
  function collectDeepRoots() {
    // roots: 찾아낸 Shadow DOM/iframe 문서 목록, stack: 아직 안쪽을 훑지 않은 곳
    const roots = [];
    const stack = [document];
    // 무한 반복을 막는 안전장치: 최대 200개 문서/Shadow DOM 까지만 훑습니다.
    let guard = 0;
    while (stack.length > 0 && guard++ < 200) {
      const root = stack.pop();
      // 이 문서/Shadow DOM 안의 모든 요소를 훑으며, 안쪽에 또 다른 Shadow DOM 이나 iframe 이 있는지 봅니다.
      const all = root.querySelectorAll('*');
      for (let i = 0; i < all.length; i++) {
        const el = all[i];
        // 우리 패널은 탐색하지 않습니다.
        // (패널의 입력칸을 사이트 비밀번호 창으로 착각하는 일을 막습니다)
        if (el.hasAttribute('data-autofill-host')) { continue; }
        if (el.shadowRoot) {
          roots.push(el.shadowRoot);
          stack.push(el.shadowRoot);
        } else if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
          try {
            const doc = el.contentDocument;
            if (doc && doc.documentElement) { roots.push(doc); stack.push(doc); }
          } catch (e) {
            // 다른 출처 iframe 은 접근할 수 없으므로 건너뜁니다.
          }
        }
      }
    }
    return roots;
  }

  // 페이지에서 사용 가능한 첫 번째 비밀번호 입력창을 찾습니다. 없으면 null.
  // 1) 일반 문서에서 선택자 우선순위대로 찾고, 2) 없으면 열린 Shadow DOM / 같은 출처 iframe 안까지 찾습니다.
  // force 가 true 면(직접 클릭 등) 항상 새로 훑고, 아니면 자동 감시 중 너무 자주 훑지 않도록 잠시 전 결과를 재사용합니다.
  function findPasswordInput(force) {
    // 이 사이트의 입력창 선택자 목록(우선순위 순서)을 가져옵니다.
    const selectors = currentRule().inputSelectors;
    // (자주 있는 경우를 빨리 처리하기 위해, 먼저 가장 싼 방법부터 시도합니다)
    // 1) 빠른 경로: 일반 문서 (우리 패널의 Shadow DOM 안쪽은 document.querySelectorAll 로 보이지 않음)
    for (let i = 0; i < selectors.length; i++) {
      const hit = firstUsable(document.querySelectorAll(selectors[i]));
      if (hit) { return hit; }
    }
    // 2) 깊은 탐색: 열린 Shadow DOM / 같은 출처 iframe
    // 직전 탐색 이후 시간이 충분히 지났을 때만(또는 강제일 때) 다시 훑습니다.
    const now = Date.now();
    if (force || now - deepScanAt >= DEEP_THROTTLE_MS) {
      deepRootsCache = collectDeepRoots();
      deepScanAt = now;
    }
    for (let i = 0; i < selectors.length; i++) {
      for (let j = 0; j < deepRootsCache.length; j++) {
        const hit = firstUsable(deepRootsCache[j].querySelectorAll(selectors[i]));
        if (hit) { return hit; }
      }
    }
    return null;
  }

  // 요소의 "바깥 요소"를 돌려줍니다. Shadow DOM 의 맨 위에서는 그 Shadow DOM 을 가진 요소(host)로 넘어갑니다.
  function parentOf(node) {
    if (node.parentElement) { return node.parentElement; }
    const root = node.getRootNode ? node.getRootNode() : null;
    return root && root.host ? root.host : null;
  }

  // 비밀번호 입력창 근처의 "제출 버튼"을 찾습니다. 못 찾으면 null.
  // 사이트별 규칙(선택자 목록/버튼 글자)이 있으면 그것만 사용해서, 닫기 버튼 같은 엉뚱한 버튼을 누르지 않게 합니다.
  function findSubmitButton(input) {
    // 이 사이트에 맞는 규칙을 가져옵니다.
    const rule = currentRule();
    // 사이트별 전용 규칙이 있는지 여부 (있으면 더 엄격하게 찾음)
    const hasSpecificRule = rule.submitSelectors.length > 0 || rule.submitText.length > 0;
    const genericSelectors = ['button[type="submit"], input[type="submit"], button:not([type]), [role="button"]'];
    const selectors = rule.submitSelectors.length > 0 ? rule.submitSelectors : genericSelectors;
    // 입력창이 <form> 안에 있으면 그 form 안에서만, 아니면 바깥 방향으로 올라가며(규칙이 있으면 최대 8단계, 없으면 5단계) 찾습니다.
    const maxDepth = hasSpecificRule ? 8 : 5;
    // 시작 위치: form 이 있으면 form, 없으면 입력창의 바로 바깥 칸
    let node = input.form ? input.form : parentOf(input);
    for (let depth = 0; node && depth < maxDepth; depth++) {
      // 현재 영역에서 버튼을 찾아보고, 찾으면 바로 돌려줍니다.
      const found = pickButton(node, selectors, rule.submitText, hasSpecificRule && rule.submitSelectors.length === 0);
      if (found) { return found; }
      if (input.form) { break; }
      node = parentOf(node);
    }
    return null;
  }

  // 한 영역(scope) 안에서 버튼 하나를 고릅니다.
  // 글자 목록(texts)이 있으면 그 글자를 가진 버튼을 찾고, 없으면 선택자 목록(selectors)을 앞에서부터 차례로 시도합니다.
  function pickButton(scope, selectors, texts, textOnly) {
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
    // 선택자는 앞에 있는 것이 우선순위가 높습니다.
    for (let k = 0; k < selectors.length; k++) {
      const found = scope.querySelector(selectors[k]);
      if (found && !isOwnElement(found)) { return found; }
    }
    return null;
  }

  // ===== 7. 값 입력 / 제출 =====

  // React/Vue 같은 프레임워크도 값이 바뀐 걸 알아채도록 "원래 방식(native setter)"으로 값을 넣고
  // input / change 이벤트를 직접 발생시킵니다. (iframe 안의 입력창이면 그 iframe 의 기능을 사용)
  function fillInput(el, value) {
    // 이 입력창이 속한 창(window)을 기준으로 합니다. (같은 출처 iframe 안의 입력창도 올바르게 처리)
    const win = el.ownerDocument.defaultView || window;
    // 일반적인 el.value = '...' 방식은 React 가 "값이 안 바뀌었다"고 착각할 수 있어서,
    // 브라우저가 원래 가진 value 입력 기능(native setter)을 직접 꺼내 씁니다.
    const nativeSetter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set;
    el.focus();                   // 사용자가 클릭한 것처럼 입력창을 선택
    nativeSetter.call(el, value); // 값 입력
    // 아래 두 이벤트가 "값이 바뀌었어요!" 라는 신호입니다. (bubbles/composed: Shadow DOM 경계 밖까지 전달되게)
    el.dispatchEvent(new win.Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new win.Event('change', { bubbles: true, composed: true }));
  }

  // 입력창에서 Enter 키를 누른 것처럼 keydown / keypress / keyup 이벤트를 보냅니다. (확인 버튼을 못 찾을 때의 대비책)
  // keydown 이 "처리됨(preventDefault)" 이면 true 를 돌려줍니다. (사이트가 Enter 로 직접 제출을 처리했다는 뜻)
  function pressEnter(input) {
    const win = input.ownerDocument.defaultView || window;
    let handled = false;
    // 세 이벤트를 순서대로 보냅니다. (사이트에 따라 셋 중 하나만 들어도 되므로 모두 보냄)
    ['keydown', 'keypress', 'keyup'].forEach(function (type) {
      // 진짜 키보드 입력과 비슷한 이벤트를 만듭니다.
      const ev = new win.KeyboardEvent(type, { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, composed: true });
      // 일부 사이트는 옛 방식의 keyCode/which 값을 읽으므로 13(Enter)으로 맞춰 줍니다.
      try {
        Object.defineProperty(ev, 'keyCode', { get: function () { return 13; } });
        Object.defineProperty(ev, 'which', { get: function () { return 13; } });
      } catch (e) {
        // 값을 바꿀 수 없는 브라우저면 그대로 보냅니다.
      }
      input.dispatchEvent(ev);
      if (type === 'keydown' && ev.defaultPrevented) { handled = true; }
    });
    return handled;
  }

  // 입력해 둔 입력창이 그 사이 사라졌다면(사이트가 창을 다시 그림 = 재마운트) 새로 생긴 입력창을 찾아 같은 값을 다시 넣습니다.
  // 입력창은 그대로인데 값만 지워졌다면(화면 다시 붙이기) 값을 다시 넣습니다.
  // 새 입력창이 없으면 null (창이 닫혔거나 성공했다는 뜻)
  function resolveLiveInput(el, value) {
    if (el.isConnected) {
      // 값이 지워졌거나 바뀌었으면 다시 넣습니다.
      if (el.value !== value) { fillInput(el, value); }
      return el;
    }
    // 새 입력창을 찾아서 같은 값을 다시 넣습니다.
    const again = findPasswordInput(true);
    if (!again) { return null; }
    fillInput(again, value);
    return again;
  }

  // 제출 버튼을 누릅니다. 버튼이 아직 비활성이면 잠시 후 다시 확인합니다. (최대 5번)
  // 버튼을 못 찾으면 Enter 키 이벤트와 form 제출을 대신 시도합니다.
  // onDone(true/false) 를 주면 "제출했는지" 결과를 알려 줍니다. (순차 자동 입력이 다음 단계로 넘어갈 때 사용)
  // secret 을 주면, 버튼이 비활성인 동안 그 값을 입력창에 다시 넣어 줍니다. (값이 지워진 경우 대비)
  function trySubmit(input, attempt, onDone, secret) {
    // 결과를 알려 주는 도우미 (콜백이 있을 때만 호출)
    const report = function (ok) { if (onDone) { onDone(ok); } };
    // 제출하기 전에 입력창이 사라졌다면(창이 닫힘/다시 그려짐) 제출하지 않고 결과만 알립니다.
    if (!input.isConnected) {
      log('입력창이 사라져서 제출을 건너뜁니다.');
      report(false);
      return;
    }
    const button = findSubmitButton(input);
    // 버튼을 못 찾은 경우: Enter 키 → (사이트가 처리하지 않았고 form 이 있으면) form 제출 순서로 시도합니다.
    if (!button) {
      const handled = pressEnter(input);
      // 제출을 시도했는지 기록합니다.
      let submitted = handled;
      if (!handled && input.form && typeof input.form.requestSubmit === 'function') {
        try {
          input.form.requestSubmit();
          submitted = true;
        } catch (e) {
          submitted = false;
        }
      }
      // 어떤 방법으로든 제출을 시도했으면 성공으로 알립니다.
      if (submitted) {
        log('제출 버튼을 못 찾아 Enter 키/form 제출로 시도했습니다.');
        report(true);
      } else {
        log('제출 버튼을 찾지 못했습니다. 직접 눌러 주세요.');
        setStatus('확인 버튼을 찾지 못했어요. 직접 눌러 주세요.');
        report(false);
      }
      return;
    }
    // 버튼이 아직 눌릴 수 없는 상태(회색)라면 조금 기다렸다가 다시 확인합니다.
    if (button.disabled || button.getAttribute('aria-disabled') === 'true') {
      if (attempt < SUBMIT_MAX_TRIES) {
        // 값이 화면 다시 그리기로 지워졌거나, 사이트가 아직 입력 이벤트를 받을 준비가 안 됐을 수 있으니 같은 값을 다시 넣어 줍니다.
        if (secret !== undefined && input.isConnected) { fillInput(input, secret); }
        setTimeout(function () { trySubmit(input, attempt + 1, onDone, secret); }, SUBMIT_DELAY_MS);
      } else {
        log('제출 버튼이 계속 비활성이라 누르지 않았습니다.');
        setStatus('확인 버튼이 비활성이라 누르지 못했어요.');
        report(false);
      }
      return;
    }
    button.click(); // 사람이 누른 것과 같은 클릭 (딱 1번)
    log('제출 버튼을 눌렀습니다.');
    setStatus('입력하고 확인 버튼을 눌렀어요.');
    report(true);
  }

  // ===== 8. 자동 입력 (구역 A) =====

  // 자동 입력 감시를 멈춥니다. (타이머와 감시자 정리)
  function stopWatching() {
    autoDone = true;
    if (observer) { observer.disconnect(); observer = null; }
    if (scanTimer !== null) { clearTimeout(scanTimer); scanTimer = null; }
    if (watchTimer !== null) { clearTimeout(watchTimer); watchTimer = null; }
    if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
  }

  // 진행 중인 순차 자동 입력을 즉시 중단시킵니다. (번호표를 바꿔서, 남아 있던 예약 동작이 모두 무효가 됨)
  function cancelSequence() {
    seqToken++;
  }

  // 순서 표기 글자를 만듭니다. (예: 3개면 "1번 → 2번 → 3번") — 비밀번호는 들어 있지 않습니다.
  function orderText(count) {
    const parts = [];
    for (let i = 1; i <= count; i++) { parts.push(i + '번'); }
    return parts.length > 0 ? parts.join(' → ') : '(없음)';
  }

  // 목록의 비밀번호를 "1번 → 2번 → 3번" 순서대로 입력·제출합니다. (startIndex 번째부터 시작)
  // 한 번 시도한 뒤 입력창이 사라졌으면 성공으로 보고 멈추고, 그대로 남아 있으면 다음 번호로 넘어갑니다.
  // 마지막 번호까지 시도하면 반드시 멈춥니다. (목록 개수보다 많이 시도하지 않음)
  function runSequence(list, startIndex) {
    const token = ++seqToken;          // 이 번호표가 바뀌면(사용자가 직접 누르거나 설정을 바꾸면) 즉시 중단
    // 목록 개수 = 시도할 최대 횟수 (이보다 많이 시도하지 않음)
    const total = list.length;

    // i 번째(0부터) 비밀번호를 입력하고 제출한 뒤, 결과를 기다립니다.
    function attempt(i) {
      if (token !== seqToken) { return; }
      const el = findPasswordInput(true);
      // 입력창이 없으면(이미 성공했거나 창이 닫힘) 더 할 일이 없습니다.
      if (!el) {
        log('비밀번호 입력창이 없어 순차 입력을 멈춥니다.');
        return;
      }
      writeSeqProgress(i + 1);        // 새로고침돼도 이어서 진행하도록, 제출 "전에" 먼저 기록
      fillInput(el, list[i].secret);  // i 번째 비밀번호 입력 (값은 로그에 남기지 않음)
      log((i + 1) + '번째 비밀번호를 입력했습니다. (' + (i + 1) + '/' + total + ')');
      setStatus('자동 입력 ' + (i + 1) + '/' + total + '번째를 입력했어요.');
      setTimeout(function () {
        if (token !== seqToken) { return; }
        // 그 사이 사이트가 창을 다시 그렸다면(재마운트) 새 입력창에 같은 값을 다시 넣고 이어갑니다.
        const live = resolveLiveInput(el, list[i].secret);
        if (!live) {
          log('입력창이 사라져 순차 입력을 멈춥니다.');
          return;
        }
        trySubmit(live, 1, function (submitted) {
          if (token !== seqToken) { return; }
          // 제출하지 못했다면 다음 번호로 넘어가지 않고 멈춥니다.
          if (!submitted) { log('제출하지 못해 순차 입력을 멈춥니다.'); return; }
          // 제출 결과를 잠시 기다렸다가 확인합니다.
          setTimeout(function () { afterWait(i); }, SEQ_WAIT_MS);
        }, list[i].secret);
      }, SUBMIT_DELAY_MS);
    }

    // 다음 번호로 넘어갑니다. 마지막 번호까지 모두 시도했다면 완전히 멈춥니다. (무한 반복 방지)
    function proceedNext(i) {
      if (token !== seqToken) { return; }
      if (i + 1 >= total) {
        log('마지막 번호까지 모두 시도했습니다. 자동 입력을 멈춥니다.');
        setStatus('모든 번호를 시도했어요. 항목을 직접 눌러 주세요.');
        return;
      }
      attempt(i + 1);
    }

    // 입력창이 사라진 뒤: 바로 "성공"이라고 단정하지 않고, 정해진 시간(seqGraceMs) 동안 다시 나타나는지 지켜봅니다.
    // (사이트가 비밀번호를 검사하는 동안 팝업을 숨겼다가, 틀리면 에러와 함께 다시 보여 주는 경우가 있기 때문)
    //  - 다시 나타나면 → 틀린 것이므로 다음 번호로 진행
    //  - 끝까지 안 나타나면 → 성공으로 보고 멈춤
    function waitForReturn(i, deadline) {
      if (token !== seqToken) { return; }
      if (findPasswordInput(true) !== null) {
        log('입력창이 다시 나타났습니다. 틀린 것으로 보고 다음 번호로 진행합니다.');
        proceedNext(i);
        return;
      }
      if (Date.now() < deadline) {
        setTimeout(function () { waitForReturn(i, deadline); }, SEQ_POLL_MS);
        return;
      }
      log('입력창이 사라진 채로 유지되어 성공으로 보고 멈춥니다.');
      setStatus('성공한 것 같아요. 자동 입력을 멈췄어요.');
    }

    // 제출 결과를 잠시 기다린 뒤: 입력창이 그대로 있으면 틀린 것(다음 번호), 안 보이면 위의 "지켜보기"로 넘어갑니다.
    function afterWait(i) {
      if (token !== seqToken) { return; }
      if (findPasswordInput(true) !== null) {
        proceedNext(i);
        return;
      }
      waitForReturn(i, Date.now() + currentRule().seqGraceMs);
    }

    // 시작 번호부터 첫 시도를 합니다.
    attempt(startIndex);
  }

  // 자동으로 찾은 비밀번호 입력창 하나를 처리합니다. (테스트 모드면 표시만, 일반 모드면 순서대로 입력+제출)
  function handleAutoTarget(el) {
    stopWatching();      // 가장 먼저 "끝" 표시를 해서 두 번 실행되는 일을 막습니다.

    // ── 테스트 모드 ──
    // 테스트 모드: 초록 테두리 + 예정된 순서 로그만. 입력도 제출도 하지 않습니다.
    if (isDryRun()) {
      highlightInput(el);
      const count = getAutoList().length;
      log('[테스트 모드] 비밀번호 입력창을 감지했습니다: ' + describeElement(el));
      log('[테스트 모드] 예정된 자동 입력 순서: ' + orderText(count));
      log('[테스트 모드] 입력과 제출은 하지 않았습니다.');
      setStatus('테스트 모드: 초록 테두리만 표시했어요.' + (count > 0 ? ' 예정 순서 ' + orderText(count) : ''));
      return;
    }

    // ── 일반 모드 ──
    // 자동 입력 스위치가 꺼져 있으면 아무것도 하지 않습니다.
    if (!isAutoOn()) { return; }
    // 자동 입력 목록(순서대로)을 가져옵니다.
    const list = getAutoList();
    if (list.length === 0) {
      log('저장된 비밀번호가 없습니다. 패널의 자동 입력 목록에 먼저 추가해 주세요.');
      setStatus('자동 입력 목록이 비어 있어요. 먼저 추가해 주세요.');
      return;
    }
    // 이 주소에서 어디까지 시도했는지 확인합니다. (새로고침돼도 1번부터 반복하지 않고 이어서 진행)
    const startIndex = readSeqProgress();
    if (startIndex >= list.length) {
      log('이 주소에서 모든 번호를 이미 시도했습니다. 자동 입력을 하지 않습니다.');
      setStatus('모든 번호를 시도했어요. 항목을 직접 눌러 주세요.');
      return;
    }
    runSequence(list, startIndex);
  }

  // 이 주소 전용 "창 열기 버튼을 몇 번 눌렀는지" 기록 이름표를 만듭니다.
  function openKey() {
    return OPEN_KEY_PREFIX + location.pathname + location.search;
  }

  // 이 주소에서 창 열기 버튼을 누른 횟수(n)와 마지막으로 누른 시각(t)을 읽습니다. 기록이 없거나 2분이 지나면 0회입니다.
  function readOpenInfo() {
    try {
      // 저장된 기록(글자)을 꺼냅니다.
      const raw = window.sessionStorage.getItem(openKey());
      if (!raw) { return { n: 0, t: 0 }; }
      const info = JSON.parse(raw);
      if (!info || typeof info.n !== 'number' || typeof info.t !== 'number' || Date.now() - info.t > SEQ_TTL_MS) { return { n: 0, t: 0 }; }
      return { n: Math.floor(info.n), t: info.t };
    } catch (e) {
      return { n: 0, t: 0 };
    }
  }

  // "n 번 눌렀음" 이라고 기록합니다. (같은 버튼을 계속 누르는 일을 막기 위함, 비밀번호는 들어 있지 않음)
  function writeOpenInfo(n) {
    try {
      // 횟수(n)와 현재 시각(t)을 글자로 저장합니다.
      window.sessionStorage.setItem(openKey(), JSON.stringify({ n: n, t: Date.now() }));
    } catch (e) {
      // 저장이 막혀 있어도 동작에는 문제 없으므로 무시합니다.
    }
  }

  // 이 사이트에 "창 열기 버튼"이 정해져 있는지 확인합니다.
  function hasOpenRule() {
    // 사이트 규칙에 열기 버튼 선택자나 글자가 하나라도 있는지 봅니다.
    const rule = currentRule();
    return rule.openSelectors.length > 0 || rule.openText.length > 0;
  }

  // 지금 화면에서 "비밀번호 창을 열어 주는 버튼"을 찾습니다. (눈에 보이고 눌릴 수 있는 것만) 없으면 null.
  // 선택자(언어와 무관)를 먼저 시도하고, 없으면 버튼 글자(예: View content / 내용물 보기)로 찾습니다.
  function findOpenButton() {
    const rule = currentRule();
    // 1) 선택자로 찾기 (사이트가 어떤 언어로 보이든 같은 버튼을 찾음)
    for (let i = 0; i < rule.openSelectors.length; i++) {
      const list = document.querySelectorAll(rule.openSelectors[i]);
      for (let j = 0; j < list.length; j++) {
        if (!list[j].disabled && isVisible(list[j])) { return list[j]; }
      }
    }
    // 2) 버튼 글자로 찾기 (선택자로 못 찾았을 때의 대비책)
    if (rule.openText.length > 0) {
      // 눌릴 수 있는 요소를 모두 모아 글자가 같은 것을 찾습니다.
      const all = document.querySelectorAll('button, a, [role="button"]');
      for (let i = 0; i < all.length; i++) {
        const label = (all[i].textContent || '').trim().toLowerCase();
        for (let j = 0; j < rule.openText.length; j++) {
          if (label === rule.openText[j].toLowerCase() && !all[i].disabled && isVisible(all[i])) { return all[i]; }
        }
      }
    }
    return null;
  }

  // 자동 실행이 ON 일 때, 비밀번호 창이 아직 없으면 "창 열기 버튼"을 눌러 줍니다. (transfer.it 의 "내용물 보기")
  //  - 테스트 모드: 누르지 않고 그 버튼에 초록 테두리만 표시합니다.
  //  - 자동 입력 목록이 비었거나, 이미 모든 번호를 시도했으면 누르지 않습니다.
  //  - 같은 주소에서 최대 2번(처음 + 6초 뒤 한 번)만 누르고 더는 누르지 않습니다. (무한 반복 방지)
  function maybeAutoOpen() {
    // 열기 버튼이 없는 사이트이거나 자동 실행이 꺼져 있으면 아무것도 하지 않습니다.
    if (!hasOpenRule() || !isAutoOn()) { return; }
    // 자동 입력 목록이 비었거나, 이 주소에서 모든 번호를 이미 시도했다면 창을 다시 열 필요가 없습니다.
    const list = getAutoList();
    if (list.length === 0 || readSeqProgress() >= list.length) { return; }
    // 누를 버튼이 지금 화면에 있는지 확인합니다. (페이지가 아직 로딩 중이면 없을 수 있음 → 다음 확인 때 다시 시도)
    const button = findOpenButton();
    if (!button) { return; }
    // 테스트 모드: 표시만 하고 누르지 않습니다.
    if (isDryRun()) {
      if (highlighted.indexOf(button) === -1) {
        highlightInput(button);
        log('[테스트 모드] 비밀번호 창을 열기 위해 자동으로 누를 버튼을 감지했습니다: ' + describeElement(button));
        setStatus('테스트 모드: 비밀번호 창을 열 버튼에 초록 테두리만 표시했어요.');
      }
      return;
    }
    // 이미 누른 횟수와 시각을 확인해, 너무 자주/많이 누르지 않게 합니다.
    const info = readOpenInfo();
    if (info.n >= 2 || (info.n === 1 && Date.now() - info.t < OPEN_RETRY_MS)) { return; }
    // 누르기 "전에" 먼저 기록합니다. (같은 버튼을 두 번 누르는 일 방지)
    writeOpenInfo(info.n + 1);
    log('비밀번호 창을 열기 위해 버튼을 눌렀습니다: ' + describeElement(button));
    setStatus('비밀번호 창을 여는 중이에요...');
    button.click();
  }

  // 지금 화면에서 입력창을 찾아보고, 있으면 처리합니다.
  function scanAndHandle() {
    if (autoDone) { return; }
    const target = findPasswordInput(false);
    if (target) {
      // 서버가 만든 화면을 브라우저가 다시 붙이는 사이트(mypikpak)는, 페이지가 뜬 뒤 정해진 시간이 지나야 "자동" 입력을 시작합니다.
      // (테스트 모드는 입력하지 않으므로 기다리지 않음) 기다리는 동안에도 감시는 계속되어 시간이 되면 자동으로 이어집니다.
      if (!isDryRun() && performance.now() < currentRule().settleMs) { return; }
      handleAutoTarget(target);
      return;
    }
    // (maybeAutoOpen 은 조건이 맞지 않으면 아무것도 하지 않고 바로 돌아옵니다)
    // 입력창이 아직 없으면, 창을 열어 주는 버튼이 있는 사이트(transfer.it)에서는 자동으로 열어 줍니다.
    maybeAutoOpen();
  }

  // 화면이 여러 번 바뀌어도 0.05초에 한 번만 검사하도록 모아서 실행합니다.
  function scheduleScan() {
    if (autoDone || scanTimer !== null) { return; }
    scanTimer = setTimeout(function () {
      scanTimer = null;
      scanAndHandle();
    }, 50);
  }

  // 자동 입력 감시를 (다시) 시작합니다. 설정이 바뀔 때마다 호출됩니다.
  // 테스트 모드 ON 이거나 자동 입력 ON 일 때만 감시하고, 둘 다 꺼져 있으면 아무것도 하지 않습니다.
  function restartWatch() {
    cancelSequence();         // 진행 중이던 순차 입력이 있으면 중단
    stopWatching();
    autoDone = false;
    if (!isDryRun() && !isAutoOn()) {
      autoDone = true;
      return;
    }
    scanAndHandle();          // 입력창이 이미 있으면 바로 처리
    if (autoDone) { return; } // 이미 처리했으면 감시할 필요 없음
    // MutationObserver: 페이지 모양이 바뀔 때마다 알려주는 감시자입니다.
    // (React/Vue 사이트는 입력창을 나중에 그리기 때문에 이 감시가 필요합니다)
    observer = new MutationObserver(scheduleScan);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['type', 'name', 'placeholder', 'style', 'class', 'hidden', 'disabled', 'readonly']
    });
    // 감시자는 열린 Shadow DOM / iframe 안쪽의 변화를 보지 못하므로, 같은 일을 주기적으로도 다시 확인합니다.
    // (모달이 늦게 뜨거나 다시 그려져도 놓치지 않게 하는 안전망)
    pollTimer = setInterval(scheduleScan, SCAN_POLL_MS);
    // (pollTimer 는 stopWatching 에서 함께 정리되므로 계속 남아 있지 않습니다)
    // 사이트별 제한 시간(기본 60초)이 지나도 입력창이 안 나오면 감시를 그만둡니다. (무한 감시 방지)
    watchTimer = setTimeout(function () {
      if (!autoDone) {
        stopWatching();
        log('입력창이 나타나지 않아 감시를 종료했습니다.');
      }
    }, currentRule().watchLimitMs);
  }

  // 구역 A 의 "자동 입력 ON/OFF" 스위치를 바꿉니다.
  function setAutoOn(on) {
    // 스위치 상태를 저장하고, 바로 화면 감시를 다시 시작합니다.
    GM_setValue(KEY_AUTO_ON, on);
    setStatus(on ? '자동 입력 ON: 비밀번호 창이 뜨면 자동으로 입력해요.' : '자동 입력 OFF');
    restartWatch();
  }

  // "테스트 모드" 스위치를 바꿉니다. (패널과 템퍼몽키 메뉴가 함께 사용)
  function setDryRun(on) {
    // 테스트 모드 상태를 저장합니다.
    GM_setValue(KEY_DRY_RUN, on);
    if (!on) { clearHighlights(); }   // 테스트 모드를 끄면 초록 테두리 제거
    if (ui) { ui.dryCheck.checked = on; }
    setStatus(on ? '테스트 모드 ON: 초록 테두리만 표시하고 입력/제출은 안 해요.' : '테스트 모드 OFF: 실제로 입력하고 확인 버튼을 눌러요.');
    restartWatch();
  }

  // ===== 9. 선택 입력 (구역 B) =====

  // 사용자가 목록의 버튼을 눌렀을 때: 그 비밀번호를 지금 입력창에 즉시 넣고 확인 버튼까지 누릅니다.
  // 입력창이 아직 안 보이면 잠깐(4초) 기다리며 다시 찾습니다. (창이 늦게 뜨거나 다시 그려지는 사이트 대비)
  function applySelected(secret, label) {
    // 이미 처리 중이면(연타) 무시합니다. → 한 번 눌러도 입력·제출은 딱 1번만 실행됩니다.
    if (manualBusy) { return; }
    manualBusy = true;
    const startedAt = Date.now();
    const deadline = startedAt + MANUAL_WAIT_MS;
    let openTried = false;   // 창 열기 버튼은 이번 클릭에서 한 번만 누릅니다.
    // 입력창을 찾아보고, 없으면 마감 시간까지 조금씩 기다리며 다시 찾습니다.
    // (look 은 스스로를 다시 예약하는 작은 반복 함수입니다)
    (function look() {
      const el = findPasswordInput(true);
      if (el) { performManual(el, secret, label); return; }
      // 일정 시간이 지나도 창이 안 보이면: (이 사이트에 열기 버튼이 있다면) 비밀번호 창을 열어 줍니다. 테스트 모드에서는 누르지 않음.
      if (!openTried && hasOpenRule() && Date.now() - startedAt >= MANUAL_OPEN_AFTER_MS) {
        openTried = true;
        // 이 사이트의 "창 열기 버튼"을 찾습니다.
        const openBtn = findOpenButton();
        if (openBtn && !isDryRun()) {
          log('비밀번호 창이 없어 열기 버튼을 눌렀습니다: ' + describeElement(openBtn));
          openBtn.click();
        }
      }
      if (Date.now() < deadline) { setTimeout(look, MANUAL_POLL_MS); return; }
      // 끝까지 못 찾았으면 안내만 하고 아무것도 하지 않습니다.
      manualBusy = false;
      setStatus('비밀번호 입력창을 찾지 못했어요. 비밀번호 창을 먼저 띄워 주세요.');
      log('선택 입력: 비밀번호 입력창을 찾지 못했습니다.');
    })();
  }

  // 찾아낸 입력창(el)에 사용자가 고른 비밀번호를 넣고 확인 버튼을 누릅니다. (테스트 모드면 초록 테두리만)
  function performManual(el, secret, label) {
    // 테스트 모드: 초록 테두리만 표시하고, 연타 방지 표시는 바로 풀어 줍니다.
    if (isDryRun()) {
      manualBusy = false;
      highlightInput(el);
      log('[테스트 모드] 선택 입력: 입력과 제출은 하지 않았습니다.');
      setStatus('테스트 모드라서 초록 테두리만 표시했어요. (입력/제출 안 함)');
      return;
    }
    // 사용자가 직접 골랐으니 자동 입력 감시와 순차 입력은 멈춥니다. (둘이 동시에 입력하는 일 방지)
    stopWatching();
    cancelSequence();
    fillInput(el, secret);        // 선택한 비밀번호 입력 (값은 로그에 남기지 않음)
    log('선택 입력을 완료했습니다: ' + describeElement(el));
    setStatus('"' + label + '" 입력 완료. 확인 버튼을 누르는 중...');
    setTimeout(function () {
      // 그 사이 창이 다시 그려졌다면 새 입력창에 다시 넣고 제출합니다.
      const live = resolveLiveInput(el, secret);
      if (live) { trySubmit(live, 1, null, secret); } else { log('입력창이 사라져 제출을 건너뜁니다.'); }
    }, SUBMIT_DELAY_MS);
    // 제출 재시도가 끝날 즈음 다시 누를 수 있게 풀어 줍니다.
    setTimeout(function () { manualBusy = false; }, SUBMIT_DELAY_MS * (SUBMIT_MAX_TRIES + 2));
  }

  // [📋 클립보드 바로 입력] 버튼을 눌렀을 때만 실행됩니다. (페이지가 열릴 때 몰래 읽는 일은 절대 없음)
  // 복사해 둔 글자를 읽어 앞뒤 공백/줄바꿈을 지운 뒤, 비밀번호 입력창에 넣고 확인 버튼까지 누릅니다.
  function pasteFromClipboard() {
    // 실패했을 때 보여 줄 친절한 안내 문구
    const friendly = '클립보드가 비어 있거나 접근 권한이 필요합니다. 비밀번호를 복사한 뒤 다시 눌러 주세요. (브라우저가 클립보드 허용을 물으면 "허용")';
    // 이 브라우저가 클립보드 읽기를 지원하지 않는 경우
    // (안내만 하고 끝냅니다. 오류로 멈추지 않음)
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
      setStatus('이 브라우저에서는 클립보드 읽기를 쓸 수 없어요. 구역 B 에 비밀번호를 등록해 주세요.');
      return;
    }
    // 읽기에 성공하면 정리해서 입력하고, 거부/오류가 나면 멈추지 않고 안내 문구만 보여 줍니다.
    navigator.clipboard.readText().then(function (clipText) {
      const cleaned = (clipText || '').trim();   // 앞뒤 공백·줄바꿈 제거
      if (!cleaned) { setStatus(friendly); return; }
      if (cleaned.length > SECRET_MAX_LENGTH) { setStatus('클립보드 글자가 너무 길어요. 비밀번호만 복사해 주세요.'); return; }
      applySelected(cleaned, '클립보드');
    }).catch(function () {
      setStatus(friendly);
    });
  }

  // 목록(자동/선택)에 새 비밀번호를 추가합니다. (별명 없이 비밀번호만)
  function addItem(kind, secret) {
    const api = listApi(kind);
    // 현재 목록을 가져오고, 입력값이 올바른지 하나씩 검사합니다.
    const list = api.get();
    // 비밀번호가 비었거나 너무 길거나, 목록이 가득 찼으면 안내만 하고 추가하지 않습니다.
    if (!secret) { setStatus('비밀번호를 입력해 주세요.'); return false; }
    if (secret.length > SECRET_MAX_LENGTH) { setStatus('비밀번호가 너무 길어요.'); return false; }
    if (list.length >= LIST_MAX_ITEMS) { setStatus('목록은 최대 ' + LIST_MAX_ITEMS + '개예요.'); return false; }
    // 항목마다 겹치지 않는 번호표(id)를 만듭니다.
    const id = 'i' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36);
    // 새 항목을 목록 맨 뒤에 붙이고 저장합니다. (외부로 나가지 않음)
    list.push({ id: id, secret: secret });
    api.save(list);
    setStatus('추가했어요.');
    return true;
  }

  // 목록에서 항목 하나를 삭제합니다. (자동 입력 목록은 번호가 자동으로 다시 매겨집니다)
  function removeItem(kind, id) {
    // 어느 목록(자동/선택)인지에 맞는 꺼내기/저장 함수를 가져옵니다.
    const api = listApi(kind);
    // 지울 항목만 빼고 나머지로 목록을 다시 만들어 바로 저장합니다.
    api.save(api.get().filter(function (item) { return item.id !== id; }));
    setStatus('삭제했어요.');
  }

  // 목록의 항목 하나의 비밀번호를 수정합니다. (비밀번호는 비우면 안 됨)
  function updateItem(kind, id, secret) {
    // 수정도 추가와 같은 방식으로 목록 함수를 고릅니다.
    const api = listApi(kind);
    // 비밀번호가 비었거나 너무 길면 수정하지 않습니다.
    if (!secret) { setStatus('비밀번호를 입력해 주세요.'); return false; }
    if (secret.length > SECRET_MAX_LENGTH) { setStatus('비밀번호가 너무 길어요.'); return false; }
    // 고칠 항목을 찾아 값을 바꾸고 바로 저장합니다.
    const list = api.get();
    for (let i = 0; i < list.length; i++) {
      if (list[i].id === id) {
        list[i].secret = secret;
        api.save(list);
        setStatus('수정했어요.');
        return true;
      }
    }
    return false;
  }

  // ===== 10. 패널 화면(UI) =====

  // 패널에 쓸 글꼴 이름들입니다. 내 PC 에 설치된 폰트만 사용하고, 인터넷에서 내려받지 않습니다.
  // (OS 마다 폰트를 부르는 이름이 달라서 영어/한글 이름을 모두 적어 둡니다)
  const FONT_MAIN = 'Hakgyoansim Geurimilgi OTF R';
  const FONT_ALIASES = ['Hakgyoansim Geurimilgi OTF R', 'Hakgyoansim Geurimilgi', 'HakgyoansimGeurimilgiOTF', 'HakgyoansimGeurimilgiOTF-R', '학교안심 그림일기 OTF R', '학교안심 그림일기'];
  // 폰트가 없는 PC 에서도 깨지지 않도록 마지막에 기본 산세리프(sans-serif)를 넣습니다.
  const FONT_STACK = '"' + FONT_MAIN + '", "학교안심 그림일기 OTF R", "학교안심 그림일기", "HakgyoansimGeurimilgiOTF", sans-serif';

  // @font-face: "내 PC 에 설치된(local) 폰트를 이 이름으로 쓰겠다" 는 선언입니다. (url 주소는 쓰지 않음)
  // 설치되어 있지 않으면 조용히 무시되고 sans-serif 로 대체됩니다.
  const FONT_FACE_CSS = '@font-face { font-family: "' + FONT_MAIN + '"; src: ' +
    FONT_ALIASES.map(function (name) { return 'local("' + name + '")'; }).join(', ') + '; }';

  // 섹션(자동 입력 / 선택 입력)별 저장 이름표와 화면에 보일 제목입니다.
  const SECTIONS = {
    auto: { key: KEY_SEC_AUTO, title: '자동 입력' },
    sel: { key: KEY_SEC_SEL, title: '선택 입력' }
  };

  // 패널 안에서 쓰는 CSS 입니다. Shadow DOM 안에만 적용되므로 사이트 디자인과 섞이지 않습니다.
  // 입력칸/버튼 높이는 --control-height(37px = 기존 [추가] 버튼 높이) 하나로 통일했습니다.
  // 색상은 모두 CSS 변수(--bg, --text ...)로 되어 있어서 라이트/다크 테마를 바꾸면 한 번에 바뀝니다.
  // 글씨 크기는 --ui-font-size 하나(15px = "추가" 영역의 기존 크기)로 모두 통일했습니다. 바꾸려면 이 값 하나만 고치면 됩니다.
  const PANEL_CSS = [
    // 폰트 선언을 Shadow DOM 안에도 넣습니다. (일부 브라우저는 안쪽 선언이 빠지는 문제가 있어 문서 쪽에도 따로 넣음)
    FONT_FACE_CSS,
    // 사이트 CSS 가 물려주는 스타일을 모두 초기화합니다.
    ':host { all: initial; }',
    // 패널 안 모든 요소의 크기 계산 방식과 글꼴을 정합니다.
    '* { box-sizing: border-box; font-family: ' + FONT_STACK + '; }',
    // 라이트 테마 색상표 (기본)
    '.wrap { position: relative; --ui-font-size: 15px; --control-height: 37px; --bg: #ffffff; --text: #1f2328; --muted: #565e6b; --card-bg: #eef2f8; --border: #c5cdd9; --accent: #1d5fe0; --accent-bg: #e3edff; --btn-bg: #eceff4; --btn-hover: #dde2ea; --input-bg: #ffffff; --shadow: rgba(0,0,0,.3); }',
    // 다크 테마 색상표
    '.wrap[data-theme="dark"] { --bg: #1d1f24; --text: #f2f3f5; --muted: #aab1bd; --card-bg: #2a2d35; --border: #4a4f5c; --accent: #8ab4ff; --accent-bg: #2b3a5c; --btn-bg: #343843; --btn-hover: #444a59; --input-bg: #14161a; --shadow: rgba(0,0,0,.7); }',
    // 평소에는 작고 살짝 투명, 마우스를 올리거나 열려 있으면 선명하게
    '.fab { width: 38px; height: 38px; border-radius: 50%; border: 1px solid var(--border); background: var(--bg); color: var(--text); font-size: 19px; line-height: 1; padding: 0; cursor: pointer; opacity: .45; transition: opacity .15s; box-shadow: 0 2px 8px var(--shadow); }',
    '.fab:hover, .fab:focus-visible, .wrap.open .fab { opacity: 1; }',
    // 패널(설정 창): 평소에는 숨겨 두고, 열렸을 때만 아이콘 바로 위에 "오른쪽 정렬"로 펼칩니다.
    // 화면 안에 들어오도록 최대 너비/높이를 제한하고, 넘치면 안에서 세로 스크롤이 생깁니다.
    '.panel { display: none; position: absolute; right: 0; bottom: 48px; width: 380px; max-width: calc(100vw - 32px); max-height: calc(100vh - 80px); overflow-y: auto; overflow-x: hidden; background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 6px 24px var(--shadow); padding: 12px; font-size: var(--ui-font-size); line-height: 1.35; }',
    '.wrap.open .panel { display: block; }',
    // 제목줄(제목 + 테마 전환 + 닫기) 모양
    '.head { display: flex; align-items: center; gap: 6px; font-weight: 700; font-size: var(--ui-font-size); margin-bottom: 8px; }',
    '.head .title { flex: 1; }',
    '.close, .theme { border: 1px solid var(--border); background: var(--btn-bg); color: var(--text); font-size: var(--ui-font-size); cursor: pointer; padding: 5px 10px; border-radius: 8px; }',
    '.close:hover, .theme:hover { background: var(--btn-hover); }',
    // 안내 문구 줄 (내용이 없으면 자동으로 사라짐)
    '.status { margin: 0 0 8px; padding: 6px 8px; background: var(--card-bg); border-radius: 8px; color: var(--text); font-size: var(--ui-font-size); }',
    '.status:empty { display: none; }',
    // 구역(자동 입력, 선택 입력, 하단)을 나누는 가는 선
    '.sec { border-top: 1px solid var(--border); padding-top: 8px; margin-top: 8px; }',
    // 구역 제목 = 접기/펼치기 버튼 (크고 굵게)
    '.sec-toggle { width: 100%; text-align: left; padding: 6px 4px; border: 0; background: transparent; color: var(--text); font-size: var(--ui-font-size); font-weight: 700; cursor: pointer; }',
    '.sec-toggle:hover { color: var(--accent); }',
    '.sec-body.closed { display: none; }',
    // 한 줄에 입력칸과 버튼을 나란히 놓는 규칙
    '.row { display: flex; gap: 6px; align-items: center; margin: 5px 0; }',
    // 입력칸 모양
    // (입력칸과 [추가]/[저장] 버튼은 같은 --control-height 를 써서 높이가 항상 똑같습니다)
    'input[type="text"] { flex: 1; min-width: 0; height: var(--control-height); box-sizing: border-box; padding: 0 9px; border: 1px solid var(--border); border-radius: 8px; font-size: var(--ui-font-size); background: var(--input-bg); color: var(--text); }',
    // 추가/저장/취소 같은 보조 버튼, 아이콘(✏️ 🗑️) 버튼 모양
    'button.btn, button.icon { height: var(--control-height); box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; padding: 0 11px; border: 1px solid var(--border); border-radius: 8px; background: var(--btn-bg); color: var(--text); font-size: var(--ui-font-size); cursor: pointer; white-space: nowrap; }',
    'button.icon { padding: 0 7px; }',
    'button.btn:hover, button.icon:hover { background: var(--btn-hover); }',
    // 클립보드 바로 입력 버튼: 눈에 잘 띄는 큰 버튼
    'button.clip { width: 100%; padding: 12px 12px; margin: 0 0 4px; border: 2px solid var(--accent); border-radius: 10px; background: var(--accent-bg); color: var(--text); font-size: var(--ui-font-size); font-weight: 700; cursor: pointer; }',
    'button.clip:hover { background: var(--card-bg); }',
    // 목록의 별명 버튼(누르면 바로 입력): 긴 별명은 ... 으로 줄임
    'button.pick { flex: 1; min-width: 0; min-height: var(--control-height); box-sizing: border-box; text-align: left; padding: 6px 12px; border: 1px solid var(--accent); border-radius: 8px; background: var(--accent-bg); color: var(--text); font-size: var(--ui-font-size); cursor: pointer; white-space: normal; word-break: break-all; }',
    'button.pick:hover { background: var(--card-bg); }',
    // 자동 입력 목록의 항목 한 줄: 끌 수 있다는 표시(grab 커서), 끌고 있는 항목은 반투명, 놓을 자리는 위/아래 굵은 선으로 표시
    '.item { border-top: 3px solid transparent; border-bottom: 3px solid transparent; border-radius: 4px; }',
    '.item[draggable="true"] { cursor: grab; }',
    '.item.dragging { opacity: .45; cursor: grabbing; }',
    '.item.dragging * { cursor: grabbing; }',
    '.item.drop-before { border-top-color: var(--accent); }',
    '.item.drop-after { border-bottom-color: var(--accent); }',
    // 끌기 손잡이(⠿)
    '.grip { cursor: grab; user-select: none; color: var(--muted); min-width: 16px; text-align: center; }',
    // 자동 입력 목록의 순서 번호(1. 2. 3. ...)
    '.num { min-width: 26px; text-align: right; font-weight: 700; }',
    // 목록이 비었을 때 문구 / 스위치 줄 모양
    '.empty { color: var(--muted); font-size: var(--ui-font-size); padding: 4px; }',
    'label.sw { display: flex; gap: 8px; align-items: center; cursor: pointer; font-size: var(--ui-font-size); padding: 3px 0; }',
    'label.sw input { width: 20px; height: 20px; margin: 0; accent-color: var(--accent); font-size: var(--ui-font-size); }'
  ].join('\n');

  // 문서(웹페이지) 쪽에도 폰트 선언을 한 번 넣습니다. (Shadow DOM 안의 @font-face 가 무시되는 브라우저 버그 대비)
  // 사이트 글자 모양에는 영향이 없고, 우리 폰트 이름을 "선언"만 합니다.
  function injectDocumentFont() {
    // 이미 넣었다면 다시 넣지 않습니다.
    if (document.getElementById('autofill-font-face')) { return; }
    const style = document.createElement('style');
    // 나중에 중복 확인할 수 있게 id 를 붙입니다.
    style.id = 'autofill-font-face';
    style.textContent = FONT_FACE_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  // 화면 요소를 한 줄로 만들어 주는 도우미입니다. (HTML 문자열을 끼워 넣지 않고 글자만 넣어서 안전)
  function makeEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) { el.className = className; }
    if (text) { el.textContent = text; }
    return el;
  }

  // 글자 입력칸을 만듭니다. 비밀번호를 무슨 글자로 치는지 바로 보이도록 type="text" 이고,
  // 자동완성·맞춤법 밑줄·자동 대문자 등은 꺼서 오타 없이 그대로 입력되게 합니다.
  function makeInput(type, placeholder, className) {
    const input = makeEl('input', className);
    input.type = type;
    input.placeholder = placeholder;
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('autocorrect', 'off');
    return input;
  }

  // 작은 아이콘 버튼(✏️ 🗑️)을 만듭니다.
  // 누를 때 이벤트가 위로 번지지 않게(stopPropagation) 해서, 비밀번호가 의도치 않게 입력되는 일이 없습니다.
  function makeIconButton(symbol, extraClass, label, onClick) {
    const btn = makeEl('button', 'icon ' + extraClass, symbol);
    btn.type = 'button';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    // 버튼을 눌러도 비밀번호 입력창에서 포커스가 빠지지 않게 합니다.
    btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
    btn.addEventListener('click', function (e) { e.stopPropagation(); onClick(); });
    return btn;
  }

  // 현재 테마(light/dark)를 돌려줍니다. 저장된 값이 없으면 라이트입니다.
  function getTheme() {
    return GM_getValue(KEY_THEME, 'light') === 'dark' ? 'dark' : 'light';
  }

  // 테마를 화면에 적용하고, 헤더 버튼의 글자(☀️ 라이트 / 🌙 다크)를 바꿉니다.
  function applyTheme(theme) {
    // CSS 가 data-theme 값을 보고 색상표(라이트/다크)를 고릅니다.
    ui.wrap.setAttribute('data-theme', theme);
    ui.themeBtn.textContent = theme === 'dark' ? '🌙 다크' : '☀️ 라이트';
    ui.themeBtn.setAttribute('aria-label', '테마 전환 (현재: ' + (theme === 'dark' ? '다크' : '라이트') + ')');
  }

  // 헤더의 테마 버튼을 눌렀을 때: 라이트 ↔ 다크 전환 후 저장합니다. (다른 사이트/새로고침 후에도 유지)
  function toggleTheme() {
    // 지금과 반대되는 테마를 고릅니다.
    const next = getTheme() === 'dark' ? 'light' : 'dark';
    GM_setValue(KEY_THEME, next);
    applyTheme(next);
  }

  // 화면의 두 섹션(자동 입력/선택 입력)을 저장된 열림 상태에 맞게 접거나 펼칩니다.
  function renderSections() {
    Object.keys(SECTIONS).forEach(function (kind) {
      const open = isSectionOpen(SECTIONS[kind].key);
      const sec = ui.sections[kind];
      // 제목 글자 뒤에 ▼(열림) / ▶(닫힘) 표시를 붙입니다.
      sec.toggle.textContent = SECTIONS[kind].title + (open ? ' ▼' : ' ▶');
      sec.toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      sec.body.classList.toggle('closed', !open);
    });
  }

  // 두 목록(자동 입력/선택 입력)을 모두 다시 그립니다.
  function renderAll() {
    renderItems('auto');
    renderItems('sel');
    renderSections();
  }

  // 패널을 닫습니다. 수정 중이던 항목도 닫습니다.
  function closePanel() {
    ui.wrap.classList.remove('open');
    // 수정 중이던 항목이 있으면 수정 상태를 닫습니다.
    editingId = null;
    renderAll();
  }

  // 패널을 열거나 닫습니다. (🔑 아이콘, 템퍼몽키 메뉴가 함께 사용)
  function togglePanel() {
    if (ui.wrap.classList.contains('open')) { closePanel(); } else { ui.wrap.classList.add('open'); }
  }

  // 목록 하나(kind = 'auto' 또는 'sel')를 현재 저장된 내용으로 다시 그립니다.
  function renderItems(kind) {
    const box = ui.sections[kind].list;
    // 먼저 기존 내용을 모두 비웁니다.
    box.textContent = '';
    const list = listApi(kind).get();
    if (list.length === 0) {
      box.appendChild(makeEl('div', 'empty', '비어 있어요'));
      return;
    }
    // 항목마다 한 줄(또는 수정 중이면 수정 칸)을 만듭니다.
    // (index 는 0부터 시작하는 위치이고, 화면에는 +1 한 번호가 표시됩니다)
    list.forEach(function (item, index) {
      // 수정 중인 항목은 수정 칸으로, 나머지는 평소 모양으로 그립니다.
      if (editingId === item.id) {
        box.appendChild(buildEditRow(kind, item, index));
      } else {
        box.appendChild(buildItemRow(kind, item, index));
      }
    });
  }

  // 드래그를 끝냅니다. (놓았을 때/취소했을 때 모두) 표시를 지우고, 직후의 실수 클릭을 막기 위해 시각을 기록합니다.
  function finishDrag() {
    dragState = null;
    lastDragEndAt = Date.now();
    const box = ui.sections.auto.list;
    Array.prototype.forEach.call(box.querySelectorAll('.item'), function (el) {
      el.classList.remove('dragging', 'drop-before', 'drop-after');
    });
  }

  // 놓을 자리 표시(위/아래 굵은 선)를 모두 지웁니다.
  function clearDropMarks(box) {
    Array.prototype.forEach.call(box.querySelectorAll('.item'), function (el) {
      el.classList.remove('drop-before', 'drop-after');
    });
  }

  // 마우스 위치로 "어느 항목의 위/아래에 놓을지"를 계산합니다. 항목 위가 아니면 맨 위/맨 아래로 봅니다.
  function dropTargetFor(e, box) {
    // 목록에 있는 모든 항목 줄을 모읍니다. (항목이 없으면 놓을 곳도 없음)
    const items = box.querySelectorAll('.item');
    if (items.length === 0) { return null; }
    // 마우스가 항목 줄 위에 있는지 확인합니다.
    const over = e.target && e.target.closest ? e.target.closest('.item') : null;
    if (over) {
      const rect = over.getBoundingClientRect();
      return { id: over.getAttribute('data-id'), position: e.clientY < rect.top + rect.height / 2 ? 'before' : 'after' };
    }
    // (항목 위가 아닌 곳: 줄 사이의 틈이나 목록의 아래쪽 빈 공간)
    // 항목 사이 빈 곳/아래쪽이면: 맨 위보다 위는 첫 항목 앞, 그 밖에는 마지막 항목 뒤
    const first = items[0];
    if (e.clientY < first.getBoundingClientRect().top) { return { id: first.getAttribute('data-id'), position: 'before' }; }
    return { id: items[items.length - 1].getAttribute('data-id'), position: 'after' };
  }

  // 자동 입력 목록(box)에 "끌어다 놓기" 이벤트(dragover/dragleave/drop)를 연결합니다. 섹션을 만들 때 한 번만 호출합니다.
  function attachDropHandlers(box) {
    // 끄는 중 항목 위를 지나갈 때: 놓을 자리를 위/아래 선으로 보여 줍니다.
    box.addEventListener('dragover', function (e) {
      if (!dragState) { return; }
      e.preventDefault();   // 이걸 해야 "여기에 놓을 수 있음" 이 됩니다.
      if (e.dataTransfer) { e.dataTransfer.dropEffect = 'move'; }
      // 지금 마우스 위치가 가리키는 "놓을 자리"를 계산하고, 이전 표시는 지웁니다.
      const target = dropTargetFor(e, box);
      clearDropMarks(box);
      if (!target) { return; }
      Array.prototype.forEach.call(box.querySelectorAll('.item'), function (el) {
        if (el.getAttribute('data-id') === target.id && target.id !== dragState.id) {
          el.classList.add(target.position === 'after' ? 'drop-after' : 'drop-before');
        }
      });
    });
    // 목록 밖으로 나가면 표시를 지웁니다.
    // (항목 사이를 지나갈 때마다 dragleave 가 계속 발생하므로, 진짜 밖으로 나갔을 때만 지우도록 확인)
    // (relatedTarget: 마우스가 옮겨 간 곳. 목록 안쪽이면 그대로 두고, 밖이면 표시를 지움)
    box.addEventListener('dragleave', function (e) {
      if (!e.relatedTarget || !box.contains(e.relatedTarget)) { clearDropMarks(box); }
    });
    // 놓았을 때: 순서를 바꾸고 바로 저장한 뒤, 번호(1. 2. 3.)가 다시 매겨지도록 목록을 다시 그립니다.
    box.addEventListener('drop', function (e) {
      if (!dragState) { return; }
      e.preventDefault();
      // 끌어 온 항목의 id 를 먼저 꺼내 둡니다. (finishDrag 가 dragState 를 비우기 때문)
      const draggedId = dragState.id;
      const target = dropTargetFor(e, box);
      const changed = !!target && reorderItem(draggedId, target.id, target.position);
      finishDrag();
      if (changed) {
        renderItems('auto');
        setStatus('순서를 바꿨어요.');
      }
    });
  }

  // 항목 한 줄을 만듭니다.
  // 자동 입력: [⠿ 끌기] [번호] [비밀번호 버튼] [✏️] [🗑️] / 선택 입력: [비밀번호 버튼] [✏️] [🗑️]
  function buildItemRow(kind, item, index) {
    // group: 항목 한 줄을 담는 상자 (자동 입력 목록에서는 이 상자 전체가 끌 수 있는 대상)
    const group = makeEl('div', 'item');
    // 놓을 자리를 계산할 때 어느 항목인지 알아보도록 id 를 달아 둡니다. (비밀번호가 아님)
    group.setAttribute('data-id', item.id);
    const row = makeEl('div', 'row');
    // 자동 입력 목록: 끌기 손잡이와 순서 번호(1. 2. 3. ...)
    if (kind === 'auto') {
      const grip = makeEl('span', 'grip', '⠿');
      grip.setAttribute('aria-hidden', 'true');
      grip.title = '끌어서 순서 바꾸기';
      row.appendChild(grip);
      row.appendChild(makeEl('span', 'num', (index + 1) + '.'));
    }
    // 비밀번호 버튼: 저장된 비밀번호가 그대로 보입니다. 누르면 즉시 입력 + 확인 버튼 클릭
    const pick = makeEl('button', 'pick', item.secret);
    pick.type = 'button';
    pick.title = '클릭하면 바로 입력';
    pick.setAttribute('aria-label', (kind === 'auto' ? (index + 1) + '번 ' : '') + '비밀번호 입력');
    // 직접 누르면 순서와 상관없이 이 항목이 즉시 입력됩니다. (방금 드래그한 직후의 실수 클릭은 무시)
    pick.addEventListener('click', function () {
      if (dragState || Date.now() - lastDragEndAt < DRAG_CLICK_BLOCK_MS) { return; }
      applySelected(item.secret, kind === 'auto' ? (index + 1) + '번' : '선택 항목');
    });
    row.appendChild(pick);
    // ✏️ 수정, 🗑️ 삭제: 입력을 실행하지 않습니다.
    row.appendChild(makeIconButton('✏️', 'edit', '수정', function () {
      editingId = item.id;
      renderAll();
    }));
    row.appendChild(makeIconButton('🗑️', 'del', '삭제', function () {
      removeItem(kind, item.id);
      renderAll();
    }));
    // 완성한 한 줄을 상자에 넣습니다.
    group.appendChild(row);
    // 자동 입력 목록이고 수정 중인 항목이 없을 때만 끌 수 있습니다. (수정 중에는 입력칸 글자를 마우스로 선택할 수 있도록 꺼 둠)
    const canDrag = kind === 'auto' && editingId === null;
    group.setAttribute('draggable', canDrag ? 'true' : 'false');
    if (canDrag) {
      // 끌기 시작: 이 항목을 기억하고 반투명하게 만듭니다. (끌어갈 글자에는 비밀번호를 넣지 않음)
      group.addEventListener('dragstart', function (e) {
        dragState = { id: item.id };
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', 'autofill-item');
        }
        group.classList.add('dragging');
      });
      // 끌기 끝(놓았든 취소했든): 표시를 지우고, 직후의 실수 클릭을 막습니다.
      // (취소했을 때도 dragend 는 발생하므로 표시가 남지 않습니다)
      group.addEventListener('dragend', finishDrag);
    }
    return group;
  }

  // 수정 중인 항목의 한 줄을 만듭니다: [번호(자동 입력만)] [비밀번호 칸] [저장] [취소]
  // 수정 중에는 입력칸의 글자를 마우스로 선택할 수 있도록 끌기(draggable)를 꺼 둡니다.
  function buildEditRow(kind, item, index) {
    // 수정 칸 한 줄
    const row = makeEl('div', 'row edit-row');
    row.setAttribute('draggable', 'false');
    // 수정 칸에 들어갈 입력칸과 버튼들을 만듭니다. (별명은 없고 비밀번호 1칸뿐, 글자가 그대로 보임)
    const secretInput = makeInput('text', '비밀번호', 'e-secret');
    secretInput.setAttribute('draggable', 'false');
    secretInput.value = item.secret;   // 현재 비밀번호를 미리 채워 둡니다.
    const saveBtn = makeEl('button', 'btn e-save', '저장');
    saveBtn.type = 'button';
    const cancelBtn = makeEl('button', 'btn e-cancel', '취소');
    cancelBtn.type = 'button';
    // [저장]: 바로 저장소에 반영하고 수정 상태를 끝냅니다. (비밀번호가 비어 있으면 수정 상태 유지)
    saveBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (updateItem(kind, item.id, secretInput.value)) {
        editingId = null;
        renderAll();
      }
    });
    // [취소]: 아무것도 바꾸지 않고 수정 상태를 끝냅니다.
    cancelBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      editingId = null;
      renderAll();
    });
    // Enter 로 저장, 입력칸에서 바로 수정할 수 있습니다.
    secretInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { saveBtn.click(); } });
    // 자동 입력 목록에서는 번호를 앞에 붙여 순서를 알 수 있게 합니다.
    if (kind === 'auto') { row.appendChild(makeEl('span', 'num', (index + 1) + '.')); }
    // 왼쪽부터 비밀번호 칸 → 저장 → 취소 순서로 붙입니다.
    row.appendChild(secretInput);
    row.appendChild(saveBtn);
    row.appendChild(cancelBtn);
    return row;
  }

  // 섹션(접기/펼치기 제목 + 본문) 하나를 만듭니다. 본문에는 목록과 "추가" 입력 줄이 들어갑니다.
  function buildSection(kind) {
    // 섹션 바깥 상자 (자동 입력 / 선택 입력 공통 구조)
    const sec = makeEl('div', 'sec sec-' + kind);
    // 제목 버튼: 누르면 본문을 접거나 펼치고, 상태를 저장합니다.
    const toggle = makeEl('button', 'sec-toggle toggle-' + kind);
    toggle.type = 'button';
    // 본문: 접으면 통째로 숨겨지는 영역
    const body = makeEl('div', 'sec-body body-' + kind);
    toggle.addEventListener('click', function () {
      setSectionOpen(SECTIONS[kind].key, !isSectionOpen(SECTIONS[kind].key));
      renderSections();
    });
    // 자동 입력 섹션 맨 위에는 "자동 실행" ON/OFF 스위치를 둡니다.
    let autoCheck = null;
    if (kind === 'auto') {
      const label = makeEl('label', 'sw');
      autoCheck = makeEl('input', 'a-auto');
      autoCheck.type = 'checkbox';
      autoCheck.checked = isAutoOn();   // 저장된 상태를 스위치에 반영
      label.appendChild(autoCheck);
      label.appendChild(makeEl('span', '', '자동 실행 ON/OFF'));
      body.appendChild(label);
      autoCheck.addEventListener('change', function () { setAutoOn(autoCheck.checked); });
    }
    // 목록이 그려질 자리 (renderItems 가 채움)
    const list = makeEl('div', 'list list-' + kind);
    // 자동 입력 목록에만 끌어다 놓기(순서 변경)를 연결합니다.
    if (kind === 'auto') { attachDropHandlers(list); }
    body.appendChild(list);
    // 추가 입력 줄: [비밀번호(가림)] [추가] — 별명 칸은 없습니다.
    const addRow = makeEl('div', 'row');
    const secretInput = makeInput('text', '비밀번호', kind + '-secret');
    const addBtn = makeEl('button', 'btn add ' + kind + '-add', '추가');
    addBtn.type = 'button';
    // 비밀번호 칸 → 추가 버튼 순서로 붙입니다.
    addRow.appendChild(secretInput);
    addRow.appendChild(addBtn);
    body.appendChild(addRow);
    // [추가]: 목록에 새 항목을 넣고, 입력칸을 비웁니다.
    addBtn.addEventListener('click', function () {
      if (addItem(kind, secretInput.value)) {
        secretInput.value = '';
        renderItems(kind);
      }
    });
    // 입력칸에서 Enter 를 눌러도 추가됩니다.
    secretInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { addBtn.click(); } });
    // 제목 버튼 아래에 본문을 붙여 섹션을 완성합니다.
    sec.appendChild(toggle);
    sec.appendChild(body);
    return { sec: sec, toggle: toggle, body: body, list: list, autoCheck: autoCheck };
  }

  // 패널 전체(🔑 아이콘 + 설정 창)를 만들어 화면에 붙입니다.
  function buildUi() {
    // 사이트 CSS 가 건드리지 못하도록 알려지지 않은 태그 이름을 쓰고, 위치는 !important 로 고정합니다.
    // (이 host 가 화면에 실제로 붙는 바깥 상자이고, 실제 화면 내용은 아래 root 안에 들어갑니다)
    const host = document.createElement('autofill-key-ui');
    host.setAttribute('data-autofill-host', '1');
    host.style.setProperty('display', 'block', 'important');
    host.style.setProperty('position', 'fixed', 'important');
    host.style.setProperty('right', '16px', 'important');
    host.style.setProperty('bottom', '16px', 'important');
    host.style.setProperty('z-index', '2147483647', 'important');
    host.style.setProperty('visibility', 'visible', 'important');
    // mode: 'closed' → 사이트 스크립트가 패널 안(비밀번호 입력칸)을 들여다볼 수 없게 막습니다.
    const root = host.attachShadow({ mode: 'closed' });
    // 패널 모양(CSS)을 Shadow DOM 안에만 넣습니다.
    const style = makeEl('style');
    style.textContent = PANEL_CSS;
    root.appendChild(style);

    // wrap: 아이콘과 패널을 함께 담는 상자 / fab: 둥근 🔑 아이콘 / panel: 위로 열리는 설정 창
    const wrap = makeEl('div', 'wrap');
    // 항상 떠 있는 둥근 열쇠 아이콘 (클릭하면 패널 열기/닫기)
    const fab = makeEl('button', 'fab', '🔑');
    fab.type = 'button';
    fab.title = '자동 비밀번호 입력';
    fab.setAttribute('aria-label', '자동 비밀번호 입력 패널 열기/닫기');
    const panel = makeEl('div', 'panel');
    // 패널은 아이콘 위쪽에 열리도록 먼저 넣고, 그 다음 아이콘을 넣습니다.
    wrap.appendChild(panel);
    wrap.appendChild(fab);
    root.appendChild(wrap);

    // 패널 안에서 키보드를 눌러도 사이트의 단축키가 반응하지 않도록 이벤트를 여기서 멈춥니다.
    ['keydown', 'keyup', 'keypress'].forEach(function (type) {
      panel.addEventListener(type, function (e) { e.stopPropagation(); });
    });

    // 맨 위 제목줄: 제목 + 테마 전환(☀️/🌙) + 닫기(X)
    const head = makeEl('div', 'head');
    head.appendChild(makeEl('span', 'title', '🔑 비밀번호'));
    const themeBtn = makeEl('button', 'theme');
    themeBtn.type = 'button';
    head.appendChild(themeBtn);
    const closeBtn = makeEl('button', 'close', '✕');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '닫기');
    head.appendChild(closeBtn);
    // 짧은 안내 문구 줄 (내용이 없으면 보이지 않음, 비밀번호는 절대 나오지 않음)
    const status = makeEl('div', 'status');
    status.setAttribute('role', 'status');
    // 눈에 잘 띄는 클립보드 바로 입력 버튼 (사용자가 직접 누를 때만 클립보드를 읽습니다)
    const clipBtn = makeEl('button', 'clip', '📋 클립보드 바로 입력');
    clipBtn.type = 'button';
    clipBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
    panel.appendChild(head);
    panel.appendChild(status);
    panel.appendChild(clipBtn);

    // 아래 두 섹션이 패널의 핵심 내용입니다. (둘 다 접기/펼치기 가능)
    // 두 섹션(자동 입력, 선택 입력)을 만들어 붙입니다.
    // auto: 이 사이트 전용 자동 입력 목록 / sel: 모든 사이트 공통 선택 입력 목록
    const auto = buildSection('auto');
    const sel = buildSection('sel');
    panel.appendChild(auto.sec);
    panel.appendChild(sel.sec);

    // 맨 아래: 테스트 모드 스위치 (켜져 있으면 초록 테두리만 표시)
    const secC = makeEl('div', 'sec');
    const dryLabel = makeEl('label', 'sw');
    const dryCheck = makeEl('input', 'c-dry');
    dryCheck.type = 'checkbox';
    dryCheck.checked = isDryRun();    // 저장된 상태(기본 ON)를 스위치에 반영
    dryLabel.appendChild(dryCheck);
    dryLabel.appendChild(makeEl('span', '', '테스트 모드 (초록 테두리만)'));
    secC.appendChild(dryLabel);
    panel.appendChild(secC);

    // 나중에 다른 함수들이 화면을 바꿀 수 있도록 자주 쓰는 요소를 기억해 둡니다.
    ui = { host: host, wrap: wrap, status: status, dryCheck: dryCheck, autoCheck: auto.autoCheck, themeBtn: themeBtn, sections: { auto: auto, sel: sel } };

    // ── 버튼 동작 연결 ──
    // 🔑 아이콘을 누르면 패널이 열리고, 다시 누르면 접힙니다.
    fab.addEventListener('click', togglePanel);
    // 닫기(X) 버튼
    closeBtn.addEventListener('click', closePanel);
    // 테마 전환 버튼 (☀️ 라이트 ↔ 🌙 다크)
    themeBtn.addEventListener('click', toggleTheme);
    // 클립보드 바로 입력: 반드시 이 버튼을 눌렀을 때만 클립보드를 읽습니다.
    clipBtn.addEventListener('click', pasteFromClipboard);
    // 테스트 모드 스위치를 바꾸면 즉시 적용됩니다. (새로고침 필요 없음)
    dryCheck.addEventListener('change', function () { setDryRun(dryCheck.checked); });

    // 처음 화면 내용을 채우고, 마지막에 실제 페이지에 붙입니다.
    applyTheme(getTheme());
    renderAll();
    injectDocumentFont();
    document.documentElement.appendChild(host);
  }

  // 템퍼몽키 아이콘 메뉴에 2개 항목을 등록합니다. (패널 열기/닫기, 테스트 모드 전환)
  function registerMenus() {
    GM_registerMenuCommand('🔑 패널 열기/닫기', function () {
      if (ui) { togglePanel(); }
    });
    GM_registerMenuCommand('테스트 모드 ON/OFF 전환 (현재: ' + (isDryRun() ? 'ON' : 'OFF') + ')', function () {
      setDryRun(!isDryRun());
    });
  }

  // ===== 11. 시작 =====

  // 메뉴와 패널을 만들고, 입력창 감시를 시작합니다.
  function start() {
    registerMenus();
    buildUi();
    restartWatch();
  }

  // 스크립트가 로드되면 바로 시작합니다.
  start();
})();
