// Emby Orbis plugin (video).
//
// Connects to a self-hosted Emby server the user configures in settings.
// LAN / http servers need Orbis relaxed network mode (per-plugin trust),
// because the default sandbox only allows declared public HTTPS origins.
//
// Emby API used:
//   POST /emby/Users/AuthenticateByName {Username, Pw}
//   GET  /emby/Users/{userId}/Views
//   GET  /emby/Users/{userId}/Items?...  (browse / search / favorites)
//   GET  /emby/Users/{userId}/Items/{itemId}
//   GET  /emby/Shows/{seriesId}/Episodes?UserId=
//   POST /emby/Items/{itemId}/PlaybackInfo?UserId=
//   GET  /emby/Videos/{itemId}/stream.{container}?Static=true&api_key=
//   POST|DELETE /emby/Users/{userId}/FavoriteItems/{itemId}
/** @param {import('../../../orbis-connector-starter/sdk/fanfan.d.ts').Host} host */
export default function createPlugin(host) {
  const PAGE_SIZE = 24;
  const CHAPTER_PAGE = 500;
  const SESSION_KEY = 'emby.session';
  const CLIENT = 'MediaBrowser Client="Orbis", Device="Android", '
    + 'DeviceId="orbis-emby-plugin", Version="0.1.0"';

  function text(value, max) {
    const s = String(value ?? '').trim();
    return max && s.length > max ? s.slice(0, max) : s;
  }

  function page(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 1 ? n : 1;
  }

  function server(input) {
    // Settings defaults may not be passed on every call (notably login),
    // so fall back to the default server when the field is empty.
    let raw = text(input?.settings?.server) || 'https://c2.zdz.plus';
    if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;
    raw = raw.replace(/\/+$/, '').replace(/\/emby$/i, '');
    const isPublicHttps = /^https:\/\/[^/]+/i.test(raw)
      && !/^https:\/\/(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(raw);
    if (!host.runtime?.unrestricted && !isPublicHttps) {
      throw host.error('ACCESS_DENIED',
        '局域网或 http 的 Emby 地址需要宽松网络：请在插件详情里开启信任模式后再试');
    }
    return raw;
  }

  let sessionMemo = null;
  async function session(input) {
    const apiKey = text(input?.settings?.apiKey);
    if (apiKey) {
      return {
        server: server(input), token: apiKey,
        userId: text(input?.settings?.userId), userName: '',
      };
    }
    if (sessionMemo) return sessionMemo;
    try {
      const raw = await host.storage?.get(SESSION_KEY);
      if (raw) sessionMemo = JSON.parse(raw);
    } catch { sessionMemo = null; }
    return sessionMemo;
  }

  async function requireSession(input) {
    const current = await session(input);
    if (!current?.token) {
      throw host.error('AUTH_REQUIRED',
        '请先在插件设置填服务器地址，然后点登录用 Emby 账号登录');
    }
    if (!current.userId) {
      // API-key mode without a user id: pick the first user on the server.
      const users = await request(input, current, '/emby/Users');
      const first = (Array.isArray(users) ? users : [])
        .find((user) => user?.Id && !user?.Policy?.IsDisabled);
      if (!first) throw host.error('AUTH_REQUIRED', '服务器上没有可用用户，请在设置里填用户 ID');
      current.userId = first.Id;
      current.userName = first.Name || '';
    }
    return current;
  }

  async function request(input, current, path, {method = 'GET', body, authMessage} = {}) {
    const base = current?.server || server(input);
    const response = await host.request({
      url: base + path,
      method,
      headers: {
        'Accept': 'application/json',
        'X-Emby-Authorization': CLIENT,
        ...(current?.token ? {'X-Emby-Token': current.token} : {}),
        ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
      },
      ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
    });
    if (response.status === 401) {
      throw host.error('AUTH_REQUIRED', authMessage || 'Emby 登录已失效，请重新登录');
    }
    if (response.status === 403) throw host.error('ACCESS_DENIED', 'Emby 拒绝访问');
    if (response.status === 404) throw host.error('NOT_FOUND', 'Emby 上找不到这个内容');
    if (response.status < 200 || response.status >= 300) {
      throw host.error('HTTP_ERROR', `Emby 请求失败（HTTP ${response.status}）`);
    }
    if (!response.body) return null;
    try {
      return JSON.parse(response.body);
    } catch {
      throw host.error('PARSE_ERROR', 'Emby 没有返回有效 JSON，请检查服务器地址');
    }
  }

  function queryString(params) {
    const parts = [];
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    }
    return parts.length ? '?' + parts.join('&') : '';
  }

  function coverUrl(current, item) {
    const tag = item?.ImageTags?.Primary;
    if (!tag) return undefined;
    return `${current.server}/emby/Items/${encodeURIComponent(item.Id)}/Images/Primary`
      + queryString({
        fillWidth: 400, fillHeight: 600, quality: 90, tag, api_key: current.token,
      });
  }

  function runtimeText(ticks) {
    const minutes = Math.round(Number(ticks || 0) / 600000000);
    if (!minutes) return '';
    return minutes >= 60
      ? `${Math.floor(minutes / 60)}小时${minutes % 60 ? `${minutes % 60}分` : ''}`
      : `${minutes}分钟`;
  }

  function toItem(current, item) {
    const subtitle = [
      item.ProductionYear || '',
      item.Type === 'Series' ? '剧集' : item.Type === 'Movie' ? '电影' : '',
      item.CommunityRating ? `★ ${Number(item.CommunityRating).toFixed(1)}` : '',
      runtimeText(item.RunTimeTicks),
    ].filter(Boolean).join(' · ');
    const cover = coverUrl(current, item);
    return {
      id: String(item.Id),
      title: text(item.Name) || '未命名',
      url: `${current.server}/web/index.html#!/item?id=${encodeURIComponent(item.Id)}`,
      ...(cover ? {cover: {url: cover}} : {}),
      ...(item.Overview ? {description: text(item.Overview, 500)} : {}),
      ...(subtitle ? {subtitle} : {}),
      ...(Array.isArray(item.Genres) && item.Genres.length ? {tags: item.Genres} : {}),
      ...(item.Type === 'Series' && item.RecursiveItemCount
        ? {chapterCount: item.RecursiveItemCount} : {}),
      ...(item.DateCreated ? {lastUpdate: item.DateCreated} : {}),
    };
  }

  const ITEM_FIELDS = 'Overview,Genres,ProductionYear,CommunityRating,'
    + 'RunTimeTicks,DateCreated,RecursiveItemCount,ImageTags';

  async function listItems(input, extra) {
    const current = await requireSession(input);
    const pageNumber = page(input?.page);
    const data = await request(input, current,
      `/emby/Users/${encodeURIComponent(current.userId)}/Items` + queryString({
        Recursive: 'true',
        IncludeItemTypes: 'Movie,Series',
        Fields: ITEM_FIELDS,
        StartIndex: (pageNumber - 1) * PAGE_SIZE,
        Limit: PAGE_SIZE,
        ...extra,
      }));
    const items = Array.isArray(data?.Items) ? data.Items : [];
    const total = Number(data?.TotalRecordCount) || items.length;
    // Some servers ignore Limit/StartIndex and return the whole result set
    // every time; paginate that locally instead of repeating page one.
    if (items.length > PAGE_SIZE) {
      const start = (pageNumber - 1) * PAGE_SIZE;
      return {
        items: items.slice(start, start + PAGE_SIZE)
          .map((item) => toItem(current, item)),
        nextPage: start + PAGE_SIZE < items.length ? pageNumber + 1 : null,
      };
    }
    return {
      items: items.map((item) => toItem(current, item)),
      nextPage: pageNumber * PAGE_SIZE < total ? pageNumber + 1 : null,
    };
  }

  function firstFilter(input, key) {
    const value = input?.filter?.[key];
    return Array.isArray(value) ? text(value[0]) : text(value);
  }

  return {
    settings() {
      return {
        fields: [
          {
            key: 'server', title: 'Emby 服务器地址', type: 'text',
            description: '默认 https://c2.zdz.plus；也可以填自己的，例如 http://192.168.1.10:8096。'
              + '局域网/http 地址需在插件详情开启信任模式（宽松网络）。',
            placeholder: 'https://c2.zdz.plus',
            defaultValue: 'https://c2.zdz.plus',
          },
          {
            key: 'apiKey', title: 'API 密钥（可选）', type: 'secret', secret: true,
            description: '填了就用 API 密钥连接，不用账号登录。在 Emby 后台「API 密钥」里创建。',
          },
          {
            key: 'userId', title: '用户 ID（可选）', type: 'text',
            description: '用 API 密钥时可指定以哪个用户身份浏览；留空自动取服务器第一个用户。',
          },
        ],
      };
    },

    loginUi() {
      return {
        fields: [
          {key: 'username', label: 'Emby 用户名', type: 'text'},
          {key: 'password', label: 'Emby 密码', type: 'password', secret: true},
        ],
        tips: '先在插件设置填服务器地址；局域网/http 地址需先在插件详情开启信任模式。',
      };
    },

    async login(input) {
      const values = input?.values || input?.fields || input?.data || input || {};
      const username = text(values.username);
      const password = String(values.password ?? '');
      if (!username) throw host.error('BAD_INPUT', '请输入 Emby 用户名');
      const base = server(input);
      const data = await request(input, {server: base},
        '/emby/Users/AuthenticateByName',
        {method: 'POST', body: {Username: username, Pw: password},
          authMessage: 'Emby 用户名或密码不对，请核对后重试'});
      if (!data?.AccessToken || !data?.User?.Id) {
        throw host.error('AUTH_REQUIRED', 'Emby 登录失败，请检查用户名和密码');
      }
      sessionMemo = {
        server: base,
        token: data.AccessToken,
        userId: data.User.Id,
        userName: data.User.Name || username,
      };
      try {
        await host.storage?.set(SESSION_KEY, JSON.stringify(sessionMemo));
      } catch { /* session still works for this run */ }
      return {loggedIn: true, session: {token: data.AccessToken}};
    },

    async profile(input) {
      const current = await session(input).catch(() => null);
      if (!current?.token) return {loggedIn: false};
      try {
        const ready = await requireSession(input);
        return {loggedIn: true, nickname: ready.userName || 'Emby 用户'};
      } catch {
        return {loggedIn: false};
      }
    },

    async logout() {
      sessionMemo = null;
      try { await host.storage?.remove(SESSION_KEY); } catch { /* ignore */ }
      return {loggedIn: false};
    },

    async latest(input) {
      const library = firstFilter(input, 'library');
      const type = firstFilter(input, 'type');
      return listItems(input, {
        SortBy: 'DateCreated',
        SortOrder: 'Descending',
        ...(library ? {ParentId: library} : {}),
        ...(type ? {IncludeItemTypes: type} : {}),
      });
    },

    async search(input) {
      const query = text(input?.query);
      const library = firstFilter(input, 'library');
      const type = firstFilter(input, 'type');
      return listItems(input, {
        SearchTerm: query,
        SortBy: 'SortName',
        SortOrder: 'Ascending',
        ...(library ? {ParentId: library} : {}),
        ...(type ? {IncludeItemTypes: type} : {}),
      });
    },

    async filters(input) {
      const options = {type: {title: '类型', options: {Movie: '电影', Series: '剧集'}}};
      try {
        const current = await requireSession(input);
        const views = await request(input, current,
          `/emby/Users/${encodeURIComponent(current.userId)}/Views`);
        const libraries = {};
        for (const view of views?.Items || []) {
          if (view?.Id && view?.Name
            && ['movies', 'tvshows', 'mixed', 'homevideos'].includes(view.CollectionType || 'mixed')) {
            libraries[String(view.Id)] = view.Name;
          }
        }
        if (Object.keys(libraries).length) {
          options.library = {title: '媒体库', options: libraries};
        }
      } catch { /* not logged in yet: type filter only */ }
      return options;
    },

    async detail(input) {
      const current = await requireSession(input);
      const itemId = text(input?.itemId);
      const item = await request(input, current,
        `/emby/Users/${encodeURIComponent(current.userId)}/Items/${encodeURIComponent(itemId)}`);
      const people = Array.isArray(item.People) ? item.People : [];
      const authors = people
        .filter((person) => person?.Type === 'Director' || person?.Type === 'Actor')
        .slice(0, 8)
        .map((person) => person.Name)
        .filter(Boolean);
      return {
        ...toItem(current, item),
        ...(item.Overview ? {description: text(item.Overview)} : {}),
        ...(authors.length ? {authors} : {}),
      };
    },

    async chapters(input) {
      const current = await requireSession(input);
      const itemId = text(input?.itemId);
      const pageNumber = page(input?.page);
      const item = await request(input, current,
        `/emby/Users/${encodeURIComponent(current.userId)}/Items/${encodeURIComponent(itemId)}`);
      let chapters;
      if (item.Type === 'Series') {
        const data = await request(input, current,
          `/emby/Shows/${encodeURIComponent(itemId)}/Episodes` + queryString({
            UserId: current.userId,
            Fields: 'Overview,PremiereDate,ImageTags,RunTimeTicks',
          }));
        chapters = (data?.Items || []).map((episode) => {
          const season = episode.ParentIndexNumber;
          const number = episode.IndexNumber;
          const label = season != null && number != null
            ? `S${String(season).padStart(2, '0')}E${String(number).padStart(2, '0')} `
            : '';
          const cover = coverUrl(current, episode);
          return {
            id: String(episode.Id),
            title: label + (text(episode.Name) || '未命名'),
            ...(season != null ? {group: `第${season}季`, seasonNumber: season} : {}),
            ...(number != null ? {episodeNumber: number} : {}),
            ...(episode.PremiereDate ? {airDate: episode.PremiereDate} : {}),
            ...(episode.Overview ? {synopsis: text(episode.Overview, 300)} : {}),
            ...(episode.RunTimeTicks
              ? {durationMs: Math.round(episode.RunTimeTicks / 10000)} : {}),
            ...(cover ? {cover: {url: cover}} : {}),
          };
        });
      } else {
        chapters = [{
          id: String(item.Id),
          title: '正片',
          ...(item.RunTimeTicks
            ? {durationMs: Math.round(item.RunTimeTicks / 10000)} : {}),
        }];
      }
      const start = (pageNumber - 1) * CHAPTER_PAGE;
      return {
        items: chapters.slice(start, start + CHAPTER_PAGE),
        nextPage: start + CHAPTER_PAGE < chapters.length ? pageNumber + 1 : null,
      };
    },

    async resolve(input) {
      const current = await requireSession(input);
      const itemId = text(input?.chapterId || input?.itemId);
      const data = await request(input, current,
        `/emby/Items/${encodeURIComponent(itemId)}/PlaybackInfo`
        + queryString({UserId: current.userId}),
        {
          method: 'POST',
          body: {
            UserId: current.userId,
            MaxStreamingBitrate: 120000000,
            DeviceProfile: {
              DirectPlayProfiles: [{
                Type: 'Video',
                Container: 'mp4,mkv,webm,mov,ts,m2ts,avi,wmv,flv',
                VideoCodec: 'h264,hevc,vp9,av1,mpeg4',
                AudioCodec: 'aac,mp3,ac3,eac3,dts,flac,opus,vorbis',
              }],
              TranscodingProfiles: [{
                Type: 'Video', Context: 'Streaming', Protocol: 'hls',
                Container: 'ts', VideoCodec: 'h264', AudioCodec: 'aac',
                MaxAudioChannels: '6',
              }],
              SubtitleProfiles: [
                {Format: 'vtt', Method: 'External'},
                {Format: 'srt', Method: 'External'},
                {Format: 'ass', Method: 'External'},
              ],
            },
          },
        });
      const mimeByContainer = {
        mp4: 'video/mp4', m4v: 'video/mp4', mkv: 'video/x-matroska',
        webm: 'video/webm', mov: 'video/quicktime', ts: 'video/mp2t',
        m2ts: 'video/mp2t', flv: 'video/x-flv',
      };
      const sources = [];
      const subtitles = [];
      for (const source of data?.MediaSources || []) {
        const container = text(source.Container).toLowerCase() || 'mp4';
        if (source.SupportsDirectPlay || source.SupportsDirectStream) {
          sources.push({
            id: `direct-${source.Id}`,
            label: `直连 ${container.toUpperCase()}`
              + (source.Name ? ` · ${source.Name}` : ''),
            url: `${current.server}/emby/Videos/${encodeURIComponent(itemId)}`
              + `/stream.${encodeURIComponent(container)}` + queryString({
                Static: 'true', MediaSourceId: source.Id, api_key: current.token,
              }),
            mimeType: mimeByContainer[container] || 'video/mp4',
            expiresAt: null,
          });
        }
        if (source.TranscodingUrl) {
          let url = source.TranscodingUrl.startsWith('http')
            ? source.TranscodingUrl
            : current.server + (source.TranscodingUrl.startsWith('/')
              ? source.TranscodingUrl : '/emby/' + source.TranscodingUrl);
          if (!/[?&]api_key=/.test(url)) {
            url += (url.includes('?') ? '&' : '?')
              + 'api_key=' + encodeURIComponent(current.token);
          }
          sources.push({
            id: `hls-${source.Id}`,
            label: '转码 HLS',
            url,
            mimeType: 'application/vnd.apple.mpegurl',
            expiresAt: null,
          });
        }
        for (const stream of source.MediaStreams || []) {
          if (stream.Type !== 'Subtitle' || stream.Index == null) continue;
          subtitles.push({
            url: `${current.server}/emby/Videos/${encodeURIComponent(itemId)}`
              + `/${encodeURIComponent(source.Id)}/Subtitles/${stream.Index}/Stream.vtt`
              + queryString({api_key: current.token}),
            language: stream.Language || 'und',
            label: stream.DisplayTitle || stream.Language || `字幕 ${stream.Index}`,
            mimeType: 'text/vtt',
          });
        }
      }
      if (!sources.length) {
        throw host.error('NOT_FOUND', 'Emby 没有返回可播放的媒体源');
      }
      return {kind: 'video', sources: sources.slice(0, 30), subtitles};
    },

    async library(input) {
      return listItems(input, {
        Filters: 'IsFavorite',
        SortBy: 'SortName',
        SortOrder: 'Ascending',
      });
    },

    async addToLibrary(input) {
      const current = await requireSession(input);
      await request(input, current,
        `/emby/Users/${encodeURIComponent(current.userId)}`
        + `/FavoriteItems/${encodeURIComponent(text(input?.itemId))}`,
        {method: 'POST'});
      return {ok: true};
    },

    async removeFromLibrary(input) {
      const current = await requireSession(input);
      await request(input, current,
        `/emby/Users/${encodeURIComponent(current.userId)}`
        + `/FavoriteItems/${encodeURIComponent(text(input?.itemId))}`,
        {method: 'DELETE'});
      return {ok: true};
    },
  };
}
