/* eslint-disable no-use-before-define */
/* global LB getParameterByName */
// QQ 音乐 provider：全部通过插件后端 /api/qq/* 访问
class qq {
  static _mapSong(s) {
    s = s || {};
    const mid = String(s.mid || s.songmid || s.id || '');
    const cover = s.cover || '';
    return {
      id: `qqtrack_${mid}`,
      title: s.name || s.title || '',
      artist: s.artist || '',
      artist_id:
        s.artistMid || s.artistId
          ? `qqartist_${s.artistMid || s.artistId}`
          : '',
      album: s.album || '',
      album_id: s.albumMid ? `qqalbum_${s.albumMid}` : '',
      source: 'qq',
      source_url: `https://y.qq.com/#type=song&mid=${mid}&tpl=yqq_song_detail`,
      img_url: LB.coverUrl(cover),
      lbCover: cover,
      mid,
      mediaMid: s.mediaMid || s.media_mid || '',
      qqId: s.qqId || '',
      duration: Number(s.duration) || 0,
      fee: s.fee != null ? s.fee : 0,
      url: '',
    };
  }

  static _mapPlaylist(pl) {
    pl = pl || {};
    const id = pl.id != null ? String(pl.id) : '';
    return {
      cover_img_url: LB.coverUrl(pl.cover || ''),
      id: `qqplaylist_${id}`,
      source_url: `https://y.qq.com/n/ryqq/playlist/${id}`,
      title: pl.name || pl.title || '',
    };
  }

  static _hotPlaylists() {
    return [
      { id: 'qqplaylist_srch_hot', keyword: '热门歌曲', title: 'QQ音乐 · 热门歌曲' },
      { id: 'qqplaylist_srch_mandarin', keyword: '华语流行', title: 'QQ音乐 · 华语流行' },
      { id: 'qqplaylist_srch_classic', keyword: '经典老歌', title: 'QQ音乐 · 经典老歌' },
    ];
  }

  static qq_search_playlist(entry) {
    return {
      success: (fn) => {
        LB.api(`/api/qq/search?keywords=${encodeURIComponent(entry.keyword)}&limit=30&offset=0`)
          .then((data) => {
            const songs = Array.isArray(data && data.songs) ? data.songs : [];
            const tracks = songs
              .map((s) => qq._mapSong(s))
              .filter((s) => s.title && s.mid);
            const first = songs[0] || {};
            fn({
              tracks,
              info: {
                id: entry.id,
                title: entry.title,
                cover_img_url: LB.coverUrl(first.cover || ''),
                source_url: '',
              },
            });
          })
          .catch(() =>
            fn({
              tracks: [],
              info: { id: entry.id, title: entry.title, cover_img_url: '', source_url: '' },
            })
          );
      },
    };
  }

  static show_playlist(url) {
    const offset = Number(getParameterByName('offset', url)) || 0;
    if (offset > 0) {
      return { success: (fn) => fn({ result: [] }) };
    }
    const entries = qq._hotPlaylists();
    return {
      success: (fn) => {
        Promise.all(
          entries.map((entry) =>
            LB.api(`/api/qq/search?keywords=${encodeURIComponent(entry.keyword)}&limit=3&offset=0`)
              .then((data) => {
                const songs = Array.isArray(data && data.songs) ? data.songs : [];
                const first = songs[0] || {};
                return {
                  id: entry.id,
                  title: entry.title,
                  cover_img_url: LB.coverUrl(first.cover || ''),
                  source_url: '',
                };
              })
              .catch(() => ({
                id: entry.id,
                title: entry.title,
                cover_img_url: '',
                source_url: '',
              }))
          )
        )
          .then((result) => fn({ result }))
          .catch(() => fn({ result: [] }));
      },
    };
  }

  static qq_get_playlist(listId) {
    return {
      success: (fn) => {
        LB.api(`/api/qq/playlist/tracks?id=${encodeURIComponent(listId)}`)
          .then((data) => {
            const pl = (data && data.playlist) || {};
            const tracks = (Array.isArray(data && data.tracks) ? data.tracks : [])
              .map((s) => qq._mapSong(s))
              .filter((s) => s.title && s.mid);
            const info = {
              cover_img_url: LB.coverUrl(pl.cover || ''),
              title: pl.name || '',
              id: `qqplaylist_${pl.id || listId}`,
              source_url: `https://y.qq.com/n/ryqq/playlist/${pl.id || listId}`,
            };
            fn({ tracks, info });
          })
          .catch(() => fn({ tracks: [], info: { id: `qqplaylist_${listId}`, cover_img_url: '', title: '', source_url: '' } }));
      },
    };
  }

  static qq_album(albumId) {
    return {
      success: (fn) => {
        LB.api(`/api/qq/album/detail?mid=${encodeURIComponent(albumId)}`)
          .then((data) => {
            const album = (data && data.album) || {};
            const tracks = (Array.isArray(data && data.songs) ? data.songs : [])
              .map((s) => qq._mapSong(s))
              .filter((s) => s.title && s.mid);
            const info = {
              cover_img_url: LB.coverUrl(album.cover || ''),
              title: album.name || '',
              id: `qqalbum_${album.albumMid || album.mid || albumId}`,
              source_url: `https://y.qq.com/#type=album&mid=${album.albumMid || album.mid || albumId}`,
            };
            fn({ tracks, info });
          })
          .catch(() => fn({ tracks: [], info: { id: `qqalbum_${albumId}`, cover_img_url: '', title: '', source_url: '' } }));
      },
    };
  }

