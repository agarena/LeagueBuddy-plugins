/* eslint-disable no-unused-vars */
/* global LB getParameterByName */
// 网易云 provider：全部通过插件后端 /api/* 访问（不直连网易云域名）
class netease {
  static is_playable(song) {
    return song.fee !== 4 && song.fee !== 1;
  }

  static _mapSong(s) {
    s = s || {};
    const id = s.id != null ? String(s.id) : '';
    const cover = s.cover || '';
    return {
      id: `netrack_${id}`,
      title: s.name || '',
      artist: s.artist || '',
      artist_id: s.artistId ? `neartist_${s.artistId}` : '',
      album: s.album || '',
      album_id: s.albumId ? `nealbum_${s.albumId}` : '',
      source: 'netease',
      source_url: `https://music.163.com/#/song?id=${id}`,
      img_url: LB.coverUrl(cover),
      lbCover: cover,
      duration: Number(s.duration) || 0,
      fee: s.fee != null ? s.fee : 0,
      url: !netease.is_playable(s) ? '' : undefined,
    };
  }

  static _mapPlaylist(pl) {
    pl = pl || {};
    const id = pl.id != null ? String(pl.id) : '';
    const cover = pl.cover || '';
    return {
      cover_img_url: LB.coverUrl(cover),
      id: `neplaylist_${id}`,
      source_url: `https://music.163.com/#/playlist?id=${id}`,
      title: pl.name || pl.title || '',
    };
  }

  static show_playlist(url) {
    const offset = Number(getParameterByName('offset', url)) || 0;
    const filterId = getParameterByName('filter_id', url) || '';
    if (offset > 0) {
      return { success: (fn) => fn({ result: [] }) };
    }
    const publicToplists = [
      { id: '3778678', title: '热歌榜' },
      { id: '19723756', title: '飙升榜' },
      { id: '3779629', title: '新歌榜' },
    ];
    return {
      success: (fn) => {
        LB.api('/api/discover/home')
          .then((data) => {
            const list = Array.isArray(data && data.playlists) ? data.playlists : [];
            const result = list
              .filter((pl) => pl && (pl.name || pl.title))
              .map((pl) => ({
                cover_img_url: LB.coverUrl(pl.cover || ''),
                id: `neplaylist_${pl.id}`,
                source_url: `https://music.163.com/#/playlist?id=${pl.id}`,
                title: pl.name || pl.title || '',
              }));
            if (result.length) return result;
            // 未登录时 discover/home 返回空列表，回退到公开榜单，保证热门歌单页有内容
            return Promise.all(
              publicToplists.map((item) =>
                LB.api(`/api/playlist/tracks?id=${item.id}&limit=1&offset=0`)
                  .then((meta) => {
                    const pl = (meta && meta.playlist) || {};
                    return {
                      cover_img_url: LB.coverUrl(pl.cover || ''),
                      id: `neplaylist_${item.id}`,
                      source_url: `https://music.163.com/#/playlist?id=${item.id}`,
                      title: pl.name || item.title,
                    };
                  })
                  .catch(() => ({
                    cover_img_url: '',
                    id: `neplaylist_${item.id}`,
                    source_url: `https://music.163.com/#/playlist?id=${item.id}`,
                    title: item.title,
                  }))
              )
            );
          })
          .then((result) => fn({ result }))
          .catch(() => fn({ result: [] }));
      },
    };
  }

  static _getPlaylistTracks(id) {
    return LB.api(`/api/playlist/tracks?id=${encodeURIComponent(id)}`);
  }

  static ne_get_playlist(listId) {
    return {
      success: (fn) => {
        netease
          ._getPlaylistTracks(listId)
          .then((data) => {
            const pl = (data && data.playlist) || {};
            const tracks = (Array.isArray(data && data.tracks) ? data.tracks : [])
              .map((s) => netease._mapSong(s))
              .filter((s) => s.title);
            const info = {
              id: `neplaylist_${pl.id || listId}`,
              cover_img_url: LB.coverUrl(pl.cover || ''),
              title: pl.name || '',
              source_url: `https://music.163.com/#/playlist?id=${pl.id || listId}`,
            };
            fn({ tracks, info });
          })
          .catch(() => fn({ tracks: [], info: { id: `neplaylist_${listId}`, cover_img_url: '', title: '', source_url: '' } }));
      },
    };
  }

