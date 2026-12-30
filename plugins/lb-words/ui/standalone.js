(function () {
  'use strict';
  // 仅在直接双击 HTML、宿主没有注入 /__lb/sdk.js 时使用。
  // 正式插件环境里 window.lbPlugin 始终存在，本文件不生效。
  if (window.lbPlugin) return;
  var memory = {};
  function lsGet(k, fallback) {
    try {
      var raw = window.localStorage.getItem('wc-standalone:' + k);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return Object.prototype.hasOwnProperty.call(memory, k) ? memory[k] : fallback;
    }
  }
  function lsSet(k, value) {
    memory[k] = value;
    try { window.localStorage.setItem('wc-standalone:' + k, JSON.stringify(value)); } catch (e) {}
  }
  window.lbPlugin = {
    ready: Promise.resolve({ pluginId: 'lb-words', surface: 'panel', apiVersion: 1 }),
    call: function (method, params) {
      params = params || {};
      var key = params.key || '';
      if (method === 'storage.get') return Promise.resolve({ value: lsGet(key, null) });
      if (method === 'storage.set') { lsSet(key, params.value); return Promise.resolve({}); }
      if (method === 'storage.remove') { lsSet(key, null); return Promise.resolve({}); }
      if (method === 'storage.list') return Promise.resolve({ keys: Object.keys(memory) });
      return Promise.resolve({});
    },
    on: function () { return function () {}; },
    off: function () {},
    panel: {
      open: function () { return Promise.resolve(); },
      close: function () {
        if (window.parent && window.parent !== window) window.parent.postMessage({ __standaloneClose: 1 }, '*');
        return Promise.resolve();
      }
    },
    backend: {
      call: function (method, params) {
        if (method === 'audio.info') return Promise.resolve({ ok: true, direct: true, provider: '有道真人发音（浏览器直连）' });
        if (method === 'audio.url') {
          var type = params && params.accent === 'uk' ? '1' : '2';
          var text = encodeURIComponent(params && params.text ? params.text : '');
          return Promise.resolve({ url: 'https://dict.youdao.com/dictvoice?audio=' + text + '&type=' + type, cached: false, direct: true });
        }
        return Promise.resolve({ ok: true });
      }
    }
  };
})();