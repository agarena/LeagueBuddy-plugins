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
  var eventBgmAudio = document.getElementById('bgEventBgm');
  var normalAudio = document.getElementById('bgNormalAudio');
  var lyricsRoot = document.getElementById('bgLyrics');
  var elCurrent = document.getElementById('lyricCurrent');
  var elTr = document.getElementById('lyricTr');
  var elNext = document.getElementById('lyricNext');

  // ---------------------------------------------------------------------------
  // 对局事件 BGM（后端 ui-event channel = 'in-game.music'）
  // 常驻背景页负责真正出声；主播放器由 widget / 主面板暂停/恢复，避免重叠
  // ---------------------------------------------------------------------------
  var eventBgm = {
    active: false,
    clip: '',
    seq: 0,
    stopTimer: 0,
    seenIds: {},
    seenOrder: [],
  };

  function rememberEventBgmId(id) {
    var key = String(id == null ? '' : id);
    if (!key) return false;
    if (eventBgm.seenIds[key]) return true;
    eventBgm.seenIds[key] = true;
    eventBgm.seenOrder.push(key);
    while (eventBgm.seenOrder.length > 100) delete eventBgm.seenIds[eventBgm.seenOrder.shift()];
    return false;
  }

  function stopEventBgm(skipNormalRestore) {
    eventBgm.seq += 1;
    if (eventBgm.stopTimer) {
      clearTimeout(eventBgm.stopTimer);
      eventBgm.stopTimer = 0;
    }
    var wasActive = eventBgm.active;
    eventBgm.active = false;
    eventBgm.clip = '';
    if (eventBgmAudio) {
      try { eventBgmAudio.pause(); } catch (_) {}
      try { eventBgmAudio.loop = false; } catch (_) {}
      var hadSrc = false;
      try { hadSrc = !!eventBgmAudio.getAttribute('src'); } catch (_) {}
      if (hadSrc) {
        try { eventBgmAudio.removeAttribute('src'); } catch (_) {}
        try { eventBgmAudio.load(); } catch (_) {}
      }
    }
    // 事件 BGM 结束：若仍在 BP/对局、策略“不暂停”、未被快捷键暂停且之前在播，恢复普通音乐（续播不重载）
    if (wasActive && !skipNormalRestore) {
      try { syncNormalAudio(); } catch (_) {}
    }
  }

  function playEventBgm(cmd) {
    if (!eventBgmAudio) return;
    stopEventBgm(true);
    var url = String(cmd.url || '');
    if (!url) {
      try { syncNormalAudio(); } catch (_) {}
      return;
    }
    var vol = Number(cmd.volume);
    if (!isFinite(vol)) vol = 80;
    vol = Math.max(0, Math.min(100, vol)) / 100;
    var durationMs = Number(cmd.durationMs);
    var hasDuration = isFinite(durationMs) && durationMs > 0;
    var seq = eventBgm.seq;
    eventBgm.active = true;
    eventBgm.clip = String(cmd.clip || '');
    try {
      eventBgmAudio.loop = cmd.loop === true;
      eventBgmAudio.volume = vol;
      eventBgmAudio.currentTime = 0;
    } catch (_) {}
    eventBgmAudio.src = url;
    // 事件 BGM 让位：立即暂停对局内普通音乐（本地播放意图保留，结束后按条件续播）
    try { syncNormalAudio(); } catch (_) {}
    if (hasDuration) {
      eventBgm.stopTimer = setTimeout(function () {
        eventBgm.stopTimer = 0;
        if (seq !== eventBgm.seq) return;
        stopEventBgm();
      }, Math.max(0, Math.round(durationMs)));
    }
    // 稍等主播放器暂停后再出声，避免事件 BGM 与普通音乐短暂重叠
    setTimeout(function () {
      if (seq !== eventBgm.seq || !eventBgm.active) return;
      try {
        var p = eventBgmAudio.play();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      } catch (_) {}
    }, 60);
  }

  function handleInGameMusicCommand(cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    if (rememberEventBgmId(cmd.id)) return;
    var action = String(cmd.action || '');
    if (action === 'in-game-policy') {
      setNormalPolicy(cmd);
      return;
    }
    if (action === 'toggle-normal') {
      handleToggleNormal(cmd);
      return;
    }
    if (action === 'play-bgm') {
      playEventBgm(cmd);
      return;
    }
    if (
      action === 'stop-bgm' ||
      action === 'resume' ||
      action === 'pause' ||
      action === 'stop' ||
      action === 'next'
    ) {
      stopEventBgm();
    }
  }

  function bindInGameMusicEvents() {
    if (eventBgmAudio) {
      eventBgmAudio.addEventListener('ended', function () {
        if (!eventBgm.active) return;
        if (eventBgmAudio.loop) return;
        stopEventBgm();
      });
      eventBgmAudio.addEventListener('error', function () {
        if (!eventBgm.active) return;
        stopEventBgm();
      });
    }
    var sdk = window.lbPlugin;
    if (!sdk || typeof sdk.on !== 'function') return;
    try {
      sdk.on('backend.event', function (evt) {
        if (!evt || typeof evt !== 'object') return;
        if (evt.channel === 'in-game.music') handleInGameMusicCommand(evt.payload);
      });
    } catch (_) {}
  }

  bindInGameMusicEvents();

  // ---------------------------------------------------------------------------
  // 对局内普通音乐（策略“不暂停”时，BP/对局期间由背景页独立播放器接管；
  // 房间等非对局阶段仅预加载当前曲目 src，保持 paused，绝不主动出声）
  // ---------------------------------------------------------------------------
  var normal = {
    inMatch: false,
    policyResume: false,
    active: false,
    userPaused: false,
    playing: false,
    playingKnown: false,
    track: null,
    trackKey: '',
    queue: [],
    queueIndex: -1,
    playMode: 'list',
    volume: 0.8,
    muted: false,
    srcUrl: '',
    pendingSeekMs: null,
    leftKeys: {},
    leftStateUpdatedAt: 0,
    lastPolicyAt: 0,
    loadSeq: 0,
    resolvingKey: '',
    cachedKey: '',
    cachedUrl: '',
  };
  var normalLastRawState = null;

  function buildNormalProxyUrl(path) {
    if (!path) return '';
    if (bridge && typeof bridge.apiUrl === 'function') {
      try {
        var built = bridge.apiUrl(path);
        if (built) return built;
      } catch (_) {}
    }
    var base = (bridge && bridge.base) || '';
    if (!base) return '';
    var token = (bridge && bridge.token) || '';
    return base + path + (token ? (path.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token) : '');
  }

  // local / cache 曲目可直接得到本地地址；在线曲目需异步解析（见 resolveNormalTrackUrl）
  function normalTrackUrlSync(track) {
    if (!track || typeof track !== 'object') return '';
    var base = (bridge && bridge.base) || '';
    if (!base) return '';
    var id = String(track.id || '');
    var provider = String(track.provider || track.source || '').toLowerCase();
    var path = '';
    if (provider === 'local' || id.indexOf('local:') === 0) {
      var localPath = String(track.localPath || '');
      if (!localPath && id.indexOf('local:') === 0) {
        try { localPath = decodeURIComponent(id.slice(6)); } catch (_) { localPath = id.slice(6); }
      }
      if (!localPath) return '';
      path = '/api/local/audio?path=' + encodeURIComponent(localPath);
    } else if (provider === 'cache' || id.indexOf('cache:') === 0) {
      var key = String(track.cacheKey || '');
      if (!key && id.indexOf('cache:') === 0) key = id.slice(6);
      if (!key) key = id;
      if (!key) return '';
      path = '/api/audio/cache?key=' + encodeURIComponent(key);
    } else {
      return '';
    }
    return buildNormalProxyUrl(path);
  }

  function normalMetaQuery(track, provider, id) {
    var parts = [
      'provider=' + encodeURIComponent(provider),
      'id=' + encodeURIComponent(id),
      'name=' + encodeURIComponent(String(track.name || track.title || '')),
      'artist=' + encodeURIComponent(String(track.artist || '')),
      'album=' + encodeURIComponent(String(track.album || '')),
    ];
    var cover = String(track.cover || track.lbCover || track.img_url || '');
    if (cover) parts.push('cover=' + encodeURIComponent(cover));
    var duration = Number(track.duration) || 0;
    if (duration > 0) parts.push('duration=' + encodeURIComponent(String(duration)));
    return parts.join('&');
  }

  function normalFallbackUrl(track, provider, id) {
    return buildNormalProxyUrl('/api/audio?' + normalMetaQuery(track, provider, id));
  }

  function resolveNormalRemoteUrl(track, provider, id) {
    if (!bridge || typeof bridge.api !== 'function') return Promise.resolve('');
    var name = String(track.name || track.title || '');
    var artist = String(track.artist || '');
    var album = String(track.album || '');
    var fee = track.fee != null ? track.fee : '';
    var apiPath = '';
    if (provider === 'netease') {
      apiPath = '/api/song/url?id=' + encodeURIComponent(id) +
        '&name=' + encodeURIComponent(name) +
        '&artist=' + encodeURIComponent(artist) +
        '&album=' + encodeURIComponent(album);
    } else if (provider === 'qq') {
      var mid = String(track.mid || id || '').replace(/^qqtrack_/, '');
      apiPath = '/api/qq/song/url?mid=' + encodeURIComponent(mid) +
        '&mediaMid=' + encodeURIComponent(String(track.mediaMid || '')) +
        '&qqId=' + encodeURIComponent(String(track.qqId || '')) +
        '&fee=' + encodeURIComponent(String(fee));
    } else if (provider === 'qishui') {
      apiPath = '/api/qishui/song/url?id=' + encodeURIComponent(id) +
        '&fee=' + encodeURIComponent(String(fee));
    } else {
      return Promise.resolve('');
    }
    return bridge.api(apiPath).then(function (data) {
      var remote = data && typeof data.url === 'string' ? data.url : '';
      if (!remote) return '';
      return buildNormalProxyUrl('/api/audio?url=' + encodeURIComponent(remote) + '&' + normalMetaQuery(track, provider, id));
    }).catch(function () { return ''; });
  }

  function resolveNormalTrackUrl(track) {
    if (!track || typeof track !== 'object') return Promise.resolve('');
    var syncUrl = normalTrackUrlSync(track);
    if (syncUrl) return Promise.resolve(syncUrl);
    var id = String(track.id || '');
    var provider = String(track.provider || track.source || '').toLowerCase();
    if (provider === 'local' || id.indexOf('local:') === 0) return Promise.resolve('');
    if (!provider) provider = 'netease';
    if (id.indexOf('netrack_') === 0) id = id.slice(8);
    else if (id.indexOf('qqtrack_') === 0) id = id.slice(8);
    else if (id.indexOf('qstrack_') === 0) id = id.slice(8);
    if (!id) return Promise.resolve('');
    var fallback = normalFallbackUrl(track, provider, id);
    return resolveNormalRemoteUrl(track, provider, id).then(function (url) {
      return url || fallback;
    }).catch(function () {
      return fallback;
    });
  }

  function parseNormalState(state) {
    if (!state || typeof state !== 'object') return null;
    var track = state.track && typeof state.track === 'object' ? state.track : null;
    var queue = Array.isArray(state.queue)
      ? state.queue.filter(function (t) { return t && typeof t === 'object'; })
      : [];
    var idx = Number(state.queueIndex);
    if (!isFinite(idx) || idx < 0 || idx >= queue.length) idx = -1;
    var key = trackKeyOf(track);
    if (track) {
      if (idx < 0 || trackKeyOf(queue[idx]) !== key) {
        var found = -1;
        for (var i = 0; i < queue.length; i += 1) {
          if (trackKeyOf(queue[i]) === key) { found = i; break; }
        }
        if (found >= 0) idx = found;
        else if (!queue.length) { queue = [track]; idx = 0; }
        else if (idx < 0) idx = 0;
      }
    } else if (queue.length && idx >= 0) {
      track = queue[idx];
      key = trackKeyOf(track);
    }
    var playMode = state.playMode === 'single' || state.playMode === 'shuffle' ? state.playMode : 'list';
    var vol = Number(state.volume);
    if (!isFinite(vol)) vol = 0.8;
    vol = Math.max(0, Math.min(1, vol));
    var pos = Number(state.positionMs) || 0;
    var upd = Number(state.updatedAt) || Date.now();
    if (state.isPlaying) pos += Math.max(0, Date.now() - upd);
    var dur = Number(state.durationMs) || (track && Number(track.duration)) || 0;
    if (dur > 0) pos = Math.min(pos, dur);
    return {
      track: track,
      trackKey: key,
      queue: queue,
      queueIndex: idx,
      playMode: playMode,
      volume: vol,
      muted: !!state.muted,
      isPlaying: !!state.isPlaying,
      positionMs: Math.max(0, pos),
      durationMs: dur,
      updatedAt: upd,
    };
  }

  function stateSnapshotFromPlayer() {
    if (!player || typeof player !== 'object') return null;
    return {
      track: player.track,
      isPlaying: player.isPlaying,
      positionMs: player.positionMs,
      durationMs: player.durationMs,
      volume: normal.volume,
      muted: normal.muted,
      queue: normal.queue,
      queueIndex: normal.queueIndex,
      playMode: normal.playMode,
      updatedAt: player.updatedAt,
    };
  }

  function applyNormalVolume() {
    if (!normalAudio) return;
    try {
      normalAudio.volume = Math.max(0, Math.min(1, Number(normal.volume)));
    } catch (_) {}
    try { normalAudio.muted = !!normal.muted; } catch (_) {}
  }

  function pauseNormalAudio() {
    if (!normalAudio) return;
    try { if (!normalAudio.paused) normalAudio.pause(); } catch (_) {}
  }

  function seekNormalMs(ms) {
    if (!normalAudio) return false;
    var sec = Math.max(0, (Number(ms) || 0) / 1000);
    try {
      var dur = Number(normalAudio.duration);
      if (isFinite(dur) && dur > 0) sec = Math.min(sec, Math.max(0, dur - 0.05));
      normalAudio.currentTime = sec;
      return true;
    } catch (_) {
      return false;
    }
  }

  function flushNormalPendingSeek() {
    if (normal.pendingSeekMs == null) return true;
    if (!normalAudio || normalAudio.readyState < 1) return false;
    var ms = normal.pendingSeekMs;
    normal.pendingSeekMs = null;
    seekNormalMs(ms);
    return true;
  }

  function applyNormalSrc(track, url, posMs) {
    if (!normalAudio) return false;
    var pos = Math.max(0, Number(posMs) || 0);
    normal.track = track;
    normal.trackKey = trackKeyOf(track);
    if (normal.srcUrl !== url) {
      normal.srcUrl = url;
      normal.pendingSeekMs = pos > 0 ? pos : null;
      try { normalAudio.src = url; } catch (_) {}
      try { normalAudio.load(); } catch (_) {}
    } else if (pos > 0) {
      if (!seekNormalMs(pos)) normal.pendingSeekMs = pos;
    }
    flushNormalPendingSeek();
    applyNormalVolume();
    return true;
  }

  function clearNormalTrack() {
    normal.srcUrl = '';
    normal.trackKey = '';
    normal.track = null;
    normal.pendingSeekMs = null;
    normal.resolvingKey = '';
    normal.loadSeq += 1;
    pauseNormalAudio();
  }

  function loadNormalTrack(track, posMs) {
    if (!normalAudio) return false;
    if (!track || typeof track !== 'object') {
      clearNormalTrack();
      return false;
    }
    var key = trackKeyOf(track);
    var pos = Math.max(0, Number(posMs) || 0);
    var syncUrl = normalTrackUrlSync(track);
    if (syncUrl) {
      normal.loadSeq += 1;
      normal.resolvingKey = '';
      normal.cachedKey = key;
      normal.cachedUrl = syncUrl;
      return applyNormalSrc(track, syncUrl, pos);
    }
    if (normal.cachedKey === key && normal.cachedUrl) {
      normal.loadSeq += 1;
      normal.resolvingKey = '';
      return applyNormalSrc(track, normal.cachedUrl, pos);
    }
    if (normal.resolvingKey === key) {
      normal.track = track;
      normal.trackKey = key;
      if (pos > 0) normal.pendingSeekMs = pos;
      return true;
    }
    // 异步解析远程地址：用请求序号 + trackKey 防止旧请求覆盖新曲目
    normal.loadSeq += 1;
    var seq = normal.loadSeq;
    normal.resolvingKey = key;
    normal.track = track;
    normal.trackKey = key;
    normal.srcUrl = '';
    normal.pendingSeekMs = pos > 0 ? pos : null;
    normal.cachedKey = '';
    normal.cachedUrl = '';
    pauseNormalAudio();
    resolveNormalTrackUrl(track).then(function (url) {
      if (seq !== normal.loadSeq || normal.resolvingKey !== key) return;
      normal.resolvingKey = '';
      if (!url) {
        normal.srcUrl = '';
        normal.trackKey = '';
        normal.track = null;
        normal.pendingSeekMs = null;
        pauseNormalAudio();
        return;
      }
      normal.cachedKey = key;
      normal.cachedUrl = url;
      var targetPos = normal.pendingSeekMs != null ? normal.pendingSeekMs : 0;
      applyNormalSrc(track, url, targetPos);
      syncNormalAudio();
    });
    return true;
  }

  function releaseNormalAudio() {
    normal.pendingSeekMs = null;
    normal.srcUrl = '';
    normal.trackKey = '';
    normal.track = null;
    normal.resolvingKey = '';
    normal.loadSeq += 1;
    if (!normalAudio) return;
    try { normalAudio.pause(); } catch (_) {}
    var hadSrc = false;
    try { hadSrc = !!normalAudio.getAttribute('src'); } catch (_) {}
    if (hadSrc) {
      try { normalAudio.removeAttribute('src'); } catch (_) {}
      try { normalAudio.load(); } catch (_) {}
    }
  }

  function syncNormalAudio() {
    if (!normalAudio) return;
    if (!normal.inMatch || !normal.policyResume || !normal.active) {
      pauseNormalAudio();
      return;
    }
    if (!normal.srcUrl) {
      pauseNormalAudio();
      return;
    }
    applyNormalVolume();
    var desired = normal.playing && !normal.userPaused && !eventBgm.active;
    if (!desired) {
      pauseNormalAudio();
      return;
    }
    if (!flushNormalPendingSeek()) return; // 等待元数据定位后再起播，避免从 0 开始
    if (normalAudio.ended) {
      try { normalAudio.currentTime = 0; } catch (_) {}
    }
    if (normalAudio.paused) {
      try {
        var pr = normalAudio.play();
        if (pr && typeof pr.catch === 'function') pr.catch(function () {});
      } catch (_) {}
    }
  }

  function takeOverNormalFromState(rawState) {
    var snap = parseNormalState(rawState);
    normal.leftKeys = {};
    normal.leftStateUpdatedAt = 0;
    normal.playingKnown = false;
    if (!snap) {
      normal.playing = false;
      pauseNormalAudio();
      return false;
    }
    normal.queue = snap.queue.slice();
    normal.queueIndex = snap.queueIndex;
    normal.playMode = snap.playMode;
    normal.volume = snap.volume;
    normal.muted = snap.muted;
    applyNormalVolume();
    if (!snap.track) {
      normal.track = null;
      normal.trackKey = '';
      normal.playing = false;
      pauseNormalAudio();
      return false;
    }
    normal.playing = snap.isPlaying;
    normal.playingKnown = true;
    loadNormalTrack(snap.track, snap.positionMs);
    syncNormalAudio();
    return true;
  }

  function enterMatchNormal() {
    normal.inMatch = true;
    normal.active = false;
    normal.userPaused = false;
    normal.playing = false;
    normal.playingKnown = false;
    normal.leftKeys = {};
    if (normal.policyResume) {
      normal.active = true;
      takeOverNormalFromState(normalLastRawState || stateSnapshotFromPlayer());
    } else {
      pauseNormalAudio();
    }
  }

  function leaveMatchNormal() {
    normal.inMatch = false;
    normal.active = false;
    normal.userPaused = false;
    normal.playing = false;
    normal.playingKnown = false;
    normal.leftKeys = {};
    releaseNormalAudio();
  }

  function setNormalPolicy(cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    var at = Number(cmd.at);
    if (isFinite(at) && at > 0) {
      if (normal.lastPolicyAt && at < normal.lastPolicyAt) return;
      normal.lastPolicyAt = at;
    }
    var resume = cmd.ruleEnabled === true && cmd.pauseInGame === false;
    if (resume === normal.policyResume) return;
    normal.policyResume = resume;
    if (!normal.inMatch) return;
    if (resume) {
      normal.userPaused = false;
      normal.active = true;
      takeOverNormalFromState(normalLastRawState || stateSnapshotFromPlayer());
    } else {
      normal.active = false;
      normal.playing = false;
      normal.playingKnown = false;
      normal.userPaused = false;
      normal.leftKeys = {};
      pauseNormalAudio();
    }
  }

  function syncNormalPolicyFromBackend() {
    if (!bridge || typeof bridge.api !== 'function') return;
    bridge.api('/api/event-music/policy').then(function (data) {
      if (!data || typeof data !== 'object') return;
      setNormalPolicy({
        ruleId: 'lb-music:in-game-music',
        pauseInGame: data.pauseInGame !== false,
        ruleEnabled: true,
      });
    }).catch(function () {});
  }

  function handleToggleNormal() {
    // 策略“暂停”或不在 BP/对局时忽略；仅影响本局
    if (!normal.policyResume || !normal.inMatch) return;
    if (!normal.active) {
      normal.active = true;
      takeOverNormalFromState(normalLastRawState || stateSnapshotFromPlayer());
    }
    var currentlyOn = normal.playing && !normal.userPaused;
    if (currentlyOn) {
      normal.userPaused = true;
      pauseNormalAudio();
      return;
    }
    normal.userPaused = false;
    normal.playing = true;
    normal.playingKnown = true;
    if (!normal.srcUrl) {
      var snap = parseNormalState(normalLastRawState);
      if (snap && snap.track) {
        normal.queue = snap.queue.slice();
        if (snap.queueIndex >= 0) normal.queueIndex = snap.queueIndex;
        normal.playMode = snap.playMode;
        normal.volume = snap.volume;
        normal.muted = snap.muted;
        loadNormalTrack(snap.track, snap.positionMs);
      }
    }
    syncNormalAudio();
  }

  function advanceNormalTrack() {
    var queue = normal.queue || [];
    if (!queue.length) {
      normal.playing = false;
      pauseNormalAudio();
      return;
    }
    var idx = normal.queueIndex;
    if (idx < 0 || idx >= queue.length) idx = 0;
    if (normal.playMode === 'single') {
      if (!normal.srcUrl) {
        loadNormalTrack(queue[idx], 0);
      } else {
        try { normalAudio.currentTime = 0; } catch (_) {}
      }
      syncNormalAudio();
      return;
    }
    var nextIdx = -1;
    if (normal.playMode === 'shuffle') {
      if (queue.length === 1) nextIdx = 0;
      else {
        var r = Math.floor(Math.random() * (queue.length - 1));
        nextIdx = r >= idx ? r + 1 : r;
      }
    } else {
      nextIdx = idx + 1;
      if (nextIdx >= queue.length) {
        normal.playing = false;
        normal.queueIndex = idx;
        pauseNormalAudio();
        return;
      }
    }
    var prevKey = trackKeyOf(normal.track);
    if (prevKey) normal.leftKeys[prevKey] = true;
    normal.leftStateUpdatedAt = normalLastRawState ? Number(normalLastRawState.updatedAt) || 0 : 0;
    normal.queueIndex = nextIdx;
    normal.playing = true;
    normal.playingKnown = true;
    loadNormalTrack(queue[nextIdx], 0);
    syncNormalAudio();
  }

  function handleNormalEnded() {
    if (!normal.inMatch || !normal.policyResume || !normal.active) return;
    if (!normal.playing || normal.userPaused) return;
    advanceNormalTrack();
  }

  function handleNormalState(rawState) {
    normalLastRawState = rawState;
    if (!normalAudio) return;
    var snap = parseNormalState(rawState);
    if (!snap) return;
    if (!normal.inMatch) {
      // 房间阶段：只预加载当前曲目 src 做预热，保持 paused，绝不主动出声
      if (snap.track) {
        normal.volume = snap.volume;
        normal.muted = snap.muted;
        applyNormalVolume();
        var preloading = normal.resolvingKey === snap.trackKey && snap.trackKey !== '';
        var cached = normal.cachedKey === snap.trackKey && !!normal.cachedUrl;
        if (normal.trackKey !== snap.trackKey || (!normal.srcUrl && !preloading && !cached)) {
          loadNormalTrack(snap.track, 0);
        }
      }
      return;
    }
    if (!normal.active || !normal.policyResume) return;
    if (!snap.track) {
      if (!normal.playing) pauseNormalAudio();
      return;
    }
    if (snap.trackKey !== normal.trackKey) {
      var rawUpdatedAt = Number(rawState && rawState.updatedAt) || 0;
      if (
        normal.leftKeys[snap.trackKey] &&
        (!snap.isPlaying || rawUpdatedAt === normal.leftStateUpdatedAt)
      ) {
        // 后端状态仍停留在本局内已自动切走的旧曲目（未产生新的外部更新），忽略
        return;
      }
      normal.queue = snap.queue.slice();
      normal.queueIndex = snap.queueIndex;
      normal.playMode = snap.playMode;
      normal.volume = snap.volume;
      normal.muted = snap.muted;
      normal.playing = snap.isPlaying;
      normal.playingKnown = true;
      loadNormalTrack(snap.track, snap.positionMs);
      syncNormalAudio();
      return;
    }
    if (!normal.playingKnown) {
      normal.playing = snap.isPlaying;
      normal.playingKnown = true;
    }
    normal.playMode = snap.playMode;
    var volChanged = Math.abs(snap.volume - normal.volume) > 0.001 || snap.muted !== normal.muted;
    normal.volume = snap.volume;
    normal.muted = snap.muted;
    if (volChanged) applyNormalVolume();
    // 队列以包含当前曲目的最新列表为准，索引按当前曲目 key 重新定位，避免覆盖本地自动切歌后的索引
    if (snap.queue.length) {
      var curKey = trackKeyOf(normal.track);
      var found = -1;
      for (var i = 0; i < snap.queue.length; i += 1) {
        if (trackKeyOf(snap.queue[i]) === curKey) { found = i; break; }
      }
      if (found >= 0) {
        normal.queue = snap.queue.slice();
        normal.queueIndex = found;
      }
    }
    if (!normal.srcUrl && snap.track) {
      loadNormalTrack(snap.track, snap.positionMs);
    }
    syncNormalAudio();
  }

  function bindNormalAudioEvents() {
    if (!normalAudio) return;
    normalAudio.addEventListener('loadedmetadata', function () {
      flushNormalPendingSeek();
      syncNormalAudio();
    });
    normalAudio.addEventListener('canplay', function () {
      flushNormalPendingSeek();
      syncNormalAudio();
    });
    normalAudio.addEventListener('ended', function () {
      handleNormalEnded();
    });
    normalAudio.addEventListener('error', function () {
      if (!normal.inMatch || !normal.active) return;
      // 加载/解码失败时不自动切歌，避免坏文件导致无限跳转
      pauseNormalAudio();
    });
  }

  bindNormalAudioEvents();

  // ---------------------------------------------------------------------------
  // 阶段上下文（BP / 对局中仅保留音频运行时：暂停视觉渲染，事件 BGM 不受影响）
  // ---------------------------------------------------------------------------
  var stageRuntime = { runtimeOnly: false };

  function isRuntimeOnlyContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return false;
    if (ctx.inBp === true || ctx.inGame === true) return true;
    return ctx.stage === 'bp' || ctx.stage === 'ingame';
  }

  function startLyricTimer() {
    if (lyricTimer || stageRuntime.runtimeOnly) return;
    lyricTimer = setInterval(function () {
      syncLyrics(false);
      syncMvPlayback(false);
    }, 100);
  }

  function stopLyricTimer() {
    if (lyricTimer) {
      clearInterval(lyricTimer);
      lyricTimer = 0;
    }
  }

  function enterRuntimeOnly() {
    if (renderer && typeof renderer.setPaused === 'function') {
      try { renderer.setPaused(true); } catch (_) {}
    }
    if (canvas) {
      try { canvas.style.visibility = 'hidden'; } catch (_) {}
    }
    if (mvVideo) {
      try { mvVideo.pause(); } catch (_) {}
      try { mvVideo.style.display = 'none'; } catch (_) {}
    }
    if (lyricsRoot) {
      try { lyricsRoot.classList.add('is-hidden'); } catch (_) {}
    }
    stopLyricTimer();
    clearMvRetryTimer();
  }

  function leaveRuntimeOnly() {
    if (canvas) {
      try { canvas.style.visibility = ''; } catch (_) {}
    }
    if (mvVideo) {
      try { mvVideo.style.display = ''; } catch (_) {}
    }
    if (renderer && typeof renderer.setPaused === 'function') {
      if (!mv.active) {
        try { renderer.setPaused(false); } catch (_) {}
      }
    }
    syncLyrics(true);
    syncMvPlayback(true);
    startLyricTimer();
    // 阶段内跳过的 MV 解析在离开后补一次
    var track = player.track;
    if (
      track &&
      !mv.active &&
      !mv.resolving &&
      isMvEligibleTrack(track) &&
      !(mv.noMvKey && mv.noMvKey === trackKeyOf(track))
    ) {
      requestMvForTrack(track);
    }
  }

  function applyStageContext(ctx) {
    var next = isRuntimeOnlyContext(ctx);
    if (next === stageRuntime.runtimeOnly) return;
    stageRuntime.runtimeOnly = next;
    try {
      if (next) {
        enterRuntimeOnly();
        enterMatchNormal();
        syncNormalPolicyFromBackend();
      } else {
        leaveMatchNormal();
        leaveRuntimeOnly();
      }
    } catch (_) {}
  }

  function bindStageContext() {
    var sdk = window.lbPlugin;
    if (!sdk) return;
    try {
      var onContext = function (ctx) { applyStageContext(ctx); };
      var readContext = function () {
        try {
          return typeof sdk.getContext === 'function' ? sdk.getContext() : null;
        } catch (_) {
          return null;
        }
      };
      if (typeof sdk.on === 'function') {
        try { sdk.on('context', onContext); } catch (_) {}
      }
      if (sdk.ready && typeof sdk.ready.then === 'function') {
        sdk.ready.then(function (init) {
          try {
            var ctx = (init && init.context) || readContext();
            if (ctx) applyStageContext(ctx);
          } catch (_) {}
        }).catch(function () {});
      } else {
        var initial = readContext();
        if (initial) applyStageContext(initial);
      }
    } catch (_) {}
  }

  bindStageContext();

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
      handleNormalState(state);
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
    if (stageRuntime.runtimeOnly) return;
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
    if (renderer && typeof renderer.setPaused === 'function' && !stageRuntime.runtimeOnly) {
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
    if (stageRuntime.runtimeOnly) {
      if (mvVideo && !mvVideo.paused) {
        try { mvVideo.pause(); } catch (_) {}
      }
      return;
    }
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
    if (stageRuntime.runtimeOnly) return;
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
    if (stageRuntime.runtimeOnly) return;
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
    if (stageRuntime.runtimeOnly) {
      lyricsRoot.classList.add('is-hidden');
      return;
    }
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
      if (stageRuntime.runtimeOnly && renderer && typeof renderer.setPaused === 'function') {
        try { renderer.setPaused(true); } catch (_) {}
      }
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
      syncNormalPolicyFromBackend();
      pollState();
      setInterval(pollState, 1000);
    }

    startLyricTimer();

    document.addEventListener('visibilitychange', retryMvWhenVisible);
    window.addEventListener('pageshow', retryMvWhenVisible);

    window.addEventListener('pagehide', function () {
      stopEventBgm(true);
      leaveMatchNormal();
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
