/* LeagueBuddy 音乐插件 — 真实音频分析上报桥
 *
 * 仅在拥有播放控制权（LB.isAudioOwner()）的 Listen1 页面（小卡或完整面板）中，
 * 通过 Web Audio AnalyserNode 读取 Howler 真实输出，并以 ~20Hz 通过本地后端
 * POST /api/player/analysis 上报给轻量背景层（插件 iframe 为 opaque origin，
 * BroadcastChannel / localStorage 无法跨 iframe 通信，改由后端中转 SSE/轮询）。
 *
 * 协议：
 *   { type:'analysis', owner:'widget'|'panel', playing, time, duration,
 *     bass, mid, treble, energy, beat, bands:number[48], wave:number[32], at }
 */
(function () {
  'use strict';

  var ENDPOINT = '/api/player/analysis';
  var SAMPLE_MS = 50;
  var IDLE_MS = 200;
  var BAND_COUNT = 48;
  var WAVE_COUNT = 32;
  var F_MIN = 24;
  var F_MAX = 8200;
  var BEAT_MIN_MS = 230;

  var surface = (window.LB && window.LB.surface === 'widget') ? 'widget' : 'panel';

  var analyser = null;
  var ownCtx = null; // 分析桥自持的 AudioContext，不随 Howler.unload() 关闭
  var attachedNode = null;
  var attachedSource = null;
  var howlerPatched = false;
  var nodeEntries = new WeakMap(); // Audio 节点 -> { source, failed, error }
  var freqData = null;
  var timeData = null;
  var inFlight = false;
  var attachTimer = 0;
  var sampleTimer = 0;
  var lastSampleAt = 0;
  var lastIdleAt = 0;
  var lastBeatAt = 0;
  var beatValue = 0;

  var bassHistory = [];
  var HISTORY_LEN = 43; // ~2.1s @20Hz

  var smoothed = { bass: 0, mid: 0, treble: 0, energy: 0 };
  var smoothedBands = new Array(BAND_COUNT);
  for (var bi = 0; bi < BAND_COUNT; bi += 1) smoothedBands[bi] = 0;

  var status = {
    attached: false,
    nodeAttached: false,
    lastSentAt: 0,
    lastOwner: surface,
    lastPlaying: false,
    sends: 0,
    ctxRate: 0,
    error: '',
  };

  function clamp01(v) {
    if (!isFinite(v)) return 0;
    return v < 0 ? 0 : (v > 1 ? 1 : v);
  }

  function isAudioOwner() {
    return !!(window.LB && typeof window.LB.isAudioOwner === 'function' && window.LB.isAudioOwner());
  }

  // 幂等包装 Howler._obtainHtml5Audio：在 Howler 赋 src 之前给 Audio 节点设置
  // crossOrigin='anonymous'，否则跨源音频经 createMediaElementSource 后会被静音（输出全 0）。
  function patchHowler() {
    if (howlerPatched) return true;
    var H = window.Howler;
    if (!H || typeof H._obtainHtml5Audio !== 'function') return false;
    var orig = H._obtainHtml5Audio;
    if (orig.__lbAnalysisPatched) {
      howlerPatched = true;
      return true;
    }
    var wrapped = function () {
      var node = orig.apply(this, arguments);
      try {
        if (node && node.crossOrigin !== 'anonymous') node.crossOrigin = 'anonymous';
      } catch (_) {}
      return node;
    };
    wrapped.__lbAnalysisPatched = true;
    wrapped.__lbOriginal = orig;
    try {
      H._obtainHtml5Audio = wrapped;
      howlerPatched = true;
    } catch (_) {
      howlerPatched = false;
    }
    return howlerPatched;
  }

  // 找到当前实际播放的 HTML5 Audio 节点
  function findActiveNode() {
    try {
      var tp = window.threadPlayer;
      var howl = tp && tp.currentHowl;
      if (howl && howl._sounds) {
        var fallback = null;
        for (var i = 0; i < howl._sounds.length; i += 1) {
          var s = howl._sounds[i];
          var n = s && s._node;
          if (n && typeof n.play === 'function') {
            if (n.paused === false) return n;
            if (!fallback) fallback = n;
          }
        }
        if (fallback) return fallback;
      }
    } catch (_) {}
    try {
      var H = window.Howler;
      var list = H && H._howls;
      if (list && list.length) {
        for (var k = 0; k < list.length; k += 1) {
          var h = list[k];
          if (!h || !h._sounds) continue;
          for (var j = 0; j < h._sounds.length; j += 1) {
            var snd = h._sounds[j];
            var nd = snd && snd._node;
            if (nd && typeof nd.play === 'function' && nd.paused === false) return nd;
          }
        }
      }
    } catch (_) {}
    return null;
  }

  function tryResumeCtx(ctx) {
    try {
      if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        var p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
    } catch (_) {}
  }

  // 懒创建分析桥自持的 AudioContext 与共享 AnalyserNode（analyser -> destination）。
  // 永不 close，不依赖 Howler.ctx 生命周期；切歌时 Howler.unload() 重建 ctx 也不影响。
  function ensureOwnAudio() {
    if (ownCtx && analyser) return true;
    if (!ownCtx) {
      var Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return false;
      try {
        ownCtx = new Ctor();
      } catch (err) {
        ownCtx = null;
        status.error = String((err && err.message) || err);
        return false;
      }
    }
    if (!analyser) {
      try {
        var an = ownCtx.createAnalyser();
        an.fftSize = 2048;
        an.smoothingTimeConstant = 0.8;
        an.connect(ownCtx.destination);
        analyser = an;
        freqData = new Uint8Array(analyser.frequencyBinCount);
        timeData = new Uint8Array(analyser.fftSize);
      } catch (err2) {
        analyser = null;
        status.error = String((err2 && err2.message) || err2);
        return false;
      }
    }
    status.ctxRate = Number(ownCtx.sampleRate) || 0;
    tryResumeCtx(ownCtx);
    return true;
  }

  // 将当前播放的 HTML5 Audio 节点接入共享 AnalyserNode：source -> analyser。
  // 不触碰 Howler.masterGain 的原有连接；每个节点只 createMediaElementSource 一次（池复用时复用）。
  function tryAttach() {
    patchHowler();
    var node = findActiveNode();
    status.nodeAttached = !!node;
    if (!node) {
      status.attached = false;
      return false;
    }
    if (!ensureOwnAudio()) {
      status.attached = false;
      return false;
    }
    var entry = nodeEntries.get(node);
    if (entry && entry.failed) {
      status.attached = false;
      status.error = entry.error || status.error;
      return false;
    }
    if (!entry) {
      var created;
      try {
        created = ownCtx.createMediaElementSource(node);
      } catch (err) {
        var msg = String((err && err.message) || err);
        try { nodeEntries.set(node, { source: null, failed: true, error: msg }); } catch (_) {}
        status.attached = false;
        status.error = msg;
        return false;
      }
      entry = { source: created, failed: false, error: '' };
      nodeEntries.set(node, entry);
      try {
        created.connect(analyser);
      } catch (connErr) {
        // 连接 analyser 失败时把 source 直接接到 ownCtx.destination 兜底，保证正常出声
        try { created.connect(ownCtx.destination); } catch (_) {}
        entry.failed = true;
        entry.error = String((connErr && connErr.message) || connErr);
        status.attached = false;
        status.error = entry.error;
        return false;
      }
    }
    attachedNode = node;
    attachedSource = entry.source;
    status.attached = true;
    status.ctxRate = Number(ownCtx.sampleRate) || 0;
    status.error = '';
    tryResumeCtx(ownCtx);
    return true;
  }

  function startAttachPolling() {
    if (attachTimer) return;
    function tick() {
      if (tryAttach()) {
        clearInterval(attachTimer);
        attachTimer = 0;
        return;
      }
    }
    tick();
    if (!status.attached) attachTimer = setInterval(tick, 250);
  }

  // 采样前轻量校验：播放节点变化（切歌/池复用）时重新挂接/复用；不依赖 Howler.ctx
  function refreshAttachIfNeeded() {
    patchHowler();
    if (!ownCtx || !analyser) return tryAttach();
    var node = findActiveNode();
    status.nodeAttached = !!node;
    if (!node) {
      status.attached = false;
      return false;
    }
    if (!attachedSource || node !== attachedNode) {
      return tryAttach();
    }
    if (!status.attached) return tryAttach();
    return true;
  }

  function readPlayerState() {
    var tp = window.threadPlayer;
    if (!tp) return null;
    var playing = false;
    try { playing = !!tp.playing; } catch (_) {}
    var time = 0;
    var duration = 0;
    var howl = null;
    try { howl = tp.currentHowl || null; } catch (_) {}
    if (howl) {
      try {
        if (!playing && typeof howl.playing === 'function') playing = !!howl.playing();
      } catch (_) {}
      try {
        var s = howl.seek();
        if (typeof s === 'number' && isFinite(s) && s > 0) time = s;
      } catch (_) {}
      try {
        var d = howl.duration();
        if (typeof d === 'number' && isFinite(d) && d > 0) duration = d;
      } catch (_) {}
    }
    return { playing: playing, time: time, duration: duration };
  }

  function bandAvg(freq, binHz, lo, hi) {
    var start = Math.max(1, Math.floor(lo / binHz));
    var end = Math.min(freq.length - 1, Math.ceil(hi / binHz));
    if (end < start) end = start;
    var sum = 0;
    var n = 0;
    for (var i = start; i <= end; i += 1) {
      sum += freq[i];
      n += 1;
    }
    if (!n) return 0;
    return clamp01((sum / n) / 255);
  }

  function computeBands(freq, binHz) {
    var out = new Array(BAND_COUNT);
    var ratio = Math.pow(F_MAX / F_MIN, 1 / BAND_COUNT);
    for (var i = 0; i < BAND_COUNT; i += 1) {
      var lo = F_MIN * Math.pow(ratio, i);
      var hi = F_MIN * Math.pow(ratio, i + 1);
      var start = Math.max(1, Math.floor(lo / binHz));
      var end = Math.min(freq.length - 1, Math.floor(hi / binHz));
      if (end < start) end = start;
      var sum = 0;
      var n = 0;
      for (var j = start; j <= end; j += 1) {
        sum += freq[j];
        n += 1;
      }
      out[i] = n ? clamp01((sum / n) / 255) : 0;
    }
    return out;
  }

  function computeWave(buf) {
    var out = new Array(WAVE_COUNT);
    var len = buf.length;
    var step = len / WAVE_COUNT;
    for (var i = 0; i < WAVE_COUNT; i += 1) {
      var idx = Math.min(len - 1, Math.floor(i * step + step * 0.5));
      var v = (buf[idx] - 128) / 128;
      out[i] = v < -1 ? -1 : (v > 1 ? 1 : v);
    }
    return out;
  }

  function smoothValue(prev, cur) {
    // 上升快、回落慢
    var factor = cur > prev ? 0.7 : 0.22;
    return prev + (cur - prev) * factor;
  }

  function smoothAnalysis(raw, bands) {
    smoothed.bass = smoothValue(smoothed.bass, raw.bass);
    smoothed.mid = smoothValue(smoothed.mid, raw.mid);
    smoothed.treble = smoothValue(smoothed.treble, raw.treble);
    smoothed.energy = smoothValue(smoothed.energy, raw.energy);
    for (var i = 0; i < BAND_COUNT; i += 1) {
      smoothedBands[i] = smoothValue(smoothedBands[i], bands[i]);
    }
  }

  function updateBeat(bass, now) {
    var avg = 0;
    if (bassHistory.length) {
      var sum = 0;
      for (var i = 0; i < bassHistory.length; i += 1) sum += bassHistory[i];
      avg = sum / bassHistory.length;
    }
    var isBeat = bassHistory.length >= 4 && bass > avg * 1.32 + 0.035 && (now - lastBeatAt) > BEAT_MIN_MS;
    bassHistory.push(bass);
    if (bassHistory.length > HISTORY_LEN) bassHistory.shift();
    if (isBeat) {
      lastBeatAt = now;
      beatValue = 1;
    } else {
      var dt = lastSampleAt ? Math.max(0, now - lastSampleAt) : SAMPLE_MS;
      beatValue = Math.max(0, beatValue - dt / 180);
    }
    return clamp01(beatValue);
  }

  function zeros() {
    var z = new Array(BAND_COUNT);
    for (var i = 0; i < BAND_COUNT; i += 1) z[i] = 0;
    return z;
  }

  function send(msg) {
    if (inFlight) return;
    var LB = window.LB;
    if (!LB || typeof LB.api !== 'function') return;
    inFlight = true;
    status.lastOwner = msg.owner;
    status.lastPlaying = msg.playing;
    var request;
    try {
      request = LB.api(ENDPOINT, { method: 'POST', body: msg });
    } catch (err) {
      inFlight = false;
      status.error = String((err && err.message) || err);
      return;
    }
    Promise.resolve(request).then(function () {
      inFlight = false;
      status.lastSentAt = Date.now();
      status.sends += 1;
      status.error = '';
    }, function (err) {
      inFlight = false;
      status.error = String((err && err.message) || err);
    });
  }

  function sendIdle(now, ps) {
    var wave = new Array(WAVE_COUNT);
    for (var i = 0; i < WAVE_COUNT; i += 1) wave[i] = 0;
    for (var b = 0; b < BAND_COUNT; b += 1) smoothedBands[b] = 0;
    smoothed.bass = 0;
    smoothed.mid = 0;
    smoothed.treble = 0;
    smoothed.energy = 0;
    beatValue = 0;
    lastIdleAt = now;
    send({
      type: 'analysis',
      owner: surface,
      playing: false,
      time: ps ? ps.time : 0,
      duration: ps ? ps.duration : 0,
      bass: 0,
      mid: 0,
      treble: 0,
      energy: 0,
      beat: 0,
      bands: zeros(),
      wave: wave,
      at: now,
    });
  }

  function sample() {
    var now = Date.now();
    if (!isAudioOwner()) return;
    if (!window.threadPlayer) return;
    var ps = readPlayerState();
    if (!ps) return;

    if (!ps.playing) {
      if (now - lastIdleAt >= IDLE_MS) sendIdle(now, ps);
      return;
    }

    if (!refreshAttachIfNeeded() || !analyser) return;
    if (ownCtx && ownCtx.state !== 'running') tryResumeCtx(ownCtx);
    try {
      analyser.getByteFrequencyData(freqData);
      analyser.getByteTimeDomainData(timeData);
    } catch (_) {
      return;
    }

    var ctx = ownCtx;
    var rate = (ctx && Number(ctx.sampleRate)) || 48000;
    var binHz = rate / analyser.fftSize;

    var bass = bandAvg(freqData, binHz, 24, 170);
    var mid = bandAvg(freqData, binHz, 170, 2000);
    var treble = bandAvg(freqData, binHz, 2000, 8200);
    var energy = clamp01(bass * 0.45 + mid * 0.35 + treble * 0.2);
    var rawBands = computeBands(freqData, binHz);
    var wave = computeWave(timeData);

    smoothAnalysis({ bass: bass, mid: mid, treble: treble, energy: energy }, rawBands);
    var beat = updateBeat(smoothed.bass, now);
    lastSampleAt = now;

    send({
      type: 'analysis',
      owner: surface,
      playing: true,
      time: ps.time,
      duration: ps.duration,
      bass: clamp01(smoothed.bass),
      mid: clamp01(smoothed.mid),
      treble: clamp01(smoothed.treble),
      energy: clamp01(smoothed.energy),
      beat: beat,
      bands: smoothedBands.slice(),
      wave: wave,
      at: now,
    });
  }

  function startSampling() {
    if (sampleTimer) return;
    sampleTimer = setInterval(sample, SAMPLE_MS);
  }

  function onPageHide() {
    if (sampleTimer) { clearInterval(sampleTimer); sampleTimer = 0; }
    if (attachTimer) { clearInterval(attachTimer); attachTimer = 0; }
  }

  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('beforeunload', onPageHide);

  window.__LB_ANALYSIS_BRIDGE__ = {
    getStatus: function () {
      var H = window.Howler;
      return {
        owner: surface,
        isAudioOwner: isAudioOwner(),
        attached: !!status.attached,
        hasHowlerCtx: !!(H && H.ctx),
        hasMasterGain: !!(H && H.masterGain),
        ctxRate: status.ctxRate,
        transport: 'http',
        endpoint: ENDPOINT,
        pending: inFlight,
        sends: status.sends,
        lastSentAt: status.lastSentAt,
        lastPlaying: status.lastPlaying,
        error: status.error,
        mode: 'media-element',
        howlerPatched: !!howlerPatched,
        nodeAttached: !!status.nodeAttached,
        analyserAttached: !!(analyser && attachedSource && status.attached),
        nodePaused: attachedNode ? !!attachedNode.paused : null,
        ctxState: ownCtx && ownCtx.state ? String(ownCtx.state) : '',
        crossOrigin: attachedNode ? (attachedNode.crossOrigin || '') : '',
      };
    },
  };

  startAttachPolling();
  startSampling();
})();
