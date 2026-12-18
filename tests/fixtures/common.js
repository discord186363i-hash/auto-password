// 가짜 사이트들이 공통으로 쓰는 도우미 코드 (테스트 전용)
(function () {
  var params = new URLSearchParams(location.search);
  // delay: 입력창이 나타나기까지 걸리는 시간(ms), churn: 화면을 계속 바꿔 무한루프 유발 시도, nobtn: 제출 버튼 없는 form
  window.__params = {
    delay: Number(params.get('delay') || 0),
    churn: params.get('churn') === '1',
    nobtn: params.get('nobtn') === '1',
    manual: params.get('manual') === '1'
  };
  // 페이지가 받은 이벤트/제출 횟수를 기록하는 장부
  window.__t = { input: 0, change: 0, accepted: null, submits: 0, wrong: 0 };

  var proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

  // React 처럼 동작하는 입력창: el.value= 로 직접 넣으면 "변화 없음"으로 무시하는 값 추적기를 흉내냅니다.
  window.makeReactInput = function () {
    var el = document.createElement('input');
    el.type = 'password';
    var tracked = '';
    Object.defineProperty(el, 'value', {
      configurable: true,
      get: function () { return proto.get.call(this); },
      set: function (v) { tracked = String(v); proto.set.call(this, v); }
    });
    document.addEventListener('input', function (e) {
      if (e.target !== el) { return; }
      window.__t.input++;
      var current = proto.get.call(el);
      if (current !== tracked) { tracked = current; window.__t.accepted = current; }
    });
    document.addEventListener('change', function (e) { if (e.target === el) { window.__t.change++; } });
    return el;
  };

  // Vue 처럼 동작하는 입력창: input 이벤트가 오면 값을 모델에 반영합니다.
  window.makeVueInput = function () {
    var el = document.createElement('input');
    el.type = 'password';
    el.addEventListener('input', function () { window.__t.input++; window.__t.accepted = el.value; });
    el.addEventListener('change', function () { window.__t.change++; });
    return el;
  };

  // 버튼을 눌렀을 때 "제출 1회"로 기록합니다. (실제 이동은 막음)
  // 추가 동작 (테스트용): ok=<비밀번호> 를 주면 그 비밀번호일 때만 "성공"(입력창이 사라짐),
  //   틀리면 입력창이 그대로 남고, reload=1 이면 틀렸을 때 페이지를 새로고침합니다. (SPA / 새로고침 두 환경 흉내)
  // 제출 때 입력창의 값은 sessionStorage('__fx_submits')에 순서대로 기록되어, 새로고침 뒤에도 시도 순서를 확인할 수 있습니다.
  window.wireButton = function (btn) {
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      window.__t.submits++;
      // 버튼이 속한 곳(일반 문서 / Shadow DOM / iframe 문서)에서 #pw 를 찾습니다.
      var root = btn.getRootNode && btn.getRootNode();
      var inp = root && root.getElementById ? root.getElementById('pw') : document.getElementById('pw');
      var v = inp ? inp.value : '';
      try { var arr = JSON.parse(sessionStorage.getItem('__fx_submits') || '[]'); arr.push(v); sessionStorage.setItem('__fx_submits', JSON.stringify(arr)); } catch (x) {}
      var ok = params.get('ok');
      if (ok !== null && inp) {
        if (v === ok) { inp.remove(); }
        else if (params.get('reload') === '1') { setTimeout(function () { location.reload(); }, 50); }
      }
    });
  };

  // evilcss=1 이면 사이트가 강력한 CSS(!important)로 모든 요소를 숨기고 망가뜨리려는 상황을 흉내냅니다.
  if (params.get('evilcss') === '1') {
    var st = document.createElement('style');
    st.textContent = 'autofill-key-ui, div, button, input, span, h4 { display: none !important; position: static !important; opacity: 0 !important; color: red !important; font-size: 40px !important; } * { visibility: hidden !important; }';
    document.head.appendChild(st);
  }

  // 누르면 안 되는 버튼(닫기, 로그인 등)에 붙입니다. 눌리면 wrong 횟수가 올라갑니다.
  window.wireDecoy = function (btn) {
    btn.addEventListener('click', function (e) { e.preventDefault(); window.__t.wrong++; });
  };

  // churn=1 이면 0.1초마다 새 비밀번호 입력창을 20번 추가합니다. (화면이 계속 바뀌는 SPA 흉내)
  window.startChurn = function (addFn) {
    if (!window.__params.churn) { return; }
    var n = 0;
    var id = setInterval(function () { addFn(); if (++n >= 20) { clearInterval(id); } }, 100);
  };
})();
