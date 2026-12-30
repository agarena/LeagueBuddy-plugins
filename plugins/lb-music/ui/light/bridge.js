/* LeagueBuddy 音乐插件 — 轻量背景桥接层
 *
 * 暴露 window.LBBridge：
 *   - ready：等待宿主 SDK 与 server.info（带重试/超时），拿到 base / token / pluginId
 *   - api(path, options)：带 token 与 X-LB-Token 的 fetch JSON 封装
 *   - getSettings() / saveSettings(settings)：读写后端存储 'lb-light-bg:settings'
 *   - subscribeSettings(fn)：监听 BroadcastChannel 'leaguebuddy-light-settings' 与同页自定义事件
 *
 * 兼容 plugin:// 与宿主 SDK 不可用场景：所有失败都安静降级，不抛未捕获错误。
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'lb-light-bg:settings';
  var SETTINGS_CHANNEL = 'leaguebuddy-light-settings';
  var DEFAULTS = {
    presetId: 'aurora-particles',
    intensity: 1,
    particleCount: 46,
    lyricsEnabled: true,
    lyricsOpacity: 0.42,
    lyricsScale: 1,
    lyricsOffsetX: 50,
    lyricsOffsetY: 58,
    showTranslation: true,
  };

  var SERVER_INFO_ATTEMPT_TIMEOUT = 10000;
  var SERVER_INFO_RETRY_DELAY = 1800;
  var SERVER_INFO_TOTAL_DEADLINE = 95000;

  var state = {
    base: '',
    token: '',
    pluginId: 'lb-music',
    serverInfo: null,
    initError: null,
    cachedSettings: null,
  };

  function clampNumber(value, min, max, fallback) {
    var n = Number(value);
    if (!isFinite(n)) return fallback;
    if (n < min) return min;
    if (n > max) return max;
    return n;
  }

  function normalizeSettings(raw) {
    var out = {};
    Object.keys(DEFAULTS).forEach(function (k) { out[k] = DEFAULTS[k]; });
    if (!raw || typeof raw !== 'object') return out;
    if (typeof raw.presetId === 'string' && raw.presetId) out.presetId = raw.presetId;
    out.intensity = clampNumber(raw.intensity, 0.4, 1.6, DEFAULTS.intensity);
    out.particleCount = Math.round(clampNumber(raw.particleCount, 0, 120, DEFAULTS.particleCount));
    if (typeof raw.lyricsEnabled === 'boolean') out.lyricsEnabled = raw.lyricsEnabled;
    out.lyricsOpacity = clampNumber(raw.lyricsOpacity, 0.15, 0.9, DEFAULTS.lyricsOpacity);
    out.lyricsScale = clampNumber(raw.lyricsScale, 0.75, 1.35, DEFAULTS.lyricsScale);
    out.lyricsOffsetX = clampNumber(raw.lyricsOffsetX, 10, 90, DEFAULTS.lyricsOffsetX);
    out.lyricsOffsetY = clampNumber(raw.lyricsOffsetY, 20, 85, DEFAULTS.lyricsOffsetY);
    if (typeof raw.showTranslation === 'boolean') out.showTranslation = raw.showTranslation;
    return out;
  }

  function withTimeout(promise, ms, code) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        var err = new Error('请求超时');
        err.code = code || 'TIMEOUT';
        reject(err);
      }, ms);
      Promise.resolve(promise).then(
        function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); }
      );
    });
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function appendToken(url) {
    if (!state.token) return url;
    if (/[?&]token=/.test(url)) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(state.token);
  }

  function buildBackendUrl(path) {
    var p = String(path || '');
    if (/^https?:\/\//i.test(p)) return appendToken(p);
    if (p.charAt(0) !== '/') p = '/' + p;
    return appendToken(state.base + p);
  }

  function fetchServerInfoWithRetry(sdk) {
    var startedAt = Date.now();
    function attempt() {
      var call;
      try {
        call = sdk.backend.call('server.info', {});
      } catch (err) {
        call = Promise.reject(err);
      }
      return withTimeout(call, SERVER_INFO_ATTEMPT_TIMEOUT, 'SERVER_INFO_TIMEOUT').then(function (info) {
        if (!info || !info.port || !info.token) throw new Error('插件后端未就绪');
        return info;
      }).catch(function (err) {
        if (Date.now() - startedAt + SERVER_INFO_RETRY_DELAY > SERVER_INFO_TOTAL_DEADLINE) throw err;
        return sleep(SERVER_INFO_RETRY_DELAY).then(attempt);
      });
    }
    return attempt();
  }

  function init() {
    var sdk = window.lbPlugin;
    if (!sdk || !sdk.backend || typeof sdk.backend.call !== 'function') {
      state.initError = new Error('宿主 SDK 不可用');
      return Promise.resolve(bridge);
    }
    var readyPromise = sdk.ready && typeof sdk.ready.then === 'function'
      ? withTimeout(sdk.ready, 8000, 'SDK_READY_TIMEOUT')
      : Promise.resolve(null);
    return readyPromise
      .then(function () { return fetchServerInfoWithRetry(sdk); })
      .then(function (info) {
        if (!info || !info.port || !info.token) throw new Error('插件后端未就绪');
        state.base = 'http://127.0.0.1:' + info.port;
        state.token = info.token;
        state.pluginId = info.pluginId || state.pluginId;
        state.serverInfo = info;
        state.initError = null;
        bridge.base = state.base;
        bridge.token = state.token;
        bridge.pluginId = state.pluginId;
        return bridge;
      })
      .catch(function (err) {
        state.initError = err;
        return bridge;
      });
  }

  function api(path, options) {
    var opts = options || {};
    return bridge.ready.then(function () {
      if (!state.base || !state.token) {
        var notReady = new Error('插件后端未就绪');
        notReady.code = 'BACKEND_NOT_READY';
        throw notReady;
      }
      var url = buildBackendUrl(path);
      var initObj = { method: opts.method || 'GET', headers: {} };
      if (opts.headers && typeof opts.headers === 'object') {
        Object.keys(opts.headers).forEach(function (k) { initObj.headers[k] = opts.headers[k]; });
      }
      initObj.headers['X-LB-Token'] = state.token;
      if (opts.body !== undefined && opts.body !== null) {
        if (typeof opts.body === 'string') {
          initObj.body = opts.body;
        } else {
          initObj.body = JSON.stringify(opts.body);
          if (!initObj.headers['Content-Type'] && !initObj.headers['content-type']) {
            initObj.headers['Content-Type'] = 'application/json';
          }
        }
      }
      return window.fetch(url, initObj).then(function (res) {
        return res.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
          if (!res.ok) {
            var err = new Error((data && (data.message || data.error)) || ('HTTP ' + res.status));
            err.code = (data && data.code) || ('HTTP_' + res.status);
            err.status = res.status;
            err.data = data;
            throw err;
          }
          return data;
        });
      });
    });
  }

  // 同页广播用的自定义事件 + 跨页用的 BroadcastChannel（持久连接，避免 post 后立即 close 丢消息）
  var settingsChannel = null;
  function getSettingsChannel() {
    if (settingsChannel) return settingsChannel;
    if (typeof BroadcastChannel !== 'function') return null;
    try {
      settingsChannel = new BroadcastChannel(SETTINGS_CHANNEL);
    } catch (_) {
      settingsChannel = null;
    }
    return settingsChannel;
  }

  function broadcastSettings(settings) {
    var msg = { type: 'settings', settings: settings };
    var ch = getSettingsChannel();
    if (ch) {
      try { ch.postMessage(msg); } catch (_) {}
    }
    try {
      window.dispatchEvent(new CustomEvent('lb-light-settings', { detail: settings }));
    } catch (_) {}
  }

  function getSettings() {
    return api('/api/lb/storage').then(function (payload) {
      var map = payload && (payload.data || payload);
      var raw = map && typeof map === 'object' ? map[STORAGE_KEY] : null;
      if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch (_) { raw = null; }
      }
      var settings = normalizeSettings(raw);
      state.cachedSettings = settings;
      return settings;
    }).catch(function () {
      return state.cachedSettings ? Object.assign({}, state.cachedSettings) : normalizeSettings(null);
    });
  }

  function saveSettings(settings) {
    var next = normalizeSettings(settings);
    state.cachedSettings = next;
    broadcastSettings(next);
    return api('/api/lb/storage', { method: 'POST', body: { key: STORAGE_KEY, value: next } })
      .catch(function () { return null; })
      .then(function () { return next; });
  }

  function subscribeSettings(fn) {
    if (typeof fn !== 'function') return function () {};
    var ch = null;
    if (typeof BroadcastChannel === 'function') {
      try {
        ch = new BroadcastChannel(SETTINGS_CHANNEL);
        ch.onmessage = function (evt) {
          var data = evt && evt.data;
          if (!data || data.type !== 'settings') return;
          try { fn(normalizeSettings(data.settings)); } catch (_) {}
        };
      } catch (_) {
        ch = null;
      }
    }
    function onLocal(evt) {
      try { fn(normalizeSettings(evt && evt.detail)); } catch (_) {}
    }
    window.addEventListener('lb-light-settings', onLocal);
    return function unsubscribe() {
      if (ch) {
        try { ch.onmessage = null; ch.close(); } catch (_) {}
      }
      window.removeEventListener('lb-light-settings', onLocal);
    };
  }

  var bridge = {
    STORAGE_KEY: STORAGE_KEY,
    SETTINGS_CHANNEL: SETTINGS_CHANNEL,
    DEFAULTS: DEFAULTS,
    ready: null,
    base: '',
    token: '',
    pluginId: 'lb-music',
    initError: null,
    api: api,
    apiUrl: function (path) { return state.base ? buildBackendUrl(path) : ''; },
    normalizeSettings: normalizeSettings,
    getSettings: getSettings,
    saveSettings: saveSettings,
    subscribeSettings: subscribeSettings,
  };

  window.LBBridge = bridge;
  bridge.ready = init();
})();
