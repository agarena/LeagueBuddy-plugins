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
    lyricsOffsetY: 58,
    showTranslation: true,
  };

  var settings = Object.assign({}, DEFAULTS);
  var lastSettingsJson = '';
  var settingsTimer = 0;
  var canvas = document.getElementById('bg');
  var lyricsRoot = document.getElementById('bgLyrics');
  var elCurrent = document.getElementById('lyricCurrent');
  var elTr = document.getElementById('lyricTr');
  var elNext = document.getElementById('lyricNext');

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
    var id = track.id || '';
    if (!id) return '';
    return '/api/lyric?id=' + encodeURIComponent(id);
  }

  function trackKeyOf(track) {
    if (!track) return '';
    var provider = String(track.provider || 'netease').toLowerCase();
    if (provider === 'qq') return 'qq:' + (track.mid || track.id || '');
    if (provider === 'qishui') return 'qishui:' + (track.trackId || track.providerSongId || track.id || '');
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
    }, 100);

    window.addEventListener('pagehide', function () {
      if (settingsTimer) {
        clearInterval(settingsTimer);
        settingsTimer = 0;
      }
      if (lyricTimer) {
        clearInterval(lyricTimer);
        lyricTimer = 0;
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
