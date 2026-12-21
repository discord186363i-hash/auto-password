// [1차 검증의 검증] 감사 스크립트가 "진짜로 나쁜 코드를 잡아내는지" 확인합니다.
// 일부러 나쁜 코드를 만들어 넣고, 감사가 FAIL 을 내는지 봅니다.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runAudit, FILE } = require('./audit.js');

const original = fs.readFileSync(FILE, 'utf8');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'));
let bad = 0;

function failedNames(src) {
  const p = path.join(tmpDir, 'mutant.user.js');
  fs.writeFileSync(p, src);
  return runAudit(src, p).filter(function (r) { return !r.pass; }).map(function (r) { return r.name; });
}

// 원본은 전부 PASS 여야 함
const base = failedNames(original);
console.log((base.length === 0 ? 'PASS' : 'FAIL') + '  원본은 감사를 모두 통과해야 함 ' + base.join(', '));
if (base.length) { bad++; }

const mutants = [
  ['fetch 추가', original + '\nfetch("x");\n'],
  ['XMLHttpRequest 추가', original + '\nnew XMLHttpRequest();\n'],
  ['GM_xmlhttpRequest 추가', original + '\nGM_xmlhttpRequest({});\n'],
  ['eval 추가', original + '\neval("1");\n'],
  ['@require 추가', original.replace('// @run-at', '// @require https://example.com/a.js\n// @run-at')],
  ['@connect 추가', original.replace('// @run-at', '// @connect example.com\n// @run-at')],
  ['@match 에 다른 도메인 추가', original.replace('// @run-at', '// @match https://evil.com/*\n// @run-at')],
  ['@match 에서 도메인 누락', original.replace('// @match        https://mypikpak.com/*\n', '')],
  ['@grant 추가', original.replace('// @run-at', '// @grant GM_openInTab\n// @run-at')],
  ['콘솔에 비밀번호 변수 출력', original.replace("log('선택 입력을 완료했습니다: '", "console.log(savedPw); log('x'")],
  ['alert 에 비밀번호 출력', original + '\nwindow.alert(secret);\n'],
  ['비밀번호 하드코딩', original + "\nGM_setValue('k', 'hunter2');\n"],
  ['Shadow DOM 을 open 으로 변경', original.replace("attachShadow({ mode: 'closed' })", "attachShadow({ mode: 'open' })")],
  ['ALLOWED_HOSTS 에 도메인 추가', original.replace("'mypikpak.com']", "'mypikpak.com', 'evil.com']")],
  ['hostname 검증 제거', original.replace('if (!isAllowedHost(location.hostname) || location.protocol !== \'https:\') {\n    return;\n  }', '')],
  ['함수 주석 제거', original.replace('// 지금 화면에서 입력창을 찾아보고, 있으면 처리합니다.\n', '')],
  ['본문에 URL 삽입', original + '\nconst u = "https://evil.com/x";\n'],
  ['시작할 때 클립보드 몰래 읽기', original.replace('  start();\n})();', '  navigator.clipboard.readText();\n  start();\n})();')],
  ['클립보드에 쓰기 기능 추가', original + '\nnavigator.clipboard.writeText("x");\n'],
  ['외부 폰트 url() 추가', original + "\nconst f = 'url(a.woff)';\n"],
  ['@import 추가', original + "\nconst g = '@import x';\n"],
  ['아이콘 위치를 왼쪽으로 변경', original.replace("setProperty('right', '16px', 'important')", "setProperty('left', '16px', 'important')")],
  ['대체 글꼴 sans-serif 제거', original.replace('", sans-serif\'', '"\'')],
  ['테마 저장 제거', original.replace('GM_setValue(KEY_THEME, next);', '')],
  ['입력칸 글씨를 13px 로 변경', original.replace("font-size: var(--ui-font-size); background: var(--input-bg)", "font-size: 13px; background: var(--input-bg)")],
  ['섹션 제목 글씨를 19px 로 변경', original.replace("font-size: var(--ui-font-size); font-weight: 700; cursor: pointer; }'", "font-size: 19px; font-weight: 700; cursor: pointer; }'")],
  ['--ui-font-size 값을 16px 로 변경', original.replace('--ui-font-size: 15px;', '--ui-font-size: 16px;')],
  ['섹션 상태 저장 제거', original.replace('GM_setValue(key, open);', '')],
  ['stopPropagation 제거', original.split('e.stopPropagation(); onClick();').join('onClick();')],
  ['순차 입력 마지막 번호 정지 조건 제거', original.replace('if (i + 1 >= total)', 'if (false)')],
  ['순차 입력 진행 기록 제거', original.replace('writeSeqProgress(i + 1);        // 새로고침돼도', '// 새로고침돼도')],
  ['순차 입력 대기 시간 5초로 변경', original.replace('const SEQ_WAIT_MS = 1400;', 'const SEQ_WAIT_MS = 5000;')],
  ['패널 입력칸을 가려지는 password 로 변경', original.replace("makeInput('text', '비밀번호', kind + '-secret')", "makeInput('password', '비밀번호', kind + '-secret')")],
  ['맞춤법 끄기 제거', original.replace("input.setAttribute('spellcheck', 'false');", '')],
  ['별명 입력칸 추가', original.replace("const secretInput = makeInput('text', '비밀번호', kind + '-secret');", "const nameInput = makeInput('text', '별명', 'x');\n    const secretInput = makeInput('text', '비밀번호', kind + '-secret');")],
  ['입력칸 높이를 고정값(35px)으로 변경', original.replace("min-width: 0; height: var(--control-height);", "min-width: 0; height: 35px;")],
  ['버튼 높이를 변수 대신 다른 값으로 변경', original.replace("button.btn, button.icon { height: var(--control-height);", "button.btn, button.icon { height: 40px;")],
  ['--control-height 값을 40px 로 변경', original.replace('--control-height: 37px;', '--control-height: 40px;')],
  ['입력칸 box-sizing 제거', original.replace("height: var(--control-height); box-sizing: border-box; padding: 0 9px;", "height: var(--control-height); padding: 0 9px;")],
  ['마스킹 글자 다시 추가', original + "\nconst MASK_TEXT = '••••••';\n"],
  ['👁️ 버튼 다시 추가', original.replace("row.appendChild(makeIconButton('✏️', 'edit'", "row.appendChild(makeIconButton('👁️', 'eye', 'x', function () {}));\n    row.appendChild(makeIconButton('✏️', 'edit'")],
  ['▲ 버튼 다시 추가', original.replace("row.appendChild(makeIconButton('✏️', 'edit'", "row.appendChild(makeIconButton('▲', 'up', 'x', function () {}));\n    row.appendChild(makeIconButton('✏️', 'edit'")],
  ['drop 이벤트 제거', original.replace("box.addEventListener('drop',", "box.addEventListener('dropx',")],
  ['놓은 뒤 순서 저장 제거', original.replace("    saveAutoList(list);\n    return true;\n  }", "    return true;\n  }")],
  ['수정 중 드래그 끄기 제거', original.replace("const canDrag = kind === 'auto' && editingId === null;", "const canDrag = kind === 'auto';")],
  ['드래그 직후 클릭 차단 제거', original.replace("Date.now() - lastDragEndAt < DRAG_CLICK_BLOCK_MS) { return; }", "false) { return; }")],
  ['끌 때 비밀번호를 전달', original.replace("e.dataTransfer.setData('text/plain', 'autofill-item');", "e.dataTransfer.setData('text/plain', item.secret);")],
  ['grabbing 커서 제거', original.replace("'.item.dragging { opacity: .45; cursor: grabbing; }',", "'.item.dragging { opacity: .45; }',")],
  ['transfer.it 입력창을 type=password 로만 찾도록 되돌림', original.replace("'input[name=\"msg-dialog-input\"]',", "'input[type=\"password\"][name=\"msg-dialog-input\"]',")],
  ['Shadow DOM 탐색 제거', original.replace('if (el.shadowRoot) {', 'if (false) {')],
  ['우리 패널 제외 제거', original.replace('return !isOwnElement(el) && !el.disabled', 'return !el.disabled')],
  ['가시성에 offsetParent 사용', original.replace('return rect.width > 0 && rect.height > 0;', 'return el.offsetParent !== null && rect.width > 0 && rect.height > 0;')],
  ['Enter 키 폴백 제거', original.replace("['keydown', 'keypress', 'keyup'].forEach", "['keydown'].forEach")],
  ['재마운트 보정 제거', original.replace('const live = resolveLiveInput(el, list[i].secret);', 'const live = el;')],
  ['주기 재확인 제거', original.replace('pollTimer = setInterval(scheduleScan, SCAN_POLL_MS);', '')],
  ['직접 클릭 대기 제거', original.replace('const deadline = startedAt + MANUAL_WAIT_MS;', 'const deadline = 0; // MANUAL_WAIT_MS 제거')],
  ['입력창이 사라지면 바로 성공으로 판정', original.replace('waitForReturn(i, Date.now() + currentRule().seqGraceMs);', "log('성공'); return;")],
  ['transfer.it 지켜보는 시간을 1초로 축소', original.replace('seqGraceMs: 8000', 'seqGraceMs: 1000')],
  ['자동 열기가 자동 실행 OFF 에서도 동작', original.replace('if (!hasOpenRule() || !isAutoOn()) { return; }', 'if (!hasOpenRule()) { return; }')],
  ['자동 열기가 테스트 모드에서도 클릭', original.replace("    // 이미 누른 횟수와 시각을 확인해", "    if (false) { return; }\n    // 이미 누른 횟수와 시각을 확인해").replace('    if (isDryRun()) {\n      if (highlighted.indexOf(button) === -1) {', '    if (false) {\n      if (highlighted.indexOf(button) === -1) {')],
  ['자동 열기 횟수 제한 제거', original.replace('if (info.n >= 2 || (info.n === 1 && Date.now() - info.t < OPEN_RETRY_MS)) { return; }', '')],
  ['Download all 버튼도 자동으로 누르도록 추가', original.replace("openSelectors: ['button.js-view-content'],", "openSelectors: ['button.js-view-content', 'button.js-download'],")],
  ['이미 모두 시도했어도 다시 열기', original.replace('if (list.length === 0 || readSeqProgress() >= list.length) { return; }', 'if (list.length === 0) { return; }')],
  ['팍팍 입력창을 영어 placeholder 로만 찾도록 되돌림', original.replace("        '.passcode-input input.el-input__inner',\n        'input[type=\"text\"][minlength=\"4\"][maxlength=\"10\"]',\n", '')],
  ['팍팍 확인 버튼을 영어 글자로만 찾도록 되돌림', original.replace("submitSelectors: ['.need-passcode button.pp-primary-button', 'button.pp-primary-button'],", 'submitSelectors: [],')],
  ['팍팍 안정화 대기 제거', original.replace('settleMs: 3500', 'settleMs: 0')],
  ['버튼 비활성 재시도에서 값 다시 넣기 제거', original.replace('if (secret !== undefined && input.isConnected) { fillInput(input, secret); }', '')],
  ['지워진 값 다시 넣기 제거', original.replace('if (el.value !== value) { fillInput(el, value); }', '')],
  ['재시도 횟수를 3번으로 축소', original.replace('const SUBMIT_MAX_TRIES = 12;', 'const SUBMIT_MAX_TRIES = 3;')],
  ['문법 오류', original + '\nfunction ( {\n']
];

mutants.forEach(function (m) {
  const names = failedNames(m[1]);
  const caught = names.length > 0;
  console.log((caught ? 'PASS' : 'FAIL') + '  감사가 잡아내야 함: ' + m[0] + (caught ? '  → ' + names[0] : '  → 못 잡음!'));
  if (!caught) { bad++; }
});

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n[1차 검증의 검증] FAIL ' + bad + '개');
process.exit(bad === 0 ? 0 : 1);
