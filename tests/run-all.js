// 전체 검증 실행기: 1차(감사) → 1차의 검증(감사가 잡아내는지) → 2차(브라우저) 순서로 실행합니다.
'use strict';
const cp = require('child_process');
const path = require('path');
const steps = [['audit.js', '[1차] 정적 문법·보안 감사'], ['audit-selftest.js', '[1차 보강] 감사 도구 자체 검증'], ['run-browser-tests.js', '[2차] 가상 브라우저 동작 테스트']];
let failed = false;
steps.forEach(function (s) {
  console.log('\n===== ' + s[1] + ' =====');
  const r = cp.spawnSync(process.execPath, [path.join(__dirname, s[0])], { stdio: 'inherit' });
  if (r.status !== 0) { failed = true; console.log('>>> 실패: ' + s[1]); }
});
console.log('\n' + (failed ? '❌ 일부 검증 실패' : '✅ 모든 자동 검증 통과 (ALL PASS)'));
process.exit(failed ? 1 : 0);
