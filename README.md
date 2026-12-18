# auto-password

kio.ac / transfer.it / workupload.com / mypikpak.com 에서 **저장해 둔 비밀번호를 자동 입력**해 주는 Tampermonkey 유저스크립트입니다.

## 설치 (Tampermonkey)
1. 브라우저에 Tampermonkey 확장 프로그램을 설치합니다.
2. Tampermonkey 아이콘 → **새 스크립트 만들기** → 기본 내용을 모두 지우고 `autofill.user.js` 전체를 붙여넣기 → 저장(Ctrl+S).
3. 대상 사이트에서 Tampermonkey 아이콘을 눌러 메뉴 3개를 확인합니다.
   - **비밀번호 설정/변경** : 비밀번호를 입력해 이 브라우저 안에만 저장
   - **비밀번호 삭제**
   - **테스트 모드 ON/OFF 전환** : (기본값 ON)

## 처음 사용하는 순서 (안전하게)
1. **테스트 모드 ON(기본)** 상태로 사이트를 엽니다. 비밀번호 입력창에 **초록 테두리**가 보이면 감지 성공입니다. (입력/제출은 하지 않습니다)
2. F12 → Console 에서 `[자동입력]` 로그를 확인합니다.
3. 메뉴에서 비밀번호를 설정하고, 테스트 모드를 **OFF** 로 바꾼 뒤 새로고침하면 실제로 입력·제출합니다.

## 안전 설계
- 비밀번호는 코드에 없습니다. `GM_setValue` 로 브라우저 내부 저장소에만 저장됩니다. (⚠ 템퍼몽키 저장소는 암호화되지 않은 평문입니다. 중요한 계정 비밀번호는 넣지 마세요.)
- `fetch` / `XMLHttpRequest` / `GM_xmlhttpRequest` / `eval` / `@require` 사용 0건 (자동 감사로 확인).
- `@match` 4개 + 실행 시점 `location.hostname` 재검증 (`www.` 등 하위 도메인, http 는 실행 안 함).
- 같은 주소에서 30초 안에는 재입력하지 않아 비밀번호가 틀렸을 때 무한 재시도하지 않습니다.
- 이메일/아이디 칸이 있는 **로그인 폼**과 **새 비밀번호(가입) 폼**은 건너뜁니다.

## 자동 검증 실행 (개발자용)
```bash
npm install     # playwright 설치 (처음 한 번)
npm test        # 1차 감사 → 감사 도구 자체 검증 → 2차 가상 브라우저 테스트
```
- `tests/audit.js` : 문법/금지 함수/@match/로그 노출 정적 감사
- `tests/audit-selftest.js` : 일부러 나쁜 코드를 넣어 감사가 잡아내는지 검증
- `tests/run-browser-tests.js` : Playwright 로 가짜 사이트에 스크립트를 주입해 동작 검증 (테스트 비밀번호는 `DUMMY_TEST_PW` 만 사용)