  static ne_album(listId) {
    return {
      success: (fn) => {
        LB.api(`/api/album/detail?id=${encodeURIComponent(listId)}`)
          .then((data) => {
            const album = (data && data.album) || {};
            const tracks = (Array.isArray(data && data.songs) ? data.songs : [])
              .map((s) => netease._mapSong(s))
              .filter((s) => s.title);
            const info = {
              cover_img_url: LB.coverUrl(album.cover || ''),
              title: album.name || '',
              id: `nealbum_${album.id || listId}`,
              source_url: `https://music.163.com/#/album?id=${album.id || listId}`,
            };
            fn({ tracks, info });
          })
          .catch(() => fn({ tracks: [], info: { id: `nealbum_${listId}`, cover_img_url: '', title: '', source_url: '' } }));
      },
    };
  }

  static ne_artist(listId) {
    return {
      success: (fn) => {
        LB.api(`/api/artist/detail?id=${encodeURIComponent(listId)}`)
          .then((data) => {
            const artist = (data && data.artist) || {};
            const tracks = (Array.isArray(data && data.songs) ? data.songs : [])
              .map((s) => netease._mapSong(s))
              .filter((s) => s.title);
            const info = {
              cover_img_url: LB.coverUrl(artist.avatar || ''),
              title: artist.name || '',
              id: `neartist_${artist.id || listId}`,
              source_url: `https://music.163.com/#/artist?id=${artist.id || listId}`,
            };
            fn({ tracks, info });
          })
          .catch(() => fn({ tracks: [], info: { id: `neartist_${listId}`, cover_img_url: '', title: '', source_url: '' } }));
      },
    };
  }

  static get_playlist(url) {
    const list_id = getParameterByName('list_id', url) || '';
    const prefix = list_id.split('_')[0];
    const id = list_id.replace(/^ne(playlist|album|artist)_/, '');
    if (prefix === 'neplaylist') return this.ne_get_playlist(id);
    if (prefix === 'nealbum') return this.ne_album(id);
    if (prefix === 'neartist') return this.ne_artist(id);
    return null;
  }

  static get_playlist_filters() {
    const recommend = [
      { id: '', name: '全部' },
      { id: 'toplist', name: '排行榜' },
      { id: '流行', name: '流行' },
      { id: '民谣', name: '民谣' },
      { id: '电子', name: '电子' },
      { id: '说唱', name: '说唱' },
      { id: '轻音乐', name: '轻音乐' },
    ];
    return {
      success: (fn) => fn({ recommend, all: [] }),
    };
  }

  static bootstrap_track(track, success, failure) {
    const sound = {};
    const rawId = String(track && track.id || '').replace(/^netrack_/, '');
    const query = [
      `id=${encodeURIComponent(rawId)}`,
      `name=${encodeURIComponent(track && track.title || '')}`,
      `artist=${encodeURIComponent(track && track.artist || '')}`,
      `album=${encodeURIComponent(track && track.album || '')}`,
    ].join('&');
    LB.api(`/api/song/url?${query}`)
      .then((data) => {
        if (data && data.url) {
          sound.url = LB.audioUrl(data.url, {
            provider: 'netease',
            id: rawId,
            name: (track && (track.title || track.name)) || '',
            artist: (track && track.artist) || '',
            album: (track && track.album) || '',
            cover: (track && (track.lbCover || track.img_url)) || '',
            duration: (track && track.duration) || 0,
          });
          sound.bitrate = data.level || data.quality || data.br || '';
          sound.platform = 'netease';
          success(sound);
        } else {
          failure(sound);
        }
      })
      .catch(() => failure(sound));
  }

  static search(url) {
    const keyword = getParameterByName('keywords', url) || '';
    const curpage = Number(getParameterByName('curpage', url)) || 1;
    const searchType = getParameterByName('type', url) || '0';
    if (searchType === '1') {
      return { success: (fn) => fn({ result: [], total: 0, limit: 20, type: searchType }) };
    }
    const limit = 20;
    const offset = Math.max(0, (curpage - 1) * limit);
    return {
      success: (fn) => {
        LB.api(`/api/search?keywords=${encodeURIComponent(keyword)}&limit=${limit}&offset=${offset}`)
          .then((data) => {
            const songs = Array.isArray(data && data.songs) ? data.songs : [];
            const result = songs.map((s) => netease._mapSong(s));
            const nextOffset = Number(data && data.nextOffset) || offset + songs.length;
            const total = data && data.hasMore ? nextOffset + limit : nextOffset;
            fn({ result, total, limit, type: searchType });
          })
          .catch(() => fn({ result: [], total: 0, type: searchType }));
      },
    };
  }

