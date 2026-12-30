/* eslint-disable import/no-unresolved */
/* eslint-disable global-require */
/* eslint-disable no-shadow */
/* eslint-disable no-unused-vars */
/* eslint-disable no-param-reassign */
/* global angular notyf i18next MediaService l1Player hotkeys isElectron GithubClient lastfm LB */
// control main view of page, it can be called any place
angular.module('listenone').controller('NavigationController', [
  '$scope',
  '$timeout',
  '$rootScope',
  ($scope, $timeout, $rootScope) => {
    $rootScope.page_title = { title: 'Listen 1', artist: '', status: '' }; // eslint-disable-line no-param-reassign
    $scope.window_url_stack = [];
    $scope.window_poped_url_stack = [];
    $scope.current_tag = 2;
    $scope.is_window_hidden = 1;
    $scope.is_dialog_hidden = 1;
    $scope.tag_params = {};

    $scope.songs = [];
    $scope.current_list_id = -1;

    $scope.dialog_song = '';
    $scope.dialog_type = 0;
    $scope.dialog_title = '';

    $scope.isDoubanLogin = false;

    $scope.lastfm = lastfm;

    $scope.isOpenSidebar = true;

    $scope.$on('isdoubanlogin:update', (event, data) => {
      $scope.isDoubanLogin = data;
    });

    // isOpenSidebar

    if (localStorage.getObject('openSidebar') !== null) {
      $scope.isOpenSidebar = localStorage.getObject('openSidebar');
    }
    $scope.openSidebar = () => {
      $scope.isOpenSidebar = !$scope.isOpenSidebar;
      localStorage.setObject('openSidebar', $scope.isOpenSidebar);
    };
    $scope.openPlatform = (platform) => {
      if (typeof $scope.is_login === 'function' && $scope.is_login(platform)) {
        $scope.showTag(6, { platform, user: $scope.musicAuth[platform] });
      } else {
        $scope.showTag(5, { platform });
      }
    };

    // -----------------------------------------------------------------------
    // 本地音乐分类：缓存音乐（/api/cache/audio）+ 本地文件夹歌单（/api/local/playlists）
    // -----------------------------------------------------------------------
    $scope.lbLocalOpen = false;
    $scope.lbLocalRoot = '';
    $scope.lbLocalPlaylists = [];
    $scope.lbCacheCount = 0;
    $scope.lbLocalLoading = false;

    $scope.isLocalListId = (listId) => {
      const id = String(listId || '');
      return id === 'lmlcache' || id.indexOf('lmlocal_') === 0;
    };
    $scope.localPlaylistId = (pl) =>
      `lmlocal_${encodeURIComponent(String((pl && pl.id) || ''))}`;
    $scope.isCurrentList = (listId) =>
      $scope.window_type === 'list' &&
      `/playlist?list_id=${listId}` === $scope.getCurrentUrl();
    $scope.isLocalCategoryActive = () => {
      const url = $scope.getCurrentUrl() || '';
      return (
        $scope.window_type === 'list' &&
        (url.indexOf('/playlist?list_id=lmlcache') === 0 ||
          url.indexOf('/playlist?list_id=lmlocal_') === 0)
      );
    };
    $scope.loadLocalCategory = () => {
      if (typeof LB === 'undefined' || !LB || typeof LB.api !== 'function') {
        return;
      }
      $scope.lbLocalLoading = true;
      Promise.all([
        LB.api('/api/local/playlists').catch(() => null),
        LB.api('/api/cache/audio').catch(() => null),
      ]).then(
        (res) => {
          const localData = res[0];
          const cacheData = res[1];
          $scope.$evalAsync(() => {
            $scope.lbLocalRoot = (localData && localData.root) || '';
            const list =
              localData && Array.isArray(localData.playlists)
                ? localData.playlists.filter(Boolean)
                : [];
            list.sort((a, b) =>
              String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN')
            );
            $scope.lbLocalPlaylists = list;
            $scope.lbCacheCount =
              cacheData && Array.isArray(cacheData.items)
                ? cacheData.items.length
                : 0;
            $scope.lbLocalLoading = false;
          });
        },
        () => {
          $scope.$evalAsync(() => {
            $scope.lbLocalLoading = false;
          });
        }
      );
    };
    $scope.toggleLocalCategory = () => {
      $scope.lbLocalOpen = !$scope.lbLocalOpen;
      if ($scope.lbLocalOpen) $scope.loadLocalCategory();
    };
    $scope.showCachePlaylist = () => {
      $scope.showPlaylist('lmlcache', false);
    };
    $scope.showLocalFolderPlaylist = (pl) => {
      if (!pl) return;
      $scope.showPlaylist($scope.localPlaylistId(pl), false);
    };
    $scope.clearCacheMusic = (event) => {
      if (event && typeof event.stopPropagation === 'function') {
        event.stopPropagation();
      }
      if (typeof LB === 'undefined' || !LB || typeof LB.api !== 'function') {
        return;
      }
      LB.api('/api/cache/audio/clear', { method: 'POST' }).then(
        (res) => {
          const removed = res && res.removed != null ? res.removed : '';
          notyf.success(
            `已清空缓存${removed !== '' ? `（${removed} 首）` : ''}`
          );
          $scope.loadLocalCategory();
          if ($scope.isCurrentList('lmlcache')) {
            $scope.refreshCurrentPlaylist();
          }
        },
        (err) => {
          notyf.warning(
            `清空缓存失败：${(err && (err.message || err.code)) || '未知错误'}`
          );
        }
      );
    };
    $scope.refreshCurrentPlaylist = () => {
      const url = $scope.getCurrentUrl();
      if (!url || url === '/now_playing') return;
      let listId = '';
      try {
        listId = new URL(url, window.location).searchParams.get('list_id') || '';
      } catch (_) {
        const m = /[?&]list_id=([^&]*)/.exec(url);
        listId = m ? decodeURIComponent(m[1]) : '';
      }
      if (!listId) return;
      MediaService.getPlaylist(listId, false).success((data) => {
        $scope.$evalAsync(() => {
          const d = data || {};
          const info = d.info || {};
          $scope.songs = Array.isArray(d.tracks) ? d.tracks : [];
          $scope.playlist_title = info.title || $scope.playlist_title;
        });
      });
    };

    // tag
    // 打开旧版 Mineradio 完整面板（视觉预设 / 字幕 / 性能参数调整入口）
    $scope.openFxPanel = () => {
      const sdk = window.lbPlugin;
      if (sdk && sdk.panel && typeof sdk.panel.open === 'function') {
        sdk.panel.open('fx');
      }
    };

    $scope.showTag = (tag_id, tag_params) => {
      $scope.current_tag = tag_id;
      $scope.is_window_hidden = 1;
      $scope.window_url_stack = [];
      $scope.window_poped_url_stack = [];
      $scope.tag_params = tag_params;
      if (tag_id === 6) {
        $rootScope.$broadcast('myplatform:update', tag_params.user);
      }
      $scope.closeWindow();
    };

    $scope.$on('search:keyword_change', (event, data) => {
      $scope.showTag(3);
    });

    // playlist window
    $scope.resetWindow = (offset) => {
      if (offset === undefined) {
        offset = 0;
      }
      $scope.cover_img_url = 'images/loading.svg';
      $scope.playlist_title = '';
      $scope.playlist_source_url = '';
      $scope.songs = [];
      $scope.window_type = 'list';
      $timeout(() => {
        document.getElementsByClassName('browser')[0].scrollTop = offset;
      }, 0);
    };

    $scope.closeWindow = (offset) => {
      if (offset === undefined) {
        offset = 0;
      }
      $scope.is_window_hidden = 1;
      $scope.resetWindow(offset);
      $scope.window_url_stack = [];
      $scope.window_poped_url_stack = [];
    };

    function refreshWindow(url, offset = 0) {
      if (url === '/now_playing') {
        $scope.window_type = 'track';
        return;
      }
      const listId = new URL(url, window.location).searchParams.get('list_id');
      MediaService.getPlaylist(listId).success((data) => {
        $scope.$evalAsync(() => {
          const d = data || {};
          const info = d.info || {};
          $scope.songs = Array.isArray(d.tracks) ? d.tracks : [];
          $scope.list_id = info.id || '';
          $scope.cover_img_url = info.cover_img_url || '';
          $scope.playlist_title = info.title || '';
          $scope.playlist_source_url = info.source_url || '';
          $scope.is_mine = String(info.id || '').slice(0, 2) === 'my';
          $scope.is_local = String(info.id || '').slice(0, 2) === 'lm';
          $scope.is_lb_local = $scope.isLocalListId(listId);
        });
        $timeout(() => {
          const browser = document.getElementsByClassName('browser')[0];
          if (browser) browser.scrollTop = offset;
        }, 0);
      });
    }
    $scope.popWindow = () => {
      if ($scope.window_url_stack.length === 0) {
        return;
      }
      let poped = $scope.window_url_stack.pop();
      if ($scope.getCurrentUrl() === '/now_playing') {
        poped = $scope.window_url_stack.pop();
      }
      $scope.window_poped_url_stack.push(poped.url);
      if ($scope.window_url_stack.length === 0) {
        $scope.closeWindow(poped.offset);
      } else {
        $scope.resetWindow(poped.offset);
        const lastWindow = $scope.window_url_stack.slice(-1)[0];
        refreshWindow(lastWindow.url, poped.offset);
      }
    };

    $scope.toggleNowPlaying = () => {
      if ($scope.getCurrentUrl() === '/now_playing') {
        $scope.popWindow();
        return;
      }
      if (!$scope.menuHidden) {
        $scope.togglePlaylist();
      }
      // save current scrolltop
      $scope.is_window_hidden = 0;
      $scope.resetWindow();

      $scope.window_url_stack.push({
        url: '/now_playing',
        offset: document.getElementsByClassName('browser')[0].scrollTop,
      });
      $scope.window_poped_url_stack = [];

      $scope.window_type = 'track';
    };

    $scope.forwardWindow = () => {
      if ($scope.window_poped_url_stack.length === 0) {
        return;
      }

      $scope.resetWindow();
      const url = $scope.window_poped_url_stack.pop();
      $scope.window_url_stack.push({
        url,
        offset: 0,
      });
      refreshWindow(url);
    };

    $scope.getCurrentUrl = () =>
      ($scope.window_url_stack.slice(-1)[0] || {}).url;

    $scope.showPlaylist = (list_id, useCache) => {
      $scope.clearFilter();
      const url = `/playlist?list_id=${list_id}`;
      // save current scrolltop
      const offset = document.getElementsByClassName('browser')[0].scrollTop;
      if ($scope.getCurrentUrl() === url) {
        return;
      }
      $scope.is_window_hidden = 0;
      $scope.resetWindow();

      if ($scope.getCurrentUrl() === '/now_playing') {
        // if now playing is top, pop it
        $scope.window_url_stack.pop();
      }
      $scope.window_url_stack.push({ url, offset });
      $scope.window_poped_url_stack = [];

      const listId = new URL(url, window.location).searchParams.get('list_id');
      MediaService.getPlaylist(listId, useCache).success((data) => {
        $scope.$evalAsync(() => {
          const d = data || {};
          if (d.status === '0') {
            notyf.info(d.reason);
            $scope.popWindow();
            return;
          }
          const info = d.info || {};
          $scope.songs = Array.isArray(d.tracks) ? d.tracks : [];
          $scope.cover_img_url = info.cover_img_url || '';
          $scope.playlist_title = info.title || '';
          $scope.playlist_source_url = info.source_url || '';
          $scope.list_id = info.id || '';
          $scope.is_mine = String(info.id || '').slice(0, 2) === 'my';
          $scope.is_local = String(info.id || '').slice(0, 2) === 'lm';
          $scope.is_lb_local = $scope.isLocalListId(listId);
          $scope.window_type = 'list';

          MediaService.queryPlaylist(info.id || '', 'favorite').success((res) => {
            // success 函数可能在异步回调中执行，需要手动触发脏检查
            $timeout(() => {
              $scope.is_favorite = res && res.result;
            }, 0);
          });
        });
      });
    };

    $scope.directplaylist = (list_id) => {
      MediaService.getPlaylist(list_id).success((data) => {
        $scope.$evalAsync(() => {
          $scope.songs = Array.isArray(data && data.tracks) ? data.tracks : [];
          $scope.current_list_id = list_id;
          l1Player.setNewPlaylist($scope.songs);
          l1Player.play();
        });
      });
    };

    $scope.showDialog = (dialog_type, data) => {
      $scope.is_dialog_hidden = 0;
      $scope.dialog_data = data;
      const dialogWidth = 400;
      const dialogHeight = 430;
      const left = window.innerWidth / 2 - dialogWidth / 2;
      const top = window.innerHeight / 2 - dialogHeight / 2;

      $scope.myStyle = {
        left: `${left}px`,
        top: `${top}px`,
      };
      $scope.dialog_type = dialog_type;
      if (dialog_type === 0) {
        $scope.dialog_title = i18next.t('_ADD_TO_PLAYLIST');
        $scope.dialog_song = data;
        MediaService.showMyPlaylist().success((res) => {
          $scope.$evalAsync(() => {
            $scope.myplaylist = (res && res.result) || [];
          });
        });
      }

      // if (dialog_type === 2) {
      //   $scope.dialog_title = '登录豆瓣';
      //   $scope.dialog_type = 2;
      // }

      if (dialog_type === 3) {
        $scope.dialog_title = i18next.t('_EDIT_PLAYLIST');
        $scope.dialog_cover_img_url = data.cover_img_url;
        $scope.dialog_playlist_title = data.playlist_title;
      }
      if (dialog_type === 4) {
        $scope.dialog_title = i18next.t('_CONNECT_TO_LASTFM');
      }
      if (dialog_type === 5) {
        $scope.dialog_title = i18next.t('_OPEN_PLAYLIST');
      }
      if (dialog_type === 6) {
        $scope.dialog_title = i18next.t('_IMPORT_PLAYLIST');
        MediaService.showMyPlaylist().success((res) => {
          $scope.$evalAsync(() => {
            $scope.myplaylist = (res && res.result) || [];
          });
        });
      }
      if (dialog_type === 7) {
        $scope.dialog_title = i18next.t('_CONNECT_TO_GITHUB');
      }
      if (dialog_type === 8) {
        $scope.dialog_title = i18next.t('_EXPORT_TO_GITHUB_GIST');
        GithubClient.gist.listExistBackup().then(
          (res) => {
            $scope.myBackup = res;
          },
          (err) => {
            $scope.myBackup = [];
          }
        );
      }
      if (dialog_type === 10) {
        $scope.dialog_title = i18next.t('_RECOVER_FROM_GITHUB_GIST');
        GithubClient.gist.listExistBackup().then(
          (res) => {
            $scope.myBackup = res;
          },
          (err) => {
            $scope.myBackup = [];
          }
        );
      }
      if (dialog_type === 11) {
        $scope.dialog_title = i18next.t('_LOGIN');
      }
      if (dialog_type === 12) {
        $scope.dialog_title = i18next.t('_PROXY_CONFIG');
      }
    };

    $scope.onSidebarPlaylistDrop = (
      playlistType,
      list_id,
      data,
      dataType,
      direction
    ) => {
      if (playlistType === 'my' && dataType === 'application/listen1-song') {
        $scope.addMyPlaylist(list_id, data);
      } else if (
        (playlistType === 'my' &&
          dataType === 'application/listen1-myplaylist') ||
        (playlistType === 'favorite' &&
          dataType === 'application/listen1-favoriteplaylist')
      ) {
        MediaService.insertMyplaylistToMyplaylists(
          playlistType,
          data.info.id,
          list_id,
          direction
        ).success(() => {
          if (playlistType === 'my') {
            $rootScope.$broadcast('myplaylist:update');
          }
          if (playlistType === 'favorite') {
            $rootScope.$broadcast('favoriteplaylist:update');
          }
        });
      }
    };
    $scope.playlistFilter = { key: '' };

    $scope.clearFilter = () => {
      $scope.playlistFilter.key = '';
    };
    $scope.fieldFilter = (song) => {
      if ($scope.playlistFilter.key === '') {
        return true;
      }
      return (
        song.title.includes($scope.playlistFilter.key) ||
        song.artist.includes($scope.playlistFilter.key) ||
        (song.album && song.album.includes($scope.playlistFilter.key))
      );
    };
    $scope.onPlaylistSongDrop = (list_id, song, data, dataType, direction) => {
      if ($scope.isLocalListId(list_id)) return;
      if (dataType === 'application/listen1-song') {
        // insert song
        MediaService.insertTrackToMyPlaylist(
          list_id,
          data,
          song,
          direction
        ).success((playlist) => {
          $scope.closeDialog();
          if (list_id === $scope.list_id) {
            $scope.$evalAsync(() => {
              $scope.songs = playlist.tracks;
            });
          }
        });
      }
    };

    $scope.onCurrentPlayingSongDrop = (song, data, dataType, direction) => {
      if (dataType === 'application/listen1-song') {
        l1Player.insertTrack(data, song, direction);
      }
    };

    $scope.playById = (id) => {
      l1Player.playById(id);
    };

    $scope.addAndPlay = (song) => {
      l1Player.addTrack(song);
      l1Player.playById(song.id);
    };

    // 本地/缓存歌单：点击曲目行（非链接区域）即入队并播放
    $scope.onLocalSongClick = ($event, song) => {
      const target = $event && $event.target;
      if (target && typeof target.closest === 'function' && target.closest('a')) {
        return;
      }
      $scope.addAndPlay(song);
    };

    $scope.addMyPlaylist = (option_id, song) => {
      MediaService.addMyPlaylist(option_id, song).success((playlist) => {
        notyf.success(i18next.t('_ADD_TO_PLAYLIST_SUCCESS'));
        $scope.closeDialog();
        // add to current playing list
        if (option_id === $scope.current_list_id) {
          l1Player.addTrack($scope.dialog_song);
        }
        if (option_id === $scope.list_id) {
          $scope.songs = playlist.tracks;
        }
      });
    };

    $scope.chooseDialogOption = (option_id) => {
      $scope.addMyPlaylist(option_id, $scope.dialog_song);
    };

    $scope.newDialogOption = (option) => {
      $scope.dialog_type = option;
    };

    $scope.cancelNewDialog = (option) => {
      $scope.dialog_type = option;
    };

    $scope.createAndAddPlaylist = () => {
      MediaService.createMyPlaylist(
        $scope.newlist_title,
        $scope.dialog_song
      ).success(() => {
        $rootScope.$broadcast('myplaylist:update');
        notyf.success(i18next.t('_ADD_TO_PLAYLIST_SUCCESS'));
        $scope.closeDialog();
      });
    };

    $scope.editMyPlaylist = () => {
      MediaService.editMyPlaylist(
        $scope.list_id,
        $scope.dialog_playlist_title,
        $scope.dialog_cover_img_url
      ).success(() => {
        $rootScope.$broadcast('myplaylist:update');
        $scope.playlist_title = $scope.dialog_playlist_title;
        $scope.cover_img_url = $scope.dialog_cover_img_url;
        notyf.success(i18next.t('_EDIT_PLAYLIST_SUCCESS'));
        $scope.closeDialog();
      });
    };

    $scope.mergePlaylist = (target_list_id) => {
      notyf.info(i18next.t('_IMPORTING_PLAYLIST'));
      MediaService.mergePlaylist($scope.list_id, target_list_id).success(() => {
        notyf.success(i18next.t('_IMPORTING_PLAYLIST_SUCCESS'));
        $scope.closeDialog();
        $scope.popWindow();
        $scope.showPlaylist($scope.list_id);
      });
    };

    $scope.removeSongFromPlaylist = (song, list_id) => {
      let removeFunc = null;
      if (list_id.slice(0, 2) === 'my') {
        removeFunc = MediaService.removeTrackFromMyPlaylist;
      } else if (list_id.slice(0, 2) === 'lm') {
        removeFunc = MediaService.removeTrackFromPlaylist;
      }

      removeFunc(list_id, song.id).success(() => {
        // remove song from songs
        const index = $scope.songs.indexOf(song);
        if (index > -1) {
          $scope.songs.splice(index, 1);
        }
        notyf.success(i18next.t('_REMOVE_SONG_FROM_PLAYLIST_SUCCESS'));
      });
    };

    $scope.closeDialog = () => {
      const closedDialogType = $scope.dialog_type;
      $scope.is_dialog_hidden = 1;
      $scope.dialog_type = 0;
      $rootScope.$broadcast('dialog:closed', closedDialogType);
      // update lastfm status if not authorized
      if (lastfm.isAuthRequested()) {
        lastfm.updateStatus();
      }
    };

    $scope.setCurrentList = (list_id) => {
      $scope.current_list_id = list_id;
    };

    $scope.playMylist = (list_id) => {
      l1Player.setNewPlaylist($scope.songs);
      l1Player.play();
      $scope.setCurrentList(list_id);
    };

    $scope.addMylist = (list_id) => {
      $timeout(() => {
        // add songs to playlist
        l1Player.addTracks($scope.songs);
        notyf.success(i18next.t('_ADD_TO_QUEUE_SUCCESS'));
      }, 0);
    };

    $scope.clonePlaylist = (list_id) => {
      MediaService.clonePlaylist(list_id, 'my').success(() => {
        $rootScope.$broadcast('myplaylist:update');
        $scope.closeWindow();
        notyf.success(i18next.t('_ADD_TO_PLAYLIST_SUCCESS'));
      });
    };

    $scope.removeMyPlaylist = (list_id) => {
      MediaService.removeMyPlaylist(list_id, 'my').success(() => {
        $rootScope.$broadcast('myplaylist:update');
        $scope.closeDialog();
        $scope.closeWindow();
        notyf.success(i18next.t('_REMOVE_PLAYLIST_SUCCESS'));
      });
    };

    $scope.downloadFile = (fileName, fileType, content) => {
      window.URL = window.URL || window.webkitURL;
      const blob = new Blob([content], {
        type: fileType,
      });
      const link = document.createElement('a');
      link.download = fileName;
      link.href = window.URL.createObjectURL(blob);
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      link.remove();
    };

    $scope.backupMySettings = () => {
      const items = {};
      Object.keys(localStorage).forEach((key) => {
        items[key] = localStorage.getObject(key);
      });

      const content = JSON.stringify(items);
      $scope.downloadFile('listen1_backup.json', 'application/json', content);
    };

    $scope.importMySettings = (event) => {
      const fileObject = event.target.files[0];
      if (fileObject === null) {
        notyf.warning('请选择备份文件');
        return;
      }
      const reader = new FileReader();
      reader.onloadend = (readerEvent) => {
        if (readerEvent.target.readyState === FileReader.DONE) {
          const data_json = readerEvent.target.result;
          // parse json
          let data = null;
          try {
            data = JSON.parse(data_json);
          } catch (e) {
            notyf.warning('备份文件格式错误，请重新选择');
            return;
          }

          Object.keys(data).forEach((item) =>
            localStorage.setObject(item, data[item])
          );
          $rootScope.$broadcast('myplaylist:update');
          notyf.success('成功导入我的歌单');
        }
      };
      reader.readAsText(fileObject);
    };

    $scope.gistBackupLoading = false;
    $scope.backupMySettings2Gist = (gistId, isPublic) => {
      const items = {};
      Object.keys(localStorage).forEach((key) => {
        if (key !== 'gistid' && key !== 'githubOauthAccessKey') {
          // avoid token leak
          items[key] = localStorage.getObject(key);
        }
      });
      const gistFiles = GithubClient.gist.json2gist(items);
      $scope.gistBackupLoading = true;
      GithubClient.gist.backupMySettings2Gist(gistFiles, gistId, isPublic).then(
        () => {
          notyf.dismissAll();
          notyf.success('成功导出我的歌单到Gist');
          $scope.gistBackupLoading = false;
        },
        (err) => {
          notyf.dismissAll();
          notyf.warning('导出我的歌单失败，检查后重试');
          $scope.gistBackupLoading = false;
        }
      );
      notyf.info('正在导出我的歌单到Gist...');
    };

    $scope.gistRestoreLoading = false;
    $scope.importMySettingsFromGist = (gistId) => {
      $scope.gistRestoreLoading = true;
      GithubClient.gist.importMySettingsFromGist(gistId).then(
        (raw) => {
          GithubClient.gist.gist2json(raw, (data) => {
            Object.keys(data).forEach((item) =>
              localStorage.setObject(item, data[item])
            );
            notyf.dismissAll();
            notyf.success('导入我的歌单成功');
            $scope.gistRestoreLoading = false;
            $rootScope.$broadcast('myplaylist:update');
          });
        },
        (err) => {
          notyf.dismissAll();
          if (err === 404) {
            notyf.warning('未找到备份歌单，请先备份');
          } else {
            notyf.warning('导入我的歌单失败，检查后重试');
          }
          $scope.gistRestoreLoading = false;
        }
      );
      notyf.info('正在从Gist导入我的歌单...');
    };

    $scope.showShortcuts = () => {};

    // description: '快速搜索',
    hotkeys('f', () => {
      $scope.showTag(3);
      $timeout(() => {
        document.getElementById('search-input').focus();
      }, 0);
    });

    $scope.openUrl = (url) => {
      MediaService.parseURL(url).success((data) => {
        const { result } = data;
        if (result !== undefined) {
          $scope.showPlaylist(result.id);
        } else {
          notyf.info(i18next.t('_FAIL_OPEN_PLAYLIST_URL'));
        }
      });
    };

    $scope.favoritePlaylist = (list_id) => {
      if ($scope.is_favorite) {
        $scope.removeFavoritePlaylist(list_id);
        $scope.is_favorite = 0;
      } else {
        $scope.addFavoritePlaylist(list_id);
        $scope.is_favorite = 1;
      }
    };
    $scope.addFavoritePlaylist = (list_id) => {
      MediaService.clonePlaylist(list_id, 'favorite').success((addResult) => {
        $rootScope.$broadcast('favoriteplaylist:update');
        notyf.success(i18next.t('_FAVORITE_PLAYLIST_SUCCESS'));
      });
    };

    $scope.removeFavoritePlaylist = (list_id) => {
      MediaService.removeMyPlaylist(list_id, 'favorite').success(() => {
        $rootScope.$broadcast('favoriteplaylist:update');
        // $scope.closeWindow();
        notyf.success(i18next.t('_UNFAVORITE_PLAYLIST_SUCCESS'));
      });
    };

    $scope.addLocalMusic = (list_id) => {
      // 插件 iframe 内不支持本地音乐文件选择
    };
  },
]);
