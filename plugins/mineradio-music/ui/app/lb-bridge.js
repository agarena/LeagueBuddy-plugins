/* LeagueBuddy 音乐插件（Listen1 底座）— 宿主适配桥
 *
 * 在 Listen1 脚本之前加载，负责：
 *   1. 尽早确定并写入 data-lb-surface（widget / panel），随后用宿主 init.surface 校正
 *   2. 提供沙箱可用的 localStorage shim（内存 + 后端 /api/lb/storage 同步，支持 getObject/setObject）
 *   3. 暴露 window.LB = { ready, api, base, token, surface } 及封面/音频代理地址辅助
 *   4. 订阅 sdk 的 backend.event 并透传给同步层（LB.onBackendEvent）
 */
(function () {
  'use strict';

  var LB = (window.LB = {
    ready: null,
    base: '',
    token: '',
    surface: 'panel',
    pluginId: 'mineradio-music',
    initError: null,
    api: null,
  });

  // ---------------------------------------------------------------------------
  // surface（URL ?surface=widget|panel 优先尽早写入；宿主 init.surface 后续校正）
  // ---------------------------------------------------------------------------
  function normalizeSurface(value) {
    var v = String(value || '').toLowerCase();
    if (v === 'widget' || v === 'slot') return 'widget';
    if (v === 'panel') return 'panel';
    return '';
  }

  function setSurface(next) {
    var s = normalizeSurface(next);
    if (!s) return;
    LB.surface = s;
    try {
      document.documentElement.dataset.lbSurface = s;
      document.documentElement.setAttribute('data-lb-surface', s);
    } catch (_) {}
  }

  var initialSurface = '';
  try {
    initialSurface = new URLSearchParams(window.location.search).get('surface') || '';
  } catch (_) {
    try {
      var m = /[?&]surface=([^&#]+)/.exec(String(window.location.search || ''));
      initialSurface = m ? decodeURIComponent(m[1]) : '';
    } catch (_) {}
  }
  setSurface(initialSurface || 'panel');

  // ---------------------------------------------------------------------------
  // localStorage shim：内存 + 后端 /api/lb/storage
  // ---------------------------------------------------------------------------
  var storageProto = {
    getItem: function (key) {
      var k = String(key);
      return Object.prototype.hasOwnProperty.call(this, k) ? String(this[k]) : null;
    },
    setItem: function (key, value) {
      var k = String(key);
      var v = value == null ? '' : String(value);
      this[k] = v;
      scheduleStorageWrite(k, v);
    },
    removeItem: function (key) {
      var k = String(key);
      if (Object.prototype.hasOwnProperty.call(this, k)) {
        delete this[k];
        scheduleStorageWrite(k, null);
      }
    },
    clear: function () {
      var self = this;
      Object.keys(self).forEach(function (k) {
        delete self[k];
        scheduleStorageWrite(k, null);
      });
    },
    key: function (index) {
      var keys = Object.keys(this);
      var i = Number(index);
      return i >= 0 && i < keys.length ? keys[i] : null;
    },
    getObject: function (key) {
      var value = this.getItem(key);
      try {
        return value && JSON.parse(value);
      } catch (_) {
        return {};
      }
    },
    setObject: function (key, value) {
      this.setItem(key, JSON.stringify(value));
    },
  };
  Object.defineProperty(storageProto, 'length', {
    get: function () { return Object.keys(this).length; },
    enumerable: false,
    configurable: true,
  });
  var storageShim = Object.create(storageProto);

  try {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      enumerable: true,
      get: function () { return storageShim; },
      set: function () {},
    });
  } catch (_) {
    try { window.localStorage = storageShim; } catch (_) {}
  }

  var storageDirty = Object.create(null);
  var storagePreload = Object.create(null);
  var storageLoaded = false;
  var storageTimer = 0;
  var storageFlushInFlight = false;

  function scheduleStorageWrite(key, value) {
    var v = value === null ? null : String(value);
    if (!storageLoaded) {
      // 存储尚未从后端加载完成：先记下早期写入，等后端值覆盖后仅把后端没有的新键写回
      storagePreload[key] = v;
      return;
    }
    storageDirty[key] = v;
    if (storageTimer) return;
    storageTimer = setTimeout(function () {
      storageTimer = 0;
      flushStorageWrites();
    }, 120);
  }

  function flushStorageWrites() {
    if (storageFlushInFlight) {
      if (!storageTimer) storageTimer = setTimeout(function () { storageTimer = 0; flushStorageWrites(); }, 200);
      return;
    }
    if (!LB.base || !LB.token) return;
    var keys = Object.keys(storageDirty);
    if (!keys.length) return;
    var batch = {};
    keys.forEach(function (k) {
      batch[k] = storageDirty[k];
      delete storageDirty[k];
    });
    storageFlushInFlight = true;
    var pending = keys.length;
    function done() {
      pending -= 1;
      if (pending <= 0) storageFlushInFlight = false;
    }
    keys.forEach(function (k) {
      var body = JSON.stringify({ key: k, value: batch[k] });
      var url = LB.base + '/api/lb/storage?token=' + encodeURIComponent(LB.token);
      try {
        window.fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-LB-Token': LB.token },
          body: body,
          keepalive: true,
        }).then(done, function () {
          if (!Object.prototype.hasOwnProperty.call(storageDirty, k)) storageDirty[k] = batch[k];
          done();
        });
      } catch (_) {
        if (!Object.prototype.hasOwnProperty.call(storageDirty, k)) storageDirty[k] = batch[k];
        done();
      }
    });
  }

  function loadStorageFromBackend() {
    if (!LB.base) return Promise.resolve();
    var loadedKeys = Object.create(null);
    return window.fetch(LB.base + '/api/lb/storage?token=' + encodeURIComponent(LB.token), {
      headers: { 'X-LB-Token': LB.token },
    }).then(function (res) {
      if (!res.ok) return null;
      return res.json().catch(function () { return null; });
    }).then(function (payload) {
      var map = payload && (payload.data || payload);
      if (map && typeof map === 'object') {
        Object.keys(map).forEach(function (k) {
          var v = map[k];
          if (v == null) return;
          loadedKeys[k] = true;
          try { storageShim[k] = typeof v === 'string' ? v : JSON.stringify(v); } catch (_) {}
        });
      }
    }).catch(function () {}).then(function () {
      storageLoaded = true;
      // 后端没有的早期写入（如 Listen1 默认设置）补写回后端；后端已有的键不覆盖
      Object.keys(storagePreload).forEach(function (k) {
        var v = storagePreload[k];
        delete storagePreload[k];
        if (loadedKeys[k]) return;
        if (v === null) return;
        storageDirty[k] = v;
      });
      if (Object.keys(storageDirty).length) flushStorageWrites();
    });
  }

  window.addEventListener('pagehide', function () { try { flushStorageWrites(); } catch (_) {} });
  window.addEventListener('beforeunload', function () { try { flushStorageWrites(); } catch (_) {} });

  // ---------------------------------------------------------------------------
  // 后端 API 封装
  // ---------------------------------------------------------------------------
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

  function appendToken(url) {
    if (!LB.token) return url;
    if (/[?&]token=/.test(url)) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(LB.token);
  }

  function buildBackendUrl(path) {
    var p = String(path || '');
    if (/^https?:\/\//i.test(p)) return appendToken(p);
    if (p.charAt(0) !== '/') p = '/' + p;
    return appendToken(LB.base + p);
  }

  function api(path, options) {
    var opts = options || {};
    return LB.ready.then(function () {
      if (!LB.base || !LB.token) {
        var notReady = new Error('插件后端未就绪');
        notReady.code = 'BACKEND_NOT_READY';
        throw notReady;
      }
      var url = buildBackendUrl(path);
      var init = { method: opts.method || 'GET', headers: {} };
      if (opts.headers && typeof opts.headers === 'object') {
        Object.keys(opts.headers).forEach(function (k) { init.headers[k] = opts.headers[k]; });
      }
      init.headers['X-LB-Token'] = LB.token;
      if (opts.body !== undefined && opts.body !== null) {
        if (typeof opts.body === 'string') {
          init.body = opts.body;
        } else {
          init.body = JSON.stringify(opts.body);
          if (!init.headers['Content-Type'] && !init.headers['content-type']) {
            init.headers['Content-Type'] = 'application/json';
          }
        }
      }
      return window.fetch(url, init).then(function (res) {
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

  LB.api = api;
  LB.apiUrl = function (path) {
    if (!LB.base) return path;
    return buildBackendUrl(path);
  };
  // 外网封面/头像 -> 后端本地代理（CSP img-src 只允许 plugin:/data:/blob:/lcu:/127.0.0.1）
  LB.coverUrl = function (url) {
    if (!url || typeof url !== 'string') return '';
    if (!/^https?:\/\//i.test(url)) return url;
    if (!LB.base || !LB.token) return url;
    if (url.indexOf(LB.base) === 0) return appendToken(url);
    return LB.base + '/api/cover?url=' + encodeURIComponent(url) + '&token=' + encodeURIComponent(LB.token);
  };
  // 后端返回的远程音频地址 -> 本地 /api/audio 代理（CSP media-src 只允许本地地址）
  // meta 可选：{ provider, id, name, artist, album, cover, duration }，供后端写入音频缓存索引
  LB.audioUrl = function (url, meta) {
    if (!url || typeof url !== 'string') return '';
    if (!/^https?:\/\//i.test(url)) return url;
    if (!LB.base || !LB.token) return url;
    if (url.indexOf(LB.base) === 0) return appendToken(url);
    var result = LB.base + '/api/audio?url=' + encodeURIComponent(url) + '&token=' + encodeURIComponent(LB.token);
    if (meta && typeof meta === 'object') {
      ['provider', 'id', 'name', 'artist', 'album', 'cover', 'duration'].forEach(function (k) {
        var v = meta[k];
        if (v === undefined || v === null || v === '') return;
        result += '&' + k + '=' + encodeURIComponent(String(v));
      });
    }
    return result;
  };

  // ---------------------------------------------------------------------------
  // backend.event 透传（同步层通过 LB.onBackendEvent 注册）
  // ---------------------------------------------------------------------------
  var backendListeners = [];
  LB.onBackendEvent = function (fn) {
    if (typeof fn !== 'function') return function () {};
    backendListeners.push(fn);
    return function () {
      var idx = backendListeners.indexOf(fn);
      if (idx >= 0) backendListeners.splice(idx, 1);
    };
  };
  function dispatchBackendEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    var list = backendListeners.slice();
    for (var i = 0; i < list.length; i += 1) {
      try { list[i](evt); } catch (_) {}
    }
  }

  var sdk = window.lbPlugin;
  if (sdk && typeof sdk.on === 'function') {
    sdk.on('backend.event', dispatchBackendEvent);
  }

  // ---------------------------------------------------------------------------
  // 初始化：sdk.ready -> surface -> server.info -> 读取存储
  // ---------------------------------------------------------------------------
  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // 插件后端首次冷启动可能耗时约 28 秒，按间隔重试 server.info，直到拿到 port/token 或超过总时限
  var SERVER_INFO_ATTEMPT_TIMEOUT = 10000;
  var SERVER_INFO_RETRY_DELAY = 1800;
  var SERVER_INFO_TOTAL_DEADLINE = 95000;

  function fetchServerInfoWithRetry() {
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
        if (Date.now() - startedAt + SERVER_INFO_RETRY_DELAY > SERVER_INFO_TOTAL_DEADLINE) {
          throw err;
        }
        return sleep(SERVER_INFO_RETRY_DELAY).then(attempt);
      });
    }
    return attempt();
  }

  function init() {
    if (!sdk) {
      LB.initError = new Error('宿主 SDK 不可用');
      return Promise.resolve(LB);
    }
    var readyPromise = sdk.ready && typeof sdk.ready.then === 'function'
      ? withTimeout(sdk.ready, 8000, 'SDK_READY_TIMEOUT')
      : Promise.resolve(null);
    return readyPromise.then(function (info) {
      var hostSurface = normalizeSurface(info && info.surface);
      if (hostSurface) setSurface(hostSurface);
      return fetchServerInfoWithRetry();
    }).then(function (info) {
      if (!info || !info.port || !info.token) throw new Error('插件后端未就绪');
      LB.base = 'http://127.0.0.1:' + info.port;
      LB.token = info.token;
      LB.pluginId = info.pluginId || LB.pluginId;
      LB.serverInfo = info;
      return loadStorageFromBackend();
    }).then(function () {
      LB.initError = null;
      return LB;
    }).catch(function (err) {
      LB.initError = err;
      return LB;
    });
  }

  LB.ready = init();
})();
