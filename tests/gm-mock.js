// 템퍼몽키의 GM_* 함수를 흉내 내는 가짜(Mock) 코드를 만들어 줍니다. (테스트 전용)
// 저장소는 sessionStorage 에 두어서 새로고침해도 유지되게 합니다. (실제 템퍼몽키 저장소와 비슷한 동작)
'use strict';

function buildMock(initialStore) {
  return '(' + function (initial) {
    var SK = '__gm_store';
    if (!sessionStorage.getItem(SK)) { sessionStorage.setItem(SK, JSON.stringify(initial)); }
    function read() { return JSON.parse(sessionStorage.getItem(SK)); }
    window.__gm = {
      menus: [],   // 등록된 메뉴 목록 {name, fn}
      calls: [],   // GM 함수 호출 기록
      get: function (k) { return read()[k]; }
    };
    window.GM_getValue = function (k, d) {
      window.__gm.calls.push(['get', k]);
      var s = read();
      return Object.prototype.hasOwnProperty.call(s, k) ? s[k] : d;
    };
    window.GM_setValue = function (k, v) {
      window.__gm.calls.push(['set', k]);
      var s = read(); s[k] = v; sessionStorage.setItem(SK, JSON.stringify(s));
    };
    window.GM_registerMenuCommand = function (name, fn) {
      window.__gm.calls.push(['menu', name]);
      window.__gm.menus.push({ name: name, fn: fn });
    };
  }.toString() + ')(' + JSON.stringify(initialStore) + ');';
}

module.exports = { buildMock };
