/* eslint-disable no-param-reassign */
/* eslint-disable no-shadow */
/* eslint-disable import/no-unresolved */
/* eslint-disable global-require */
/* global angular notyf i18next MediaService l1Player hotkeys GithubClient isElectron getLocalStorageValue getPlayer getPlayerAsync addPlayerListener smoothScrollTo lastfm */

function getCSSStringFromSetting(setting) {
  let { backgroundAlpha } = setting;
  if (backgroundAlpha === 0) {
    // NOTE: background alpha 0 results total transparent
    // which will cause mouse leave event not trigger
    // correct in windows platform for lyic window if disable
    // hardware accelerate
    backgroundAlpha = 0.01;
  }
  return `div.content.lyric-content{
      font-size: ${setting.fontSize}px;
      color: ${setting.color};
      background: rgba(36, 36, 36, ${backgroundAlpha});
    }
    div.content.lyric-content span.contentTrans {
      font-size: ${setting.fontSize - 4}px;
    }
    `;
}

function useModernTheme() {
  const defaultTheme = localStorage.getObject('theme');
  return defaultTheme === 'white2' || defaultTheme === 'black2';
}

function getSafeIndex(index, length) {
  if (index < 0) {
    const r = index % length;
    if (r < 0) {
      return length + (index % length);
    }
    return r;
  }
  if (index > length - 1) {
    return index % length;
  }
  return index;
}

function formatSecond(posSec) {
  return `${Math.floor(posSec / 60)}:${`0${posSec % 60}`.slice(-2)}`;
}

