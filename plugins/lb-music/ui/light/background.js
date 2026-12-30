/* LeagueBuddy 音乐插件 — 轻量背景入口
 * 使用 bridge.js 读取设置（同页订阅 + 400ms 轮询兜底，跨 iframe 的 BroadcastChannel 不互通）、
 * 轮询 /api/player/state 获取当前曲目并拉取歌词；
 * 使用 engine.js 渲染当前视觉预设（真实音频分析来自本地后端 SSE/轮询）。
 */
(function () {
  'use strict';

  var bridge = window.LBBridge;
  var engine = window.LightEngine;
  var DEFAULTS = (bridge && bridge.DEFAULTS) || {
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

  var settings = Object.assign({}, DEFAULTS);
  var lastSettingsJson = '';
  var settingsTimer = 0;
  var canvas = document.getElementById('bg');
  var mvVideo = document.getElementById('bgMv');
  var lyricsRoot = document.getElementById('bgLyrics');
  var elCurrent = document.getElementById('lyricCurrent');
  var elTr = document.getElementById('lyricTr');
  var elNext = document.getElementById('lyricNext');

  var MV_RESOLVE_TIMEOUT_MS = 5000;
  var MV_LOAD_TIMEOUT_MS = 12000;
  var MV_DRIFT_TOLERANCE_S = 0.4;
  var MV_DRIFT_FIX_MIN_MS = 1000;
  var MV_PLAY_RETRY_MS = 500;
  var MV_RETRY_DELAY_MS = 1500;
  var MV_MAX_RETRIES = 4;
  var mv = {
    active: false,
    resolving: false,
    ready: false,
    seq: 0,
    id: '',
    url: '',
    trackKey: '',
    noMvKey: '',
    retryCount: 0,
    retryTimer: 0,
    loadTimer: 0,
    lastDriftFixAt: 0,
    lastPlayAttemptAt: 0,
    releasing: false,
    listenersBound: false,
  };

  var reducedMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  var renderer = null;
  var player = {
    track: null,
    isPlaying: false,
    positionMs: 0,
    durationMs: 0,
    updatedAt: 0,
  };
  var trackKey = '';
  var lyricLines = [];
  var lyricStatus = 'empty';
  var lyricRequestSeq = 0;
  var activeLyricIndex = -2;
  var lyricTimer = 0;

  // ---------------------------------------------------------------------------
  // LRC 解析与译文合并
  // ---------------------------------------------------------------------------
  function parseLrc(text) {
    var lines = [];
    if (!text) return lines;
    var rawLines = String(text).split(/\r?\n/);
    for (var li = 0; li < rawLines.length; li += 1) {
      var raw = rawLines[li];
      var tagRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
      var content = raw.replace(tagRe, '').trim();
      if (!content) continue;
      var m;
      tagRe.lastIndex = 0;
      while ((m = tagRe.exec(raw))) {
        var min = Number(m[1]);
        var sec = Number(m[2]);
        var frac = m[3] ? Number('0.' + m[3]) : 0;
        lines.push({ t: min * 60 + sec + frac, text: content, tr: '' });
      }
    }
    lines.sort(function (a, b) { return a.t - b.t; });
    // 同一时间戳的第二行视为译文（兼容常见双行 LRC）
    var merged = [];
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i];
      var prev = merged[merged.length - 1];
      if (prev && Math.abs(prev.t - line.t) < 0.02) {
        if (!prev.tr && line.text !== prev.text) prev.tr = line.text;
        continue;
      }
      merged.push(line);
    }
    return merged;
  }

  function mergeTranslation(lines, tlyricText) {
    if (!tlyricText || !lines.length) return lines;
    var trs = parseLrc(tlyricText);
    if (!trs.length) return lines;
    for (var i = 0; i < lines.length; i += 1) {
      if (lines[i].tr) continue;
      var best = null;
      var bestDiff = 0.45 + 1e-6;
      for (var j = 0; j < trs.length; j += 1) {
        var diff = Math.abs(trs[j].t - lines[i].t);
        if (diff <= bestDiff) {
          bestDiff = diff;
          best = trs[j];
        }
      }
      if (best) lines[i].tr = best.text;
    }
    return lines;
  }

  // ---------------------------------------------------------------------------
  // 歌词接口
  // ---------------------------------------------------------------------------
  function lyricUrlFor(track) {
    if (!track) return '';
    var provider = String(track.provider || 'netease').toLowerCase();
    if (provider === 'qq') {
      var mid = track.mid || track.id || '';
      var qid = track.qqId || '';
      if (!mid && !qid) return '';
      return '/api/qq/lyric?mid=' + encodeURIComponent(mid) + '&id=' + encodeURIComponent(qid);
    }
    if (provider === 'qishui') {
      var qsid = track.trackId || track.providerSongId || track.id || '';
      if (!qsid) return '';
      return '/api/qishui/lyric?id=' + encodeURIComponent(qsid);
    }
    if (provider === 'local' || String(track.id || '').indexOf('local:') === 0) {
      var localPath = String(track.localPath || '');
      if (!localPath) {
        var rawLocalId = String(track.id || '');
        if (rawLocalId.indexOf('local:') === 0) {
          try { localPath = decodeURIComponent(rawLocalId.slice(6)); } catch (_) { localPath = rawLocalId.slice(6); }
        }
      }
      if (!localPath) return '';
      return '/api/local/lyric?path=' + encodeURIComponent(localPath);
    }
    var id = track.id || '';
    if (!id) return '';
    return '/api/lyric?id=' + encodeURIComponent(id);
  }

  function trackKeyOf(track) {
    if (!track) return '';
    var provider = String(track.provider || 'netease').toLowerCase();
    if (provider === 'qq') return 'qq:' + (track.mid || track.id || '');
    if (provider === 'qishui') return 'qishui:' + (track.trackId || track.providerSongId || track.id || '');
    if (provider === 'local') return 'local:' + (track.localPath || track.id || '');
    if (provider === 'cache') return 'cache:' + (track.cacheKey || track.id || '');
    return 'song:' + (track.id || '');
  }

  function loadLyric(track) {
    lyricRequestSeq += 1;
    var seq = lyricRequestSeq;
    lyricLines = [];
    activeLyricIndex = -2;
    lyricStatus = 'empty';
    syncLyrics(true);
    if (!track) return;
    var url = lyricUrlFor(track);
    if (!url) return;
    lyricStatus = 'loading';
    bridge.api(url).then(function (data) {
      if (seq !== lyricRequestSeq) return;
      var lyricText = (data && (data.lyric || data.lrc)) || '';
      var trText = (data && (data.tlyric || data.trans)) || '';
      var lines = parseLrc(lyricText);
      mergeTranslation(lines, trText);
      lyricLines = lines;
      activeLyricIndex = -2;
      lyricStatus = lines.length ? 'ready' : 'empty';
      syncLyrics(true);
    }).catch(function () {
      if (seq !== lyricRequestSeq) return;
      lyricLines = [];
      lyricStatus = 'empty';
      syncLyrics(true);
    });
  }

  // ---------------------------------------------------------------------------
  // 播放状态轮询
  // ---------------------------------------------------------------------------
  function pollState() {
    if (!bridge) return;
    bridge.api('/api/player/state').then(function (state) {
      if (!state || typeof state !== 'object') return;
      player.track = state.track || null;
      player.isPlaying = !!state.isPlaying;
      player.positionMs = Number(state.positionMs) || 0;
      player.durationMs = Number(state.durationMs) || 0;
      player.updatedAt = Number(state.updatedAt) || Date.now();
      var key = trackKeyOf(player.track);
      if (key !== trackKey) {
        trackKey = key;
        loadLyric(player.track);
        syncMvForTrack(player.track);
      }
    }).catch(function () {});
  }

  function currentTime() {
    var a = renderer && typeof renderer.getAnalysis === 'function' ? renderer.getAnalysis() : null;
    if (a && a.playing && a.at && Date.now() - a.at < 700) {
      return Number(a.time) || 0;
    }
    if (!player.isPlaying) return player.positionMs / 1000;
    var elapsed = Math.max(0, Date.now() - player.updatedAt) / 1000;
    var t = player.positionMs / 1000 + elapsed;
    var dur = player.durationMs > 0 ? player.durationMs / 1000 : 0;
    if (dur > 0 && t > dur) t = dur;
    return t;
  }

  // ---------------------------------------------------------------------------
  // 本地 MV 背景（仅 local / cache 曲目查询 /api/mv/resolve）
  // ---------------------------------------------------------------------------
  function isMvEligibleTrack(track) {
    if (!track) return false;
    var provider = String(track.provider || track.source || '').toLowerCase();
    var id = String(track.id || '');
    return (
      provider === 'local' ||
      provider === 'cache' ||
      id.indexOf('local:') === 0 ||
      id.indexOf('cache:') === 0
    );
  }

  function withTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(new Error('timeout'));
      }, ms);
      Promise.resolve(promise).then(
        function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); }
      );
    });
  }

  function buildMvUrl(rawUrl) {
    var raw = String(rawUrl || '');
    if (!raw) return '';
    var url = '';
    if (bridge && typeof bridge.apiUrl === 'function') {
      try { url = bridge.apiUrl(raw); } catch (_) { url = ''; }
    }
    if (url) return url;
    var base = (bridge && bridge.base) || '';
    var token = (bridge && bridge.token) || '';
    if (!base) return '';
    url = /^https?:\/\//i.test(raw) ? raw : base + (raw.charAt(0) === '/' ? raw : '/' + raw);
    if (token && !/[?&]token=/.test(url)) {
      url += (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token);
    }
    return url;
  }

  function clearMvLoadTimer() {
    if (mv.loadTimer) {
      clearTimeout(mv.loadTimer);
      mv.loadTimer = 0;
    }
  }

  function clearMvRetryTimer() {
    if (mv.retryTimer) {
      clearTimeout(mv.retryTimer);
      mv.retryTimer = 0;
    }
  }

  function bindMvEvents() {
    if (!mvVideo || mv.listenersBound) return;
    mv.listenersBound = true;
    mvVideo.addEventListener('loadeddata', function () {
      if (!mv.active) return;
      mv.ready = true;
      clearMvLoadTimer();
      try { mvVideo.muted = true; } catch (_) {}
      syncMvPlayback(true);
    });
    mvVideo.addEventListener('canplay', function () {
      if (!mv.active || mv.ready) return;
      mv.ready = true;
      clearMvLoadTimer();
      syncMvPlayback(true);
    });
    mvVideo.addEventListener('error', function () {
      if (!mv.active || mv.releasing) return;
      console.warn('[bg-mv] video error, fallback to canvas');
      handleMvFailure(mv.seq);
    });
  }

  function handleMvFailure(seq) {
    if (seq !== mv.seq) return;
    var track = player.track;
    resetMv();
    scheduleMvRetry(track, MV_RETRY_DELAY_MS);
  }

  function scheduleMvRetry(track, delay) {
    if (!track || !isMvEligibleTrack(track)) return;
    if (mv.retryCount >= MV_MAX_RETRIES) return;
    clearMvRetryTimer();
    var key = trackKeyOf(track);
    if (mv.noMvKey && mv.noMvKey === key) return;
    if (document.hidden) return;
    mv.retryTimer = setTimeout(function () {
      mv.retryTimer = 0;
      if (mv.active || mv.resolving) return;
      if (trackKeyOf(player.track) !== key) return;
      mv.retryCount += 1;
      requestMvForTrack(track);
    }, delay);
  }

  // 隐藏并释放视频，恢复 Canvas 律动与背景大字歌词
  function resetMv() {
    mv.seq += 1;
    var hadPending = mv.resolving || !!mv.loadTimer;
    var wasShowing = mv.active || !!(mvVideo && mvVideo.classList.contains('is-active'));
    mv.resolving = false;
    mv.active = false;
    mv.ready = false;
    mv.id = '';
    mv.url = '';
    mv.lastDriftFixAt = 0;
    mv.lastPlayAttemptAt = 0;
    clearMvLoadTimer();
    clearMvRetryTimer();
    if (!wasShowing && !hadPending) return;
    if (mvVideo) {
      mv.releasing = true;
      try { mvVideo.pause(); } catch (_) {}
      try { mvVideo.removeAttribute('src'); } catch (_) {}
      try { mvVideo.load(); } catch (_) {}
      try { mvVideo.classList.remove('is-active'); } catch (_) {}
      mv.releasing = false;
    }
    if (canvas) canvas.classList.remove('is-hidden');
    if (renderer && typeof renderer.setPaused === 'function') {
      try { renderer.setPaused(false); } catch (_) {}
    }
    syncLyrics(true);
  }

  function activateMv(mvInfo, seq) {
    if (!mvVideo || !mvInfo || seq !== mv.seq) return;
    var url = buildMvUrl(mvInfo.videoUrl);
    if (!url) {
      handleMvFailure(seq);
      return;
    }
    bindMvEvents();
    clearMvLoadTimer();
    mv.active = true;
    mv.resolving = false;
    mv.ready = false;
    mv.id = mvInfo.id != null ? String(mvInfo.id) : '';
    mv.url = url;
    mv.lastDriftFixAt = 0;
    mv.lastPlayAttemptAt = 0;
    try {
      mvVideo.muted = true;
      mvVideo.defaultMuted = true;
      mvVideo.playsInline = true;
      mvVideo.preload = 'auto';
      mvVideo.classList.add('is-active');
    } catch (_) {}
    if (canvas) canvas.classList.add('is-hidden');
    if (renderer && typeof renderer.setPaused === 'function') {
      try { renderer.setPaused(true); } catch (_) {}
    }
    syncLyrics(true);
    try {
      mvVideo.src = url;
    } catch (_) {
      console.warn('[bg-mv] set src failed, fallback to canvas');
      handleMvFailure(seq);
      return;
    }
    try { mvVideo.load(); } catch (_) {}
    mv.loadTimer = setTimeout(function () {
      mv.loadTimer = 0;
      if (seq !== mv.seq || !mv.active || mv.ready) return;
      console.warn('[bg-mv] video load timeout, fallback to canvas');
      handleMvFailure(seq);
    }, MV_LOAD_TIMEOUT_MS);
    if (mvVideo.readyState >= 2) {
      mv.ready = true;
      clearMvLoadTimer();
      syncMvPlayback(true);
    }
  }

  // 跟随播放器播放/暂停/进度；仅当偏差超过阈值才小幅校正
  function syncMvPlayback(force) {
    if (!mvVideo || !mv.active) return;
    if (!mvVideo.muted) {
      try { mvVideo.muted = true; } catch (_) {}
    }
    var hasSrc = !!mvVideo.currentSrc || !!mvVideo.getAttribute('src');
    if (!hasSrc) return;
    var playing = !!player.isPlaying;
    var now = Date.now();
    // MV 播完后不再 seek 回开头重播；仅同一曲目单曲循环且进度回到开头时重新播放
    if (mvVideo.ended) {
      if (
        playing &&
        player.track &&
        trackKeyOf(player.track) === mv.trackKey &&
        Number(player.positionMs) < 2000
      ) {
        try { mvVideo.currentTime = 0; } catch (_) {}
        try {
          var endedPlay = mvVideo.play();
          if (endedPlay && typeof endedPlay.catch === 'function') endedPlay.catch(function () {});
        } catch (_) {}
      }
      return;
    }
    if (!mv.ready) {
      if (playing && mvVideo.paused && now - mv.lastPlayAttemptAt >= MV_PLAY_RETRY_MS) {
        mv.lastPlayAttemptAt = now;
        try {
          var pending = mvVideo.play();
          if (pending && typeof pending.catch === 'function') pending.catch(function () {});
        } catch (_) {}
      }
      return;
    }
    if (!playing) {
      if (!mvVideo.paused) {
        try { mvVideo.pause(); } catch (_) {}
      }
      return;
    }
    var target = currentTime();
    var vTime = Number(mvVideo.currentTime) || 0;
    var dur = Number(mvVideo.duration);
    if (isFinite(target) && target >= 0) {
      if (isFinite(dur) && dur > 0 && target > dur) target = dur;
      var diff = Math.abs(vTime - target);
      var bigJump = diff > 1.5;
      if (
        force ||
        (diff > MV_DRIFT_TOLERANCE_S &&
          (bigJump || now - mv.lastDriftFixAt >= MV_DRIFT_FIX_MIN_MS))
      ) {
        mv.lastDriftFixAt = now;
        try { mvVideo.currentTime = Math.max(0, target); } catch (_) {}
      }
    }
    if (mvVideo.paused && now - mv.lastPlayAttemptAt >= MV_PLAY_RETRY_MS) {
      mv.lastPlayAttemptAt = now;
      try {
        var pr = mvVideo.play();
        if (pr && typeof pr.catch === 'function') pr.catch(function () {});
      } catch (_) {}
    }
  }

  function syncMvForTrack(track) {
    resetMv();
    mv.retryCount = 0;
    mv.noMvKey = '';
    mv.trackKey = track ? trackKeyOf(track) : '';
    if (!track || !isMvEligibleTrack(track) || !bridge || typeof bridge.api !== 'function') return;
    requestMvForTrack(track);
  }

  function requestMvForTrack(track) {
    if (!track || !isMvEligibleTrack(track) || !bridge || typeof bridge.api !== 'function') return;
    var title = String(track.name || track.title || '').trim();
    var artist = String(track.artist || '').trim();
    if (!title || !artist) return;
    var key = trackKeyOf(track);
    if (mv.noMvKey && mv.noMvKey === key) return;
    var seq = ++mv.seq;
    mv.resolving = true;
    mv.trackKey = key;
    var request;
    try {
      request = bridge.api(
        '/api/mv/resolve?title=' + encodeURIComponent(title) + '&artist=' + encodeURIComponent(artist)
      );
    } catch (_) {
      mv.resolving = false;
      scheduleMvRetry(track, MV_RETRY_DELAY_MS);
      return;
    }
    withTimeout(request, MV_RESOLVE_TIMEOUT_MS).then(function (data) {
      if (seq !== mv.seq) return;
      mv.resolving = false;
      if (!data || data.found !== true || !data.mv || !data.mv.videoUrl) {
        mv.noMvKey = key;
        return;
      }
      activateMv(data.mv, seq);
    }).catch(function () {
      if (seq !== mv.seq) return;
      mv.resolving = false;
      scheduleMvRetry(track, MV_RETRY_DELAY_MS);
    });
  }

  function retryMvWhenVisible() {
    if (document.hidden) return;
    if (mv.active || mv.resolving) return;
    var track = player.track;
    if (!track || !isMvEligibleTrack(track)) return;
    var key = trackKeyOf(track);
    if (mv.noMvKey && mv.noMvKey === key) return;
    if (mv.retryCount >= MV_MAX_RETRIES) mv.retryCount = 0;
    clearMvRetryTimer();
    requestMvForTrack(track);
  }

  // ---------------------------------------------------------------------------
  // 歌词 DOM 更新
  // ---------------------------------------------------------------------------
  function restartSwap(el) {
    if (!el) return;
    el.classList.remove('swap');
    void el.offsetWidth;
    el.classList.add('swap');
  }

  function syncLyrics(force) {
    if (!lyricsRoot) return;
    var a = renderer && typeof renderer.getAnalysis === 'function' ? renderer.getAnalysis() : null;
    var playing = !!(player.isPlaying || (a && a.playing));
    lyricsRoot.classList.toggle('is-paused', !playing);

    var available = !!settings.lyricsEnabled && lyricStatus === 'ready' && lyricLines.length > 0 && !!player.track;
    lyricsRoot.classList.toggle('is-hidden', !available);
    if (!available) {
      if (force) {
        elCurrent.textContent = '';
        elTr.textContent = '';
        elNext.textContent = '';
        activeLyricIndex = -2;
      }
      return;
    }

    var t = currentTime();
    var idx = 0;
    for (var i = 0; i < lyricLines.length; i += 1) {
      if (lyricLines[i].t <= t + 0.04) idx = i;
      else break;
    }
    if (!force && idx === activeLyricIndex) return;

    var animate = !force && activeLyricIndex >= 0;
    activeLyricIndex = idx;
    var line = lyricLines[idx];
    var next = lyricLines[idx + 1];
    elCurrent.textContent = line.text || '';
    var trText = settings.showTranslation ? (line.tr || '') : '';
    elTr.textContent = trText;
    elTr.style.display = trText ? '' : 'none';
    elNext.textContent = next ? next.text : '';
    if (animate && !reducedMotion) {
      restartSwap(elCurrent);
      if (trText) restartSwap(elTr);
    }
  }

  function applyLyricStyle() {
    var root = document.documentElement;
    if (root && root.style) {
      root.style.setProperty('--lyrics-scale', String(Number(settings.lyricsScale) || 1));
      root.style.setProperty('--lyrics-opacity', String(Number(settings.lyricsOpacity) || 0));
    }
    if (lyricsRoot) {
      lyricsRoot.style.left = (Number(settings.lyricsOffsetX) || 50) + '%';
      lyricsRoot.style.top = (Number(settings.lyricsOffsetY) || 58) + '%';
    }
  }

  function applySettings(next) {
    var normalized = bridge && typeof bridge.normalizeSettings === 'function'
      ? bridge.normalizeSettings(next)
      : Object.assign({}, DEFAULTS, next || {});
    settings = normalized;
    lastSettingsJson = JSON.stringify(normalized || {});
    applyLyricStyle();
    syncLyrics(true);
  }

  // 跨 iframe 设置同步兜底：iframe 为 opaque origin，BroadcastChannel 不互通，
  // 每 400ms 读取后端设置并与上次比较，变化时应用。
  function pollSettings() {
    if (!bridge) return;
    bridge.getSettings().then(function (next) {
      var normalized = bridge.normalizeSettings ? bridge.normalizeSettings(next) : next;
      var json = JSON.stringify(normalized || {});
      if (json === lastSettingsJson) return;
      applySettings(normalized);
    }).catch(function () {});
  }

  // ---------------------------------------------------------------------------
  // 启动
  // ---------------------------------------------------------------------------
  function boot() {
    applyLyricStyle();

    if (engine && canvas) {
      renderer = engine.createRenderer({
        canvas: canvas,
        getPresetId: function () { return settings.presetId; },
        getSettings: function () { return settings; },
        reducedMotion: reducedMotion,
      });
    }

    if (bridge) {
      bridge.getSettings().then(function (loaded) {
        applySettings(loaded);
      });
      bridge.subscribeSettings(function (next) {
        applySettings(next);
      });
      pollSettings();
      settingsTimer = setInterval(pollSettings, 400);
      pollState();
      setInterval(pollState, 1000);
    }

    lyricTimer = setInterval(function () {
      syncLyrics(false);
      syncMvPlayback(false);
    }, 100);

    document.addEventListener('visibilitychange', retryMvWhenVisible);
    window.addEventListener('pageshow', retryMvWhenVisible);

    window.addEventListener('pagehide', function () {
      document.removeEventListener('visibilitychange', retryMvWhenVisible);
      window.removeEventListener('pageshow', retryMvWhenVisible);
      if (settingsTimer) {
        clearInterval(settingsTimer);
        settingsTimer = 0;
      }
      if (lyricTimer) {
        clearInterval(lyricTimer);
        lyricTimer = 0;
      }
      mv.seq += 1;
      clearMvLoadTimer();
      clearMvRetryTimer();
      if (mvVideo) {
        try { mvVideo.pause(); } catch (_) {}
        try { mvVideo.removeAttribute('src'); } catch (_) {}
        try { mvVideo.load(); } catch (_) {}
      }
      if (renderer) {
        try { renderer.destroy(); } catch (_) {}
        renderer = null;
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