  static qq_artist(artistId) {
    return {
      success: (fn) => {
        LB.api(`/api/qq/artist/detail?mid=${encodeURIComponent(artistId)}`)
          .then((data) => {
            const artist = (data && data.artist) || {};
            const tracks = (Array.isArray(data && data.songs) ? data.songs : [])
              .map((s) => qq._mapSong(s))
              .filter((s) => s.title && s.mid);
            const info = {
              cover_img_url: LB.coverUrl(artist.avatar || ''),
              title: artist.name || '',
              id: `qqartist_${artist.mid || artistId}`,
              source_url: `https://y.qq.com/#type=singer&mid=${artist.mid || artistId}`,
            };
            fn({ tracks, info });
          })
          .catch(() => fn({ tracks: [], info: { id: `qqartist_${artistId}`, cover_img_url: '', title: '', source_url: '' } }));
      },
    };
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
        LB.api(`/api/qq/search?keywords=${encodeURIComponent(keyword)}&limit=${limit}&offset=${offset}`)
          .then((data) => {
            const songs = Array.isArray(data && data.songs) ? data.songs : [];
            const result = songs.map((s) => qq._mapSong(s));
            const nextOffset = Number(data && data.nextOffset) || offset + songs.length;
            const total = data && data.hasMore ? nextOffset + limit : nextOffset;
            fn({ result, total, limit, type: searchType });
          })
          .catch(() => fn({ result: [], total: 0, type: searchType }));
      },
    };
  }

  static bootstrap_track(track, success, failure) {
    const sound = {};
    const mid = String(track && track.id || '').replace(/^qqtrack_/, '');
    const query = [
      `mid=${encodeURIComponent(mid)}`,
      `mediaMid=${encodeURIComponent(track && track.mediaMid || '')}`,
      `qqId=${encodeURIComponent(track && track.qqId || '')}`,
      `fee=${encodeURIComponent(track && track.fee != null ? track.fee : '')}`,
    ].join('&');
    LB.api(`/api/qq/song/url?${query}`)
      .then((data) => {
        if (data && data.url) {
          sound.url = LB.audioUrl(data.url, {
            provider: 'qq',
            id: mid,
            name: (track && (track.title || track.name)) || '',
            artist: (track && track.artist) || '',
            album: (track && track.album) || '',
            cover: (track && (track.lbCover || track.img_url)) || '',
            duration: (track && track.duration) || 0,
          });
          sound.bitrate = data.quality || data.level || '';
          sound.platform = 'qq';
          success(sound);
        } else {
          failure(sound);
        }
      })
      .catch(() => failure(sound));
  }

  static lyric(url) {
    const track_id = String(getParameterByName('track_id', url) || '').replace(/^qqtrack_/, '');
    return {
      success: (fn) => {
        LB.api(`/api/qq/lyric?mid=${encodeURIComponent(track_id)}`)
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
    return {
      success: (fn) => {
        let result;
        url = String(url || '');
        let match = /\/\/y.qq.com\/n\/yqq\/playlist\/([0-9]+)/.exec(url);
        if (match != null) {
          result = { type: 'playlist', id: `qqplaylist_${match[1]}` };
        }
        match = /\/\/y.qq.com\/n\/yqq\/playsquare\/([0-9]+)/.exec(url);
        if (match != null) {
          result = { type: 'playlist', id: `qqplaylist_${match[1]}` };
        }
        match = /\/\/y.qq.com\/n\/m\/detail\/taoge\/index.html\?id=([0-9]+)/.exec(url);
        if (match != null) {
          result = { type: 'playlist', id: `qqplaylist_${match[1]}` };
        }
        return fn(result);
      },
    };
  }

  static get_playlist(url) {
    const list_id = getParameterByName('list_id', url) || '';
    const prefix = list_id.split('_')[0];
    const id = list_id.replace(/^qq(playlist|album|artist|toplist)_/, '');
    if (prefix === 'qqplaylist') {
      const hot = qq._hotPlaylists().find((item) => item.id === list_id);
      if (hot) return this.qq_search_playlist(hot);
      return this.qq_get_playlist(id);
    }
    if (prefix === 'qqalbum') return this.qq_album(id);
    if (prefix === 'qqartist') return this.qq_artist(id);
    return null;
  }

  static get_playlist_filters() {
    return {
      success: (fn) => fn({ recommend: [{ id: '', name: '全部' }], all: [] }),
    };
  }

  static get_user() {
    return {
      success: (fn) => {
        LB.api('/api/qq/login/status')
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
                user_id: String(data.userId || data.uin || ''),
                nickname: data.nickname || '',
                avatar: LB.coverUrl(data.avatar || ''),
                platform: 'qq',
              },
            });
          })
          .catch(() => fn({ status: 'fail', data: {} }));
      },
    };
  }

  static _getUserPlaylists(kind) {
    return {
      success: (fn) => {
        LB.api('/api/qq/user/playlists')
          .then((data) => {
            const raw = Array.isArray(data && data.playlists) ? data.playlists : [];
            const playlists = [];
            raw.forEach((item) => {
              if (!item) return;
              if (kind === 'created' && item.subscribed === true) return;
              if (kind === 'favorite' && item.subscribed !== true) return;
              playlists.push(qq._mapPlaylist(item));
            });
            fn({ status: 'success', data: { playlists } });
          })
          .catch(() => fn({ status: 'success', data: { playlists: [] } }));
      },
    };
  }

  static get_user_created_playlist(url) {
    return this._getUserPlaylists('created');
  }

  static get_user_favorite_playlist(url) {
    return this._getUserPlaylists('favorite');
  }

  static get_recommend_playlist() {
    return {
      success: (fn) => fn({ status: 'success', data: { playlists: [] } }),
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
          body: { provider: 'qq', async: true },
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
    return LB.api('/api/qq/logout', { method: 'POST', body: {} }).catch(() => {});
  }
}
