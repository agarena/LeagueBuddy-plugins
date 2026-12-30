/* global async LRUCache setPrototypeOfLocalStorage getLocalStorageValue */
/* global netease qq qishui myplaylist */

const PROVIDERS = [
  {
    name: 'netease',
    instance: netease,
    searchable: true,
    support_login: true,
    id: 'ne',
  },
  {
    name: 'qq',
    instance: qq,
    searchable: true,
    support_login: true,
    id: 'qq',
  },
  {
    name: 'qishui',
    instance: qishui,
    searchable: true,
    support_login: true,
    id: 'qs',
  },
  {
    name: 'myplaylist',
    instance: myplaylist,
    searchable: false,
    hidden: true,
    support_login: false,
    id: 'my',
  },
];

function getProviderByName(sourceName) {
  return (PROVIDERS.find((i) => i.name === sourceName) || {}).instance;
}

function getAllProviders() {
  return PROVIDERS.filter((i) => !i.hidden).map((i) => i.instance);
}

function getAllSearchProviders() {
  return PROVIDERS.filter((i) => i.searchable).map((i) => i.instance);
}

function getProviderNameByItemId(itemId) {
  const prefix = itemId.slice(0, 2);
  return (PROVIDERS.find((i) => i.id === prefix) || {}).name;
}

function getProviderByItemId(itemId) {
  const prefix = itemId.slice(0, 2);
  return (PROVIDERS.find((i) => i.id === prefix) || {}).instance;
}

/* cache for all playlist request except myplaylist */
const playlistCache = new LRUCache({
  max: 100,
  maxAge: 60 * 60 * 1000, // 1 hour cache expire
});

function queryStringify(options) {
  const query = JSON.parse(JSON.stringify(options));
  return new URLSearchParams(query).toString();
}

setPrototypeOfLocalStorage();

