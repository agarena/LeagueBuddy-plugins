/* eslint-disable no-param-reassign */
/* global angular LB MediaService netease qq qishui */
/* 完整面板（panel surface）控制器：歌单区 + 底部播放条 + 登录浮层 + 背景设置。
 * widget 入口只渲染底部横条，本控制器在 widget 下直接跳过（不请求、不建 DOM）。
 */
(function () {
  'use strict';

  var BG_STORAGE_KEY = 'lb-light-bg:settings';
  var LAST_LIST_KEY = 'lb-panel-last-list';
  var BG_DEFAULTS = {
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
  var DEFAULT_PRESETS = [
    {
      id: 'aurora-particles',
      name: '极光粒子',
      description: '极光光团、节拍光环、环形频谱与漂浮粒子',
    },
  ];

  function hasLB() {
    return typeof LB !== 'undefined' && LB && typeof LB.api === 'function';
  }

  function isPanelSurface() {
    if (typeof LB !== 'undefined' && LB && LB.surface) return LB.surface === 'panel';
    return (document.documentElement.getAttribute('data-lb-surface') || '') === 'panel';
  }

  function clampNumber(value, min, max, fallback) {
    var n = Number(value);
    if (!isFinite(n)) return fallback;
    if (n < min) return min;
    if (n > max) return max;
    return n;
  }

  // 与 ui/light/bridge.js 的 normalizeSettings 同一格式；保留其它未知字段
  function normalizeBgSettings(raw) {
    var out = {};
    Object.keys(BG_DEFAULTS).forEach(function (k) { out[k] = BG_DEFAULTS[k]; });
    if (raw && typeof raw === 'object') {
      Object.keys(raw).forEach(function (k) { out[k] = raw[k]; });
    }
    if (typeof out.presetId !== 'string' || !out.presetId) out.presetId = BG_DEFAULTS.presetId;
    out.intensity = clampNumber(out.intensity, 0.4, 1.6, BG_DEFAULTS.intensity);
    out.particleCount = Math.round(clampNumber(out.particleCount, 0, 120, BG_DEFAULTS.particleCount));
    if (typeof out.lyricsEnabled !== 'boolean') out.lyricsEnabled = BG_DEFAULTS.lyricsEnabled;
    out.lyricsOpacity = clampNumber(out.lyricsOpacity, 0.15, 0.9, BG_DEFAULTS.lyricsOpacity);
    out.lyricsScale = clampNumber(out.lyricsScale, 0.75, 1.35, BG_DEFAULTS.lyricsScale);
    out.lyricsOffsetX = clampNumber(out.lyricsOffsetX, 10, 90, BG_DEFAULTS.lyricsOffsetX);
    out.lyricsOffsetY = clampNumber(out.lyricsOffsetY, 20, 85, BG_DEFAULTS.lyricsOffsetY);
    if (typeof out.showTranslation !== 'boolean') out.showTranslation = BG_DEFAULTS.showTranslation;
    return out;
  }

  var EVENT_LABELS = {
    'game.multikill': '五杀',
    'player.death': '阵亡',
    'player.respawn': '复活',
    'game.started': '对局开始',
    'game.ended': '对局结束',
    'game.kill': '击杀',
    'player.killstreak': '连杀',
    'game.first_blood': '一血',
    'game.objective_killed': '目标',
  };

  function normalizeEventRule(raw) {
    var rule = raw && typeof raw === 'object' ? raw : {};
    var params = rule.params && typeof rule.params === 'object' && !Array.isArray(rule.params) ? rule.params : {};
    var volRaw = Number(params.volume);
    var hasVol = Object.prototype.hasOwnProperty.call(params, 'volume') && isFinite(volRaw);
    var action = rule.action && typeof rule.action === 'object' ? rule.action : {};
    return {
      id: String(rule.id || ''),
      name: String(rule.name || rule.id || ''),
      event: String(rule.event || ''),
      shortcut: typeof rule.shortcut === 'string' ? rule.shortcut : '',
      enabled: rule.enabled === true,
      capability: String(action.capability || ''),
      params: Object.assign({}, params),
      volume: hasVol ? Math.max(0, Math.min(100, Math.round(volRaw))) : null,
    };
  }

  function formatShortcutLabel(shortcut) {
    var raw = String(shortcut || '').trim();
    if (!raw) return '';
    var keyLabels = {
      LeftControl: 'Ctrl',
      RightControl: '右Ctrl',
      LeftShift: 'Shift',
      RightShift: '右Shift',
      LeftAlt: 'Alt',
      RightAlt: '右Alt',
      LeftMeta: 'Win',
      RightMeta: '右Win',
      Space: '空格',
      UpArrow: '↑',
      DownArrow: '↓',
      LeftArrow: '←',
      RightArrow: '→',
      Backspace: '退格',
      Enter: '回车',
      Escape: 'Esc',
      Tab: 'Tab',
    };
    return raw.split('+').map(function (part) {
      var p = String(part || '').trim();
      return keyLabels[p] || p;
    }).join('+');
  }

  function describeEventRule(rule) {
    if (!rule) return '';
    var cap = rule.capability;
    var params = rule.params || {};
    var clip = String(params.clip || '').toLowerCase();
    var parts = [];
    if (cap === 'music-play') {
      if (clip === 'multikill') {
        parts.push(params.loop === true ? '循环播放五杀 BGM' : '播放五杀 BGM，播完自动停止');
      } else if (clip === 'death') {
        parts.push(params.loop === true ? '循环播放阵亡 BGM，直到复活或结束' : '播放阵亡 BGM');
      } else if (clip === 'resume') {
        parts.push('停止事件 BGM 并恢复播放');
      } else {
        parts.push('播放事件 BGM');
      }
      if (clip !== 'resume' && params.restore !== false) parts.push('结束后恢复原播放');
    } else if (cap === 'music-stop') {
      var mode = String(params.mode || 'pause').toLowerCase();
      if (mode === 'restore') parts.push('停止事件 BGM 并恢复事件前的播放');
      else if (mode === 'stop') parts.push('停止当前音乐');
      else parts.push('暂停当前音乐');
    } else if (cap === 'music-next') {
      parts.push('切到下一首');
    } else if (cap === 'music.in-game-policy') {
      if (params.pauseInGame === false) parts.push('进入BP后不暂停，对局内继续播放普通音乐');
      else parts.push('进入BP后暂停背景音乐，直到对局结束');
    } else if (cap === 'music.toggle') {
      parts.push('策略为不暂停时，按快捷键切换对局内普通音乐的播放/暂停');
    } else if (rule.event) {
      parts.push('触发时执行');
    }
    return parts.join('，');
  }

  function makePlaylist(opts) {
    opts = opts || {};
    return {
      listId: opts.listId || '',
      title: opts.title || '',
      recommended: !!opts.recommended,
      kind: opts.kind || '',
      refId: opts.refId != null ? String(opts.refId) : '',
      path: opts.path || '',
      prefetched: opts.prefetched || null,
      emptyText: opts.emptyText || '暂无歌曲',
      open: false,
      loaded: false,
      loading: false,
      tracks: [],
    };
  }

  function flattenUnique(lists) {
    var out = [];
    var seen = {};
    (lists || []).forEach(function (list) {
      (list || []).forEach(function (track) {
        if (!track || !track.id) return;
        var key = String(track.id);
        if (seen[key]) return;
        seen[key] = true;
        out.push(track);
      });
    });
    return out;
  }

  function getDownloadPayload(track) {
    if (!track || typeof track !== 'object') return null;
    var rawTrackId = String(track.id || '');
    var provider = '';
    var songId = '';
    if (rawTrackId.indexOf('netrack_') === 0) {
      provider = 'netease';
      songId = rawTrackId.slice(8);
    } else if (rawTrackId.indexOf('qqtrack_') === 0) {
      provider = 'qq';
      songId = rawTrackId.slice(8);
    } else if (rawTrackId.indexOf('qstrack_') === 0) {
      provider = 'qishui';
      songId = rawTrackId.slice(8);
    } else {
      return null;
    }
    if (!songId) return null;
    var payload = {
      provider: provider,
      id: songId,
      title: String(track.title || track.name || ''),
      artist: String(track.artist || ''),
    };
    if (provider === 'qq') {
      payload.mid = String(track.mid || songId);
      payload.mediaMid = String(track.mediaMid || '');
    }
    return payload;
  }

  angular.module('listenone').controller('LbPanelController', [
    '$scope',
    function LbPanelController($scope) {
      var vm = this;
      var initialized = false;
      var destroyed = false;
      var nowTimer = 0;
      var authTimer = 0;
      var fastAuthTimer = 0;
      var fastAuthUntil = 0;
      var fastAuthProvider = '';
      var qishuiTimer = 0;
      var qishuiToken = '';
      var offBackendEvent = null;
      var toastTimer = 0;
      var lastNowKey = '';
      var lastQueueKey = '';
      var lastQueueScrollKey = '';
      var authInFlight = false;
      var authInitialized = false;
      var bgLoaded = false;
      var bgDrag = null;
      var bgSaveTimer = 0;
      var eventRuleVolumeTimers = {};
      var offRulesChanged = null;

      vm.isPanel = false;
      vm.isQueueMode = false;
      vm.queue = [];
      vm.queueIndex = -1;
      vm.view = 'playlist';
      vm.groups = [];
      vm.loginOpen = false;
      vm.downloadBusy = false;
      vm.bgSettings = normalizeBgSettings(null);
      vm.presets = DEFAULT_PRESETS.slice();
      vm.eventRules = [];
      vm.eventRulesLoading = false;
      vm.eventRulesAvailable = true;
      vm.eventRulesUnavailable = false;
      vm.eventRulesError = '';
      vm.toast = { show: false, text: '', kind: '' };
      vm.now = {
        title: '',
        artist: '',
        cover: '',
        id: '',
        playing: false,
        listId: '',
        listTitle: '',
        downloadable: false,
      };
      vm.loginProviders = [
        { key: 'netease', name: '网易云音乐', icon: '网', iconClass: 'lb-p-netease' },
        { key: 'qq', name: 'QQ音乐', icon: 'Q', iconClass: 'lb-p-qq' },
        { key: 'qishui', name: '汽水音乐', icon: '汽', iconClass: 'lb-p-qishui' },
      ];
      vm.auth = {
        netease: { loggedIn: false, busy: false },
        qq: { loggedIn: false, busy: false },
        qishui: { loggedIn: false, busy: false },
      };

      function findGroup(key) {
        for (var i = 0; i < vm.groups.length; i += 1) {
          if (vm.groups[i].key === key) return vm.groups[i];
        }
        return null;
      }

      // 在线平台只显示已登录的；本地始终显示
      vm.isGroupVisible = function (group) {
        if (!group) return false;
        if (group.key === 'local') return true;
        return !!(vm.auth[group.key] && vm.auth[group.key].loggedIn);
      };

      vm.showLoginBackdrop = function () {
        return !(
          vm.auth.netease.loggedIn ||
          vm.auth.qq.loggedIn ||
          vm.auth.qishui.loggedIn
        );
      };

      vm.openLoginFromBackdrop = function ($event) {
        if ($event && typeof $event.stopPropagation === 'function') {
          $event.stopPropagation();
        }
        vm.loginOpen = true;
        refreshAuthStatus();
      };

      // -----------------------------------------------------------------------
      // 提示
      // -----------------------------------------------------------------------
      function showToast(text, kind, duration) {
        if (destroyed) return;
        $scope.$evalAsync(function () {
          vm.toast = { show: true, text: String(text || ''), kind: kind || 'info' };
        });
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () {
          toastTimer = 0;
          if (destroyed) return;
          $scope.$evalAsync(function () {
            vm.toast = { show: false, text: '', kind: '' };
          });
        }, duration || 2600);
      }

      // -----------------------------------------------------------------------
      // 歌单分组 / 数据加载
      // -----------------------------------------------------------------------
      function createGroup(key, name, icon, iconClass, collapsed) {
        var group = {
          key: key,
          name: name,
          icon: icon,
          iconClass: iconClass,
          collapsed: !!collapsed,
          loading: true,
          playlists: [],
          localPath: '',
          userEmpty: false,
          userHint: '',
        };
        if (key === 'netease') {
          group.playlists.push(makePlaylist({
            listId: 'netease:daily',
            title: '每日推荐',
            recommended: true,
            kind: 'ne-daily',
            emptyText: '未登录或暂无每日推荐',
          }));
          group.playlists.push(makePlaylist({
            listId: 'netease:recommend',
            title: '推荐歌单',
            recommended: true,
            kind: 'ne-recommend',
            emptyText: '暂无推荐歌曲',
          }));
        } else if (key === 'qq') {
          group.playlists.push(makePlaylist({
            listId: 'qq:daily',
            title: '每日推荐',
            recommended: true,
            kind: 'qq-daily',
            emptyText: '暂无每日推荐',
          }));
        } else if (key === 'qishui') {
          group.playlists.push(makePlaylist({
            listId: 'qishui:daily',
            title: '每日推荐',
            recommended: true,
            kind: 'qs-daily',
            emptyText: '未登录或暂无每日推荐',
          }));
          group.playlists.push(makePlaylist({
            listId: 'qishui:recommend',
            title: '推荐歌单',
            recommended: true,
            kind: 'qs-recommend',
            emptyText: '暂无推荐歌曲',
          }));
        }
        return group;
      }

      function setUserPlaylists(group, rows) {
        var prevByList = {};
        (group.playlists || []).forEach(function (pl) {
          if (pl && !pl.recommended) prevByList[pl.listId] = pl;
        });
        var merged = (rows || []).map(function (row) {
          var old = prevByList[row.listId];
          if (old) {
            old.title = row.title;
            old.path = row.path;
            old.prefetched = row.prefetched;
            return old;
          }
          return row;
        });
        var recRows = (group.playlists || []).filter(function (pl) {
          return pl && pl.recommended;
        });
        group.playlists = recRows.concat(merged);
        group.loading = false;
      }

      function loadLocalPlaylists(group) {
        if (!hasLB()) return Promise.resolve();
        return LB.api('/api/local/playlists')
          .then(function (data) {
            var root = String((data && data.root) || '');
            group.localPath = root;
            var list = data && Array.isArray(data.playlists) ? data.playlists : [];
            var rows = [
              makePlaylist({
                listId: 'local:cache',
                title: '缓存音乐',
                kind: 'cache',
                emptyText: '暂无缓存音乐',
              }),
            ];
            list.forEach(function (pl) {
              if (!pl) return;
              var name = String(pl.name || pl.id || '本地歌单');
              var tracks = Array.isArray(pl.tracks) ? pl.tracks : [];
              rows.push(makePlaylist({
                listId: 'local:folder:' + String(pl.id || name),
                title: name,
                kind: 'local',
                refId: String(pl.id || name),
                prefetched: tracks,
                emptyText: '歌单为空',
              }));
            });
            return rows;
          })
          .catch(function () {
            return [
              makePlaylist({
                listId: 'local:cache',
                title: '缓存音乐',
                kind: 'cache',
                emptyText: '暂无缓存音乐',
              }),
            ];
          })
          .then(function (rows) {
            if (destroyed) return;
            $scope.$evalAsync(function () {
              setUserPlaylists(group, rows);
              group.userEmpty = rows.length <= 1;
              group.userHint = rows.length <= 1 ? '暂无本地文件夹歌单' : '';
            });
          });
      }

      function loadUserPlaylists(group) {
        if (!group) return Promise.resolve();
        if (group.key === 'local') return loadLocalPlaylists(group);
        if (!hasLB()) return Promise.resolve();
        var req = null;
        if (group.key === 'netease') {
          req = LB.api('/api/user/playlists').then(function (data) {
            var raw = data && Array.isArray(data.playlists) ? data.playlists : [];
            var rows = raw
              .filter(function (p) { return p && p.id; })
              .map(function (p) {
                return makePlaylist({
                  listId: 'netease:pl:' + String(p.id),
                  title: p.name || p.title || '未命名歌单',
                  kind: 'ne-playlist',
                  refId: String(p.id),
                });
              });
            return { rows: rows, loggedIn: !!(data && data.loggedIn) };
          });
        } else if (group.key === 'qq') {
          req = LB.api('/api/qq/user/playlists').then(function (data) {
            var raw = data && Array.isArray(data.playlists) ? data.playlists : [];
            var rows = raw
              .filter(function (p) { return p && p.id; })
              .map(function (p) {
                return makePlaylist({
                  listId: 'qq:pl:' + String(p.id),
                  title: p.name || p.title || '未命名歌单',
                  kind: 'qq-playlist',
                  refId: String(p.id),
                });
              });
            return { rows: rows, loggedIn: !!(data && data.loggedIn) };
          });
        } else {
          req = LB.api('/api/qishui/user/playlists').then(function (data) {
            var raw = data && Array.isArray(data.playlists) ? data.playlists : [];
            var rows = raw
              .filter(function (p) { return p && p.id && String(p.id) !== 'qishui-feed'; })
              .map(function (p) {
                return makePlaylist({
                  listId: 'qishui:pl:' + String(p.id),
                  title: p.name || p.title || '未命名歌单',
                  kind: 'qs-playlist',
                  refId: String(p.id),
                });
              });
            return { rows: rows, loggedIn: !!(data && data.loggedIn) };
          });
        }
        return req
          .catch(function () { return { rows: [], loggedIn: false }; })
          .then(function (res) {
            if (destroyed) return;
            $scope.$evalAsync(function () {
              setUserPlaylists(group, res.rows || []);
              group.userEmpty = !(res.rows && res.rows.length);
              group.userHint = res.loggedIn ? '暂无歌单' : '未登录或暂无歌单';
            });
          });
      }

      function providerPlaylist(listId) {
        return new Promise(function (resolve) {
          try {
            MediaService.getPlaylist(listId).success(function (data) {
              var tracks = data && Array.isArray(data.tracks) ? data.tracks : [];
              resolve(tracks.filter(function (t) { return t && t.id && (t.title || t.name); }));
            });
          } catch (_) {
            resolve([]);
          }
        });
      }

      function loadNeteaseDaily() {
        return LB.api('/api/discover/home')
          .then(function (data) {
            var raw = data && Array.isArray(data.dailySongs) ? data.dailySongs : [];
            return raw
              .map(function (s) { return netease._mapSong(s); })
              .filter(function (s) { return s && s.id && s.title; });
          })
          .catch(function () { return []; });
      }

      function loadNeteaseRecommend() {
        return new Promise(function (resolve) {
          try {
            netease.show_playlist('').success(function (res) {
              var list = res && Array.isArray(res.result) ? res.result : [];
              resolve(
                list.slice(0, 3).map(function (x) {
                  return { id: String(x.id || '').replace(/^neplaylist_/, '') };
                }).filter(function (x) { return x.id; })
              );
            });
          } catch (_) {
            resolve([]);
          }
        }).then(function (playlists) {
          if (!playlists.length) return [];
          return Promise.all(
            playlists.map(function (p) {
              return LB.api('/api/playlist/tracks?id=' + encodeURIComponent(p.id) + '&limit=30&offset=0')
                .then(function (d) {
                  var tracks = d && Array.isArray(d.tracks) ? d.tracks : [];
                  return tracks
                    .map(function (s) { return netease._mapSong(s); })
                    .filter(function (s) { return s && s.title; });
                })
                .catch(function () { return []; });
            })
          ).then(flattenUnique);
        }).catch(function () { return []; });
      }

      function loadQQDaily() {
        return LB.api('/api/qq/search?keywords=' + encodeURIComponent('热门歌曲') + '&limit=30&offset=0')
          .then(function (data) {
            var songs = data && Array.isArray(data.songs) ? data.songs : [];
            return songs
              .map(function (s) { return qq._mapSong(s); })
              .filter(function (s) { return s && s.title && s.mid; });
          })
          .catch(function () { return []; });
      }

      function loadQQRecommend() {
        return new Promise(function (resolve) {
          try {
            qq.show_playlist('').success(function (res) {
              var list = res && Array.isArray(res.result) ? res.result : [];
              resolve(list.slice(0, 3).map(function (x) { return x && x.id; }).filter(Boolean));
            });
          } catch (_) {
            resolve([]);
          }
        }).then(function (ids) {
          if (!ids.length) return [];
          return Promise.all(ids.map(function (id) { return providerPlaylist(id); })).then(flattenUnique);
        }).catch(function () { return []; });
      }

      function loadQishuiDaily() {
        return LB.api('/api/qishui/feed?limit=12')
          .then(function (data) {
            var songs = data && Array.isArray(data.songs) ? data.songs : [];
            return songs
              .map(function (s) { return qishui._mapSong(s); })
              .filter(function (s) { return s && s.title && s.id !== 'qstrack_'; });
          })
          .catch(function () { return []; });
      }

      function loadQishuiRecommend() {
        return new Promise(function (resolve) {
          try {
            qishui.show_playlist('').success(function (res) {
              var list = res && Array.isArray(res.result) ? res.result : [];
              resolve(
                list.slice(0, 3).map(function (x) {
                  return String(x && x.id || '').replace(/^qsplaylist_/, '');
                }).filter(Boolean)
              );
            });
          } catch (_) {
            resolve([]);
          }
        }).then(function (ids) {
          if (!ids.length) return [];
          return Promise.all(
            ids.map(function (id) {
              return LB.api('/api/qishui/playlist/tracks?id=' + encodeURIComponent(id) + '&limit=30&offset=0')
                .then(function (d) {
                  var tracks = d && Array.isArray(d.tracks) ? d.tracks : [];
                  return tracks
                    .map(function (s) { return qishui._mapSong(s); })
                    .filter(function (s) { return s && s.title && s.id !== 'qstrack_'; });
                })
                .catch(function () { return []; });
            })
          ).then(flattenUnique);
        }).catch(function () { return []; });
      }

      function loadQQLiked() {
        var all = [];
        function page(offset, count) {
          return LB.api('/api/qq/playlist/tracks?id=liked&limit=500&offset=' + offset)
            .then(function (data) {
              var tracks = data && Array.isArray(data.tracks) ? data.tracks : [];
              var mapped = tracks
                .map(function (s) { return qq._mapSong(s); })
                .filter(function (s) { return s && s.title && s.mid; });
              mapped.forEach(function (t) { all.push(t); });
              if (data && data.hasMore && mapped.length && count < 4) {
                return page(offset + mapped.length, count + 1);
              }
              return all;
            })
            .catch(function () { return all; });
        }
        return page(0, 0);
      }

      function loadQQPlaylist(refId) {
        if (String(refId) === 'liked') return loadQQLiked();
        return providerPlaylist('qqplaylist_' + refId);
      }

      function loadCacheTracks() {
        return LB.api('/api/cache/audio')
          .then(function (data) {
            var items = data && Array.isArray(data.items) ? data.items : [];
            return items
              .map(function (item) { return MediaService._mapCacheTrack(item); })
              .filter(Boolean);
          })
          .catch(function () { return []; });
      }

      function loadLocalTracks(pl) {
        if (pl && Array.isArray(pl.prefetched) && pl.prefetched.length) {
          return Promise.resolve(
            pl.prefetched
              .map(function (t) { return MediaService._mapLocalTrack(t); })
              .filter(Boolean)
          );
        }
        return new Promise(function (resolve) {
          try {
            MediaService.getLocalPlaylist('lmlocal_' + encodeURIComponent(pl.refId || '')).success(function (data) {
              resolve((data && Array.isArray(data.tracks) ? data.tracks : []).filter(Boolean));
            });
          } catch (_) {
            resolve([]);
          }
        });
      }

      function loadTracksFor(pl) {
        if (!pl) return Promise.resolve([]);
        if (!hasLB()) return Promise.resolve([]);
        switch (pl.kind) {
          case 'ne-daily': return loadNeteaseDaily();
          case 'ne-recommend': return loadNeteaseRecommend();
          case 'ne-playlist': return providerPlaylist('neplaylist_' + pl.refId);
          case 'qq-daily': return loadQQDaily();
          case 'qq-recommend': return loadQQRecommend();
          case 'qq-playlist': return loadQQPlaylist(pl.refId);
          case 'qs-daily': return loadQishuiDaily();
          case 'qs-recommend': return loadQishuiRecommend();
          case 'qs-playlist': return providerPlaylist('qsplaylist_' + pl.refId);
          case 'cache': return loadCacheTracks();
          case 'local': return loadLocalTracks(pl);
          default: return Promise.resolve([]);
        }
      }

      function loadPlaylistTracks(pl) {
        if (!pl || pl.loading) return;
        var preferPrefetched = pl.kind === 'local' && Array.isArray(pl.prefetched) && pl.prefetched.length > 0;
        if (isActivePlaylist(pl) && !preferPrefetched) {
          var activeQueue = getQueueTracksForList(pl.listId);
          if (activeQueue.length) {
            pl.tracks = cloneQueueTracks(activeQueue);
            pl.loaded = true;
            pl.loading = false;
            return Promise.resolve();
          }
        }
        pl.loading = true;
        Promise.resolve()
          .then(function () { return loadTracksFor(pl); })
          .catch(function () { return []; })
          .then(function (tracks) {
            if (destroyed) return;
            $scope.$evalAsync(function () {
              pl.tracks = Array.isArray(tracks) ? tracks : [];
              pl.loaded = true;
              pl.loading = false;
            });
          });
      }

      // -----------------------------------------------------------------------
      // 当前播放状态
      // -----------------------------------------------------------------------
      function saveLastList(listId, listTitle, tracks) {
        try {
          var ids = [];
          for (var i = 0; i < tracks.length && i < 800; i += 1) {
            ids.push(String(tracks[i] && tracks[i].id || ''));
          }
          localStorage.setObject(LAST_LIST_KEY, {
            id: String(listId || ''),
            title: String(listTitle || ''),
            ids: ids,
          });
        } catch (_) {}
      }

      function lookupTrackList(trackId) {
        if (!trackId) return null;
        try {
          var saved = localStorage.getObject(LAST_LIST_KEY);
          if (
            saved &&
            saved.id &&
            Array.isArray(saved.ids) &&
            saved.ids.indexOf(String(trackId)) >= 0
          ) {
            return { id: String(saved.id), title: String(saved.title || '') };
          }
        } catch (_) {}
        return null;
      }

      function resolveListInfo(track) {
        if (!track) return null;
        if (track.lb_list_id) {
          return { id: String(track.lb_list_id), title: String(track.lb_list_title || '') };
        }
        return lookupTrackList(track.id);
      }

      // 正在播放的歌单以当前播放队列为唯一数据源，避免面板重新拉取到不同的列表
      function cloneQueueTracks(tracks) {
        return (tracks || []).map(function (t) {
          var copy = Object.assign({}, t);
          delete copy.howl;
          copy.disabled = false;
          return copy;
        });
      }

      function getQueueTracksForList(listId) {
        var id = String(listId || '');
        if (!id) return [];
        var tp = window.threadPlayer;
        var list = tp && Array.isArray(tp.playlist) ? tp.playlist : [];
        if (!list.length) return [];
        var conflicting = list.some(function (t) {
          return t && t.lb_list_id && String(t.lb_list_id) !== id;
        });
        if (conflicting) return [];
        var tagged = list.some(function (t) { return t && t.lb_list_id; });
        var nowInfo = readNow();
        var nowListId = (nowInfo && nowInfo.listId) || (vm.now && vm.now.listId) || '';
        if (tagged || nowListId === id) return list.slice();
        return [];
      }

      function isActivePlaylist(pl) {
        if (!pl) return false;
        var nowInfo = readNow();
        var listId = (nowInfo && nowInfo.listId) || (vm.now && vm.now.listId) || '';
        return !!listId && String(listId) === String(pl.listId || '');
      }

      function scrollCurrentSongIntoView() {
        try {
          var el = document.querySelector('.lb-panel-root .lb-song.lb-current');
          if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
        } catch (_) {}
      }

      function getCurrentTrack() {
        var tp = window.threadPlayer;
        if (!tp) return null;
        var list = Array.isArray(tp.playlist) ? tp.playlist : [];
        var idx = Number(tp.index);
        if (!isFinite(idx) || idx < 0 || idx >= list.length) return null;
        return list[idx] || null;
      }

      function readNow() {
        var tp = window.threadPlayer;
        if (!tp) return null;
        var list = Array.isArray(tp.playlist) ? tp.playlist : [];
        var idx = Number(tp.index);
        if (!isFinite(idx) || idx < 0 || idx >= list.length) idx = list.length ? 0 : -1;
        var cur = idx >= 0 ? list[idx] : null;
        if (!cur) {
          return { title: '', artist: '', cover: '', id: '', playing: false, listId: '', listTitle: '', track: null };
        }
        var cover = cur.img_url || '';
        if (!cover && cur.lbCover && typeof LB !== 'undefined' && LB && typeof LB.coverUrl === 'function') {
          cover = LB.coverUrl(cur.lbCover);
        }
        var listInfo = resolveListInfo(cur);
        return {
          title: cur.title || cur.name || '',
          artist: cur.artist || '',
          cover: cover,
          id: cur.id || '',
          playing: !!tp.playing,
          listId: listInfo ? listInfo.id : '',
          listTitle: listInfo ? listInfo.title : '',
          track: cur,
        };
      }

      function pollNow() {
        if (destroyed) return;
        var n = readNow();
        if (!n) return;
        var key = [
          n.title, n.artist, n.cover, n.id, n.playing ? '1' : '0', n.listId, n.listTitle,
        ].join('|');
        if (key === lastNowKey) return;
        lastNowKey = key;
        $scope.$evalAsync(function () {
          vm.now = {
            title: n.title,
            artist: n.artist,
            cover: n.cover,
            id: n.id,
            playing: n.playing,
            listId: n.listId,
            listTitle: n.listTitle,
            downloadable: !!getDownloadPayload(n.track),
          };
        });
      }

      function pollQueue() {
        if (destroyed) return;
        var tp = window.threadPlayer;
        if (!tp) return;
        var list = Array.isArray(tp.playlist) ? tp.playlist : [];
        var idx = Number(tp.index);
        if (!isFinite(idx) || idx < 0 || idx >= list.length) idx = list.length ? 0 : -1;
        var rows = list.map(function (t) {
          return {
            id: t && t.id ? String(t.id) : '',
            title: String((t && (t.title || t.name)) || ''),
            artist: String((t && t.artist) || ''),
          };
        });
        var key = idx + '|' + rows.map(function (r) { return r.id + ':' + r.title; }).join('|');
        if (key === lastQueueKey) return;
        lastQueueKey = key;
        $scope.$evalAsync(function () {
          vm.queue = rows;
          vm.queueIndex = idx;
        });
        var scrollKey = idx + '|' + rows.length;
        if (scrollKey !== lastQueueScrollKey) {
          lastQueueScrollKey = scrollKey;
          setTimeout(function () {
            if (destroyed) return;
            try {
              var el = document.querySelector('.lb-queue-row.lb-current');
              if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
            } catch (_) {}
          }, 50);
        }
      }

      vm.playQueueSong = function (index, $event) {
        if ($event && typeof $event.stopPropagation === 'function') $event.stopPropagation();
        var idx = Number(index);
        if (!isFinite(idx) || idx < 0 || idx >= vm.queue.length) return;
        if (!hasLB()) return;
        LB.api('/api/player/command', {
          method: 'POST',
          body: { action: 'play-index', index: Math.floor(idx), source: 'queue-panel' },
        }).catch(function () {});
      };

      vm.isPlayingList = function (pl) {
        return !!(vm.now && vm.now.listId && pl && pl.listId === vm.now.listId);
      };

      vm.isCurrentSong = function (pl, song) {
        if (!vm.now || !vm.now.id || !song) return false;
        if (song.id !== vm.now.id) return false;
        if (vm.now.listId) return !!(pl && pl.listId === vm.now.listId);
        return true;
      };

      vm.toggleGroup = function (group) {
        if (!group) return;
        group.collapsed = !group.collapsed;
      };

      vm.togglePlaylist = function (pl) {
        if (!pl) return;
        pl.open = !pl.open;
        if (!pl.open) return;
        var preferPrefetched = pl.kind === 'local' && Array.isArray(pl.prefetched) && pl.prefetched.length > 0;
        if (preferPrefetched) {
          if (!pl.loading) loadPlaylistTracks(pl);
          setTimeout(scrollCurrentSongIntoView, 120);
          return;
        }
        if (isActivePlaylist(pl)) {
          var activeQueue = getQueueTracksForList(pl.listId);
          if (activeQueue.length) {
            pl.tracks = cloneQueueTracks(activeQueue);
            pl.loaded = true;
            pl.loading = false;
            setTimeout(scrollCurrentSongIntoView, 80);
            return;
          }
        }
        if (!pl.loaded && !pl.loading) loadPlaylistTracks(pl);
        setTimeout(scrollCurrentSongIntoView, 120);
      };

      function unloadCurrentHowl(tp) {
        if (!tp) return;
        var h = null;
        try { h = tp.currentHowl; } catch (_) {}
        if (h) {
          try { h.stop(); } catch (_) {}
          try { h.unload(); } catch (_) {}
        }
        try { if (tp.currentAudio) tp.currentAudio.howl = null; } catch (_) {}
      }

      function getDeleteQueueInfo(pl, song) {
        var tp = window.threadPlayer;
        var list = tp && Array.isArray(tp.playlist) ? tp.playlist : [];
        var listId = String((pl && pl.listId) || '');
        if (!list.length || !listId) {
          return { active: false, index: -1, isCurrent: false, wasPlaying: false };
        }
        var hasTags = list.some(function (t) { return t && t.lb_list_id; });
        var matches = hasTags
          ? list.every(function (t) { return t && String(t.lb_list_id || '') === listId; })
          : isActivePlaylist(pl);
        if (!matches) {
          return { active: false, index: -1, isCurrent: false, wasPlaying: false };
        }
        var qIdx = -1;
        for (var i = 0; i < list.length; i += 1) {
          var t = list[i];
          if (!t) continue;
          if (t.id === song.id) { qIdx = i; break; }
          if (song.localPath && t.localPath === song.localPath) { qIdx = i; break; }
          if (song.cacheKey && t.cacheKey === song.cacheKey) { qIdx = i; break; }
        }
        var isCurrent = qIdx >= 0 && (
          (tp.currentAudio && tp.currentAudio.id === song.id) || Number(tp.index) === qIdx
        );
        return {
          active: true,
          index: qIdx,
          isCurrent: isCurrent,
          wasPlaying: isCurrent ? !!tp.playing : false,
        };
      }

      function applyQueueDelete(info) {
        if (!info || !info.active || info.index < 0) return;
        var tp = window.threadPlayer;
        if (!tp || !Array.isArray(tp.playlist)) return;
        var list = tp.playlist;
        if (info.index >= list.length) return;
        var oldIndex = Number(tp.index);
        if (!info.isCurrent) {
          list.splice(info.index, 1);
          if (info.index < oldIndex) tp.index = oldIndex - 1;
          if (tp.index >= list.length) tp.index = list.length - 1;
          try { if (tp.sendPlaylistEvent) tp.sendPlaylistEvent(); } catch (_) {}
          return;
        }
        unloadCurrentHowl(tp);
        list.splice(info.index, 1);
        if (!list.length) {
          tp.index = -1;
          try { if (tp.sendPlaylistEvent) tp.sendPlaylistEvent(); } catch (_) {}
          try { if (tp.sendPlayingEvent) tp.sendPlayingEvent('Stopped'); } catch (_) {}
          try { if (tp.sendLoadEvent) tp.sendLoadEvent(); } catch (_) {}
          return;
        }
        var nextIndex = info.index < list.length ? info.index : 0;
        tp.index = nextIndex;
        try { if (tp.sendPlaylistEvent) tp.sendPlaylistEvent(); } catch (_) {}
        if (info.wasPlaying) {
          try { tp.play(nextIndex); } catch (_) {}
        } else {
          try { tp.load(nextIndex); } catch (_) {}
          try { if (tp.sendPlayingEvent) tp.sendPlayingEvent('Paused'); } catch (_) {}
        }
      }

      vm.deleteLocalSong = function (pl, song, index, $event) {
        if ($event && typeof $event.stopPropagation === 'function') $event.stopPropagation();
        if (!pl || !song || !hasLB()) return;
        var isCache = pl.kind === 'cache';
        var deleteKey = '';
        var deletePath = '';
        if (isCache) {
          deleteKey = String(song.cacheKey || '');
          if (!deleteKey && song.id && String(song.id).indexOf('cache:') === 0) deleteKey = String(song.id).slice(6);
          if (!deleteKey) deleteKey = String(song.id || '');
          if (!deleteKey) return;
        } else {
          deletePath = String(song.localPath || '');
          if (!deletePath) return;
        }
        var queueInfo = getDeleteQueueInfo(pl, song);
        function sendRequest() {
          if (isCache) {
            return LB.api('/api/cache/audio/delete', {
              method: 'POST',
              body: { key: deleteKey, title: song.title || song.name || '', artist: song.artist || '' },
            });
          }
          return LB.api('/api/local/audio/delete', {
            method: 'POST',
            body: { path: deletePath },
          });
        }
        function onSuccess(res) {
          if (!res || res.ok === false) {
            showToast((res && res.error) || '删除失败', 'err');
            return;
          }
          $scope.$evalAsync(function () {
            if (Array.isArray(pl.tracks)) {
              var at = pl.tracks.indexOf(song);
              if (at < 0) at = Number(index);
              if (at >= 0 && pl.tracks[at] === song) pl.tracks.splice(at, 1);
              else pl.tracks = pl.tracks.filter(function (t) { return t !== song; });
            }
          });
          applyQueueDelete(queueInfo);
          lastNowKey = '';
          pollNow();
          showToast('已从本地删除', 'ok');
          if (isCache) {
            loadCacheTracks().then(function (tracks) {
              if (destroyed) return;
              $scope.$evalAsync(function () {
                pl.tracks = tracks;
                pl.loaded = true;
                pl.loading = false;
              });
            });
          } else {
            var localGroup = findGroup('local');
            if (localGroup) loadUserPlaylists(localGroup);
          }
        }
        function onFailure(err, retried) {
          var code = err && (err.code || (err.data && err.data.code));
          var message = err && (err.message || (err.data && err.data.error));
          if (!retried && queueInfo.isCurrent && code === 'DELETE_FAILED') {
            // 正在播放的本地文件被占用：先卸载当前音频释放文件句柄，再重试删除
            unloadCurrentHowl(window.threadPlayer);
            sendRequest().then(onSuccess, function (err2) {
              var tp = window.threadPlayer;
              if (tp && queueInfo.isCurrent && queueInfo.wasPlaying) {
                try {
                  if (tp.currentAudio) tp.currentAudio.howl = null;
                  tp.play(Number(tp.index));
                } catch (_) {}
              }
              showToast((err2 && (err2.message || (err2.data && err2.data.error))) || '删除失败', 'err');
            });
            return;
          }
          showToast(message || '删除失败', 'err');
        }
        sendRequest().then(onSuccess, function (err) { onFailure(err, false); });
      };

      vm.playSong = function (pl, song, index) {
        if (!pl || !song) return;
        var tracks = Array.isArray(pl.tracks) ? pl.tracks : [];
        if (!tracks.length) return;
        var targetIndex = Number(index);
        if (
          !isFinite(targetIndex) ||
          targetIndex < 0 ||
          targetIndex >= tracks.length ||
          tracks[targetIndex] !== song
        ) {
          targetIndex = tracks.findIndex(function (t) { return t && t.id === song.id; });
        }
        if (targetIndex < 0) targetIndex = 0;
        var listId = pl.listId;
        var listTitle = pl.title;
        var queue = tracks.map(function (t) {
          var copy = Object.assign({}, t);
          delete copy.howl;
          copy.disabled = false;
          copy.lb_list_id = listId;
          copy.lb_list_title = listTitle;
          return copy;
        });
        var picked = queue[targetIndex];
        if (!picked) return;
        saveLastList(listId, listTitle, queue);
        lastNowKey = '';
        $scope.$evalAsync(function () {
          vm.now = {
            title: picked.title || '',
            artist: picked.artist || '',
            cover: picked.img_url || (picked.lbCover && typeof LB !== 'undefined' && LB && typeof LB.coverUrl === 'function' ? LB.coverUrl(picked.lbCover) : ''),
            id: picked.id || '',
            playing: true,
            listId: listId,
            listTitle: listTitle,
            downloadable: !!getDownloadPayload(picked),
          };
        });
        function apply() {
          var tp = window.threadPlayer;
          if (!tp || typeof tp.setNewPlaylist !== 'function') return;
          tp.setNewPlaylist(queue);
          try { tp.play(targetIndex); } catch (_) {}
        }
        if (typeof LB !== 'undefined' && LB && typeof LB.runAsOwner === 'function') {
          LB.runAsOwner(apply);
        } else {
          apply();
        }
      };

      // -----------------------------------------------------------------------
      // 下载
      // -----------------------------------------------------------------------
      vm.downloadCurrent = function () {
        if (vm.downloadBusy) return;
        var track = getCurrentTrack();
        var payload = getDownloadPayload(track);
        if (!payload) return;
        if (!hasLB()) {
          showToast('下载失败：插件后端未就绪', 'err');
          return;
        }
        vm.downloadBusy = true;
        showToast('开始下载...', 'info', 1200);
        LB.api('/api/download', { method: 'POST', body: payload }).then(
          function (res) {
            $scope.$evalAsync(function () { vm.downloadBusy = false; });
            if (res && res.ok) {
              showToast('下载完成', 'ok');
            } else {
              showToast('下载失败：' + ((res && res.error) || '未知错误'), 'err');
            }
          },
          function (err) {
            $scope.$evalAsync(function () { vm.downloadBusy = false; });
            showToast('下载失败：' + ((err && (err.message || err.code)) || '网络错误'), 'err');
          }
        );
      };

      // -----------------------------------------------------------------------
      // 登录
      // -----------------------------------------------------------------------
      function applyAuthStatus(data) {
        if (!data || typeof data !== 'object' || destroyed) return;
        var changed = [];
        var next = {};
        ['netease', 'qq', 'qishui'].forEach(function (k) {
          var info = data[k] || {};
          var logged = !!(info.loggedIn || info.is_login);
          if (authInitialized && vm.auth[k].loggedIn !== logged) changed.push(k);
          next[k] = logged;
        });
        authInitialized = true;
        $scope.$evalAsync(function () {
          ['netease', 'qq', 'qishui'].forEach(function (k) {
            vm.auth[k].loggedIn = next[k];
            if (next[k]) vm.auth[k].busy = false;
          });
        });
        changed.forEach(function (k) {
          var g = findGroup(k);
          if (g) loadUserPlaylists(g);
        });
      }

      function refreshAuthStatus() {
        if (authInFlight || !hasLB() || destroyed) return Promise.resolve();
        authInFlight = true;
        return LB.api('/api/auth/status').then(
          function (data) {
            authInFlight = false;
            applyAuthStatus(data);
          },
          function () {
            authInFlight = false;
          }
        );
      }

      function stopFastAuthPoll() {
        if (fastAuthTimer) {
          clearInterval(fastAuthTimer);
          fastAuthTimer = 0;
        }
        var provider = fastAuthProvider;
        fastAuthProvider = '';
        fastAuthUntil = 0;
        if (provider && vm.auth[provider] && !destroyed) {
          $scope.$evalAsync(function () {
            if (vm.auth[provider]) vm.auth[provider].busy = false;
          });
        }
      }

      function startFastAuthPoll(provider) {
        fastAuthProvider = provider;
        fastAuthUntil = Date.now() + 120000;
        if (fastAuthTimer) clearInterval(fastAuthTimer);
        fastAuthTimer = setInterval(function () {
          if (destroyed || Date.now() > fastAuthUntil) {
            stopFastAuthPoll();
            return;
          }
          refreshAuthStatus().then(function () {
            if (fastAuthProvider && vm.auth[fastAuthProvider] && vm.auth[fastAuthProvider].loggedIn) {
              stopFastAuthPoll();
            }
          });
        }, 1500);
      }

      vm.toggleLogin = function ($event) {
        if ($event && typeof $event.stopPropagation === 'function') $event.stopPropagation();
        vm.loginOpen = !vm.loginOpen;
        if (vm.loginOpen) refreshAuthStatus();
      };

      // 汽水扫码登录：auth/open 返回 token，需要轮询 check 接口确认并落盘 cookie
      function stopQishuiCheck() {
        if (qishuiTimer) {
          clearInterval(qishuiTimer);
          qishuiTimer = 0;
        }
        qishuiToken = '';
      }

      function startQishuiCheck(token) {
        if (!token || !hasLB()) return;
        stopQishuiCheck();
        qishuiToken = String(token);
        var startedAt = Date.now();
        var checking = false;
        qishuiTimer = setInterval(function () {
          if (destroyed || Date.now() - startedAt > 300000) {
            stopQishuiCheck();
            stopFastAuthPoll();
            return;
          }
          if (checking) return;
          checking = true;
          LB.api('/api/qishui/login/check?token=' + encodeURIComponent(qishuiToken)).then(
            function (result) {
              checking = false;
              if (destroyed) return;
              if (result && result.loggedIn) {
                stopQishuiCheck();
                stopFastAuthPoll();
                refreshAuthStatus();
                return;
              }
              var status = String((result && result.status) || '');
              var code = Number((result && (result.errorCode || result.error_code)) || 0);
              if (code === 2 || status === 'expired' || status === 'reauth_required') {
                stopQishuiCheck();
                stopFastAuthPoll();
                showToast('二维码已过期，请重新点击登录', 'err');
              }
            },
            function (err) {
              checking = false;
              if (destroyed) return;
              var data = err && err.data;
              if (data && data.loggedIn) {
                stopQishuiCheck();
                stopFastAuthPoll();
                refreshAuthStatus();
              }
            }
          );
        }, 2000);
      }

      vm.openLogin = function (p) {
        if (!p || !p.key) return;
        var a = vm.auth[p.key];
        if (!a || a.busy) return;
        if (!hasLB()) {
          showToast('登录失败：插件后端未就绪', 'err');
          return;
        }
        a.busy = true;
        LB.api('/api/lb/auth/open', {
          method: 'POST',
          body: { provider: p.key, async: true },
        }).then(
          function (res) {
            if (res && res.ok === false) {
              $scope.$evalAsync(function () { a.busy = false; });
              showToast(
                '打开登录窗口失败：' + ((res && (res.message || res.error)) || '未知错误'),
                'err'
              );
              return;
            }
            if (p.key === 'qishui' && res && res.token) {
              startQishuiCheck(res.token);
            }
            startFastAuthPoll(p.key);
            refreshAuthStatus();
          },
          function (err) {
            $scope.$evalAsync(function () { a.busy = false; });
            showToast(
              '打开登录窗口失败：' + ((err && (err.message || err.code)) || '网络错误'),
              'err'
            );
          }
        );
      };

      // -----------------------------------------------------------------------
      // 对局事件规则（宿主 SDK events.rules.*；不可用时安静降级）
      // -----------------------------------------------------------------------
      function getHostSdk() {
        var sdk = window.lbPlugin;
        if (!sdk || typeof sdk.call !== 'function') return null;
        return sdk;
      }

      function waitSdkReady(sdk) {
        if (!sdk || !sdk.ready || typeof sdk.ready.then !== 'function') return Promise.resolve();
        return Promise.resolve(sdk.ready).catch(function () {});
      }

      function isEventsUnavailableCode(code) {
        return (
          code === 'EVENTS_UNAVAILABLE' ||
          code === 'PERMISSION_DENIED' ||
          code === 'PLUGIN_DISABLED' ||
          code === 'METHOD_NOT_FOUND' ||
          code === 'TIMEOUT' ||
          code === 'BACKEND_NOT_READY'
        );
      }

      function applyEventRules(list) {
        if (destroyed) return;
        var rules = Array.isArray(list) ? list.map(normalizeEventRule) : [];
        $scope.$evalAsync(function () {
          vm.eventRules = rules;
          vm.eventRulesAvailable = true;
          vm.eventRulesUnavailable = false;
          vm.eventRulesError = '';
          vm.eventRulesLoading = false;
        });
      }

      function markEventRulesUnavailable(err) {
        if (destroyed) return;
        var code = err && err.code;
        $scope.$evalAsync(function () {
          vm.eventRulesLoading = false;
          if (isEventsUnavailableCode(code)) {
            vm.eventRulesAvailable = false;
            vm.eventRulesUnavailable = true;
            vm.eventRulesError = '';
          } else {
            vm.eventRulesError = (err && (err.message || code)) || '规则加载失败';
          }
        });
      }

      function loadEventRules() {
        var sdk = getHostSdk();
        if (!sdk) {
          vm.eventRulesAvailable = false;
          vm.eventRulesUnavailable = true;
          vm.eventRulesLoading = false;
          return Promise.resolve();
        }
        if (vm.eventRulesLoading) return Promise.resolve();
        vm.eventRulesLoading = true;
        return waitSdkReady(sdk).then(function () {
          return sdk.call('events.rules.list', {});
        }).then(function (res) {
          applyEventRules(res && Array.isArray(res.rules) ? res.rules : []);
        }).catch(markEventRulesUnavailable);
      }

      function callRulesUpdate(rule, patch) {
        var sdk = getHostSdk();
        if (!sdk || !rule) return Promise.resolve({ ok: false, err: { code: 'SDK_UNAVAILABLE' } });
        return waitSdkReady(sdk).then(function () {
          return sdk.call('events.rules.update', Object.assign({ id: rule.id }, patch));
        }).then(function (res) {
          if (res && Array.isArray(res.rules)) applyEventRules(res.rules);
          else loadEventRules();
          return { ok: true };
        }).catch(function (err) {
          return { ok: false, err: err || {} };
        });
      }

      function bindEventsRulesListener() {
        var sdk = getHostSdk();
        if (!sdk || typeof sdk.on !== 'function') return;
        waitSdkReady(sdk).then(function () {
          if (destroyed || offRulesChanged) return;
          try {
            offRulesChanged = sdk.on('events.rules.changed', function (payload) {
              var list = payload && Array.isArray(payload.rules) ? payload.rules : null;
              if (!list) return;
              applyEventRules(list);
            });
          } catch (_) {}
        });
      }

      vm.eventLabel = function (event) {
        var key = String(event || '');
        return EVENT_LABELS[key] || key || '事件';
      };

      vm.hasRuleVolume = function (rule) {
        return !!(rule && rule.volume !== null && rule.volume !== undefined);
      };

      vm.eventRuleSummary = function (rule) {
        return describeEventRule(rule);
      };

      vm.ruleBadge = function (rule) {
        if (rule && rule.event) return vm.eventLabel(rule.event);
        return '快捷键';
      };

      vm.hasRuleShortcut = function (rule) {
        return !!(rule && rule.shortcut);
      };

      vm.ruleShortcutLabel = function (rule) {
        return formatShortcutLabel(rule && rule.shortcut);
      };

      vm.hasRulePauseInGame = function (rule) {
        if (!rule) return false;
        if (rule.capability === 'music.in-game-policy') return true;
        return !!(rule.params && Object.prototype.hasOwnProperty.call(rule.params, 'pauseInGame'));
      };

      vm.rulePauseInGame = function (rule) {
        return !(rule && rule.params && rule.params.pauseInGame === false);
      };

      vm.onEventPauseInGameToggle = function (rule) {
        if (!rule || !rule.id) return;
        var prev = rule.params && rule.params.pauseInGame;
        var next = !vm.rulePauseInGame(rule);
        var nextParams = Object.assign({}, rule.params || {}, { pauseInGame: next });
        rule.params = nextParams;
        callRulesUpdate(rule, { params: nextParams }).then(function (res) {
          if (res.ok) return;
          if (destroyed) return;
          $scope.$evalAsync(function () {
            rule.params = Object.assign({}, rule.params || {}, { pauseInGame: prev });
          });
          var code = res.err && res.err.code;
          if (isEventsUnavailableCode(code)) {
            $scope.$evalAsync(function () {
              vm.eventRulesAvailable = false;
              vm.eventRulesUnavailable = true;
              vm.eventRulesError = '';
            });
          } else {
            showToast('对局事件设置保存失败', 'err');
          }
        });
      };

      vm.toggleEventRule = function (rule) {
        if (!rule || !rule.id) return;
        var next = !rule.enabled;
        rule.enabled = next;
        callRulesUpdate(rule, { enabled: next }).then(function (res) {
          if (res.ok) return;
          if (destroyed) return;
          $scope.$evalAsync(function () { rule.enabled = !next; });
          var code = res.err && res.err.code;
          if (isEventsUnavailableCode(code)) {
            $scope.$evalAsync(function () {
              vm.eventRulesAvailable = false;
              vm.eventRulesUnavailable = true;
              vm.eventRulesError = '';
            });
          } else {
            showToast('对局事件设置保存失败', 'err');
          }
        });
      };

      vm.onEventVolumeChange = function (rule) {
        if (!rule || !rule.id) return;
        var v = Number(rule.volume);
        if (!isFinite(v)) return;
        v = Math.max(0, Math.min(100, Math.round(v)));
        rule.volume = v;
        if (eventRuleVolumeTimers[rule.id]) clearTimeout(eventRuleVolumeTimers[rule.id]);
        eventRuleVolumeTimers[rule.id] = setTimeout(function () {
          delete eventRuleVolumeTimers[rule.id];
          if (destroyed) return;
          var params = Object.assign({}, rule.params || {}, { volume: v });
          callRulesUpdate(rule, { params: params }).then(function (res) {
            if (res.ok) return;
            var code = res.err && res.err.code;
            if (!isEventsUnavailableCode(code)) showToast('音量保存失败', 'err');
            loadEventRules();
          });
        }, 220);
      };

      vm.resetEventRule = function (rule) {
        if (!rule || !rule.id) return;
        var sdk = getHostSdk();
        if (!sdk) return;
        waitSdkReady(sdk).then(function () {
          return sdk.call('events.rules.reset', { id: rule.id });
        }).then(function (res) {
          if (res && Array.isArray(res.rules)) applyEventRules(res.rules);
          else loadEventRules();
          showToast('已恢复默认', 'ok', 1400);
        }).catch(function (err) {
          var code = err && err.code;
          if (isEventsUnavailableCode(code)) markEventRulesUnavailable(err);
          else showToast('恢复默认失败', 'err');
        });
      };

      vm.toggleEvents = function () {
        vm.loginOpen = false;
        if (vm.view === 'events') {
          vm.view = 'playlist';
          return;
        }
        vm.view = 'events';
        loadEventRules();
      };

      // -----------------------------------------------------------------------
      // 背景设置
      // -----------------------------------------------------------------------
      function readBgSettings() {
        if (!hasLB()) return Promise.resolve();
        return LB.api('/api/lb/storage').then(
          function (payload) {
            var map = payload && (payload.data || payload);
            var raw = map && typeof map === 'object' ? map[BG_STORAGE_KEY] : null;
            if (typeof raw === 'string') {
              try { raw = JSON.parse(raw); } catch (_) { raw = null; }
            }
            var normalized = normalizeBgSettings(raw);
            if (destroyed) return;
            $scope.$evalAsync(function () {
              vm.bgSettings = normalized;
              syncBgPreview();
            });
          },
          function () {}
        );
      }

      function saveBgSettings(next, opts) {
        var normalized = normalizeBgSettings(next);
        var silent = !!(opts && opts.silent);
        if (destroyed) return Promise.resolve(normalized);
        $scope.$evalAsync(function () {
          vm.bgSettings = normalized;
          syncBgPreview();
        });
        if (!hasLB()) return Promise.resolve(normalized);
        return LB.api('/api/lb/storage', {
          method: 'POST',
          body: { key: BG_STORAGE_KEY, value: normalized },
        }).then(
          function () {
            if (!silent) showToast('背景设置已保存', 'ok', 1500);
          },
          function () {
            showToast('背景设置保存失败', 'err');
          }
        );
      }

      var BG_RANGE_KEYS = {
        lbBgX: { key: 'lyricsOffsetX', min: 10, max: 90, round: true },
        lbBgY: { key: 'lyricsOffsetY', min: 20, max: 85, round: true },
        lbBgIntensity: { key: 'intensity', min: 0.4, max: 1.6, round: false },
        lbBgParticles: { key: 'particleCount', min: 0, max: 120, round: true },
        lbBgOpacity: { key: 'lyricsOpacity', min: 0.15, max: 0.9, round: false },
        lbBgScale: { key: 'lyricsScale', min: 0.75, max: 1.35, round: false },
      };

      function syncBgPreview() {
        var s = vm.bgSettings || {};
        var lyricEl = document.getElementById('lbBgPreviewLyrics');
        if (lyricEl) {
          lyricEl.style.left = (Number(s.lyricsOffsetX) || 50) + '%';
          lyricEl.style.top = (Number(s.lyricsOffsetY) || 58) + '%';
          lyricEl.style.opacity = String(Math.max(0.3, Math.min(1, Number(s.lyricsOpacity) || 0.42)));
          lyricEl.style.fontSize = (16 * (Number(s.lyricsScale) || 1)).toFixed(1) + 'px';
          lyricEl.style.display = s.lyricsEnabled === false ? 'none' : '';
        }
        Object.keys(BG_RANGE_KEYS).forEach(function (id) {
          var el = document.getElementById(id);
          var def = BG_RANGE_KEYS[id];
          if (!el) return;
          var v = Number(s[def.key]);
          if (!isFinite(v)) return;
          el.value = String(def.round ? Math.round(v) : v);
        });
      }

      function scheduleBgSave() {
        if (bgSaveTimer) return;
        bgSaveTimer = setTimeout(function () {
          bgSaveTimer = 0;
          saveBgSettings(vm.bgSettings, { silent: true });
        }, 140);
      }

      function applyBgDrag(evt) {
        if (!bgDrag || !bgDrag.wrap) return;
        var rect = bgDrag.wrap.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        var x = Math.round(Math.max(10, Math.min(90, ((evt.clientX - rect.left) / rect.width) * 100)));
        var y = Math.round(Math.max(20, Math.min(85, ((evt.clientY - rect.top) / rect.height) * 100)));
        vm.bgSettings = Object.assign({}, vm.bgSettings, { lyricsOffsetX: x, lyricsOffsetY: y });
        syncBgPreview();
        $scope.$evalAsync(function () { syncBgPreview(); });
        scheduleBgSave();
      }

      function onBgPointerDown(evt) {
        var t = evt && evt.target;
        var wrap = t && typeof t.closest === 'function' ? t.closest('#lbBgPreview') : null;
        if (!wrap) return;
        if (evt.button !== undefined && evt.button !== 0) return;
        bgDrag = { wrap: wrap, pointerId: evt.pointerId };
        try { wrap.setPointerCapture(evt.pointerId); } catch (_) {}
        wrap.classList.add('is-dragging');
        applyBgDrag(evt);
        if (typeof evt.preventDefault === 'function') evt.preventDefault();
      }

      function onBgPointerMove(evt) {
        if (!bgDrag) return;
        applyBgDrag(evt);
      }

      function onBgPointerUp(evt) {
        if (!bgDrag) return;
        var wrap = bgDrag.wrap;
        try { if (evt && wrap) wrap.releasePointerCapture(evt.pointerId); } catch (_) {}
        if (wrap) wrap.classList.remove('is-dragging');
        bgDrag = null;
        if (bgSaveTimer) {
          clearTimeout(bgSaveTimer);
          bgSaveTimer = 0;
        }
        saveBgSettings(vm.bgSettings, { silent: true });
      }

      function onBgRangeInput(evt) {
        var t = evt && evt.target;
        if (!t || !t.id) return;
        var def = BG_RANGE_KEYS[t.id];
        if (!def) return;
        var v = Number(t.value);
        if (!isFinite(v)) return;
        v = Math.max(def.min, Math.min(def.max, def.round ? Math.round(v) : v));
        var patch = {};
        patch[def.key] = v;
        vm.bgSettings = Object.assign({}, vm.bgSettings, patch);
        syncBgPreview();
        $scope.$evalAsync(function () { syncBgPreview(); });
        scheduleBgSave();
      }

      function onBgRangeChange(evt) {
        var t = evt && evt.target;
        if (!t || !BG_RANGE_KEYS[t.id]) return;
        if (bgSaveTimer) {
          clearTimeout(bgSaveTimer);
          bgSaveTimer = 0;
        }
        saveBgSettings(vm.bgSettings, { silent: true });
      }

      function loadPresets() {
        function fallback() {
          return DEFAULT_PRESETS.map(function (p) { return Object.assign({}, p); });
        }
        var fetcher = null;
        try {
          fetcher = window.fetch('../light/presets/manifest.json', { cache: 'no-store' });
        } catch (_) {
          fetcher = null;
        }
        if (!fetcher || typeof fetcher.then !== 'function') {
          return Promise.resolve(fallback());
        }
        return fetcher
          .then(function (res) {
            if (!res || !res.ok) throw new Error('manifest');
            return res.json();
          })
          .then(function (list) {
            var arr = Array.isArray(list) ? list : [];
            var presets = arr
              .filter(function (p) { return p && p.id; })
              .map(function (p) {
                return {
                  id: String(p.id),
                  name: p.name || String(p.id),
                  description: p.description || '',
                };
              });
            return presets.length ? presets : fallback();
          })
          .catch(function () { return fallback(); });
      }

      vm.toggleBg = function () {
        vm.loginOpen = false;
        if (vm.view === 'bg') {
          vm.view = 'playlist';
          return;
        }
        vm.view = 'bg';
        setTimeout(function () {
          if (!destroyed) syncBgPreview();
        }, 0);
        if (!bgLoaded) {
          bgLoaded = true;
          Promise.all([readBgSettings(), loadPresets()]).then(function (res) {
            var presets = res && res[1];
            if (destroyed || !Array.isArray(presets)) return;
            $scope.$evalAsync(function () {
              vm.presets = presets;
            });
          });
        } else {
          readBgSettings();
        }
      };

      vm.selectPreset = function (p) {
        if (!p || !p.id) return;
        var next = Object.assign({}, vm.bgSettings, { presetId: String(p.id) });
        saveBgSettings(next);
      };

      vm.toggleLyrics = function () {
        var next = Object.assign({}, vm.bgSettings, {
          lyricsEnabled: !vm.bgSettings.lyricsEnabled,
        });
        saveBgSettings(next);
      };

      vm.toggleTranslation = function () {
        var next = Object.assign({}, vm.bgSettings, {
          showTranslation: !vm.bgSettings.showTranslation,
        });
        saveBgSettings(next);
      };

      // -----------------------------------------------------------------------
      // 事件 / 定时器 / 生命周期
      // -----------------------------------------------------------------------
      function onDocumentClick(e) {
        if (!vm.loginOpen || destroyed) return;
        var t = e && e.target;
        if (t && typeof t.closest === 'function' && (t.closest('.lb-login-pop') || t.closest('.lb-btn-login'))) {
          return;
        }
        $scope.$evalAsync(function () {
          vm.loginOpen = false;
        });
      }

      function cleanup() {
        destroyed = true;
        if (nowTimer) { clearInterval(nowTimer); nowTimer = 0; }
        if (authTimer) { clearInterval(authTimer); authTimer = 0; }
        if (fastAuthTimer) { clearInterval(fastAuthTimer); fastAuthTimer = 0; }
        if (qishuiTimer) { clearInterval(qishuiTimer); qishuiTimer = 0; }
        if (toastTimer) { clearTimeout(toastTimer); toastTimer = 0; }
        if (bgSaveTimer) { clearTimeout(bgSaveTimer); bgSaveTimer = 0; }
        bgDrag = null;
        document.removeEventListener('pointerdown', onBgPointerDown);
        document.removeEventListener('pointermove', onBgPointerMove);
        document.removeEventListener('pointerup', onBgPointerUp);
        document.removeEventListener('pointercancel', onBgPointerUp);
        document.removeEventListener('input', onBgRangeInput);
        document.removeEventListener('change', onBgRangeChange);
        if (typeof offBackendEvent === 'function') {
          try { offBackendEvent(); } catch (_) {}
          offBackendEvent = null;
        }
        if (typeof offRulesChanged === 'function') {
          try { offRulesChanged(); } catch (_) {}
          offRulesChanged = null;
        }
        Object.keys(eventRuleVolumeTimers).forEach(function (k) {
          clearTimeout(eventRuleVolumeTimers[k]);
          delete eventRuleVolumeTimers[k];
        });
        document.removeEventListener('click', onDocumentClick);
      }

      $scope.$on('$destroy', cleanup);

      vm.init = function () {
        if (initialized) return;
        initialized = true;
        if (!isPanelSurface()) return;
        vm.isPanel = true;
        try {
          vm.isQueueMode = new URLSearchParams(window.location.search).get('mode') === 'queue';
        } catch (_) {
          vm.isQueueMode = false;
        }
        if (vm.isQueueMode) {
          pollQueue();
          nowTimer = setInterval(pollQueue, 300);
          return;
        }
        vm.groups = [
          createGroup('netease', '网易云音乐', '网', 'lb-p-netease', false),
          createGroup('qq', 'QQ音乐', 'Q', 'lb-p-qq', true),
          createGroup('qishui', '汽水音乐', '汽', 'lb-p-qishui', true),
          createGroup('local', '本地', '本', 'lb-p-local', false),
        ];
        document.addEventListener('click', onDocumentClick);
        document.addEventListener('pointerdown', onBgPointerDown);
        document.addEventListener('pointermove', onBgPointerMove);
        document.addEventListener('pointerup', onBgPointerUp);
        document.addEventListener('pointercancel', onBgPointerUp);
        document.addEventListener('input', onBgRangeInput);
        document.addEventListener('change', onBgRangeChange);
        if (typeof LB.onBackendEvent === 'function') {
          offBackendEvent = LB.onBackendEvent(function (evt) {
            if (!evt || typeof evt !== 'object') return;
            if (evt.channel === 'auth.login' || evt.channel === 'auth.changed') {
              refreshAuthStatus();
            }
          });
        }
        vm.groups.forEach(function (g) { loadUserPlaylists(g); });
        refreshAuthStatus();
        pollNow();
        nowTimer = setInterval(pollNow, 500);
        authTimer = setInterval(refreshAuthStatus, 3000);
        bindEventsRulesListener();
      };
    },
  ]);
})();
