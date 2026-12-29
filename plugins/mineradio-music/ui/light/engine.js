/* LeagueBuddy 音乐插件 — 轻量背景渲染引擎
 *
 * 暴露 window.LightEngine：
 *   - loadPresets()：读取 presets/manifest.json，按 entry 动态加载脚本，返回预设元数据列表
 *   - createRenderer({ canvas, getPresetId, getSettings, reducedMotion })：
 *       管理 Canvas 尺寸/DPR（上限 1.5）、rAF 循环、通过本地后端 SSE（/api/player/analysis/stream）
 *       接收音频分析数据（失败时 60ms 轮询 /api/player/analysis 兜底）与平滑衰减、
 *       预设懒加载/切换，每帧调用当前预设的 draw(frame)
 */
(function () {
  'use strict';

  var ANALYSIS_STREAM_PATH = '/api/player/analysis/stream';
  var ANALYSIS_POLL_PATH = '/api/player/analysis';
  var ANALYSIS_POLL_MS = 60;
  var ANALYSIS_OPEN_TIMEOUT_MS = 1200;
  var IDLE_TIMEOUT_MS = 700;
  var BAND_COUNT = 48;
  var WAVE_COUNT = 32;
  var DPR_CAP = 1.5;
  var COLORS = { accent: '#4fe3c1', blue: '#3f70ff', purple: '#915cff' };

  var manifestPromise = null;
  var scriptLoads = Object.create(null);

  function clamp01(v) {
    v = Number(v);
    if (!isFinite(v)) return 0;
    return v < 0 ? 0 : (v > 1 ? 1 : v);
  }

  function clampWave(v) {
    v = Number(v);
    if (!isFinite(v)) return 0;
    return v < -1 ? -1 : (v > 1 ? 1 : v);
  }

  function resolveUrl(rel) {
    try {
      return new URL(rel, document.baseURI).href;
    } catch (_) {
      return rel;
    }
  }

  function loadScript(src) {
    if (scriptLoads[src]) return scriptLoads[src];
    scriptLoads[src] = new Promise(function (resolve, reject) {
      var el = document.createElement('script');
      el.src = src;
      el.async = false;
      el.onload = function () { resolve(); };
      el.onerror = function () { reject(new Error('预设脚本加载失败：' + src)); };
      (document.head || document.documentElement).appendChild(el);
    });
    return scriptLoads[src];
  }

  function ensurePresetScript(meta) {
    if (!meta || !meta.id || !meta.entry) return Promise.resolve(null);
    var registry = window.LightPresetRegistry || {};
    if (registry[meta.id]) return Promise.resolve(registry[meta.id]);
    return loadScript(resolveUrl(meta.entry)).then(function () {
      var reg = window.LightPresetRegistry || {};
      return reg[meta.id] || null;
    }).catch(function () { return null; });
  }

  function loadPresets() {
    if (manifestPromise) return manifestPromise;
    manifestPromise = window.fetch(resolveUrl('presets/manifest.json'), { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('manifest HTTP ' + res.status);
        return res.json();
      })
      .then(function (list) {
        var presets = (Array.isArray(list) ? list : []).filter(function (p) {
          return p && typeof p.id === 'string' && p.id && typeof p.entry === 'string' && p.entry;
        });
        return presets.reduce(function (chain, p) {
          return chain.then(function () { return ensurePresetScript(p); });
        }, Promise.resolve()).then(function () {
          return presets.map(function (p) {
            return {
              id: p.id,
              name: p.name || p.id,
              description: p.description || '',
              entry: p.entry,
            };
          });
        });
      })
      .catch(function () {
        manifestPromise = null;
        return [];
      });
    return manifestPromise;
  }

  function ensurePresetById(id) {
    var registry = window.LightPresetRegistry || {};
    if (registry[id]) return Promise.resolve(registry[id]);
    return loadPresets().then(function (list) {
      var meta = null;
      for (var i = 0; i < list.length; i += 1) {
        if (list[i].id === id) { meta = list[i]; break; }
      }
      if (!meta) return null;
      return ensurePresetScript(meta);
    });
  }

  function createRenderer(opts) {
    opts = opts || {};
    var canvas = opts.canvas;
    if (!canvas || typeof canvas.getContext !== 'function') {
      var stubAnalysis = {
        bass: 0, mid: 0, treble: 0, energy: 0, beat: 0,
        bands: new Float32Array(BAND_COUNT), wave: new Float32Array(WAVE_COUNT),
        playing: false, idle: true, time: 0, duration: 0, at: 0,
      };
      return {
        resize: function () {},
        destroy: function () {},
        setPaused: function () {},
        getAnalysis: function () { return stubAnalysis; },
        analysis: stubAnalysis,
      };
    }

    var ctx = canvas.getContext('2d');
    var getPresetId = typeof opts.getPresetId === 'function' ? opts.getPresetId : function () { return ''; };
    var getSettings = typeof opts.getSettings === 'function' ? opts.getSettings : function () { return {}; };
    var reducedMotion = opts.reducedMotion;
    if (typeof reducedMotion !== 'boolean') {
      reducedMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    }

    var W = 1;
    var H = 1;
    var DPR = 1;

    // 当前用于绘制的平滑分析数据
    var analysis = {
      bass: 0, mid: 0, treble: 0, energy: 0, beat: 0,
      bands: new Float32Array(BAND_COUNT),
      wave: new Float32Array(WAVE_COUNT),
      playing: false,
      idle: true,
      time: 0,
      duration: 0,
      at: 0,
    };
    // 最近一次收到的目标数据
    var target = {
      bass: 0, mid: 0, treble: 0, energy: 0, beat: 0,
      bands: new Float32Array(BAND_COUNT),
      wave: new Float32Array(WAVE_COUNT),
      playing: false,
      time: 0,
      duration: 0,
    };
    var lastMessageAt = 0;

    function applyAnalysisData(data) {
      if (!data || data.type !== 'analysis') return;
      target.playing = !!data.playing;
      target.time = Number(data.time) || 0;
      target.duration = Number(data.duration) || 0;
      target.bass = clamp01(data.bass);
      target.mid = clamp01(data.mid);
      target.treble = clamp01(data.treble);
      target.energy = clamp01(data.energy);
      target.beat = clamp01(data.beat);
      var bands = data.bands;
      if (bands && bands.length) {
        for (var i = 0; i < BAND_COUNT; i += 1) {
          var idx = bands.length === BAND_COUNT
            ? i
            : Math.round((i / (BAND_COUNT - 1)) * (bands.length - 1));
          target.bands[i] = clamp01(bands[idx]);
        }
      }
      var wave = data.wave;
      if (wave && wave.length) {
        for (var j = 0; j < WAVE_COUNT; j += 1) {
          var widx = wave.length === WAVE_COUNT
            ? j
            : Math.round((j / (WAVE_COUNT - 1)) * (wave.length - 1));
          target.wave[j] = clampWave(wave[widx]);
        }
      }
      lastMessageAt = Date.now();
    }

    // 轮询兜底：SSE 未连接或断开时每 60ms 拉取一次最近分析数据
    var pollTimer = 0;
    var pollInFlight = false;

    function pollAnalysis() {
      if (pollInFlight || destroyed) return;
      var bridge = window.LBBridge;
      if (!bridge || typeof bridge.api !== 'function') return;
      pollInFlight = true;
      var request;
      try {
        request = bridge.api(ANALYSIS_POLL_PATH);
      } catch (_) {
        pollInFlight = false;
        return;
      }
      Promise.resolve(request).then(function (data) {
        pollInFlight = false;
        if (destroyed) return;
        applyAnalysisData(data);
      }, function () {
        pollInFlight = false;
      });
    }

    function startPolling() {
      if (pollTimer || destroyed) return;
      pollTimer = setInterval(pollAnalysis, ANALYSIS_POLL_MS);
      pollAnalysis();
    }

    function stopPolling() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = 0;
      }
    }

    // SSE 订阅：本地后端 /api/player/analysis/stream（EventSource URL 带 ?token=）
    var analysisSource = null;
    var sseOpen = false;
    var openTimer = 0;

    function openAnalysisStream() {
      if (destroyed) return;
      var bridge = window.LBBridge;
      if (!bridge || typeof bridge.ready === 'undefined') {
        startPolling();
        return;
      }
      Promise.resolve(bridge.ready).then(function () {
        if (destroyed) return;
        if (typeof EventSource !== 'function' || typeof bridge.apiUrl !== 'function') {
          startPolling();
          return;
        }
        var url = '';
        try { url = bridge.apiUrl(ANALYSIS_STREAM_PATH); } catch (_) { url = ''; }
        if (!url) {
          startPolling();
          return;
        }
        try {
          analysisSource = new EventSource(url);
        } catch (_) {
          analysisSource = null;
          startPolling();
          return;
        }
        openTimer = setTimeout(function () {
          openTimer = 0;
          if (!sseOpen && !destroyed) startPolling();
        }, ANALYSIS_OPEN_TIMEOUT_MS);
        analysisSource.onmessage = function (evt) {
          var data = null;
          try { data = JSON.parse(evt && evt.data); } catch (_) { data = null; }
          if (data) applyAnalysisData(data);
        };
        analysisSource.onopen = function () {
          sseOpen = true;
          if (openTimer) {
            clearTimeout(openTimer);
            openTimer = 0;
          }
          stopPolling();
        };
        analysisSource.onerror = function () {
          sseOpen = false;
          if (!destroyed) startPolling();
        };
      }, function () {
        if (!destroyed) startPolling();
      });
    }

    function updateAnalysis(dt, now) {
      var stale = !lastMessageAt || (now - lastMessageAt > IDLE_TIMEOUT_MS);
      var active = !stale && target.playing;
      var kUp = Math.min(1, dt * 22);
      var kDown = Math.min(1, dt * 7);
      var kIdle = Math.min(1, dt * 2.2);

      function approach(cur, tgt) {
        if (!active) return cur + (0 - cur) * kIdle;
        return cur + (tgt - cur) * (tgt > cur ? kUp : kDown);
      }

      analysis.bass = approach(analysis.bass, target.bass);
      analysis.mid = approach(analysis.mid, target.mid);
      analysis.treble = approach(analysis.treble, target.treble);
      analysis.energy = approach(analysis.energy, target.energy);
      analysis.beat = active
        ? analysis.beat + (target.beat - analysis.beat) * Math.min(1, dt * 20)
        : analysis.beat * Math.pow(0.02, dt);

      for (var i = 0; i < BAND_COUNT; i += 1) {
        var curBand = analysis.bands[i];
        var tgtBand = target.bands[i];
        if (!active) {
          analysis.bands[i] = curBand + (0 - curBand) * kIdle;
        } else {
          analysis.bands[i] = curBand + (tgtBand - curBand) * (tgtBand > curBand ? kUp : kDown);
        }
      }
      var waveK = active ? Math.min(1, dt * 18) : kIdle;
      for (var j = 0; j < WAVE_COUNT; j += 1) {
        var curWave = analysis.wave[j];
        var tgtWave = active ? target.wave[j] : 0;
        analysis.wave[j] = curWave + (tgtWave - curWave) * waveK;
      }

      analysis.playing = active;
      analysis.idle = !active;
      analysis.time = target.time;
      analysis.duration = target.duration;
      analysis.at = lastMessageAt;
    }

    var currentPresetId = '';
    var preset = null;
    var loadingPresetId = '';
    var missingIds = Object.create(null);

    function makeEnv() {
      return {
        canvas: canvas,
        getSettings: getSettings,
        getAnalysis: function () { return analysis; },
        reducedMotion: reducedMotion,
        colors: COLORS,
      };
    }

    function instantiatePreset(def, id) {
      if (!def || typeof def.create !== 'function') {
        missingIds[id] = true;
        return;
      }
      try {
        var inst = def.create(makeEnv());
        if (inst && typeof inst.resize === 'function') inst.resize(W, H);
        preset = inst;
      } catch (_) {
        preset = null;
        missingIds[id] = true;
      }
    }

    function switchPreset(id) {
      id = String(id || '');
      if (id === currentPresetId) return;
      currentPresetId = id;
      if (preset) {
        try { if (typeof preset.destroy === 'function') preset.destroy(); } catch (_) {}
        preset = null;
      }
      if (!id) return;
      var registry = window.LightPresetRegistry || {};
      if (registry[id]) {
        instantiatePreset(registry[id], id);
        return;
      }
      if (missingIds[id] || loadingPresetId === id) return;
      loadingPresetId = id;
      ensurePresetById(id).then(function (def) {
        if (loadingPresetId === id) loadingPresetId = '';
        if (!def) {
          missingIds[id] = true;
          return;
        }
        if (currentPresetId !== id) return;
        instantiatePreset(def, id);
      });
    }

    function resize() {
      var rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null;
      var cw = Math.max(1, Math.round((rect && rect.width) || canvas.clientWidth || window.innerWidth || 1));
      var ch = Math.max(1, Math.round((rect && rect.height) || canvas.clientHeight || window.innerHeight || 1));
      W = cw;
      H = ch;
      DPR = Math.min(window.devicePixelRatio || 1, DPR_CAP);
      var pw = Math.max(1, Math.floor(W * DPR));
      var ph = Math.max(1, Math.floor(H * DPR));
      if (canvas.width !== pw) canvas.width = pw;
      if (canvas.height !== ph) canvas.height = ph;
      if (ctx && typeof ctx.setTransform === 'function') ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      if (preset && typeof preset.resize === 'function') {
        try { preset.resize(W, H); } catch (_) {}
      }
    }

    var running = false;
    var destroyed = false;
    var manualPaused = false;
    var rafId = 0;
    var lastFrameAt = 0;
    var startAt = 0;

    function tick(now) {
      if (!running || destroyed) return;
      rafId = requestAnimationFrame(tick);
      if (!startAt) startAt = now;
      var dt = lastFrameAt ? Math.min(0.1, Math.max(0.001, (now - lastFrameAt) / 1000)) : 0.016;
      lastFrameAt = now;
      var t = (now - startAt) / 1000;

      var wantedId = String(getPresetId() || '');
      if (wantedId !== currentPresetId) switchPreset(wantedId);

      updateAnalysis(dt, Date.now());
      var settings = getSettings() || {};

      if (preset && typeof preset.draw === 'function') {
        try {
          preset.draw({
            ctx: ctx,
            w: W,
            h: H,
            t: t,
            dt: dt,
            analysis: analysis,
            settings: settings,
            reducedMotion: reducedMotion,
          });
        } catch (_) {
          try { if (typeof preset.destroy === 'function') preset.destroy(); } catch (__) {}
          preset = null;
          if (currentPresetId) missingIds[currentPresetId] = true;
        }
      } else {
        ctx.globalCompositeOperation = 'source-over';
        ctx.fillStyle = '#090b10';
        ctx.fillRect(0, 0, W, H);
      }
    }

    function startLoop() {
      if (running || destroyed) return;
      running = true;
      lastFrameAt = 0;
      rafId = requestAnimationFrame(tick);
    }

    function stopLoop() {
      running = false;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }

    function onVisibility() {
      if (manualPaused) return;
      if (document.hidden) stopLoop();
      else startLoop();
    }

    // MV 播放期间暂停律动渲染（保留 SSE 连接，恢复时无需重连）
    function setPaused(paused) {
      manualPaused = !!paused;
      if (manualPaused) stopLoop();
      else if (!document.hidden && !destroyed) startLoop();
    }

    var ro = null;
    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', onVisibility);
    if (typeof ResizeObserver === 'function') {
      try {
        ro = new ResizeObserver(function () { resize(); });
        ro.observe(canvas);
      } catch (_) {
        ro = null;
      }
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      stopLoop();
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', onVisibility);
      if (ro) {
        try { ro.disconnect(); } catch (_) {}
        ro = null;
      }
      if (openTimer) {
        clearTimeout(openTimer);
        openTimer = 0;
      }
      if (analysisSource) {
        try {
          analysisSource.onmessage = null;
          analysisSource.onopen = null;
          analysisSource.onerror = null;
          analysisSource.close();
        } catch (_) {}
        analysisSource = null;
      }
      stopPolling();
      pollInFlight = false;
      if (preset) {
        try { if (typeof preset.destroy === 'function') preset.destroy(); } catch (_) {}
        preset = null;
      }
    }

    openAnalysisStream();
    resize();
    if (!document.hidden) startLoop();

    return {
      resize: resize,
      destroy: destroy,
      setPaused: setPaused,
      getAnalysis: function () { return analysis; },
      analysis: analysis,
      getPresetId: function () { return currentPresetId; },
    };
  }

  window.LightEngine = {
    COLORS: COLORS,
    loadPresets: loadPresets,
    createRenderer: createRenderer,
  };
})();