// eslint-disable-next-line no-unused-vars
const MediaService = {
  getLoginProviders() {
    return PROVIDERS.filter((i) => !i.hidden && i.support_login);
  },
  search(source, options) {
    const url = `/search?${queryStringify(options)}`;
    if (source === 'allmusic') {
      // search all platform and merge result
      const fallbackType = String((options && options.type) || 0);
      const callbackArray = getAllSearchProviders().map((p) => (fn) => {
        try {
          p.search(url).success((r) => {
            fn(null, r || { result: [], total: 0, type: fallbackType });
          });
        } catch (_) {
          fn(null, { result: [], total: 0, type: fallbackType });
        }
      });
      return {
        success: (fn) =>
          async.parallel(callbackArray, (err, platformResultArray) => {
            // TODO: nicer pager, playlist support
            const list = Array.isArray(platformResultArray)
              ? platformResultArray
              : [];
            const result = {
              result: [],
              total: 1000,
              limit: 20,
              type: (list[0] && list[0].type) || fallbackType,
            };
            const maxLength = list.length
              ? Math.max(
                  ...list.map((elem) =>
                    elem && Array.isArray(elem.result) ? elem.result.length : 0
                  )
                )
              : 0;
            for (let i = 0; i < maxLength; i += 1) {
              list.forEach((elem) => {
                const items =
                  elem && Array.isArray(elem.result) ? elem.result : [];
                if (i < items.length) {
                  result.result.push(items[i]);
                }
              });
            }
            return fn(result);
          }),
      };
    }
    const provider = getProviderByName(source);
    if (!provider || typeof provider.search !== 'function') {
      return {
        success: (fn) =>
          fn({
            result: [],
            total: 0,
            limit: 20,
            type: String((options && options.type) || 0),
          }),
      };
    }
    return provider.search(url);
  },

  showMyPlaylist() {
    return myplaylist.show_myplaylist('my');
  },

  showPlaylistArray(source, offset, filter_id) {
    const provider = getProviderByName(source);
    if (!provider || typeof provider.show_playlist !== 'function') {
      return { success: (fn) => fn({ result: [] }) };
    }
    const url = `/show_playlist?${queryStringify({ offset, filter_id })}`;
    return provider.show_playlist(url);
  },

  getPlaylistFilters(source) {
    const provider = getProviderByName(source);
    if (!provider || typeof provider.get_playlist_filters !== 'function') {
      return { success: (fn) => fn({ recommend: [], all: [] }) };
    }
    return provider.get_playlist_filters();
  },

  getLyric(track_id, album_id, lyric_url, tlyric_url) {
    const tid = String(track_id || '');
    if (tid.indexOf('local:') === 0 || tid.indexOf('cache:') === 0) {
      return { success: (fn) => fn({ lyric: '', tlyric: '' }) };
    }
    const provider = getProviderByItemId(track_id);
    if (!provider || typeof provider.lyric !== 'function') {
      return { success: (fn) => fn({ lyric: '', tlyric: '' }) };
    }
    const url = `/lyric?${queryStringify({
      track_id,
      album_id,
      lyric_url,
      tlyric_url,
    })}`;
    return provider.lyric(url);
  },

  showFavPlaylist() {
    return myplaylist.show_myplaylist('favorite');
  },

  queryPlaylist(listId, type) {
    const result = myplaylist.myplaylist_containers(type, listId);
    return {
      success: (fn) => fn({ result }),
    };
  },

  // 本地音乐 / 缓存音乐曲目映射为 Listen1 曲目对象
  _mapLocalTrack(track) {
    if (!track || typeof track !== 'object') return null;
    const localPath = String(track.localPath || '');
    let id = String(track.id || '');
    if (id.indexOf('local:') !== 0) {
      if (!localPath) return null;
      id = `local:${encodeURIComponent(localPath)}`;
    }
    return {
      id,
      title: String(track.name || track.title || localPath || ''),
      artist: String(track.artist || ''),
      artist_id: '',
      album: String(track.album || ''),
      album_id: '',
      source: 'local',
      provider: 'local',
      source_url: '',
      img_url: '',
      lbCover: '',
      duration: Number(track.duration) || 0,
      fee: 0,
      localPath,
      disabled: false,
    };
  },

  _mapCacheTrack(item) {
    if (!item || typeof item !== 'object' || !item.key) return null;
    const key = String(item.key);
    const cover = String(item.cover || '');
    return {
      id: `cache:${key}`,
      title: String(item.name || item.title || key),
      artist: String(item.artist || ''),
      artist_id: '',
      album: String(item.album || ''),
      album_id: '',
      source: 'cache',
      provider: 'cache',
      source_url: '',
      img_url: typeof LB !== 'undefined' && LB && typeof LB.coverUrl === 'function'
        ? LB.coverUrl(cover)
        : cover,
      lbCover: cover,
      duration: Number(item.duration) || 0,
      fee: 0,
      cacheKey: key,
      disabled: false,
    };
  },

  // 本地歌单列表：lmlcache = 缓存音乐；lmlocal_<encodeURIComponent(id)> = 本地文件夹歌单
  getLocalPlaylist(listId) {
    const id = String(listId || '');
    const isCache = id === 'lmlcache';
    const fallbackInfo = (title) => ({
      id,
      title: title || (isCache ? '缓存音乐' : '本地歌单'),
      cover_img_url: 'images/placeholder.png',
      source_url: '',
    });
    return {
      success: (fn) => {
        if (typeof LB === 'undefined' || !LB || typeof LB.api !== 'function') {
          fn({ tracks: [], info: fallbackInfo() });
          return;
        }
        if (isCache) {
          LB.api('/api/cache/audio')
            .then((data) => {
              const items = data && Array.isArray(data.items) ? data.items : [];
              fn({
                tracks: items
                  .map((item) => MediaService._mapCacheTrack(item))
                  .filter(Boolean),
                info: fallbackInfo('缓存音乐'),
              });
            })
            .catch(() => fn({ tracks: [], info: fallbackInfo('缓存音乐') }));
          return;
        }
        const rawId = id.slice('lmlocal_'.length);
        LB.api('/api/local/playlists')
          .then((data) => {
            const playlists =
              data && Array.isArray(data.playlists) ? data.playlists : [];
            let pl = playlists.find((p) => p && String(p.id) === rawId);
            if (!pl) {
              pl = playlists.find(
                (p) => p && encodeURIComponent(String(p.id)) === rawId
              );
            }
            const tracks =
              pl && Array.isArray(pl.tracks)
                ? pl.tracks
                    .map((t) => MediaService._mapLocalTrack(t))
                    .filter(Boolean)
                : [];
            fn({
              tracks,
              info: fallbackInfo((pl && pl.name) || '本地歌单'),
            });
          })
          .catch(() => fn({ tracks: [], info: fallbackInfo('本地歌单') }));
      },
    };
  },

  getPlaylist(listId, useCache = true) {
    if (listId === 'lmlcache' || String(listId || '').indexOf('lmlocal_') === 0) {
      return MediaService.getLocalPlaylist(listId);
    }
    const provider = getProviderByItemId(listId);
    const url = `/playlist?list_id=${listId}`;
    let hit = null;
    if (useCache) {
      hit = playlistCache.get(listId);
    }

    if (hit) {
      return {
        success: (fn) => fn(hit),
      };
    }
    const empty = {
      tracks: [],
      info: {
        id: listId || '',
        cover_img_url: '',
        title: '',
        source_url: '',
      },
    };
    if (!provider || typeof provider.get_playlist !== 'function') {
      return { success: (fn) => fn(empty) };
    }
    return {
      success: (fn) => {
        let request = null;
        try {
          request = provider.get_playlist(url);
        } catch (_) {
          request = null;
        }
        if (!request || typeof request.success !== 'function') {
          fn(empty);
          return;
        }
        request.success((playlist) => {
          const data = playlist || empty;
          if (provider !== myplaylist && playlist) {
            playlistCache.set(listId, data);
          }
          fn(data);
        });
      },
    };
  },

  clonePlaylist(id, type) {
    const provider = getProviderByItemId(id);
    const url = `/playlist?list_id=${id}`;
    return {
      success: (fn) => {
        const done = () => fn();
        if (!provider || typeof provider.get_playlist !== 'function') {
          done();
          return;
        }
        let request = null;
        try {
          request = provider.get_playlist(url);
        } catch (_) {
          request = null;
        }
        if (!request || typeof request.success !== 'function') {
          done();
          return;
        }
        request.success((data) => {
          if (data && data.info) {
            myplaylist.save_myplaylist(type, data);
          }
          done();
        });
      },
    };
  },

  removeMyPlaylist(id, type) {
    myplaylist.remove_myplaylist(type, id);
    return {
      success: (fn) => fn(),
    };
  },

  addMyPlaylist(id, track) {
    const newPlaylist = myplaylist.add_track_to_myplaylist(id, track);
    return {
      success: (fn) => fn(newPlaylist),
    };
  },
  insertTrackToMyPlaylist(id, track, to_track, direction) {
    const newPlaylist = myplaylist.insert_track_to_myplaylist(
      id,
      track,
      to_track,
      direction
    );
    return {
      success: (fn) => fn(newPlaylist),
    };
  },
  addPlaylist(id, tracks) {
    const provider = getProviderByItemId(id);
    if (!provider || typeof provider.add_playlist !== 'function') {
      return { success: (fn) => fn() };
    }
    return provider.add_playlist(id, tracks);
  },

  removeTrackFromMyPlaylist(id, track) {
    myplaylist.remove_track_from_myplaylist(id, track);
    return {
      success: (fn) => fn(),
    };
  },

  removeTrackFromPlaylist(id, track) {
    const provider = getProviderByItemId(id);
    if (!provider || typeof provider.remove_from_playlist !== 'function') {
      return { success: (fn) => fn() };
    }
    return provider.remove_from_playlist(id, track);
  },

  createMyPlaylist(title, track) {
    myplaylist.create_myplaylist(title, track);
    return {
      success: (fn) => {
        fn();
      },
    };
  },
  insertMyplaylistToMyplaylists(
    playlistType,
    playlistId,
    toPlaylistId,
    direction
  ) {
    const newPlaylists = myplaylist.insert_myplaylist_to_myplaylists(
      playlistType,
      playlistId,
      toPlaylistId,
      direction
    );
    return {
      success: (fn) => fn(newPlaylists),
    };
  },
  editMyPlaylist(id, title, coverImgUrl) {
    myplaylist.edit_myplaylist(id, title, coverImgUrl);
    return {
      success: (fn) => fn(),
    };
  },

  parseURL(url) {
    return {
      success: (fn) => {
        const providers = getAllProviders();
        Promise.all(
          providers.map(
            (provider) =>
              new Promise((res, rej) =>
                provider.parse_url(url).success((r) => {
                  if (r !== undefined) {
                    return rej(r);
                  }
                  return res(r);
                })
              )
          )
        )
          .then(() => fn({}))
          .catch((result) => fn({ result }));
      },
    };
  },

  mergePlaylist(source, target) {
    const targetPlaylist = localStorage.getObject(target) || {};
    const sourcePlaylist = localStorage.getObject(source) || {};
    const tarData = Array.isArray(targetPlaylist.tracks)
      ? targetPlaylist.tracks
      : [];
    const srcData = Array.isArray(sourcePlaylist.tracks)
      ? sourcePlaylist.tracks
      : [];
    tarData.forEach((tarTrack) => {
      if (!srcData.find((srcTrack) => srcTrack.id === tarTrack.id)) {
        myplaylist.add_track_to_myplaylist(source, tarTrack);
      }
    });
    return {
      success: (fn) => fn(),
    };
  },

  bootstrapTrack(track, playerSuccessCallback, playerFailCallback) {
    const successCallback = playerSuccessCallback;
    const sound = {};

    // 本地曲目 / 缓存曲目：直接给出插件后端流式地址，不走平台 provider
    const trackSource = String(
      (track && (track.provider || track.source)) || ''
    ).toLowerCase();
    const trackId = String((track && track.id) || '');
    const isLocalTrack = trackSource === 'local' || trackId.indexOf('local:') === 0;
    const isCacheTrack = trackSource === 'cache' || trackId.indexOf('cache:') === 0;
    if (isLocalTrack || isCacheTrack) {
      const fail = () => {
        if (typeof playerFailCallback === 'function') playerFailCallback(sound);
      };
      const resolveMv = () => new Promise((resolve) => {
        // 仅本地/缓存曲目会走到这里；在线平台歌曲永远不会调用 /api/mv/resolve
        if (track && track.lbMvFallbackTried) {
          resolve(null);
          return;
        }
        const title = String((track && (track.title || track.name)) || '').trim();
        const artist = String((track && track.artist) || '').trim();
        if (!title || !artist || !window.LB || typeof LB.api !== 'function') {
          resolve(null);
          return;
        }
        let timer = 0;
        const timeout = new Promise((res) => {
          timer = setTimeout(() => res(null), 2500);
        });
        const request = Promise.resolve()
          .then(() =>
            LB.api(
              `/api/mv/resolve?title=${encodeURIComponent(
                title
              )}&artist=${encodeURIComponent(artist)}`
            )
          )
          .then((data) => {
            if (
              data &&
              data.found === true &&
              data.mv &&
              typeof data.mv === 'object' &&
              data.mv.videoUrl
            ) {
              return data.mv;
            }
            return null;
          })
          .catch(() => null);
        Promise.race([request, timeout]).then(
          (mv) => {
            clearTimeout(timer);
            resolve(mv || null);
          },
          () => {
            clearTimeout(timer);
            resolve(null);
          }
        );
      });
      const build = () => {
        const base = (window.LB && LB.base) || '';
        const token = (window.LB && LB.token) || '';
        if (!base) {
          fail();
          return;
        }
        let fallbackUrl = '';
        if (isLocalTrack) {
          let localPath = String((track && track.localPath) || '');
          if (!localPath && trackId.indexOf('local:') === 0) {
            try {
              localPath = decodeURIComponent(trackId.slice(6));
            } catch (_) {
              localPath = trackId.slice(6);
            }
          }
          if (!localPath) {
            fail();
            return;
          }
          fallbackUrl = `${base}/api/local/audio?path=${encodeURIComponent(
            localPath
          )}&token=${encodeURIComponent(token)}`;
        } else {
          let key = String((track && track.cacheKey) || '');
          if (!key && trackId.indexOf('cache:') === 0) key = trackId.slice(6);
          if (!key && trackId && trackId.indexOf('cache:') !== 0) key = trackId;
          if (!key) {
            fail();
            return;
          }
          fallbackUrl = `${base}/api/audio/cache?key=${encodeURIComponent(
            key
          )}&token=${encodeURIComponent(token)}`;
        }
        const platform = isLocalTrack ? 'local' : 'cache';
        resolveMv().then((mv) => {
          if (mv) {
            const rawVideoUrl = String(mv.videoUrl || '');
            let mvUrl = rawVideoUrl;
            if (!/^https?:\/\//i.test(mvUrl)) {
              mvUrl = base + (mvUrl.charAt(0) === '/' ? mvUrl : '/' + mvUrl);
            }
            if (token && !/[?&]token=/.test(mvUrl)) {
              mvUrl +=
                (mvUrl.indexOf('?') >= 0 ? '&' : '?') +
                'token=' +
                encodeURIComponent(token);
            }
            if (mvUrl) {
              const mvId = mv.id != null ? String(mv.id) : '';
              if (track && typeof track === 'object') {
                track.lbMvId = mvId;
                track.lbMvUrl = mvUrl;
                track.lbFallbackUrl = fallbackUrl;
              }
              sound.lbMvId = mvId;
              sound.lbMvUrl = mvUrl;
              sound.lbFallbackUrl = fallbackUrl;
              successCallback({
                url: mvUrl,
                bitrate: '',
                platform,
                lbMvId: mvId,
                lbMvUrl: mvUrl,
                lbFallbackUrl: fallbackUrl,
              });
              return;
            }
          }
          successCallback({
            url: fallbackUrl,
            bitrate: '',
            platform,
          });
        });
      };
      if (window.LB && LB.ready && typeof LB.ready.then === 'function') {
        LB.ready.then(build, build);
      } else {
        build();
      }
      return;
    }

    function failureCallback() {
      if (localStorage.getObject('enable_auto_choose_source') === false) {
        if (typeof playerFailCallback === 'function') playerFailCallback();
        return;
      }
      const trackPlatform = getProviderNameByItemId(track.id);
      const failover_source_list = getLocalStorageValue(
        'auto_choose_source_list',
        ['qishui', 'qq']
      ).filter((i) => i !== trackPlatform && PROVIDERS.some((p) => p.name === i));

      const getUrlPromises = failover_source_list.map(
        (source) =>
          new Promise((resolve, reject) => {
            if (track.source === source) {
              // come from same source, no need to check
              resolve();
              return;
            }
            // TODO: better query method
            const keyword = `${track.title || ''} ${track.artist || ''}`;
            const curpage = 1;
            const url = `/search?keywords=${encodeURIComponent(
              keyword
            )}&curpage=${curpage}&type=0`;
            const provider = getProviderByName(source);
            if (!provider || typeof provider.search !== 'function') {
              resolve(sound);
              return;
            }
            provider.search(url).success((data) => {
              const result = data && Array.isArray(data.result) ? data.result : [];
              for (let i = 0; i < result.length; i += 1) {
                const searchTrack = result[i];
                // compare search track and track to check if they are same
                // TODO: better similar compare method (duration, md5)
                if (
                  !searchTrack.disable &&
                  searchTrack.title === track.title &&
                  searchTrack.artist === track.artist &&
                  typeof provider.bootstrap_track === 'function'
                ) {
                  provider.bootstrap_track(
                    searchTrack,
                    (response) => {
                      sound.url = response && response.url;
                      sound.bitrate = response && response.bitrate;
                      sound.platform = response && response.platform;
                      reject(sound); // Use Reject to return immediately
                    },
                    resolve
                  );
                  return;
                }
              }
              resolve(sound);
            });
          })
      );
      // TODO: Use Promise.any() in ES2021 replace the tricky workaround
      Promise.all(getUrlPromises)
        .then(playerFailCallback)
        .catch((response) => {
          playerSuccessCallback(response);
        });
    }

    const provider =
      getProviderByName(track && track.source) ||
      getProviderByItemId(track && track.id);
    if (!provider || typeof provider.bootstrap_track !== 'function') {
      if (typeof playerFailCallback === 'function') playerFailCallback();
      return;
    }

    provider.bootstrap_track(track, successCallback, failureCallback);
  },

  login(source, options) {
    const url = `/login?${queryStringify(options)}`;
    const provider = getProviderByName(source);

    return provider.login(url);
  },
  getUser(source) {
    const provider = getProviderByName(source);
    return provider.get_user();
  },
  getLoginUrl(source) {
    const provider = getProviderByName(source);
    return provider.get_login_url();
  },
  getUserCreatedPlaylist(source, options) {
    const provider = getProviderByName(source);
    const url = `/get_user_create_playlist?${queryStringify(options)}`;

    return provider.get_user_created_playlist(url);
  },
  getUserFavoritePlaylist(source, options) {
    const provider = getProviderByName(source);
    const url = `/get_user_favorite_playlist?${queryStringify(options)}`;

    return provider.get_user_favorite_playlist(url);
  },
  getRecommendPlaylist(source) {
    const provider = getProviderByName(source);

    return provider.get_recommend_playlist();
  },
  logout(source) {
    const provider = getProviderByName(source);

    return provider.logout();
  },
};

// eslint-disable-next-line no-unused-vars
const loWeb = MediaService;