  static lyric(url) {
    const track_id = String(getParameterByName('track_id', url) || '').replace(/^netrack_/, '');
    return {
      success: (fn) => {
        LB.api(`/api/lyric?id=${encodeURIComponent(track_id)}`)
          .then((data) => {
            fn({
              lyric: (data && data.lyric) || '',
              tlyric: (data && data.tlyric) || '',
            });
          })
          .catch(() => fn({ lyric: '', tlyric: '' }));
      },
    };
  }

  static parse_url(url) {
    let result;
    let id = '';
    url = String(url || '');
    url = url.replace('music.163.com/#/discover/toplist?', 'music.163.com/#/playlist?');
    url = url.replace('music.163.com/#/my/m/music/', 'music.163.com/');
    url = url.replace('music.163.com/#/m/', 'music.163.com/');
    url = url.replace('music.163.com/#/', 'music.163.com/');
    if (url.search('//music.163.com/playlist') !== -1) {
      const match = /\/\/music.163.com\/playlist\/([0-9]+)/.exec(url);
      id = match ? match[1] : getParameterByName('id', url);
      result = { type: 'playlist', id: `neplaylist_${id}` };
    } else if (url.search('//music.163.com/artist') !== -1) {
      result = { type: 'playlist', id: `neartist_${getParameterByName('id', url)}` };
    } else if (url.search('//music.163.com/album') !== -1) {
      const match = /\/\/music.163.com\/album\/([0-9]+)/.exec(url);
      id = match ? match[1] : getParameterByName('id', url);
      result = { type: 'playlist', id: `nealbum_${id}` };
    }
    return { success: (fn) => fn(result) };
  }

  static get_user() {
    return {
      success: (fn) => {
        LB.api('/api/login/status')
          .then((data) => {
            const loggedIn = !!(data && data.loggedIn);
            if (!loggedIn) {
              fn({ status: 'fail', data: {} });
              return;
            }
            fn({
              status: 'success',
              data: {
                is_login: true,
                user_id: String(data.userId || data.user_id || ''),
                nickname: data.nickname || '',
                avatar: LB.coverUrl(data.avatar || ''),
                platform: 'netease',
              },
            });
          })
          .catch(() => fn({ status: 'fail', data: {} }));
      },
    };
  }

  static get_user_playlist(url, playlistType) {
    return {
      success: (fn) => {
        LB.api('/api/user/playlists')
          .then((data) => {
            const raw = Array.isArray(data && data.playlists) ? data.playlists : [];
            const playlists = [];
            raw.forEach((item) => {
              if (playlistType === 'created' && item.subscribed !== false) return;
              if (playlistType === 'favorite' && item.subscribed !== true) return;
              playlists.push(netease._mapPlaylist(item));
            });
            fn({ status: 'success', data: { playlists } });
          })
          .catch(() => fn({ status: 'success', data: { playlists: [] } }));
      },
    };
  }

  static get_user_created_playlist(url) {
    return this.get_user_playlist(url, 'created');
  }

  static get_user_favorite_playlist(url) {
    return this.get_user_playlist(url, 'favorite');
  }

  static get_recommend_playlist() {
    return {
      success: (fn) => {
        LB.api('/api/discover/home')
          .then((data) => {
            const raw = Array.isArray(data && data.playlists) ? data.playlists : [];
            fn({ status: 'success', data: { playlists: raw.map((pl) => netease._mapPlaylist(pl)) } });
          })
          .catch(() => fn({ status: 'success', data: { playlists: [] } }));
      },
    };
  }

  static get_login_url() {
    return '';
  }

  static login() {
    return {
      success: (fn) => {
        LB.api('/api/lb/auth/open', {
          method: 'POST',
          body: { provider: 'netease', async: true },
        })
          .then((res) =>
            fn({
              status: res && res.ok !== false ? 'success' : 'fail',
              data: res || {},
            })
          )
          .catch(() => fn({ status: 'fail', data: {} }));
      },
    };
  }

  static logout() {
    return LB.api('/api/logout', { method: 'POST', body: {} }).catch(() => {});
  }
}
