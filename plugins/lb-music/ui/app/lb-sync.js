/* LeagueBuddy 音乐插件（Listen1 底座）— widget / panel 与 /api/player/* 双向同步
 *
 * 规则：
 *  - widget 默认作为音频 owner；panel 打开/操作时 claim 为 owner，关闭/卸载时 release
 *  - owner 播放真实音频并向 /api/player/update 推送 track/queue/播放进度/播放模式/音量
 *  - 非 owner 不播放真实音频，镜像远端状态（队列、当前曲目、播放/暂停、进度、音量、播放模式）更新 UI
 *  - owner 变化时暂停/恢复对应音频，避免 widget 与 panel 双声
 */
(function () {
  'use strict';

  var LB = window.LB;
  if (!LB) return;

  var surface = LB.surface === 'widget' ? 'widget' : 'panel';
  var queueMode = surface === 'panel' && /[?&]mode=queue(?:&|$)/.test(String(window.location.search || ''));
  var ownerName = surface === 'panel' ? 'panel' : 'widget';
  var clientId = surface + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

  var isOwner = false;
  var started = false;
  var applyingRemote = false;
  var remoteMirror = null;
  var pendingSeek = null;
  var lastPushKey = '';
  var lastPushAt = 0;
  var pushDebounce = 0;
  var heartbeatTimer = 0;
  var pushTimer = 0;
  var mirrorTimer = 0;
  var lastMirrorPlaying = null;
  var queuedActions = [];
  var ensurePromise = null;
  var ensureRetryTimer = 0;
  var releasing = false;
  var ownershipEpoch = 0;
  var ACTION_TIMEOUT_MS = 3000;
  var CLAIM_RETRY_MS = 500;

  // 后端广播命令去重（player.command / in-game.music）
  var playerCommandSeen = {};
  var playerCommandOrder = [];
  var inGameMusicSeen = {};
  var inGameMusicOrder = [];
  // 事件 BGM 播放前记住主播放器状态，resume / stop-bgm 时恢复（幂等、可重入）
  var inGameMusicState = { active: false, restore: true, wasPlaying: false, index: -1 };

  function rememberCommandId(seen, order, id) {
    var key = String(id == null ? '' : id);
    if (!key) return false;
    if (seen[key]) return true;
    seen[key] = true;
    order.push(key);
    while (order.length > 100) delete seen[order.shift()];
    return false;
  }

  // 供音频分析桥（analysis-bridge.js）判断当前页面是否拥有真实音频输出
  LB.isAudioOwner = function () { return !!isOwner; };

  // 供面板等界面以 owner 身份执行播放器操作：非 owner 时先认领并排队，拿到所有权后再执行
  LB.runAsOwner = function (fn) {
    if (typeof fn !== 'function') return;
    if (queueMode) return;
    if (isOwner) {
      try { fn(window.threadPlayer); } catch (_) {}
      return;
    }
    if (queuedActions.length >= 20) queuedActions.shift();
    queuedActions.push({
      fn: function () { fn(this); },
      args: [],
      at: Date.now(),
    });
    ensureOwnership();
  };

  function safeApi(path, options) {
    return LB.api(path, options).catch(function () { return null; });
  }

  // ---------------------------------------------------------------------------
  // track / queue 映射（Listen1 track <-> 后端 track）
  // ---------------------------------------------------------------------------
  function parseListen1Id(id) {
    var s = String(id || '');
    if (s.indexOf('netrack_') === 0) return { provider: 'netease', id: s.slice(8) };
    if (s.indexOf('qqtrack_') === 0) return { provider: 'qq', id: s.slice(8) };
    if (s.indexOf('qstrack_') === 0) return { provider: 'qishui', id: s.slice(8) };
    if (s.indexOf('local:') === 0) return { provider: 'local', id: s };
    if (s.indexOf('cache:') === 0) return { provider: 'cache', id: s.slice(6) };
    return null;
  }

  function normalizeProvider(p) {
    p = String(p || '').toLowerCase();
    if (p === 'qq') return 'qq';
    if (p === 'qishui') return 'qishui';
    if (p === 'netease') return 'netease';
    if (p === 'local') return 'local';
    if (p === 'cache') return 'cache';
    return '';
  }

  function decodeLocalPath(id) {
    var s = String(id || '');
    if (s.indexOf('local:') !== 0) return '';
    try { return decodeURIComponent(s.slice(6)); } catch (_) { return s.slice(6); }
  }

  function copyListMeta(out, src) {
    if (!out) return out;
    if (src && src.lb_list_id) out.lb_list_id = String(src.lb_list_id);
    if (src && src.lb_list_title) out.lb_list_title = String(src.lb_list_title);
    return out;
  }

  function trackToBackend(track) {
    if (!track || typeof track !== 'object') return null;
    var parsed = parseListen1Id(track.id);
    var provider =
      normalizeProvider(track.provider) ||
      normalizeProvider(track.source) ||
      (parsed ? parsed.provider : '');
    if (!provider) return null;

    if (provider === 'local') {
      var localPath = String(track.localPath || decodeLocalPath(track.id) || '');
      var localId = String(track.id || '');
      if (localId.indexOf('local:') !== 0) {
        if (!localPath) return null;
        localId = 'local:' + encodeURIComponent(localPath);
      }
      if (!localPath) localPath = decodeLocalPath(localId);
      if (!localPath) return null;
      return copyListMeta({
        provider: 'local',
        source: 'local',
        id: localId,
        name: String(track.title || track.name || ''),
        artist: String(track.artist || ''),
        album: String(track.album || ''),
        cover: '',
        duration: Number(track.duration) || 0,
        localPath: localPath,
      }, track);
    }

    if (provider === 'cache') {
      var cacheKey = String(track.cacheKey || '');
      var cacheId = String(track.id || '');
      if (!cacheKey) {
        cacheKey = cacheId.indexOf('cache:') === 0 ? cacheId.slice(6) : cacheId;
      }
      if (!cacheKey) return null;
      var cacheCover = track.lbCover != null ? String(track.lbCover) : String(track.img_url || '');
      return copyListMeta({
        provider: 'cache',
        source: 'cache',
        id: cacheKey,
        name: String(track.title || track.name || ''),
        artist: String(track.artist || ''),
        album: String(track.album || ''),
        cover: cacheCover,
        duration: Number(track.duration) || 0,
        cacheKey: cacheKey,
      }, track);
    }

    var id = parsed && parsed.provider === provider
      ? parsed.id
      : String(track.providerSongId || track.id || '');
    if (!id) return null;
    var mid = provider === 'qq' ? String(track.mid || id) : '';
    var cover = track.lbCover != null ? String(track.lbCover) : String(track.img_url || '');
    return copyListMeta({
      provider: provider,
      id: id,
      mid: mid,
      mediaMid: String(track.mediaMid || ''),
      qqId: track.qqId || '',
      name: String(track.title || track.name || ''),
      artist: String(track.artist || ''),
      album: String(track.album || ''),
      cover: cover,
      duration: Number(track.duration) || 0,
      fee: track.fee != null ? track.fee : 0,
    }, track);
  }

  function backendTrackToListen1(t) {
    if (!t || typeof t !== 'object') return null;
    var provider = normalizeProvider(t.provider) || normalizeProvider(t.source) || 'netease';

    if (provider === 'local') {
      var localPath = String(t.localPath || decodeLocalPath(t.id) || '');
      var localId = String(t.id || '');
      if (localId.indexOf('local:') !== 0) {
        if (!localPath) return null;
        localId = 'local:' + encodeURIComponent(localPath);
      }
      if (!localPath) localPath = decodeLocalPath(localId);
      if (!localPath) return null;
      var localCover = String(t.cover || '');
      return copyListMeta({
        id: localId,
        title: String(t.name || t.title || localPath),
        artist: String(t.artist || ''),
        artist_id: '',
        album: String(t.album || ''),
        album_id: '',
        source: 'local',
        provider: 'local',
        source_url: '',
        img_url: LB.coverUrl(localCover),
        lbCover: localCover,
        duration: Number(t.duration) || 0,
        fee: 0,
        localPath: localPath,
        disabled: false,
      }, t);
    }

    if (provider === 'cache') {
      var cacheKey = String(t.cacheKey || t.id || '');
      if (!cacheKey) return null;
      var cacheCoverRaw = String(t.cover || '');
      return copyListMeta({
        id: 'cache:' + cacheKey,
        title: String(t.name || t.title || ''),
        artist: String(t.artist || ''),
        artist_id: '',
        album: String(t.album || ''),
        album_id: '',
        source: 'cache',
        provider: 'cache',
        source_url: '',
        img_url: LB.coverUrl(cacheCoverRaw),
        lbCover: cacheCoverRaw,
        duration: Number(t.duration) || 0,
        fee: 0,
        cacheKey: cacheKey,
        disabled: false,
      }, t);
    }

    var id = String(t.id != null ? t.id : (t.mid || ''));
    if (!id) return null;
    var prefix = provider === 'qq' ? 'qqtrack_' : (provider === 'qishui' ? 'qstrack_' : 'netrack_');
    var coverRaw = String(t.cover || '');
    var track = {
      id: prefix + id,
      title: String(t.name || t.title || ''),
      artist: String(t.artist || ''),
      artist_id: '',
      album: String(t.album || ''),
      album_id: '',
      source: provider,
      source_url: provider === 'netease'
        ? `https://music.163.com/#/song?id=${id}`
        : (provider === 'qq' ? `https://y.qq.com/#type=song&mid=${id}&tpl=yqq_song_detail` : ''),
      img_url: LB.coverUrl(coverRaw),
      lbCover: coverRaw,
      duration: Number(t.duration) || 0,
      fee: t.fee != null ? t.fee : 0,
      disabled: false,
    };
    if (provider === 'qq') {
      track.mid = String(t.mid || id);
      track.mediaMid = String(t.mediaMid || '');
      track.qqId = t.qqId || '';
    }
    if (provider === 'qishui') track.providerSongId = id;
    return copyListMeta(track, t);
  }

  // 供 player_thread 恢复 mineradio-last-playback-v1 快照时复用
  LB.trackToBackend = trackToBackend;
  LB.backendTrackToListen1 = backendTrackToListen1;

  function mapPlayModeFromPlayer(mode) {
    if (mode === 1 || mode === 'one' || mode === 'single') return 'single';
    if (mode === 2 || mode === 'shuffle' || mode === 'random') return 'shuffle';
    return 'list';
  }

  function mapPlayModeToLoopMode(mode) {
    if (mode === 'single') return 1;
    if (mode === 'shuffle') return 2;
    return 0;
  }

  function mapPlayModeToUi(mode) {
    if (mode === 'single') return 2;
    if (mode === 'shuffle') return 1;
    return 0;
  }

  function updatePlayModeUi(mode) {
    try {
      var ng = window.angular;
      var el = document.querySelector('.footer');
      if (!ng || !el) return;
      var scope = ng.element(el).scope();
      while (scope && !scope.settings) scope = scope.$parent;
      if (!scope || !scope.settings) return;
      var uiMode = mapPlayModeToUi(mode);
      if (scope.settings.playmode !== uiMode) {
        scope.$applyAsync(function () { scope.settings.playmode = uiMode; });
      }
    } catch (_) {}
  }

  function trackKey(t) {
    if (!t) return '';
    return [t.provider, t.id, t.mid || ''].join(':');
  }

  // ---------------------------------------------------------------------------
  // 读取本地播放器状态
  // ---------------------------------------------------------------------------
  function readLocalState() {
    var tp = window.threadPlayer;
    if (!tp) return null;
    var playlist = Array.isArray(tp.playlist) ? tp.playlist : [];
    var index = Number(tp.index);
    var queue = [];
    var mappedIndex = -1;
    for (var i = 0; i < playlist.length && queue.length < 2000; i += 1) {
      var mapped = trackToBackend(playlist[i]);
      if (!mapped) continue;
      if (i === index) mappedIndex = queue.length;
      queue.push(mapped);
    }
    var track = null;
    if (index >= 0 && playlist[index]) track = trackToBackend(playlist[index]);
    if (!track && mappedIndex >= 0 && queue[mappedIndex]) track = queue[mappedIndex];
    if (mappedIndex < 0 && queue.length) mappedIndex = 0;

    var howl = null;
    try { howl = tp.currentHowl; } catch (_) {}
    var playing = false;
    try { playing = !!tp.playing; } catch (_) {}
    var posMs = 0;
    var durMs = 0;
    if (howl) {
      try {
        var seek = howl.seek();
        if (typeof seek === 'number' && isFinite(seek)) posMs = Math.max(0, seek * 1000);
      } catch (_) {}
      try {
        var dur = howl.duration();
        if (typeof dur === 'number' && isFinite(dur) && dur > 0) durMs = dur * 1000;
      } catch (_) {}
    }
    if (!howl && pendingSeek && track && pendingSeek.id === track.id && !pendingSeek.play) {
      posMs = pendingSeek.posMs;
    }
    if (!durMs && track) durMs = Number(track.duration) || 0;
    var volume = 0.8;
    try {
      var v = Number(tp.volume);
      if (isFinite(v)) volume = v;
    } catch (_) {}
    volume = Math.max(0, Math.min(1, volume));
    var muted = false;
    try { muted = !!tp.muted; } catch (_) {}

    return {
      track: track,
      isPlaying: !!playing,
      positionMs: Math.round(posMs),
      durationMs: Math.round(durMs),
      queue: queue,
      queueIndex: queue.length ? mappedIndex : -1,
      playMode: mapPlayModeFromPlayer(tp.loop_mode),
      volume: volume,
      muted: muted,
    };
  }

  // ---------------------------------------------------------------------------
  // 推送到后端
  // ---------------------------------------------------------------------------
  function pushLocal(force) {
    if (!isOwner || applyingRemote) return;
    if (pendingSeek && pendingSeek.play) return;
    var local = readLocalState();
    if (!local) return;
    var key = JSON.stringify([
      trackKey(local.track), local.isPlaying, local.durationMs, local.queue.length, local.queueIndex,
      local.playMode, local.volume, local.muted,
    ]);
    var now = Date.now();
    if (!force && key === lastPushKey && now - lastPushAt < 600) return;
    lastPushKey = key;
    lastPushAt = now;
    safeApi('/api/player/update', {
      method: 'POST',
      body: {
        owner: ownerName,
        clientId: clientId,
        patch: local,
      },
    });
  }

  function schedulePush() {
    if (!isOwner) return;
    if (pushDebounce) return;
    pushDebounce = setTimeout(function () {
      pushDebounce = 0;
      pushLocal(true);
    }, 180);
  }

  // ---------------------------------------------------------------------------
  // 远端状态应用（镜像 / owner 接管恢复）
  // ---------------------------------------------------------------------------
  function effectivePositionMs(state) {
    var pos = Number(state && state.positionMs) || 0;
    if (state && state.isPlaying) pos += Math.max(0, Date.now() - (Number(state.updatedAt) || Date.now()));
    var dur = Number(state && state.durationMs) || 0;
    if (dur > 0) pos = Math.min(pos, dur);
    return Math.max(0, pos);
  }

  function sendMirrorPlayState() {
    if (!remoteMirror) return;
    var playing = !!remoteMirror.isPlaying;
    try {
      playerSendMessage('front', {
        type: 'BG_PLAYER:PLAY_STATE',
        data: { isPlaying: playing, reason: 'remote' },
      });
      lastMirrorPlaying = playing;
    } catch (_) {}
  }

  function mirrorFramePayload() {
    if (!remoteMirror) return null;
    var posMs = remoteMirror.basePosMs;
    if (remoteMirror.isPlaying) posMs += Math.max(0, Date.now() - remoteMirror.receivedAt);
    if (remoteMirror.durationMs > 0) posMs = Math.min(posMs, remoteMirror.durationMs);
    return {
      id: remoteMirror.trackId,
      duration: remoteMirror.durationMs / 1000,
      pos: posMs / 1000,
      playedFrom: Math.floor(remoteMirror.receivedAt / 1000),
      playing: remoteMirror.isPlaying,
    };
  }

  function sendMirrorFrame() {
    if (!remoteMirror) return;
    var payload = mirrorFramePayload();
    if (!payload) return;
    try {
      playerSendMessage('front', {
        type: 'BG_PLAYER:FRAME_UPDATE',
        data: payload,
      });
    } catch (_) {}
  }

  function broadcastPlayerToUi() {
    var tp = window.threadPlayer;
    if (!tp) return;
    // 非 owner 的界面状态以远端镜像为准，避免用本地 tp.playing / tp.currentHowl 覆盖镜像消息
    var mirrorMode = !isOwner;
    var list = Array.isArray(tp.playlist) ? tp.playlist : [];
    if (list.length) {
      playerSendMessage('front', {
        type: 'BG_PLAYER:PLAYLIST',
        data: list.map(function (audio) {
          var copy = Object.assign({}, audio);
          delete copy.howl;
          return copy;
        }),
      });
    }
    var idx = Number(tp.index);
    if (list.length && (!isFinite(idx) || idx < 0 || idx >= list.length)) idx = 0;
    if (list.length && list[idx]) {
      var cur = Object.assign({}, list[idx]);
      delete cur.howl;
      playerSendMessage('front', {
        type: 'BG_PLAYER:LOAD',
        data: {
          currentPlaying: cur,
          playlist: { index: idx, length: list.length },
        },
      });
    }
    var uiPlaying = mirrorMode ? !!(remoteMirror && remoteMirror.isPlaying) : !!tp.playing;
    playerSendMessage('front', {
      type: 'BG_PLAYER:PLAY_STATE',
      data: { isPlaying: uiPlaying, reason: 'sync' },
    });
    if (mirrorMode && remoteMirror) lastMirrorPlaying = !!remoteMirror.isPlaying;
    var vol = Number(tp.volume);
    if (isFinite(vol)) {
      playerSendMessage('front', {
        type: 'BG_PLAYER:VOLUME',
        data: Math.round(Math.max(0, Math.min(1, vol)) * 100),
      });
    }
    playerSendMessage('front', {
      type: 'BG_PLAYER:MUTE',
      data: !!tp.muted,
    });
    if (mirrorMode) {
      if (remoteMirror) {
        var mirrorPayload = mirrorFramePayload();
        if (mirrorPayload) {
          playerSendMessage('front', {
            type: 'BG_PLAYER:FRAME_UPDATE',
            data: mirrorPayload,
          });
        }
      }
    } else if (tp.currentHowl) {
      var dur = 0;
      var pos = 0;
      try { dur = tp.currentHowl.duration() || 0; pos = tp.currentHowl.seek() || 0; } catch (_) {}
      playerSendMessage('front', {
        type: 'BG_PLAYER:FRAME_UPDATE',
        data: {
          id: list[idx] ? list[idx].id : 0,
          duration: dur,
          pos: pos,
          playedFrom: Math.floor(Date.now() / 1000),
          playing: !!tp.playing,
        },
      });
    }
  }

  function scheduleUiSync() {
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      var el = document.querySelector('.footer');
      var sc = null;
      try { if (window.angular && el) sc = window.angular.element(el).scope(); } catch (_) {}
      if (sc) {
        clearInterval(timer);
        try {
          if (sc.$applyAsync) sc.$applyAsync(broadcastPlayerToUi);
          else broadcastPlayerToUi();
        } catch (_) {
          broadcastPlayerToUi();
        }
        return;
      }
      if (tries > 100) clearInterval(timer);
    }, 50);
  }

  // 等 Howl 真正加载完成且播放锁释放后再 seek/补 play，避免加载期调用把 Howler 队列打乱
  function seekWhenReady(trackId, posMs, play) {
    var tp = window.threadPlayer;
    if (!tp) return;
    pendingSeek = { id: trackId, posMs: Math.max(0, posMs), play: !!play, at: Date.now() };
    var tries = 0;
    var timer = setInterval(function () {
      if (!pendingSeek || pendingSeek.id !== trackId) {
        clearInterval(timer);
        return;
      }
      var cur = null;
      var h = null;
      try { cur = tp.currentAudio; h = tp.currentHowl; } catch (_) {}
      if (h && cur && cur.id === trackId) {
        var state = '';
        var locked = false;
        try { state = typeof h.state === 'function' ? h.state() : 'loaded'; } catch (_) {}
        try { locked = !!h._playLock; } catch (_) {}
        if (state === 'loaded' && !locked) {
          var wasPlaying = !!tp.playing;
          try { h.seek(Math.max(0, pendingSeek.posMs / 1000)); } catch (_) {}
          if (pendingSeek.play && !wasPlaying && !tp.playing) {
            try { h.play(); } catch (_) {}
          }
          clearInterval(timer);
          pendingSeek = null;
          return;
        }
      } else if (cur && cur.id !== trackId && tries > 5) {
        clearInterval(timer);
        pendingSeek = null;
        return;
      }
      tries += 1;
      if (tries > 150) {
        clearInterval(timer);
        pendingSeek = null;
      }
    }, 80);
  }

  function resumeTrackAt(idx, posMs) {
    var tp = window.threadPlayer;
    if (!tp || !tp.playlist[idx]) return;
    var trackId = tp.playlist[idx].id;
    seekWhenReady(trackId, posMs, true);
    try {
      tp.play(idx);
    } catch (_) {
      try { tp.load(idx); } catch (_) {}
    }
  }

  function applyRemoteState(state, opts) {
    opts = opts || {};
    if (!state || typeof state !== 'object') return;
    var tp = window.threadPlayer;
    if (!tp) return;

    var shouldPlay = !!state.isPlaying;
    var resumeAudio = !!opts.resumeAudio && shouldPlay;

    var track = state.track ? backendTrackToListen1(state.track) : null;
    var queue = [];
    if (Array.isArray(state.queue) && state.queue.length) {
      state.queue.slice(0, 2000).forEach(function (item) {
        var mapped = backendTrackToListen1(item);
        if (mapped) queue.push(mapped);
      });
    }
    if (!queue.length && track) queue = [track];
    var idx = Number(state.queueIndex);
    if (!isFinite(idx) || idx < 0 || idx >= queue.length) idx = 0;
    if (track && queue.length) {
      if (!queue[idx] || queue[idx].id !== track.id) {
        var found = -1;
        for (var fi = 0; fi < queue.length; fi += 1) {
          if (queue[fi].id === track.id) { found = fi; break; }
        }
        if (found >= 0) idx = found;
        else { queue.unshift(track); idx = 0; }
      }
    }
    var currentId = queue[idx] ? queue[idx].id : (track ? track.id : '');
    var posMs = effectivePositionMs(state);
    var durMs = Number(state.durationMs) || (track ? Number(track.duration) || 0 : 0);

    applyingRemote = true;
    try {
      var sameQueue = Array.isArray(tp.playlist) && tp.playlist.length === queue.length;
      if (sameQueue) {
        for (var qi = 0; qi < queue.length; qi += 1) {
          if (!tp.playlist[qi] || tp.playlist[qi].id !== queue[qi].id) {
            sameQueue = false;
            break;
          }
        }
      }
      var queueChanged = !sameQueue;
      if (queue.length) {
        if (!sameQueue) {
          try { if (tp.playing) tp.pause(); } catch (_) {}
          try { if (tp.stopAll) tp.stopAll(); } catch (_) {}
          try { if (window.Howler && Howler.unload) Howler.unload(); } catch (_) {}
          tp.playlist = queue.map(function (t) { return Object.assign({}, t, { howl: null }); });
          tp.index = idx;
          tp._random_playlist = [];
        } else {
          for (var ui = 0; ui < queue.length; ui += 1) {
            var existing = tp.playlist[ui];
            if (existing) {
              var keepHowl = existing.howl || null;
              Object.assign(existing, queue[ui], { howl: keepHowl });
            }
          }
          tp.index = idx;
        }
      } else if (tp.playlist && tp.playlist.length) {
        try { if (tp.playing) tp.pause(); } catch (_) {}
        try { if (tp.stopAll) tp.stopAll(); } catch (_) {}
        try { if (window.Howler && Howler.unload) Howler.unload(); } catch (_) {}
        tp.playlist = [];
        tp.index = -1;
      }

      if (Number.isFinite(Number(state.volume))) {
        var vol = Math.max(0, Math.min(1, Number(state.volume)));
        try {
          if (Math.abs(Number(tp.volume) - vol) > 0.005) tp.volume = vol;
        } catch (_) {}
      }
      if (typeof state.muted === 'boolean') {
        try {
          if (!!tp.muted !== state.muted) {
            if (state.muted) tp.mute();
            else tp.unmute();
          }
        } catch (_) {}
      }
      if (state.playMode) {
        try { tp.loop_mode = mapPlayModeToLoopMode(state.playMode); } catch (_) {}
        updatePlayModeUi(state.playMode);
      }

      if (queueChanged || opts.notify !== false) {
        try { if (tp.sendPlaylistEvent) tp.sendPlaylistEvent(); } catch (_) {}
        try { if (tp.sendLoadEvent) tp.sendLoadEvent(); } catch (_) {}
      }

      if (opts.resumeAudio) {
        if (!queue.length) {
          pendingSeek = null;
        } else if (tp.currentAudio && tp.currentAudio.id === currentId && tp.currentHowl) {
          seekWhenReady(currentId, posMs, shouldPlay);
          if (!shouldPlay) {
            try { if (tp.playing) tp.pause(); } catch (_) {}
          }
        } else if (shouldPlay) {
          resumeTrackAt(idx, posMs);
        } else {
          pendingSeek = { id: currentId, posMs: Math.max(0, posMs), play: false, at: Date.now() };
          try { if (tp.playing) tp.pause(); } catch (_) {}
        }
      } else {
        pendingSeek = null;
        try { if (tp.playing) tp.pause(); } catch (_) {}
      }

      if (!isOwner) {
        remoteMirror = {
          state: state,
          basePosMs: posMs,
          receivedAt: Date.now(),
          durationMs: durMs,
          isPlaying: shouldPlay,
          trackId: currentId,
        };
        sendMirrorPlayState();
        sendMirrorFrame();
      } else {
        remoteMirror = null;
        lastMirrorPlaying = null;
        if (!shouldPlay) {
          try {
            playerSendMessage('front', {
              type: 'BG_PLAYER:PLAY_STATE',
              data: { isPlaying: false, reason: 'remote' },
            });
          } catch (_) {}
          if (currentId) {
            try {
              playerSendMessage('front', {
                type: 'BG_PLAYER:FRAME_UPDATE',
                data: {
                  id: currentId,
                  duration: durMs / 1000,
                  pos: posMs / 1000,
                  playedFrom: Math.floor(Date.now() / 1000),
                  playing: false,
                },
              });
            } catch (_) {}
          }
        }
      }
    } finally {
      applyingRemote = false;
    }
    scheduleUiSync();
  }

  // ---------------------------------------------------------------------------
  // owner 状态切换 / claim / heartbeat / release
  // ---------------------------------------------------------------------------
  function flushQueuedActions() {
    if (!isOwner || !queuedActions.length) return;
    var list = queuedActions;
    queuedActions = [];
    var now = Date.now();
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i];
      if (now - item.at > ACTION_TIMEOUT_MS) continue;
      try { item.fn.apply(window.threadPlayer, item.args); } catch (_) {}
    }
  }

  function clearQueuedActions() {
    queuedActions = [];
  }

  function runWhenOwner(rawFn, args) {
    if (isOwner) return rawFn.apply(window.threadPlayer, args);
    if (queuedActions.length >= 20) queuedActions.shift();
    queuedActions.push({ fn: rawFn, args: Array.prototype.slice.call(args || []), at: Date.now() });
    ensureOwnership();
    return undefined;
  }

  function adoptOwnership(state) {
    if (surface === 'panel' && releasing) return;
    ownershipEpoch += 1;
    isOwner = true;
    remoteMirror = null;
    var hasQueued = queuedActions.length > 0;
    if (state && (state.track || (Array.isArray(state.queue) && state.queue.length))) {
      // 有排队动作（例如面板点歌切换队列）时先不恢复旧音频，避免切歌前短暂播放旧曲
      try { applyRemoteState(state, { resumeAudio: !hasQueued && !!state.isPlaying }); } catch (_) {}
    }
    if (!pendingSeek) {
      try { pushLocal(true); } catch (_) {}
    }
    flushQueuedActions();
  }

  function handleOwnerChanged(nextOwner) {
    if (!nextOwner || queueMode) return;
    var nextIsOwner = nextOwner === ownerName;
    if (nextIsOwner === isOwner) return;
    var tp = window.threadPlayer;
    if (nextIsOwner) {
      isOwner = true;
      remoteMirror = null;
      lastMirrorPlaying = null;
      var epoch = ++ownershipEpoch;
      safeApi('/api/player/state').then(function (state) {
        if (!isOwner || epoch !== ownershipEpoch) return;
        if (state && state.owner && state.owner !== ownerName) {
          handleOwnerChanged(state.owner);
          return;
        }
        if (state && (state.track || (Array.isArray(state.queue) && state.queue.length))) {
          try { applyRemoteState(state, { resumeAudio: !!state.isPlaying && !queuedActions.length }); } catch (_) {}
        }
        if (!pendingSeek) {
          try { pushLocal(true); } catch (_) {}
        }
        flushQueuedActions();
      });
    } else {
      ownershipEpoch += 1;
      isOwner = false;
      pendingSeek = null;
      remoteMirror = null;
      lastMirrorPlaying = null;
      clearQueuedActions();
      try { if (tp && tp.playing) tp.pause(); } catch (_) {}
      if (surface === 'panel' && !releasing) {
        // 面板打开期间必须持有控制权：收到回退通知时立即重新认领
        ensureOwnership().then(function (ok) {
          if (ok || isOwner) return;
          safeApi('/api/player/state').then(function (state) {
            if (!state || isOwner) return;
            if (state.owner === ownerName) {
              handleOwnerChanged(ownerName);
              return;
            }
            try { applyRemoteState(state, { resumeAudio: false }); } catch (_) {}
          });
        });
        return;
      }
      safeApi('/api/player/state').then(function (state) {
        if (!state) return;
        if (state.owner === ownerName) {
          handleOwnerChanged(ownerName);
          return;
        }
        try { applyRemoteState(state, { resumeAudio: false }); } catch (_) {}
      });
    }
  }

  function savedQueueState() {
    try {
      var raw = localStorage.getObject('current-playing');
      if (!Array.isArray(raw) || !raw.length) return null;
      var queue = raw.map(trackToBackend).filter(Boolean);
      if (!queue.length) return null;
      var settings = localStorage.getObject('player-settings') || {};
      var idx = 0;
      if (settings.nowplaying_track_id !== undefined && settings.nowplaying_track_id !== null) {
        for (var i = 0; i < queue.length; i += 1) {
          if (String(queue[i].id) === String(settings.nowplaying_track_id)) { idx = i; break; }
        }
      }
      var playmode = Number(settings.playmode);
      var playMode = playmode === 2 ? 'single' : (playmode === 1 ? 'shuffle' : 'list');
      var volume = Number(settings.volume);
      return {
        track: queue[idx],
        isPlaying: false,
        positionMs: 0,
        durationMs: Number(queue[idx] && queue[idx].duration) || 0,
        queue: queue,
        queueIndex: idx,
        playMode: playMode,
        volume: isFinite(volume) ? Math.max(0, Math.min(1, volume / 100)) : 0.8,
        muted: false,
        updatedAt: Date.now(),
      };
    } catch (_) {
      return null;
    }
  }

  function claimCurrent() {
    if (queueMode) {
      return safeApi('/api/player/state').then(function (state) {
        var hasQueue = !!(state && Array.isArray(state.queue) && state.queue.length);
        if (!hasQueue) {
          var saved = savedQueueState();
          if (saved) {
            try { applyRemoteState(saved, { resumeAudio: false }); } catch (_) {}
            return;
          }
        }
        if (state) {
          try { applyRemoteState(state, { resumeAudio: false }); } catch (_) {}
        }
      });
    }
    return safeApi('/api/player/claim', {
      method: 'POST',
      body: { owner: ownerName, clientId: clientId },
    }).then(function (res) {
      if (!res) {
        isOwner = false;
        return;
      }
      var nextIsOwner = res.owner === ownerName;
      if (nextIsOwner) {
        adoptOwnership(res.state);
      } else {
        isOwner = false;
        if (res.state) {
          try { applyRemoteState(res.state, { resumeAudio: false }); } catch (_) {}
        }
      }
    }).catch(function () {});
  }

  function mirrorCurrent() {
    return safeApi('/api/player/state').then(function (state) {
      if (state) {
        try { applyRemoteState(state, { resumeAudio: false }); } catch (_) {}
      }
    }).catch(function () {});
  }

  function ensureOwnership() {
    if (queueMode) return Promise.resolve(false);
    if (isOwner) return Promise.resolve(true);
    if (surface === 'panel' && releasing) return Promise.resolve(false);
    if (ensurePromise) return ensurePromise;
    var deadline = Date.now() + ACTION_TIMEOUT_MS;
    function claimOnce() {
      return safeApi('/api/player/claim', {
        method: 'POST',
        body: { owner: ownerName, clientId: clientId },
      }).then(function (res) {
        if (res && res.owner === ownerName) {
          adoptOwnership(res.state);
          return { ok: true, retry: false };
        }
        if (res && surface === 'widget' && res.owner === 'panel') {
          // 面板正在心跳持有控制权：小卡不抢占、不释放面板；仅在有待执行动作时短重试，
          // 等待面板关闭释放（pagehide release）后接手并执行排队动作
          return { ok: false, retry: queuedActions.length > 0 };
        }
        return { ok: false, retry: true };
      }, function () {
        return { ok: false, retry: true };
      });
    }
    ensurePromise = claimOnce().then(function (result) {
      if (result.ok) {
        ensurePromise = null;
        return true;
      }
      if (result.retry && Date.now() + CLAIM_RETRY_MS < deadline && (surface !== 'panel' || !releasing)) {
        return new Promise(function (resolve) {
          ensureRetryTimer = setTimeout(function () {
            ensureRetryTimer = 0;
            ensurePromise = null;
            resolve(ensureOwnership());
          }, CLAIM_RETRY_MS);
        });
      }
      ensurePromise = null;
      clearQueuedActions();
      return false;
    });
    return ensurePromise;
  }

  function releasePanel() {
    if (surface !== 'panel' || releasing) return;
    releasing = true;
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = 0; }
    if (pushTimer) { clearInterval(pushTimer); pushTimer = 0; }
    if (mirrorTimer) { clearInterval(mirrorTimer); mirrorTimer = 0; }
    clearQueuedActions();
    isOwner = false;
    var tp = window.threadPlayer;
    try { if (tp && tp.playing) tp.pause(); } catch (_) {}
    try {
      if (LB.base && LB.token && window.fetch) {
        var url = LB.base + '/api/player/release?token=' + encodeURIComponent(LB.token);
        window.fetch(url, {
          method: 'POST',
          keepalive: true,
          headers: { 'Content-Type': 'application/json', 'X-LB-Token': LB.token },
          body: JSON.stringify({ owner: 'panel', clientId: clientId }),
        }).catch(function () {});
      }
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // 播放器事件捕获 + 远端事件
  // ---------------------------------------------------------------------------
  function onPlayerMessage(msg) {
    if (!msg || typeof msg.type !== 'string') return;
    var tp = window.threadPlayer;
    if (!tp) return;
    if (msg.type === 'BG_PLAYER:PLAY_STATE' || msg.type === 'BG_PLAYER:FRAME_UPDATE' || msg.type === 'BG_PLAYER:LOAD') {
      if (pendingSeek && !pendingSeek.play && msg.type === 'BG_PLAYER:PLAY_STATE' && msg.data && msg.data.isPlaying) {
        var cur = null;
        var h = null;
        try { cur = tp.currentAudio; h = tp.currentHowl; } catch (_) {}
        if (cur && cur.id === pendingSeek.id && h) {
          try { h.seek(Math.max(0, pendingSeek.posMs / 1000)); } catch (_) {}
          pendingSeek = null;
        }
      }
    }
    if (!isOwner) {
      if (msg.type === 'BG_PLAYER:PLAY_STATE' && msg.data && msg.data.isPlaying) {
        try { if (tp.playing) tp.pause(); } catch (_) {}
      }
      return;
    }
    if (applyingRemote) return;
    if (
      msg.type === 'BG_PLAYER:PLAYLIST' ||
      msg.type === 'BG_PLAYER:LOAD' ||
      msg.type === 'BG_PLAYER:PLAY_STATE' ||
      msg.type === 'BG_PLAYER:VOLUME' ||
      msg.type === 'BG_PLAYER:MUTE' ||
      msg.type === 'BG_PLAYER:RETRIEVE_URL_SUCCESS' ||
      msg.type === 'BG_PLAYER:RETRIEVE_URL_FAIL'
    ) {
      schedulePush();
    }
  }

  function handleBackendEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    if (evt.channel === 'player.owner' && evt.payload) {
      handleOwnerChanged(evt.payload.owner);
    } else if (evt.channel === 'player.state' && evt.payload) {
      if (!isOwner) applyRemoteState(evt.payload, { resumeAudio: false });
    } else if (evt.channel === 'player.command' && evt.payload) {
      handlePlayerCommand(evt.payload);
    } else if (evt.channel === 'in-game.music' && evt.payload) {
      handleInGameMusic(evt.payload);
    }
  }

  // 播放列表面板等非 owner 界面请求当前 owner 执行动作（切歌）
  function handlePlayerCommand(cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    if (rememberCommandId(playerCommandSeen, playerCommandOrder, cmd.id)) return;
    if (queueMode || !isOwner) return;
    var action = String(cmd.action || '');
    if (action !== 'play-index') return;
    var tp = window.threadPlayer;
    if (!tp) return;
    var list = Array.isArray(tp.playlist) ? tp.playlist : [];
    var idx = Number(cmd.index);
    if (!isFinite(idx) || idx < 0 || idx >= list.length) return;
    idx = Math.floor(idx);
    if (idx === Number(tp.index)) {
      if (tp.playing) {
        try { tp.seekTime(0); } catch (_) {}
      } else {
        try { tp.play(idx); } catch (_) {}
      }
    } else {
      try { tp.play(idx); } catch (_) {}
    }
    schedulePush();
  }

  // 对局事件音乐命令：事件 BGM 统一由背景页出声，本层只控制主播放器（暂停/恢复/暂停/停止/切歌）
  function handleInGameMusic(cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    if (rememberCommandId(inGameMusicSeen, inGameMusicOrder, cmd.id)) return;
    if (queueMode || !isOwner) return;
    var tp = window.threadPlayer;
    if (!tp) return;
    var action = String(cmd.action || '');
    if (action === 'play-bgm') {
      if (!inGameMusicState.active) {
        inGameMusicState = {
          active: true,
          restore: cmd.restore !== false,
          wasPlaying: !!tp.playing,
          index: Number(tp.index),
        };
      } else if (cmd.restore === false) {
        inGameMusicState.restore = false;
      }
      try { if (tp.playing) tp.pause(); } catch (_) {}
      schedulePush();
      return;
    }
    if (action === 'resume' || action === 'stop-bgm') {
      restoreAfterEventBgm(cmd);
      return;
    }
    if (action === 'pause' || action === 'stop') {
      try { if (tp.playing) tp.pause(); } catch (_) {}
      schedulePush();
      return;
    }
    if (action === 'next') {
      inGameMusicState = { active: false, restore: true, wasPlaying: false, index: -1 };
      try { tp.skip('next'); } catch (_) {}
      schedulePush();
    }
  }

  function restoreAfterEventBgm(cmd) {
    var saved = inGameMusicState;
    inGameMusicState = { active: false, restore: true, wasPlaying: false, index: -1 };
    if (!saved.active) return;
    var allowRestore = saved.restore || (cmd && cmd.restore === true);
    if (!saved.wasPlaying || !allowRestore) {
      schedulePush();
      return;
    }
    var tp = window.threadPlayer;
    if (!tp) return;
    var list = Array.isArray(tp.playlist) ? tp.playlist : [];
    var idx = Number(saved.index);
    if (!isFinite(idx) || idx < 0 || idx >= list.length) idx = Number(tp.index);
    if (!isFinite(idx) || idx < 0 || idx >= list.length) return;
    try { tp.play(Math.floor(idx)); } catch (_) {}
    schedulePush();
  }

  // ---------------------------------------------------------------------------
  // 入口交互
  // ---------------------------------------------------------------------------
  function openPanel() {
    try {
      if (window.lbPlugin && window.lbPlugin.panel && typeof window.lbPlugin.panel.open === 'function') {
        window.lbPlugin.panel.open('player');
      }
    } catch (_) {}
  }

  function wireInteractions() {
    // 使用事件委托：Angular 的 ng-if 会在启动后重建 .body，直接绑定会丢失
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('#lb-panel-btn, #lb-panel-btn-modern, .lb-panel-btn')) {
        e.preventDefault();
        e.stopPropagation();
        openPanel();
        return;
      }
      if (surface === 'widget' && (t.closest('.footer .main-info .cover') || t.closest('.footer .main-info .detail .title'))) {
        e.preventDefault();
        e.stopPropagation();
        openPanel();
      }
    }, true);
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var t = e.target;
      if (t && t.closest && t.closest('#lb-panel-btn, #lb-panel-btn-modern, .lb-panel-btn')) {
        e.preventDefault();
        openPanel();
      }
    }, true);
    document.addEventListener('pointerdown', function () {
      // 只有小卡（widget）在任意点击时自动认领；面板打开/滚动/点设置不应抢走音频所有权，
      // 否则打开或关闭设置面板时会在两个 iframe 之间来回暂停/恢复，导致音乐卡顿。
      // 面板只有在真正点击播放控制（runAsOwner）时才认领所有权。
      if (!isOwner && !queueMode && surface === 'widget') ensureOwnership();
    }, true);
  }

  function wrapPlayer(tp) {
    if (!tp || tp.__lbWrapped) return;
    tp.__lbWrapped = true;
    var rawPlay = tp.play.bind(tp);
    var rawSkip = tp.skip.bind(tp);
    var rawSeek = tp.seek.bind(tp);
    var rawSeekTime = tp.seekTime.bind(tp);
    tp.play = function (idx) {
      return runWhenOwner(rawPlay, arguments);
    };
    tp.skip = function (direction) {
      return runWhenOwner(rawSkip, arguments);
    };
    tp.seek = function (per) {
      var res = runWhenOwner(rawSeek, arguments);
      if (isOwner) schedulePush();
      return res;
    };
    tp.seekTime = function (seconds) {
      var res = runWhenOwner(rawSeekTime, arguments);
      if (isOwner) schedulePush();
      return res;
    };
    // 非 owner 的本地播放器事件不得覆盖镜像 UI（PLAY_STATE / 进度帧）
    if (typeof tp.sendPlayingEvent === 'function') {
      var rawSendPlayingEvent = tp.sendPlayingEvent.bind(tp);
      tp.sendPlayingEvent = function () {
        if (!isOwner) {
          if (remoteMirror) sendMirrorPlayState();
          return undefined;
        }
        return rawSendPlayingEvent.apply(null, arguments);
      };
    }
    if (typeof tp.sendFrameUpdate === 'function') {
      var rawSendFrameUpdate = tp.sendFrameUpdate.bind(tp);
      tp.sendFrameUpdate = function () {
        if (!isOwner) {
          if (remoteMirror) sendMirrorFrame();
          return undefined;
        }
        return rawSendFrameUpdate.apply(null, arguments);
      };
    }
  }

  function startTimers() {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(function () {
      if (!started) return;
      if (queueMode) {
        safeApi('/api/player/state').then(function (state) {
          var hasQueue = !!(state && Array.isArray(state.queue) && state.queue.length);
          if (!hasQueue && remoteMirror && remoteMirror.state && Array.isArray(remoteMirror.state.queue) && remoteMirror.state.queue.length) {
            return;
          }
          if (state) {
            try { applyRemoteState(state, { resumeAudio: false }); } catch (_) {}
          }
        });
      } else if (isOwner) {
        safeApi('/api/player/heartbeat', {
          method: 'POST',
          body: { owner: ownerName, clientId: clientId },
        }).then(function (res) {
          if (!res) return;
          if (res.owner && res.owner !== ownerName) {
            try { handleOwnerChanged(res.owner); } catch (_) {}
          }
        });
      } else {
        safeApi('/api/player/state').then(function (state) {
          if (!state || isOwner) return;
          if (state.owner === ownerName) {
            handleOwnerChanged(ownerName);
            return;
          }
          try { applyRemoteState(state, { resumeAudio: false }); } catch (_) {}
        });
      }
    }, 1500);

    pushTimer = setInterval(function () {
      if (isOwner) pushLocal(false);
    }, 900);

    mirrorTimer = setInterval(function () {
      if (!isOwner && remoteMirror) {
        var tp = window.threadPlayer;
        if (tp && tp.playing) {
          try { tp.pause(); } catch (_) {}
          if (remoteMirror.isPlaying) sendMirrorPlayState();
        }
        if (remoteMirror.isPlaying !== lastMirrorPlaying) {
          sendMirrorPlayState();
        }
        sendMirrorFrame();
      }
    }, 250);
  }

  function bootstrap() {
    var tp = window.threadPlayer;
    if (!tp) {
      setTimeout(bootstrap, 100);
      return;
    }
    if (started) return;
    started = true;
    try { if (tp.setMode) tp.setMode('front'); } catch (_) {}
    wrapPlayer(tp);
    wireInteractions();

    if (typeof addPlayerListener === 'function') {
      addPlayerListener('front', onPlayerMessage);
    }
    LB.onBackendEvent(handleBackendEvent);

    if (surface === 'panel' && !queueMode) {
      window.addEventListener('pagehide', releasePanel);
      window.addEventListener('beforeunload', releasePanel);
    }

    var initial = surface === 'panel' && !queueMode ? mirrorCurrent() : claimCurrent();
    initial.then(startTimers, startTimers);

    window.addEventListener('pagehide', function () {
      if (surface === 'panel' && !queueMode) releasing = true;
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = 0; }
      if (pushTimer) { clearInterval(pushTimer); pushTimer = 0; }
      if (mirrorTimer) { clearInterval(mirrorTimer); mirrorTimer = 0; }
    });
  }

  if (LB.ready && typeof LB.ready.then === 'function') {
    LB.ready.then(bootstrap);
  } else {
    bootstrap();
  }
})();
