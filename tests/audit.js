// [1차 검증] 정적 문법 + 보안 자동 감사
// 사용법: node tests/audit.js   (모든 항목이 PASS 여야 종료코드 0)
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const FILE = path.join(__dirname, '..', 'autofill.user.js');
const ALLOWED = ['kio.ac', 'transfer.it', 'workupload.com', 'mypikpak.com'];
const ALLOWED_GRANTS = ['GM_getValue', 'GM_registerMenuCommand', 'GM_setValue'];

// 금지 패턴 (한 건이라도 있으면 FAIL). 주석/문자열 안에 있어도 잡습니다.
const FORBIDDEN = [
  ['fetch', /\bfetch\b/],
  ['XMLHttpRequest', /XMLHttpRequest/],
  ['GM_xmlhttpRequest', /GM[._]xmlhttpRequest/i],
  ['eval', /\beval\b/],
  ['new Function', /new\s+Function/],
  ['@require', /@require/],
  ['@resource', /@resource/],
  ['@connect', /@connect/],
  ['@include/@exclude', /@(include|exclude)\b/],
  ['WebSocket / EventSource', /\b(WebSocket|EventSource)\b/],
  ['sendBeacon', /sendBeacon/],
  ['import() / importScripts', /\bimport\s*\(|importScripts/],
  ['document.write', /document\.write/],
  ['innerHTML / outerHTML', /\b(inner|outer)HTML\b/],
  ['new Image', /new\s+Image\b/],
  ['script/iframe/img 태그 생성', /createElement\(\s*['"`](script|iframe|img)/i],
  ['위험한 GM 기능', /GM_(openInTab|download|setClipboard|notification|addElement|cookie)/],
  ['window.open', /window\.open\s*\(/]
];

// 소스에서 문자열과 주석을 제거한 "코드만" 남긴 버전을 만듭니다. (로그 변수 노출 검사용)
function stripStringsAndComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

// 'console.' 같은 시작 문구부터 괄호가 닫힐 때까지의 호출 전체 텍스트를 모두 뽑습니다.
function extractCalls(code, startToken) {
  const calls = [];
  let from = 0;
  for (;;) {
    const idx = code.indexOf(startToken, from);
    if (idx === -1) { break; }
    const open = code.indexOf('(', idx);
    if (open === -1) { break; }
    let depth = 0, i = open;
    for (; i < code.length; i++) {
      if (code[i] === '(') { depth++; }
      else if (code[i] === ')') { depth--; if (depth === 0) { break; } }
    }
    calls.push(code.slice(idx, i + 1));
    from = idx + startToken.length;
  }
  return calls;
}

function parseHeader(src) {
  const m = src.match(/\/\/ ==UserScript==([\s\S]*?)\/\/ ==\/UserScript==/);
  const header = m ? m[1] : '';
  const entries = [];
  header.split('\n').forEach(function (line) {
    const mm = line.match(/^\/\/\s*@(\S+)\s*(.*)$/);
    if (mm) { entries.push([mm[1], mm[2].trim()]); }
  });
  return { exists: !!m, entries: entries, endIndex: m ? m.index + m[0].length : 0 };
}

function sameSet(a, b) {
  return a.length === b.length && a.slice().sort().join('|') === b.slice().sort().join('|');
}

// 소스 텍스트를 받아 검사 결과 목록을 돌려줍니다. (selftest 에서도 재사용)
function runAudit(src, filePath, opts) {
  const results = [];
  const add = function (name, pass, detail, explain) { results.push({ name: name, pass: pass, detail: detail, explain: explain }); };

  // 1) 문법 검사
  if (!opts || !opts.skipSyntax) {
    const tmp = filePath || FILE;
    const syntaxTarget = (filePath && filePath !== FILE) ? filePath : tmp;
    const r = cp.spawnSync(process.execPath, ['--check', syntaxTarget], { encoding: 'utf8' });
    add('문법 검사 (node --check)', r.status === 0, r.status === 0 ? '오류 없음' : r.stderr.split('\n').slice(0, 3).join(' '), '코드에 오타나 문법 실수가 없는지 확인');
  }

  // 2) 금지 함수/키워드 0건
  FORBIDDEN.forEach(function (f) {
    const hits = (src.match(new RegExp(f[1].source, 'g')) || []).length;
    add('금지 항목 0건: ' + f[0], hits === 0, hits + '건', '외부로 데이터를 보내거나 위험하게 코드를 실행하는 기능이 없는지 확인');
  });

  // 3) 헤더 검사
  const h = parseHeader(src);
  add('메타 헤더 존재', h.exists, h.exists ? 'OK' : '헤더 없음', '템퍼몽키가 읽는 설정 블록이 있는지 확인');
  const matches = h.entries.filter(function (e) { return e[0] === 'match'; }).map(function (e) { return e[1]; });
  const expectedMatches = ALLOWED.map(function (d) { return 'https://' + d + '/*'; });
  add('@match 가 정확히 허용 4개', sameSet(matches, expectedMatches), matches.join(', '), '지정한 4개 사이트 외 다른 주소에서는 실행되지 않는지 확인');
  const grants = h.entries.filter(function (e) { return e[0] === 'grant'; }).map(function (e) { return e[1]; });
  add('@grant 가 허용된 3개뿐', sameSet(grants, ALLOWED_GRANTS), grants.join(', '), '브라우저 내부 저장소/메뉴 외 권한을 요구하지 않는지 확인');

  // 4) 본문에 URL 문자열 없음
  const body = src.slice(h.endIndex);
  const urls = body.match(/https?:\/\/[^\s'"`)]*/g) || [];
  add('본문에 URL 주소 없음', urls.length === 0, urls.length + '건', '코드 안에 접속할 외부 주소가 숨어 있지 않은지 확인');

  // 5) ALLOWED_HOSTS 와 hostname 검증
  const am = body.match(/ALLOWED_HOSTS\s*=\s*\[([^\]]*)\]/);
  const hosts = am ? (am[1].match(/'([^']+)'|"([^"]+)"/g) || []).map(function (s) { return s.slice(1, -1); }) : [];
  add('ALLOWED_HOSTS 가 허용 4개와 동일', sameSet(hosts, ALLOWED), hosts.join(', '), '실행 시점 도메인 목록이 @match 와 같은지 확인');
  add('실행 시점 hostname 재검증 존재', /if\s*\(\s*!isAllowedHost\(\s*location\.hostname\s*\)[\s\S]{0,80}?return\s*;/.test(body), '', '접속 주소를 한 번 더 확인하고 아니면 즉시 종료하는지 확인');

  // 6) 로그/알림에 비밀번호 노출 없음
  const code = stripStringsAndComments(body);
  const leakRe = /\b(savedPw|typed|pw|pass|passwd|password|secret|GM_getValue)\b|\.value\b/i;
  const outputs = extractCalls(code, 'console.').concat(extractCalls(code, 'alert('), extractCalls(code, 'prompt('));
  const leaks = outputs.filter(function (c) { return leakRe.test(c); });
  add('콘솔/알림 출력에 비밀번호 변수 없음', leaks.length === 0, leaks.length ? leaks[0].replace(/\s+/g, ' ') : outputs.length + '개 출력 호출 점검', '비밀번호가 화면 로그나 알림창에 찍히지 않는지 확인');

  // 7) 비밀번호 하드코딩 없음: GM_setValue 의 값에 비어있지 않은 문자열 리터럴 금지
  const setCalls = extractCalls(body, 'GM_setValue(');
  const hard = setCalls.filter(function (c) { return /,\s*(['"`])(?!\1)[\s\S]+?\1/.test(c); });
  add('비밀번호 하드코딩 없음 (GM_setValue)', hard.length === 0, setCalls.length + '개 호출 점검', '저장하는 값이 코드에 박혀 있지 않고 사용자 입력/불리언인지 확인');

  // 7-2) UI 안전성: 닫힌 Shadow DOM 사용, 패널의 비밀번호 칸은 type=password
  add('패널이 닫힌 Shadow DOM 사용', /attachShadow\(\s*\{\s*mode:\s*'closed'\s*\}\s*\)/.test(body), '', '사이트 디자인/스크립트가 패널과 섞이거나 입력값을 훔쳐보지 못하는지 확인');
  add('패널 입력칸은 type="text" (입력 글자가 그대로 보임) + 자동완성·맞춤법 끔', (body.match(/makeInput\('text', '비밀번호'/g) || []).length === 2 && !/makeInput\('password'/.test(body) && /setAttribute\('autocomplete', 'off'\)/.test(body) && /setAttribute\('spellcheck', 'false'\)/.test(body), '', '비밀번호를 칠 때 글자를 바로 보며 오타 없이 넣을 수 있는지 확인');

  // 7-3) 외부 폰트/CSS 주소 없음, 폰트 선언과 대체 글꼴
  add('CSS url() / @import 0건 (외부 폰트·CDN 없음)', !/url\s*\(/i.test(body) && !/@import/i.test(body), '', '폰트나 이미지를 인터넷에서 불러오는 코드가 없는지 확인');
  add('폰트 선언: Hakgyoansim 이름 + local() + sans-serif 대체', /Hakgyoansim Geurimilgi OTF R/.test(body) && /local\(/.test(body) && /const FONT_STACK = [^;]*sans-serif'\s*;/.test(body), '', '내 PC 에 설치된 폰트를 쓰고, 없으면 기본 글꼴로 대체되는지 확인');

  // 7-4) 위치: 오른쪽 하단 고정 (왼쪽 지정 없음)
  add('아이콘 위치: right 16px / bottom 16px', /setProperty\('right',\s*'16px',\s*'important'\)/.test(body) && /setProperty\('bottom',\s*'16px',\s*'important'\)/.test(body) && !/setProperty\('left'/.test(body), '', '아이콘이 오른쪽 하단에 고정되는지 확인');
  add('패널은 오른쪽 정렬(right: 0) + 화면 안 최대 너비', /\.panel \{[^']*right: 0;/.test(body) && /max-width: calc\(100vw/.test(body), '', '패널이 오른쪽 밖으로 잘리지 않는지 확인');

  // 7-5) 클립보드: 읽기 호출은 딱 1곳, 그 함수는 버튼 클릭에서만 연결, 쓰기 기능 없음
  const codeOnly = stripStringsAndComments(body);
  const readCalls = (codeOnly.match(/clipboard\.readText\s*\(/g) || []).length;
  const pasteRefs = (codeOnly.match(/\bpasteFromClipboard\b/g) || []).length;
  add('클립보드 읽기 호출 1곳뿐 (+ 클릭 때만 연결)', readCalls === 1 && pasteRefs === 2 && /clipBtn\.addEventListener\('click',\s*pasteFromClipboard\)/.test(body), 'readText 호출 ' + readCalls + '곳, 함수 참조 ' + pasteRefs + '곳', '페이지가 열릴 때 몰래 클립보드를 읽지 않고, 버튼을 눌렀을 때만 읽는지 확인');
  add('클립보드 쓰기 기능 0건', !/clipboard\.(writeText|write)\b/.test(body), '', '클립보드에 무언가를 써 넣는 기능이 없는지 확인');
  add('테마 설정을 GM_setValue 로 저장', /GM_setValue\(KEY_THEME,/.test(body), '', '선택한 라이트/다크 설정이 저장되는지 확인');

  // 7-6) 글씨 크기 통일: --ui-font-size 한 곳(15px)에서만 정하고, 패널 안 모든 font-size 는 그 변수를 사용
  const cssLines = body.split('\n').filter(function (l) { return /(?<![-\w])font-size:\s*[^;']+/.test(l); });
  const defs = (body.match(/--ui-font-size:\s*(\d+)px/g) || []);
  add('--ui-font-size 가 한 곳에서 15px 로 정의', defs.length === 1 && /--ui-font-size:\s*15px/.test(defs[0]), defs.join(','), '글씨 크기를 하나의 값으로 통일했는지(기존 "추가" 영역 크기 15px) 확인');
  const notVar = cssLines.filter(function (l) { return !/\.fab \{/.test(l) && (l.match(/(?<![-\w])font-size:\s*([^;']+)/g) || []).some(function (d) { return d.replace(/font-size:\s*/, '').trim() !== 'var(--ui-font-size)'; }); });
  add('패널 CSS 의 모든 font-size 가 var(--ui-font-size) 사용', cssLines.length > 5 && notVar.length === 0, cssLines.length + '곳 점검, 다른 값 ' + notVar.length + '곳', '제목·버튼·입력창 등의 글씨 크기가 제각각이지 않은지 확인');

  // 7-7) 별명 제거: 별명 입력칸/별명 상수 없음, 모든 패널 입력칸은 비밀번호(가림)
  add('별명 입력칸 없음 (입력칸은 비밀번호용뿐)', (body.match(/(?<!function )makeInput\(/g) || []).length === 2 && !/NAME_MAX_LENGTH/.test(body) && !/nameInput/.test(body), '', '별명 없이 비밀번호 1칸만 입력하는 구조인지 확인');

  // 7-8) 동작 안전: 이벤트 번짐 방지, 섹션 상태 저장, 순차 자동 입력은 "목록 개수만큼만"
  add('아이콘/수정 버튼 이벤트 번짐 방지(stopPropagation)', (body.match(/stopPropagation\(\)/g) || []).length >= 4, (body.match(/stopPropagation\(\)/g) || []).length + '곳', '▲▼ 👁️ ✏️ 🗑️ 를 눌러도 비밀번호가 입력되지 않는지 확인');
  add('섹션 접기/펼치기 상태를 GM_setValue 로 저장', /function setSectionOpen\(key, open\)\s*\{\s*GM_setValue\(key, open\);/.test(body), '', '접고 펼친 상태가 다음 접속 때도 유지되는지 확인');
  add('순차 입력: 마지막 번호에서 반드시 멈춤', /if \(i \+ 1 >= total\)\s*\{[\s\S]{0,260}?return;/.test(body) && /const total = list\.length;/.test(body), '', '등록된 개수보다 많이 시도하지 않고 멈추는지(무한 반복 방지) 확인');
  add('순차 입력: 제출 "전에" 진행 기록(sessionStorage) 저장', /writeSeqProgress\(i \+ 1\);[\s\S]{0,200}fillInput\(el, list\[i\]\.secret\)/.test(body) && /sessionStorage\.setItem\(seqKey\(\)/.test(body), '', '새로고침돼도 같은 번호를 반복하지 않는지 확인');
  const wait = (body.match(/const SEQ_WAIT_MS = (\d+)/) || [])[1];
  add('순차 입력 대기 시간 1.2~1.5초', Number(wait) >= 1200 && Number(wait) <= 1500, wait + 'ms', '제출 뒤 입력창이 사라졌는지 확인하기 전 기다리는 시간');
  add('비밀번호 입력 호출 5곳뿐 (순차 입력 + 재마운트/지워짐 보정 + 버튼 비활성 재시도 + 직접 클릭)', (body.match(/(?<!function )fillInput\(/g) || []).length === 5, '', '그 밖의 곳에서 몰래 입력하지 않는지 확인');

  // 7-9) 높이 통일: 입력칸과 [추가]/[저장] 버튼이 같은 --control-height + border-box 를 사용
  const cssRule = function (re) { return (body.split('\n').filter(function (l) { return re.test(l); })[0]) || ''; };
  const inputRule = cssRule(/input\[type="text"\] \{/);
  const btnRule = cssRule(/button\.btn, button\.icon \{/);
  const heightDefs = body.match(/--control-height:\s*(\d+)px/g) || [];
  add('--control-height 가 한 곳에서 37px 로 정의', heightDefs.length === 1 && /37px/.test(heightDefs[0]), heightDefs.join(','), '입력칸과 버튼이 공유할 높이 값이 하나인지(기존 [추가] 버튼 높이 37px) 확인');
  add('입력칸·버튼이 height: var(--control-height) + box-sizing: border-box 공유', [inputRule, btnRule].every(function (r) { return /height: var\(--control-height\)/.test(r) && /box-sizing: border-box/.test(r); }), '', '"비밀번호" 입력칸과 "추가" 버튼의 높이가 픽셀 단위로 같아지는지 확인');

  // 7-10) 마스킹/👁️ 완전 제거
  add('마스킹(••••)·👁️·revealed 코드 0건', !/••|👁|MASK_TEXT|revealed|secret-line/.test(body), '', '비밀번호를 가리는 기능이 완전히 없어졌는지 확인');

  // 7-11) 드래그 앤 드롭: ▲▼ 버튼 없음, 이벤트 4종, 수정 중 끔, 직후 클릭 차단, 끌 때 비밀번호 미포함
  add('▲/▼ 순서 이동 버튼 없음', !/makeIconButton\('[▲▼]'/.test(body) && !/\bmoveItem\b/.test(body), '', '순서 변경이 드래그 앤 드롭으로만 되는지 확인');
  add('드래그 이벤트 연결 (dragstart / dragover / drop / dragend)', ['dragstart', 'dragover', 'drop', "dragend"].every(function (n) { return new RegExp("addEventListener\\('" + n + "'").test(body); }), '', '끌어다 놓기에 필요한 이벤트가 모두 있는지 확인');
  add('순서 바꾼 뒤 즉시 저장(reorderItem → saveAutoList)', /function reorderItem[\s\S]*?saveAutoList\(list\);\s*return true;/.test(body), '', '놓는 순간 바뀐 순서가 저장되는지 확인');
  add('수정 중에는 draggable=false', /row\.setAttribute\('draggable', 'false'\)/.test(body) && /const canDrag = kind === 'auto' && editingId === null;/.test(body), '', '수정 중 입력칸 글자를 마우스로 선택할 수 있는지 확인');
  add('드래그 직후 클릭 무시', /DRAG_CLICK_BLOCK_MS/.test(body) && /Date\.now\(\) - lastDragEndAt < DRAG_CLICK_BLOCK_MS/.test(body), '', '끌어서 놓은 직후 비밀번호가 실수로 입력되지 않는지 확인');
  add('끌 때 전달하는 글자에 비밀번호 미포함', /setData\('text\/plain', 'autofill-item'\)/.test(body) && !/setData\([^)]*secret/.test(body), '', '다른 곳에 끌어다 놓아도 비밀번호가 새지 않는지 확인');
  add('grab/grabbing 커서 + 드래그 표시 스타일', /cursor: grab;/.test(body) && /\.item\.dragging \{ opacity: \.45; cursor: grabbing; \}/.test(body) && /\.item\.drop-before/.test(body) && /\.item\.drop-after/.test(body), '', '끌 수 있음/끄는 중/놓을 자리가 눈에 보이는지 확인');

  // 7-12) 입력창 탐색 강화 (transfer.it 👁 type 변경, Shadow DOM, iframe, 가시성, Enter 폴백, 재마운트 대응)
  const noComments = body.replace(/\/\/.*$/gm, '');
  add('transfer.it: 입력창을 type 이 아닌 name 으로 우선 탐색', /'transfer\.it': \{\s*inputSelectors: \[\s*'input\[name="msg-dialog-input"\]'/.test(body), '', '눈 모양 아이콘으로 type 이 text 로 바뀌어도 입력창을 찾는지 확인');
  add('입력창/버튼 선택자는 우선순위 목록(inputSelectors/submitSelectors)', !/inputSelector[^s]/.test(noComments) && !/submitSelector[^s]/.test(noComments) && /inputSelectors/.test(noComments) && /submitSelectors/.test(noComments), '', '앞에 있는 선택자부터 차례로 시도하는 구조인지 확인');
  add('열린 Shadow DOM + 같은 출처 iframe 재귀 탐색', /function collectDeepRoots\(\)[\s\S]*?if \(el\.shadowRoot\) \{[\s\S]*?el\.contentDocument/.test(noComments), '', '사이트가 입력창을 Shadow DOM/iframe 안에 넣어도 찾는지 확인');
  add('우리 패널(data-autofill-host)은 탐색·선택에서 제외', /hasAttribute\('data-autofill-host'\)/.test(noComments) && /!isOwnElement\(el\)/.test(noComments) && /function isOwnElement/.test(noComments), '', '우리 패널의 입력칸을 사이트 비밀번호 창으로 잘못 잡지 않는지 확인');
  add('가시성: offsetParent 미사용, 스타일 + 실제 크기(width/height > 0)로 판별', !/offsetParent/.test(noComments) && /getComputedStyle\(node\)/.test(noComments) && /rect\.width > 0 && rect\.height > 0/.test(noComments) && /style\.opacity/.test(noComments), '', 'fixed 모달 안의 입력창도 보이는 것으로 정확히 판단하는지 확인');
  add('Enter 키(keydown/keypress/keyup) + form 제출 폴백', /\['keydown', 'keypress', 'keyup'\]/.test(noComments) && /requestSubmit\(\)/.test(noComments) && /pressEnter\(input\)/.test(noComments), '', '확인 버튼을 못 찾아도 Enter 키로 제출을 시도하는지 확인');
  add('재마운트 대응(resolveLiveInput) + 주기 재확인(pollTimer) + 직접 클릭 대기', /function resolveLiveInput/.test(noComments) && /const live = resolveLiveInput\(el, list\[i\]\.secret\);/.test(noComments) && /const live = resolveLiveInput\(el, secret\);/.test(noComments) && /pollTimer = setInterval\(scheduleScan, SCAN_POLL_MS\)/.test(noComments) && /const deadline = startedAt \+ MANUAL_WAIT_MS;/.test(noComments), '', '창이 늦게 뜨거나 다시 그려져도 끊기지 않는지 확인');

  // 7-13) 순차 입력의 성공 판정: 입력창이 사라져도 바로 성공으로 단정하지 않고 다시 나타나는지 지켜봄 (transfer.it 은 검사 중 팝업을 숨김)
  const graceVals = (body.match(/seqGraceMs:\s*(\d+)/g) || []).map(function (x) { return Number(x.match(/\d+/)[0]); });
  add('사이트별 seqGraceMs 4개 (transfer.it 은 5초 이상)', graceVals.length === 4 && graceVals.every(function (v) { return v >= 2000; }) && /'transfer\.it': \{[\s\S]*?seqGraceMs: (\d+)/.test(body) && Number(body.match(/'transfer\.it': \{[\s\S]*?seqGraceMs: (\d+)/)[1]) >= 5000, graceVals.join(','), '비밀번호 검사 중 팝업이 잠깐 숨는 사이트에서 성공으로 오판하지 않는지 확인');
  add('입력창이 사라져도 지켜본 뒤에 성공 판정 (waitForReturn)', /function waitForReturn\(i, deadline\)[\s\S]*?findPasswordInput\(true\) !== null[\s\S]*?proceedNext\(i\);[\s\S]*?Date\.now\(\) < deadline/.test(noComments) && /waitForReturn\(i, Date\.now\(\) \+ currentRule\(\)\.seqGraceMs\)/.test(noComments), '', '다시 나타나면 다음 번호로, 끝까지 안 나타나면 성공으로 멈추는지 확인');

  // 7-14) 창 열기 버튼 자동 클릭(transfer.it 내용물 보기): 안전 조건
  const openFn = (noComments.match(/function maybeAutoOpen\(\)[\s\S]*?\n  \}\n/) || [''])[0];
  add('transfer.it: "내용물 보기"(js-view-content)만 열기 버튼으로 사용, 다운로드 버튼(js-download) 미사용', /openSelectors: \['button\.js-view-content'\]/.test(noComments) && !/js-download/.test(noComments), '', '다운로드가 시작되는 버튼을 자동으로 누르지 않는지 확인');
  add('자동 열기: 자동 실행 ON 에서만, 목록이 있고 아직 다 시도하지 않았을 때만', /if \(!hasOpenRule\(\) \|\| !isAutoOn\(\)\) \{ return; \}/.test(openFn) && /list\.length === 0 \|\| readSeqProgress\(\) >= list\.length/.test(openFn), '', '자동 실행이 꺼져 있거나 이미 모든 번호를 시도했으면 버튼을 누르지 않는지 확인');
  add('자동 열기: 테스트 모드에서는 누르지 않고 표시만 (click 보다 앞에서 return)', openFn.indexOf('isDryRun()') !== -1 && openFn.indexOf('isDryRun()') < openFn.indexOf('button.click()') && /if \(isDryRun\(\)\) \{[\s\S]*?return;\s*\}/.test(openFn), '', '테스트 모드에서 버튼을 실제로 누르지 않는지 확인');
  add('자동 열기: 같은 주소에서 최대 2번만 (무한 반복 방지)', /info\.n >= 2/.test(openFn) && /OPEN_RETRY_MS/.test(openFn) && /writeOpenInfo\(info\.n \+ 1\)/.test(openFn), '', '창이 안 떠도 같은 버튼을 계속 누르지 않는지 확인');

  // 7-15) 팍팍(mypikpak): 화면 언어와 무관한 선택자 + 화면 다시 붙이기(hydration)로 값이 지워지는 문제 대응
  const pikRule = (noComments.match(/'mypikpak\.com': \{[\s\S]*?\n    \}/) || [''])[0];
  add('mypikpak: 입력창/버튼을 언어와 무관한 구조(.passcode-input, minlength/maxlength, pp-primary-button)로 찾음', /'\.passcode-input input\.el-input__inner'/.test(pikRule) && /minlength="4"\]\[maxlength="10"/.test(pikRule) && /button\.pp-primary-button/.test(pikRule), '', '한국어/일본어/중국어 화면에서도 입력창과 확인 버튼을 찾는지 확인');
  add('자동 입력 안정화 대기(settleMs): mypikpak 3초 이상, 직접 클릭에는 적용 안 함', /settleMs: 3500/.test(pikRule) && /performance\.now\(\) < currentRule\(\)\.settleMs/.test(noComments) && !/function applySelected[\s\S]*?settleMs[\s\S]*?function performManual/.test(noComments), '', '서버가 만든 화면을 다시 붙이기 전에 값을 넣어 지워지는 일이 없는지 확인');
  add('버튼 비활성 동안 값을 다시 넣으며 충분히 기다림 (재시도 10번 이상)', Number((body.match(/const SUBMIT_MAX_TRIES = (\d+)/) || [])[1]) >= 10 && /if \(secret !== undefined && input\.isConnected\) \{ fillInput\(input, secret\); \}/.test(noComments) && /if \(el\.value !== value\) \{ fillInput\(el, value\); \}/.test(noComments), '', '값이 지워져도 다시 넣어서 확인 버튼이 켜지는지 확인');

  // 8) 주석 품질: 모든 함수 선언 앞에 한글 주석
  const lines = src.split('\n');
  const missing = [];
  lines.forEach(function (line, i) {
    if (i < 0 || !/^\s*function\s+\w+\s*\(/.test(line)) { return; }
    let j = i - 1;
    while (j >= 0 && lines[j].trim() === '') { j--; }
    const prev = j >= 0 ? lines[j].trim() : '';
    if (!(prev.startsWith('//') && /[가-힣]/.test(prev))) { missing.push((i + 1) + '행 ' + line.trim()); }
  });
  add('모든 함수 앞에 한글 주석', missing.length === 0, missing.length ? missing.join(' / ') : '누락 없음', '초보자도 읽을 수 있게 함수마다 설명이 있는지 확인');
  const commentLines = lines.filter(function (l) { return l.trim().startsWith('//'); }).length;
  const ratio = commentLines / lines.length;
  add('주석 비율 25% 이상', ratio >= 0.25, (ratio * 100).toFixed(0) + '%', '전체 코드 중 설명 주석이 충분한지 확인');

  return results;
}

function printResults(results) {
  results.forEach(function (r) {
    console.log((r.pass ? 'PASS' : 'FAIL') + '  ' + r.name + (r.detail ? '  → ' + r.detail : ''));
  });
  const failed = results.filter(function (r) { return !r.pass; }).length;
  console.log('\n[1차 검증] ' + results.length + '개 항목 중 FAIL ' + failed + '개');
  return failed;
}

module.exports = { runAudit: runAudit, FILE: FILE };

if (require.main === module) {
  const src = fs.readFileSync(FILE, 'utf8');
  process.exit(printResults(runAudit(src, FILE)) === 0 ? 0 : 1);
}
