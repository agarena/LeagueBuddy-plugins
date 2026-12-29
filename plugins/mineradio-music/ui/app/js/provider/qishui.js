/* eslint-disable no-unused-vars */
/* global LB getParameterByName */
// 汽水音乐 provider：全部通过插件后端 /api/qishui/* 访问
class qishui {
  static _mapSong(s) {
    s = s || {};
    const id = s.id != null ? String(s.id) : (s.providerSongId != null ? String(s.providerSongId) : '');
    const cover = s.cover || '';
    return {
      id: `qstrack_${id}`,
      title: s.name || s.title || '',
      artist: s.artist || '',
      artist_id: '',
      album: s.album || '',
      album_id: '',
      source: 'qishui',
      source_url: '',
      img_url: LB.coverUrl(cover),
      lbCover: cover,
      providerSongId: id,
      duration: Math.round((Number(s.duration) || 0) * 1000),
      fee: s.fee != null ? s.fee : 0,
      url: '',
    };
  }

  static _mapPlaylist(pl) {
    pl = pl || {};
    const id = pl.id != null ? String(pl.id) : '';
    return {
      cover_img_url: LB.coverUrl(pl.cover || ''),
      id: `qsplaylist_${id}`,
      source_url: '',
      title: pl.name || pl.title || '',
    };
  }

  static show_playlist(url) {
    const offset = Number(getParameterByName('offset', url)) || 0;
    if (offset > 0) {
      return { success: (fn) => fn({ result: [] }) };
    }
    const feedFallback = {
      id: 'qsplaylist_qishui-feed',
      title: '汽水推荐',
      cover_img_url: '',
      source_url: '',
    };
    return {
      success: (fn) => {
        LB.api('/api/qishui/user/playlists')
          .then((data) => {
            const raw = Array.isArray(data && data.playlists) ? data.playlists : [];
            const result = raw
              .filter((pl) => pl && pl.id)
              .map((pl) => qishui._mapPlaylist(pl));
            fn({ result: result.length ? result : [feedFallback] });
          })
          .catch(() => fn({ result: [feedFallback] }));
      },
    };
  }

  static qs_get_playlist(listId) {
    return {
      success: (fn) => {
        const allTracks = [];
        let playlistInfo = null;
        const loadPage = (offset, pages) => LB.api(
          `/api/qishui/playlist/tracks?id=${encodeURIComponent(listId)}&limit=50&offset=${offset}`
        ).then((data) => {
          if (!playlistInfo && data && data.playlist) playlistInfo = data.playlist;
          const rawTracks = Array.isArray(data && data.tracks) ? data.tracks : [];
          rawTracks.forEach((s) => {
            const mapped = qishui._mapSong(s);
            if (mapped.title && mapped.id !== 'qstrack_') allTracks.push(mapped);
          });
          const next = Number(data && data.nextOffset) || offset + rawTracks.length;
          if (data && data.hasMore && rawTracks.length && pages < 10 && next > offset) {
            return loadPage(next, pages + 1);
          }
          return null;
        });
        loadPage(0, 0)
          .then(() => {
            const pl = playlistInfo || {};
            const info = {
              cover_img_url: LB.coverUrl(pl.cover || ''),
              title: pl.name || '',
              id: `qsplaylist_${pl.id || listId}`,
              source_url: '',
            };
            fn({ tracks: allTracks, info });
          })
          .catch(() => fn({ tracks: [], info: { id: `qsplaylist_${listId}`, cover_img_url: '', title: '', source_url: '' } }));
      },
    };
  }

  static search(url) {
    const keyword = getParameterByName('keywords', url) || '';
    const curpage = Number(getParameterByName('curpage', url)) || 1;
    const searchType = getParameterByName('type', url) || '0';
    if (searchType === '1') {
      return { success: (fn) => fn({ result: [], total: 0, limit: 18, type: searchType }) };
    }
    const limit = 18;
    const offset = Math.max(0, (curpage - 1) * limit);
    return {
      success: (fn) => {
        LB.api(`/api/qishui/search?keywords=${encodeURIComponent(keyword)}&limit=${limit}&offset=${offset}`)
          .then((data) => {
            const songs = Array.isArray(data && data.songs) ? data.songs : [];
            const result = songs.map((s) => qishui._mapSong(s));
            const nextOffset = offset + songs.length;
            const total = data && data.hasMore ? nextOffset + limit : nextOffset;
            fn({ result, total, limit, type: searchType });
          })
          .catch(() => fn({ result: [], total: 0, type: searchType }));
      },
    };
  }

  static bootstrap_track(track, success, failure) {
    const sound = {};
    const rawId = String(track && track.id || '').replace(/^qstrack_/, '');
    const query = [
      `id=${encodeURIComponent(rawId)}`,
      `fee=${encodeURIComponent(track && track.fee != null ? track.fee : '')}`,
    ].join('&');
    LB.api(`/api/qishui/song/url?${query}`)
      .then((data) => {
        if (data && data.url) {
          sound.url = LB.audioUrl(data.url, {
            provider: 'qishui',
            id: rawId,
            name: (track && (track.title || track.name)) || '',
            artist: (track && track.artist) || '',
            album: (track && track.album) || '',
            cover: (track && (track.lbCover || track.img_url)) || '',
            duration: (track && track.duration) || 0,
          });
          sound.bitrate = data.quality || data.level || '';
          sound.platform = 'qishui';
          success(sound);
        } else {
          failure(sound);
        }
      })
      .catch(() => failure(sound));
  }

  static lyric(url) {
    const track_id = String(getParameterByName('track_id', url) || '').replace(/^qstrack_/, '');
    return {
      success: (fn) => {
        LB.api(`/api/qishui/lyric?id=${encodeURIComponent(track_id)}`)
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
      success: (fn) => fn(undefined),
    };
  }

  static get_playlist(url) {
    const list_id = getParameterByName('list_id', url) || '';
    const prefix = list_id.split('_')[0];
    const id = list_id.replace(/^qsplaylist_/, '');
    if (prefix === 'qsplaylist') return this.qs_get_playlist(id);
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
        LB.api('/api/qishui/status')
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
                platform: 'qishui',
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
        LB.api('/api/qishui/user/playlists')
          .then((data) => {
            const raw = Array.isArray(data && data.playlists) ? data.playlists : [];
            const playlists = [];
            raw.forEach((item) => {
              if (!item || !item.id) return;
              if (kind === 'created' && item.subscribed === true) return;
              if (kind === 'favorite' && item.subscribed !== true) return;
              playlists.push(qishui._mapPlaylist(item));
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
      success: (fn) => {
        LB.api('/api/qishui/user/playlists')
          .then((data) => {
            const raw = Array.isArray(data && data.playlists) ? data.playlists : [];
            fn({ status: 'success', data: { playlists: raw.filter((pl) => pl && pl.id).map((pl) => qishui._mapPlaylist(pl)) } });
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
        LB.api('/api/qishui/login/qrcode')
          .then((data) => fn({ status: 'pending', data: data || {} }))
          .catch(() => fn({ status: 'fail', data: {} }));
      },
    };
  }

  static logout() {
    return LB.api('/api/qishui/logout', { method: 'POST', body: {} }).catch(() => {});
  }
}