angular.module('listenone').controller('PlayController', [
  '$scope',
  '$timeout',
  '$log',
  '$anchorScroll',
  '$location',
  '$rootScope',
  ($scope, $timeout, $log, $anchorScroll, $location, $rootScope) => {
    $scope.menuHidden = true;
    $scope.volume = l1Player.status.volume;
    $scope.mute = l1Player.status.muted;
    $scope.settings = {
      playmode: 0,
      nowplaying_track_id: -1,
    };
    $scope.lyricArray = [];
    $scope.lyricLineNumber = -1;
    $scope.lastTrackId = null;

    $scope.enableGloablShortcut = false;
    $scope.isChrome = !isElectron();
    $scope.isMac = false;

    $scope.currentDuration = '0:00';
    $scope.currentDurationSeconds = 0;
    $scope.currentPosition = '0:00';

    $scope.currentIndex = 0;
    $scope.playlist = [];
    $scope.staged_playlist = [];
    $scope.getSongIdByIndex = (index) => {
      const songId =
        $scope.playlist[getSafeIndex(index, $scope.playlist.length)].id;
      return `${songId}_${index}`;
    };

    $scope.refreshStage = () => {
      if ($scope.playlist === undefined) {
        return;
      }
      const STAGED_LENGTH = 5;
      let i = $scope.currentIndex - 2;
      $scope.staged_playlist = [];
      while ($scope.staged_playlist.length < STAGED_LENGTH) {
        const song = $scope.playlist[getSafeIndex(i, $scope.playlist.length)];
        if (!song) {
          break;
        }
        $scope.staged_playlist.push({ ...song, stageId: `${song.id}_${i}` });
        i += 1;
      }
    };

    if (!$scope.isChrome) {
      // eslint-disable-next-line no-undef
      $scope.isMac = process.platform === 'darwin';
    }

    function switchMode(mode) {
      // playmode 0:loop 1:shuffle 2:repeat one
      switch (mode) {
        case 0:
          l1Player.setLoopMode('all');
          break;
        case 1:
          l1Player.setLoopMode('shuffle');
          break;
        case 2:
          l1Player.setLoopMode('one');
          break;
        default:
      }
    }

    $scope.loadLocalSettings = () => {
      const defaultSettings = {
        playmode: 0,
        nowplaying_track_id: -1,
        volume: 90,
      };
      const localSettings = localStorage.getObject('player-settings');
      if (localSettings === null) {
        $scope.settings = defaultSettings;
        $scope.saveLocalSettings();
      } else {
        $scope.settings = localSettings;
      }
      // apply settings
      switchMode($scope.settings.playmode);

      $scope.volume = $scope.settings.volume;
      if ($scope.volume === null || $scope.volume === undefined) {
        $scope.volume = 90;
        $scope.saveLocalSettings();
      }
      l1Player.setVolume($scope.volume);
      $scope.enableGlobalShortCut = localStorage.getObject(
        'enable_global_shortcut'
      );
      $scope.enableLyricFloatingWindow = localStorage.getObject(
        'enable_lyric_floating_window'
      );
      $scope.enableLyricTranslation = localStorage.getObject(
        'enable_lyric_translation'
      );
      $scope.enableLyricFloatingWindowTranslation = localStorage.getObject(
        'enable_lyric_floating_window_translation'
      );
      $scope.enableAutoChooseSource = getLocalStorageValue(
        'enable_auto_choose_source',
        true
      );
      $scope.autoChooseSourceList = getLocalStorageValue(
        'auto_choose_source_list',
        ['qishui', 'qq']
      );
      $scope.enableStopWhenClose =
        isElectron() || getLocalStorageValue('enable_stop_when_close', true);
      $scope.enableNowplayingCoverBackground = getLocalStorageValue(
        'enable_nowplaying_cover_background',
        false
      );
      $scope.enableNowplayingBitrate = getLocalStorageValue(
        'enable_nowplaying_bitrate',
        false
      );
      $scope.enableNowplayingPlatform = getLocalStorageValue(
        'enable_nowplaying_platform',
        false
      );

      const defaultFloatWindowSetting = {
        fontSize: 20,
        color: '#ffffff',
        backgroundAlpha: 0.2,
      };

      $scope.floatWindowSetting = getLocalStorageValue(
        'float_window_setting',
        defaultFloatWindowSetting
      );

      $scope.applyGlobalShortcut();
      $scope.openLyricFloatingWindow();
      if (isWidgetSurface()) $scope.loadBgLyricsSetting();
    };

    // 全局快捷键（插件 iframe 内不提供）
    $scope.applyGlobalShortcut = (toggle) => {};

    $scope.openLyricFloatingWindow = (toggle) => {};

    $scope.saveLocalSettings = () => {
      localStorage.setObject('player-settings', $scope.settings);
    };

    $scope.changePlaymode = () => {
      const playmodeCount = 3;
      $scope.settings.playmode = ($scope.settings.playmode + 1) % playmodeCount;
      switchMode($scope.settings.playmode);
      $scope.saveLocalSettings();
    };

    $rootScope.openGithubAuth = GithubClient.github.openAuthUrl;
    $rootScope.GithubLogout = () => {
      GithubClient.github.logout();
      $scope.$evalAsync(() => {
        $scope.githubStatus = 0;
        $scope.githubStatusText = GithubClient.github.getStatusText();
      });
    };
    $rootScope.updateGithubStatus = () => {
      GithubClient.github.updateStatus((data) => {
        $scope.$evalAsync(() => {
          $scope.githubStatus = data;
          $scope.githubStatusText = GithubClient.github.getStatusText();
        });
      });
    };

    const BG_STORAGE_KEY = 'lb-light-bg:settings';
    function isWidgetSurface() {
      return (
        document.documentElement.getAttribute('data-lb-surface') === 'widget' ||
        (window.LB && window.LB.surface === 'widget')
      );
    }
    function readBgSettingsFromBackend() {
      if (typeof LB === 'undefined' || !LB || typeof LB.api !== 'function') {
        return Promise.reject(new Error('插件后端未就绪'));
      }
      return LB.api('/api/lb/storage').then((payload) => {
        const map = payload && (payload.data || payload);
        let raw = map && typeof map === 'object' ? map[BG_STORAGE_KEY] : null;
        if (typeof raw === 'string') {
          try { raw = JSON.parse(raw); } catch (_) { raw = null; }
        }
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      });
    }
    function applyBgLyricsSetting(settings) {
      const enabled = settings && typeof settings.lyricsEnabled === 'boolean' ? settings.lyricsEnabled : true;
      $scope.$evalAsync(() => {
        $scope.bgLyricsEnabled = enabled;
      });
    }
    $scope.bgLyricsEnabled = true;
    $scope.lbLyricsBusy = false;
    $scope.loadBgLyricsSetting = () => {
      if (!isWidgetSurface()) return;
      readBgSettingsFromBackend().then(applyBgLyricsSetting).catch(() => {});
    };
    $scope.toggleBgLyrics = () => {
      if (!isWidgetSurface() || $scope.lbLyricsBusy) return;
      if (typeof LB === 'undefined' || !LB || typeof LB.api !== 'function') {
        notyf.warning('背景歌词开关失败：插件后端未就绪');
        return;
      }
      $scope.lbLyricsBusy = true;
      readBgSettingsFromBackend()
        .catch(() => ({ lyricsEnabled: $scope.bgLyricsEnabled }))
        .then((current) => {
          const currentEnabled =
            current && typeof current.lyricsEnabled === 'boolean'
              ? current.lyricsEnabled
              : $scope.bgLyricsEnabled !== false;
          const next = Object.assign({}, current || {}, { lyricsEnabled: !currentEnabled });
          $scope.$evalAsync(() => {
            $scope.bgLyricsEnabled = !!next.lyricsEnabled;
          });
          return LB.api('/api/lb/storage', {
            method: 'POST',
            body: { key: BG_STORAGE_KEY, value: next },
          }).then(
            () => {
              $scope.$evalAsync(() => {
                $scope.lbLyricsBusy = false;
              });
            },
            () => {
              $scope.$evalAsync(() => {
                $scope.lbLyricsBusy = false;
                $scope.bgLyricsEnabled = !next.lyricsEnabled;
              });
              notyf.warning('背景歌词开关保存失败');
            }
          );
        })
        .catch(() => {
          $scope.$evalAsync(() => {
            $scope.lbLyricsBusy = false;
          });
          notyf.warning('背景歌词开关失败');
        });
    };

    $scope.togglePlaylist = () => {
      const isWidget =
        document.documentElement.getAttribute('data-lb-surface') === 'widget' ||
        (window.LB && window.LB.surface === 'widget');
      if (isWidget) {
        // widget 的“播放列表”按钮：打开当前播放列表面板（不是完整设置面板）
        try {
          if (
            window.lbPlugin &&
            window.lbPlugin.panel &&
            typeof window.lbPlugin.panel.open === 'function'
          ) {
            window.lbPlugin.panel.open('playlist');
          }
        } catch (e) {
          // 预览环境可能没有宿主 SDK，忽略
        }
        return;
      }
      const anchor = `song${l1Player.status.playing.id}`;
      $scope.menuHidden = !$scope.menuHidden;
      if (!$scope.menuHidden) {
        $anchorScroll(anchor);
      }
    };

    $scope.toggleMuteStatus = () => {
      // mute function is indeed toggle mute status.
      l1Player.toggleMute();
    };

    $scope.myProgress = 0;
    $scope.changingProgress = false;

    // 轻量“无法播放”小提示：半透明灰底白字，约 1 秒后自动消失，重复触发不叠加
    let unplayableToastEl = null;
    let unplayableToastHideTimer = null;
    let unplayableToastRemoveTimer = null;
    function showUnplayableToast() {
      if (!document.body) return;
      if (!unplayableToastEl || !unplayableToastEl.parentNode) {
        unplayableToastEl = document.createElement('div');
        unplayableToastEl.className = 'lb-unplayable-toast';
        unplayableToastEl.textContent = '无法播放';
        document.body.appendChild(unplayableToastEl);
      }
      unplayableToastEl.classList.add('lb-show');
      if (unplayableToastHideTimer) clearTimeout(unplayableToastHideTimer);
      if (unplayableToastRemoveTimer) clearTimeout(unplayableToastRemoveTimer);
      // 800ms 开始淡出（180ms 过渡），1000ms 移除，总展示约 1 秒
      unplayableToastHideTimer = setTimeout(() => {
        if (unplayableToastEl) unplayableToastEl.classList.remove('lb-show');
      }, 800);
      unplayableToastRemoveTimer = setTimeout(() => {
        if (unplayableToastEl && unplayableToastEl.parentNode) {
          unplayableToastEl.parentNode.removeChild(unplayableToastEl);
        }
        unplayableToastEl = null;
        unplayableToastHideTimer = null;
        unplayableToastRemoveTimer = null;
      }, 1000);
    }

    $scope.copyrightNotice = () => {
      showUnplayableToast();
    };
    $scope.failAllNotice = () => {
      showUnplayableToast();
    };

    // 下载当前曲目（仅平台曲目 netease/qq/qishui；本地曲与缓存曲不显示按钮）
    function getDownloadPayload(track) {
      if (!track || typeof track !== 'object') return null;
      const rawTrackId = String(track.id || '');
      let provider = '';
      let songId = '';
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
      const payload = {
        provider,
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

    $scope.isDownloadable = () => !!getDownloadPayload($scope.currentPlaying);
    $scope.downloadBusy = false;
    $scope.downloadCurrent = () => {
      const payload = getDownloadPayload($scope.currentPlaying);
      if (!payload || $scope.downloadBusy) return;
      if (typeof LB === 'undefined' || !LB || typeof LB.api !== 'function') {
        notyf.warning('下载失败：插件后端未就绪');
        return;
      }
      $scope.downloadBusy = true;
      notyf.info('开始下载...');
      LB.api('/api/download', { method: 'POST', body: payload }).then(
        (res) => {
          $scope.$evalAsync(() => {
            $scope.downloadBusy = false;
          });
          if (res && res.ok) {
            const savedPath = res.path || res.file || '';
            notyf.success(`下载完成${savedPath ? `：${savedPath}` : ''}`);
          } else {
            notyf.warning(
              `下载失败：${(res && res.error) || '未知错误'}`
            );
          }
        },
        (err) => {
          $scope.$evalAsync(() => {
            $scope.downloadBusy = false;
          });
          notyf.warning(
            `下载失败：${(err && (err.message || err.code)) || '网络错误'}`
          );
        }
      );
    };

    $rootScope.$on('dragbar:myprogress', (event, data) => {
      $scope.$evalAsync(() => {
        // should use apply to force refresh ui
        $scope.myProgress = data;

        const posSec = Math.floor(
          ($scope.currentDurationSeconds * $scope.myProgress) / 100
        );
        const posStr = formatSecond(posSec);

        $scope.currentPosition = posStr;
      });
    });

    $rootScope.$on('dragbar:changing_progress', (event, data) => {
      $scope.$evalAsync(() => {
        // should use apply to force refresh ui
        $scope.changingProgress = data;
      });
    });

    function parseLyric(lyric, tlyric) {
      const lines = lyric.split('\n');
      let result = [];
      const timeResult = [];

      if (typeof tlyric !== 'string') {
        tlyric = '';
      }
      const linesTrans = tlyric.split('\n');
      const resultTrans = [];
      const timeResultTrans = [];
      if (tlyric === '') {
        linesTrans.splice(0);
      }

      function rightPadding(str, length, padChar) {
        const newstr = str + new Array(length - str.length + 1).join(padChar);
        return newstr;
      }

      const process =
        (result, timeResult, translationFlag) => (line, index) => {
          const tagReg = /\[\D*:([^\]]+)\]/g;
          const tagRegResult = tagReg.exec(line);
          if (tagRegResult) {
            const lyricObject = {};
            lyricObject.seconds = 0;
            [lyricObject.content] = tagRegResult;
            result.push(lyricObject);
            return;
          }

          const timeReg = /\[(\d{2,})\:(\d{2})(?:\.(\d{1,3}))?\]/g; // eslint-disable-line no-useless-escape

          let timeRegResult = null;
          // eslint-disable-next-line no-cond-assign
          while ((timeRegResult = timeReg.exec(line)) !== null) {
            const htmlUnescapes = {
              '&amp;': '&',
              '&lt;': '<',
              '&gt;': '>',
              '&quot;': '"',
              '&#39;': "'",
              '&apos;': "'",
            };
            timeResult.push({
              content: line
                .replace(/\[(\d{2,}):(\d{2})(?:\.(\d{1,3}))?\]/g, '')
                .replace(
                  /&(?:amp|lt|gt|quot|#39|apos);/g,
                  (match) => htmlUnescapes[match]
                ),
              seconds:
                parseInt(timeRegResult[1], 10) * 60 * 1000 + // min
                parseInt(timeRegResult[2], 10) * 1000 + // sec
                (timeRegResult[3]
                  ? parseInt(rightPadding(timeRegResult[3], 3, '0'), 10)
                  : 0), // microsec
              translationFlag,
              index,
            });
          }
        };

      lines.forEach(process(result, timeResult, false));
      linesTrans.forEach(process(resultTrans, timeResultTrans, true));

      // sort time line
      result = timeResult.concat(timeResultTrans).sort((a, b) => {
        const keyA = a.seconds;
        const keyB = b.seconds;

        // Compare the 2 dates
        if (keyA < keyB) return -1;
        if (keyA > keyB) return 1;
        if (a.translationFlag !== b.translationFlag) {
          if (a.translationFlag === false) {
            return -1;
          }
          return 1;
        }
        if (a.index < b.index) return -1;
        if (a.index > b.index) return 1;
        return 0;
      });
      // disable tag info, because music provider always write
      // tag info in lyric timeline.
      // result.push.apply(result, timeResult);
      // result = timeResult; // executed up there

      for (let i = 0; i < result.length; i += 1) {
        result[i].lineNumber = i;
      }

      return result;
    }
    const mode = 'front';

    getPlayer(mode).setMode(mode);

    addPlayerListener(mode, (msg, sender, sendResponse) => {
      if (
        typeof msg.type === 'string' &&
        msg.type.split(':')[0] === 'BG_PLAYER'
      ) {
        switch (msg.type.split(':').slice(1).join('')) {
          case 'READY': {
            break;
          }
          case 'PLAY_FAILED': {
            showUnplayableToast();
            break;
          }

          case 'VOLUME': {
            $scope.$evalAsync(() => {
              $scope.volume = msg.data;
            });
            break;
          }

          case 'FRAME_UPDATE': {
            // 'currentTrack:position'
            // update lyric position
            if (!l1Player.status.playing.id) break;
            const currentSeconds = msg.data.pos;
            let lastObject = null;
            let lastObjectTrans = null;
            $scope.lyricArray.forEach((lyric) => {
              if (currentSeconds >= lyric.seconds / 1000) {
                if (lyric.translationFlag !== true) {
                  lastObject = lyric;
                } else {
                  lastObjectTrans = lyric;
                }
              }
            });
            if (
              lastObject &&
              lastObject.lineNumber !== $scope.lyricLineNumber
            ) {
              const lineElement = document.querySelector(
                `.playsong-detail .detail-songinfo .lyric p[data-line="${lastObject.lineNumber}"]`
              );

              let windowHeight = document.querySelector(
                '.playsong-detail .detail-songinfo .lyric'
              ).offsetHeight;
              if (useModernTheme()) {
                windowHeight =
                  document.querySelector('body').offsetHeight - 100;
              }

              const adjustOffset = 30;
              const offset =
                lineElement.offsetTop - windowHeight / 2 + adjustOffset;
              smoothScrollTo(document.querySelector('.lyric'), offset, 500);
              $scope.lyricLineNumber = lastObject.lineNumber;
              if (
                lastObjectTrans &&
                lastObjectTrans.lineNumber !== $scope.lyricLineNumberTrans
              ) {
                $scope.lyricLineNumberTrans = lastObjectTrans.lineNumber;
              }
            }

            // 'currentTrack:duration'
            (() => {
              const durationSec = Math.floor(msg.data.duration);
              const durationStr = `${Math.floor(durationSec / 60)}:${`0${
                durationSec % 60
              }`.substr(-2)}`;
              if (
                msg.data.duration === 0 ||
                $scope.currentDuration === durationStr
              ) {
                return;
              }
              $scope.$evalAsync(() => {
                $scope.currentDuration = durationStr;
                $scope.currentDurationSeconds = msg.data.duration;
              });
            })();

            // 'track:progress'
            if ($scope.changingProgress === false) {
              $scope.$evalAsync(() => {
                if (msg.data.duration === 0) {
                  $scope.myProgress = 0;
                } else {
                  $scope.myProgress = (msg.data.pos / msg.data.duration) * 100;
                }
                const posSec = Math.floor(msg.data.pos);
                const posStr = formatSecond(posSec);
                $scope.currentPosition = posStr;
              });
            }
            break;
          }

          case 'LOAD': {
            const loadedTrack = msg.data && msg.data.currentPlaying;
            const playlistInfo = (msg.data && msg.data.playlist) || {};
            const { length, index } = playlistInfo;

            if (useModernTheme()) {
              $scope.$evalAsync(() => {
                $scope.currentIndex = index;
                $scope.refreshStage(index, length);
              });
              const rotatemark = document.getElementById('rotatemark');
              const circlmark = document.getElementById('circlmark');
              if (rotatemark !== null && circlmark !== null) {
                circlmark.classList.add('circlmark');
                rotatemark.classList.add('rotatemark');
                circlmark.addEventListener('animationend', () => {
                  circlmark.classList.remove('circlmark');
                });
                rotatemark.addEventListener('animationend', () => {
                  rotatemark.classList.remove('rotatemark');
                });
              }
            }

            if (!loadedTrack || loadedTrack.id === undefined) {
              $scope.$evalAsync(() => {
                $scope.currentPlaying = loadedTrack;
              });
              break;
            }
            $scope.$evalAsync(() => {
              $scope.currentPlaying = loadedTrack;
              const src = String(loadedTrack.source || loadedTrack.provider || '');
              if (src === 'local') loadedTrack.platformText = '本地';
              else if (src === 'cache') loadedTrack.platformText = '缓存';
              else loadedTrack.platformText = i18next.t(loadedTrack.platform);
              $scope.myProgress = 0;
              $scope.currentPosition = '0:00';
              const metaDurSec = Math.floor(
                (Number(loadedTrack.duration) || 0) / 1000
              );
              $scope.currentDuration = formatSecond(metaDurSec);
              $scope.currentDurationSeconds = metaDurSec;
            });
            if ($scope.lastTrackId === loadedTrack.id) {
              break;
            }
            const current = localStorage.getObject('player-settings') || {};
            current.nowplaying_track_id = loadedTrack.id;
            localStorage.setObject('player-settings', current);
            // update lyric
            $scope.$evalAsync(() => {
              $scope.lyricArray = [];
              $scope.lyricLineNumber = -1;
              $scope.lyricLineNumberTrans = -1;
              $rootScope.page_title = {
                title: loadedTrack.title,
                artist: loadedTrack.artist,
                status: 'playing',
              };
            });
            smoothScrollTo(document.querySelector('.lyric'), 0, 300);
            const track = loadedTrack;
            const loadedSource = String(
              loadedTrack.source || loadedTrack.provider || ''
            );
            const isLocalOrCache =
              loadedSource === 'local' ||
              loadedSource === 'cache' ||
              String(loadedTrack.id || '').indexOf('local:') === 0 ||
              String(loadedTrack.id || '').indexOf('cache:') === 0;
            if (isLocalOrCache) {
              $scope.lastTrackId = loadedTrack.id;
              break;
            }
            if (lastfm.isAuthorized()) {
              lastfm.sendNowPlaying(track.title, track.artist, () => {});
            }
            MediaService.getLyric(
              loadedTrack.id,
              loadedTrack.album_id,
              track.lyric_url,
              track.tlyric_url
            ).success((res) => {
              const { lyric, tlyric } = res || {};
              if (!lyric) {
                return;
              }
              $scope.$evalAsync(() => {
                $scope.lyricArray = parseLyric(lyric, tlyric);
              });
            });
            $scope.lastTrackId = loadedTrack.id;
            break;
          }

          case 'MUTE': {
            // 'music:mute'
            $scope.$evalAsync(() => {
              $scope.mute = msg.data;
            });
            break;
          }

          case 'PLAYLIST': {
            // 'player:playlist'
            $scope.$evalAsync(() => {
              $scope.playlist = msg.data;
              $scope.refreshStage();
              localStorage.setObject('current-playing', msg.data);
            });

            break;
          }

          case 'PLAY_STATE': {
            // 'music:isPlaying'
            $scope.$evalAsync(() => {
              $scope.isPlaying = !!msg.data.isPlaying;
              let title = 'Listen 1';
              if ($rootScope.page_title !== undefined) {
                title = '';
                if (msg.data.isPlaying) {
                  $rootScope.page_title.status = 'playing';
                } else {
                  $rootScope.page_title.status = 'paused';
                }
                if ($rootScope.page_title.status !== '') {
                  if ($rootScope.page_title.status === 'playing') {
                    title += '▶ ';
                  } else if ($rootScope.page_title.status === 'paused') {
                    title += '❚❚ ';
                  }
                }
                title += $rootScope.page_title.title;
                if ($rootScope.page_title.artist !== '') {
                  title += ` - ${$rootScope.page_title.artist}`;
                }
              }
              $rootScope.document_title = title;
            });

            if (msg.data.reason === 'Ended') {
              if (!lastfm.isAuthorized()) {
                break;
              }
              // send lastfm scrobble
              const track = l1Player.getTrackById(l1Player.status.playing.id);
              lastfm.scrobble(
                l1Player.status.playing.playedFrom,
                track.title,
                track.artist,
                track.album,
                () => {}
              );
            }

            break;
          }
          case 'RETRIEVE_URL_SUCCESS': {
            $scope.$evalAsync(() => {
              $scope.currentPlaying = msg.data;
              if ($scope.currentPlaying) {
                // update translate whenever set value
                const src = String(
                  $scope.currentPlaying.source ||
                    $scope.currentPlaying.provider ||
                    ''
                );
                if (src === 'local') $scope.currentPlaying.platformText = '本地';
                else if (src === 'cache')
                  $scope.currentPlaying.platformText = '缓存';
                else
                  $scope.currentPlaying.platformText = i18next.t(
                    $scope.currentPlaying.platform
                  );
              }
            });
            break;
          }
          case 'RETRIEVE_URL_FAIL': {
            $scope.copyrightNotice();
            break;
          }
          case 'RETRIEVE_URL_FAIL_ALL': {
            $scope.failAllNotice();
            break;
          }
          default:
            break;
        }
      }
      if (sendResponse !== undefined) {
        sendResponse();
      }
    });

    // connect player should run after all addListener function finished
    l1Player.connectPlayer();

    // define keybind
    // description: '播放/暂停',
    hotkeys('p', l1Player.togglePlayPause);

    // description: '上一首',
    hotkeys('[', l1Player.prev);

    // description: '下一首',
    hotkeys(']', l1Player.next);

    // description: '静音/取消静音',
    hotkeys('m', l1Player.toggleMute);

    // description: '打开/关闭播放列表',
    hotkeys('l', $scope.togglePlaylist);

    // description: '切换播放模式（顺序/随机/单曲循环）',
    hotkeys('s', $scope.changePlaymode);

    // description: '音量增加',
    hotkeys('u', () => {
      $timeout(() => {
        l1Player.adjustVolume(true);
      });
    });

    // description: '音量减少',
    hotkeys('d', () => {
      $timeout(() => {
        l1Player.adjustVolume(false);
      });
    });

    $scope.toggleLyricTranslation = () => {
      $scope.enableLyricTranslation = !$scope.enableLyricTranslation;
      localStorage.setObject(
        'enable_lyric_translation',
        $scope.enableLyricTranslation
      );
    };

    $scope.toggleLyricFloatingWindowTranslation = () => {
      $scope.enableLyricFloatingWindowTranslation =
        !$scope.enableLyricFloatingWindowTranslation;
      localStorage.setObject(
        'enable_lyric_floating_window_translation',
        $scope.enableLyricFloatingWindowTranslation
      );
    };

    $scope.setAutoChooseSource = (toggle) => {
      if (toggle === true) {
        $scope.enableAutoChooseSource = !$scope.enableAutoChooseSource;
      }
      localStorage.setObject(
        'enable_auto_choose_source',
        $scope.enableAutoChooseSource
      );
    };

    $scope.enableSource = (source) => {
      if ($scope.autoChooseSourceList.indexOf(source) > -1) {
        return;
      }
      $scope.autoChooseSourceList = [...$scope.autoChooseSourceList, source];
      localStorage.setObject(
        'auto_choose_source_list',
        $scope.autoChooseSourceList
      );
    };

    $scope.disableSource = (source) => {
      if ($scope.autoChooseSourceList.indexOf(source) === -1) {
        return;
      }
      $scope.autoChooseSourceList = $scope.autoChooseSourceList.filter(
        (i) => i !== source
      );
      localStorage.setObject(
        'auto_choose_source_list',
        $scope.autoChooseSourceList
      );
    };

    $scope.setStopWhenClose = (status) => {
      $scope.enableStopWhenClose = status;
      localStorage.setObject(
        'enable_stop_when_close',
        $scope.enableStopWhenClose
      );
    };

    $scope.setNowplayingCoverBackground = (toggle) => {
      if (toggle === true) {
        $scope.enableNowplayingCoverBackground =
          !$scope.enableNowplayingCoverBackground;
      }
      localStorage.setObject(
        'enable_nowplaying_cover_background',
        $scope.enableNowplayingCoverBackground
      );
    };
    $scope.setNowplayingBitrate = (toggle) => {
      if (toggle === true) {
        $scope.enableNowplayingBitrate = !$scope.enableNowplayingBitrate;
      }
      localStorage.setObject(
        'enable_nowplaying_bitrate',
        $scope.enableNowplayingBitrate
      );
    };
    $scope.setNowplayingPlatform = (toggle) => {
      if (toggle === true) {
        $scope.enableNowplayingPlatform = !$scope.enableNowplayingPlatform;
      }
      localStorage.setObject(
        'enable_nowplaying_platform',
        $scope.enableNowplayingPlatform
      );
    };
  },
]);
