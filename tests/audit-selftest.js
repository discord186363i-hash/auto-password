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
  ['패널 비밀번호 칸을 글자가 보이는 text 로 변경', original.replace("makeInput('password', '비밀번호', kind + '-secret')", "makeInput('text', '비밀번호', kind + '-secret')")],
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
  ['별명 입력칸 추가', original.replace("const secretInput = makeInput('password', '비밀번호', kind + '-secret');", "const nameInput = makeInput('text', '별명', 'x');\n    const secretInput = makeInput('password', '비밀번호', kind + '-secret');")],
  ['순차 입력 마지막 번호 정지 조건 제거', original.replace('if (i + 1 >= total)', 'if (false)')],
  ['순차 입력 진행 기록 제거', original.replace('writeSeqProgress(i + 1);        // 새로고침돼도', '// 새로고침돼도')],
  ['순서 이동 저장 제거', original.replace('    saveAutoList(list);\n  }\n\n  // "auto"', '  }\n\n  // "auto"')],
  ['순차 입력 대기 시간 5초로 변경', original.replace('const SEQ_WAIT_MS = 1400;', 'const SEQ_WAIT_MS = 5000;')],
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
