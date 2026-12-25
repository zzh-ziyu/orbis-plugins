// 爱丽丝书屋 (alicesw) Orbis plugin.
//
// Site API (verified 2026-12-25 against www.alicesw.homes):
//   GET  /api/v1/books?page&page_size&sort&keyword&category_id&tag&status
//   GET  /api/v1/books/{internalId}            detail (URL book_no != id)
//   GET  /api/v1/books/{internalId}/chapters   all chapters at once
//   GET  /api/v1/categories, GET /api/v1/tags
//   POST /api/v1/reader/ticket {ts,nonce,sig}  -> reader token (20 min)
//   GET  /api/v1/chapters/{chapter_no}         needs X-Reader-Token header
//   POST /api/v1/auth/refresh {refresh_token}  -> rotated tokens
//   GET  /api/v1/users/me, GET /api/v1/bookshelf, POST /api/v1/bookshelf/books/{id}
//
// Login note: the site logs in with email+password+image captcha and keeps
// tokens in browser localStorage (access_token / refresh_token), so Orbis
// cookie capture cannot see them and the captcha image is only returned as
// a data URI from a POST, which login fields cannot display. The plugin
// therefore takes the tokens directly (settings or the login form) and
// refreshes them itself.
/** @param {import('../../../orbis-connector-starter/sdk/fanfan.d.ts').Host} host */
export default function createPlugin(host) {
  const SITES = {
    'https://www.alicesw.com': 'alicesw.com（永久地址）',
    'https://www.alicesw.homes': 'alicesw.homes',
    'https://www.alicesw5.homes': 'alicesw5.homes',
    'https://www.alicesw8.homes': 'alicesw8.homes',
    'https://www.alicesw3.homes': 'alicesw3.homes',
  };
  const PAGE_SIZE = 24;
  const CHAPTER_PAGE = 200;
  const SESSION_KEY = 'alicesw.session';
  const TICKET_KEY = 'alicesw.readerTicket';

  function base(input) {
    // Custom domain wins over the preset radio. Accept "alicesw7.homes",
    // "www.alicesw7.homes" or a full URL; keep only the hostname.
    const custom = String(input?.settings?.customSite || '').trim()
      .replace(/^https?:\/\//i, '').split(/[/?#]/)[0].replace(/:\d+$/, '').toLowerCase();
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(custom)) return 'https://' + custom;
    const raw = String(input?.settings?.site || input?.activeOrigin || '').replace(/\/+$/, '');
    if (Object.hasOwn(SITES, raw)) return raw;
    const bare = raw.replace('https://www.', 'https://');
    for (const site of Object.keys(SITES)) {
      if (site.replace('https://www.', 'https://') === bare) return site;
    }
    return 'https://www.alicesw.com';
  }

  function page(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 1 ? n : 1;
  }

  function text(value, max) {
    const s = String(value ?? '').trim();
    return max && s.length > max ? s.slice(0, max) : s;
  }

  // ---- session (access/refresh tokens) ------------------------------------
  let sessionMemo = null;
  async function loadSession(input) {
    if (sessionMemo) return sessionMemo;
    let stored = null;
    try {
      const raw = await host.storage?.get(SESSION_KEY);
      if (raw) stored = JSON.parse(raw);
    } catch { /* storage unavailable: fall through to settings */ }
    const settingsAccess = text(input?.settings?.accessToken);
    const settingsRefresh = text(input?.settings?.refreshToken);
    // A token the user just pasted into settings wins over a stored session
    // that was derived from older settings values.
    const settingsHash = settingsAccess ? settingsAccess.slice(-12) : '';
    if (stored?.access && (!settingsAccess || stored.settingsHash === settingsHash)) {
      sessionMemo = stored;
    } else if (settingsAccess || settingsRefresh) {
      sessionMemo = {access: settingsAccess, refresh: settingsRefresh, settingsHash};
    } else {
      sessionMemo = stored?.access || stored?.refresh ? stored : null;
    }
    return sessionMemo;
  }

  async function saveSession(session) {
    sessionMemo = session;
    try {
      await host.storage?.set(SESSION_KEY, JSON.stringify(session));
    } catch { /* non-fatal: settings tokens still work */ }
  }

  async function refreshSession(input, session) {
    if (!session?.refresh) return null;
    const response = await host.request({
      url: base(input) + '/api/v1/auth/refresh',
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({refresh_token: session.refresh}),
    });
    if (response.status < 200 || response.status >= 300) return null;
    let data;
    try { data = JSON.parse(response.body)?.data; } catch { return null; }
    if (!data?.access_token) return null;
    const next = {
      access: data.access_token,
      refresh: data.refresh_token || session.refresh,
      settingsHash: session.settingsHash || '',
    };
    await saveSession(next);
    return next;
  }

  // ---- HTTP ----------------------------------------------------------------
  async function api(input, path, {method = 'GET', body, auth = false, headers = {}} = {}) {
    const session = auth ? await loadSession(input) : null;
    const attempt = async (access) => host.request({
      url: base(input) + '/api/v1' + path,
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
        ...(access ? {Authorization: 'Bearer ' + access} : {}),
        ...headers,
      },
      ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
    });
    let response = await attempt(session?.access);
    if (auth && response.status === 401 && session?.refresh) {
      const renewed = await refreshSession(input, session);
      if (renewed) response = await attempt(renewed.access);
    }
    if (response.status === 401) {
      throw host.error('AUTH_REQUIRED', '请先在插件设置里填入爱丽丝书屋的 access_token（登录后章节和书架需要）');
    }
    if (response.status === 404) throw host.error('NOT_FOUND', '站点上没有这本书或章节');
    if (response.status === 429) throw host.error('RATE_LIMITED', '站点请求太频繁，稍等一会儿再试');
    let parsed = null;
    try { parsed = JSON.parse(response.body); } catch { /* handled below */ }
    if (response.status < 200 || response.status >= 300 || !parsed) {
      const message = text(parsed?.message || parsed?.error);
      throw host.error('HTTP_ERROR', message || `站点暂时不可用（HTTP ${response.status}）`);
    }
    if (parsed.code !== undefined && parsed.code !== 200 && parsed.code !== '200') {
      throw host.error('HTTP_ERROR', text(parsed.message || parsed.error) || '站点返回了错误');
    }
    return parsed.data;
  }

  // ---- reader ticket ---------------------------------------------------------
  // The chapter endpoint rejects direct calls with READER_TICKET_REQUIRED.
  // The web reader first POSTs a signed ticket request: FNV-1a based sig
  // over client/ts/nonce, no secret involved.
  function fnv1a(value) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i) & 0xff;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
  }
  const hex8 = (n) => (n >>> 0).toString(16).padStart(8, '0');

  let ticketMemo = null;
  async function readerTicket(input) {
    const site = base(input);
    if (ticketMemo?.site === site && Date.now() < ticketMemo.expiresAt - 60_000) {
      return ticketMemo.token;
    }
    try {
      const raw = await host.storage?.get(TICKET_KEY);
      const stored = raw ? JSON.parse(raw) : null;
      if (stored?.site === site && Date.now() < stored.expiresAt - 60_000) {
        ticketMemo = stored;
        return stored.token;
      }
    } catch { /* fall through to a fresh ticket */ }
    const client = 'web-reader-1';
    const ts = Math.floor(Date.now() / 1000);
    let nonce = '';
    for (let i = 0; i < 16; i++) nonce += '0123456789abcdef'[Math.floor(Math.random() * 16)];
    const a = fnv1a(`nb-rtk-v1:${client}:${ts}:${nonce}`);
    const o = fnv1a(`nb-rtk-v1#:${nonce}:${ts}:${client}:${a.toString(16)}`);
    const data = await api(input, '/reader/ticket', {
      method: 'POST',
      body: {ts, nonce, sig: hex8(a) + hex8(o)},
      headers: {'X-Reader-Client': client},
    });
    if (!data?.token) throw host.error('HTTP_ERROR', '站点没有发阅读票据，稍后再试');
    ticketMemo = {
      site,
      token: data.token,
      expiresAt: Date.now() + Math.max(60, Number(data.expires_in) || 1200) * 1000,
    };
    try { await host.storage?.set(TICKET_KEY, JSON.stringify(ticketMemo)); } catch { /* ignore */ }
    return ticketMemo.token;
  }

  // ---- mapping ---------------------------------------------------------------
  function coverUrl(input, book) {
    const raw = text(book?.cover_url);
    if (!raw) return undefined;
    const media = raw.match(/\/api\/v1\/media\/([0-9a-f]{16,})/i);
    if (media) return `https://img.321cdn.com/api/v1/media/t/256/${media[1]}`;
    if (raw.startsWith('https://img.321cdn.com/')) return raw;
    if (raw.startsWith('/')) return base(input) + raw;
    return undefined;
  }

  function wordLabel(count) {
    const n = Number(count) || 0;
    if (!n) return '';
    return n >= 10000 ? `${(n / 10000).toFixed(1).replace(/\.0$/, '')}万字` : `${n}字`;
  }

  function toItem(input, book) {
    const author = text(book.original_author || book.author?.pen_name || book.author_name || book.importer_name);
    const category = text(book.category?.name || book.category_name);
    const tagNames = Array.isArray(book.tags)
      ? book.tags.map((tag) => text(typeof tag === 'string' ? tag : tag?.name)).filter(Boolean)
      : [];
    const complete = book.status === 'completed' || book.is_finished === true;
    const subtitle = [category, wordLabel(book.word_count), complete ? '已完结' : '连载中']
      .filter(Boolean).join(' · ');
    const cover = coverUrl(input, book);
    return {
      id: String(book.id),
      title: text(book.title, 200) || '未命名',
      url: `${base(input)}/books/${book.book_no ?? book.id}`,
      ...(cover ? {cover: {url: cover}} : {}),
      ...(author ? {authors: [author]} : {}),
      ...(text(book.synopsis) ? {description: text(book.synopsis, 600)} : {}),
      ...(subtitle ? {subtitle} : {}),
      tags: [...new Set([category, ...tagNames].filter(Boolean))].slice(0, 16),
      tagIds: Object.fromEntries(tagNames.slice(0, 16).map((name) => [name, name])),
      isComplete: complete,
      ...(Number(book.chapter_count) ? {chapterCount: Number(book.chapter_count)} : {}),
      ...(book.last_chapter_at ? {lastUpdate: String(book.last_chapter_at)} : {}),
    };
  }

  function bookPage(input, data, pageNumber) {
    const books = Array.isArray(data?.books) ? data.books : [];
    const totalPages = Number(data?.total_pages) || 0;
    return {
      items: books.map((book) => toItem(input, book)),
      nextPage: totalPages && pageNumber < totalPages ? pageNumber + 1
        : books.length >= PAGE_SIZE ? pageNumber + 1 : null,
    };
  }

  function queryString(params) {
    const parts = [];
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        parts.push(`${key}=${encodeURIComponent(value)}`);
      }
    }
    return parts.length ? '?' + parts.join('&') : '';
  }

  const SORT_BY = {
    latest: 'last_chapter_at', hot: 'hot', popular: 'view_count',
    favorites: 'favorite_count', words: 'word_count', newest: 'created_at',
  };
  const sortParams = (input) => ({
    sort_by: SORT_BY[firstFilter(input, 'sort')] || 'last_chapter_at',
    sort_order: 'desc',
  });

  const firstFilter = (input, key) => {
    const value = input?.filter?.[key];
    return Array.isArray(value) ? text(value[0]) : text(value);
  };

  return {
    async settings() {
      return {
        items: [
          {
            key: 'site', title: '站点地址', type: 'radio', role: 'mirror',
            description: '默认永久地址 alicesw.com；打不开时换镜像域名，书架和阅读记录是同一账号。',
            options: SITES, defaultValue: 'https://www.alicesw.com',
          },
          {
            key: 'customSite', title: '自定义域名', type: 'text',
            description: '可选，填了优先于上面的站点地址。例如 alicesw7.homes 或 www.alicesw9.homes，不用带 https://。Orbis 沙箱只放行插件声明过的域名：已声明 alicesw.com、alicesw.homes 及 alicesw1~20.homes（含 www），换了全新域名需要更新插件。',
            placeholder: 'alicesw7.homes',
          },
          {
            key: 'discover', title: '发现页', type: 'radio',
            description: '发现页默认展示热度周榜（近 7 天），也可以切回最近更新。',
            options: {weekly: '热度周榜', latest: '最近更新'},
            defaultValue: 'weekly',
          },
          {
            key: 'splitParagraphs', title: '长段落拆分', type: 'radio',
            description: '把过长的正文段落按句子拆短，方便手机阅读。',
            options: {moderate: '适中（约150字一段）', fine: '拆细（约90字一段）', off: '不拆'},
            defaultValue: 'moderate',
          },
          {
            key: 'accessToken', title: 'access_token', type: 'secret', secret: true,
            description: '可选。浏览器登录爱丽丝书屋后，在开发者工具的 localStorage 里复制 access_token 填这里，书架和登录后章节才能用。不填也能浏览、搜索和读免费章节。',
          },
          {
            key: 'refreshToken', title: 'refresh_token', type: 'secret', secret: true,
            description: '可选，和 access_token 一起复制。填了之后令牌过期插件会自动续期，不用反复粘贴。',
          },
        ],
      };
    },

    async loginUi(input) {
      return {
        webLoginUrl: base(input) + '/login',
        fields: [
          {key: 'accessToken', label: 'access_token', type: 'password', secret: true},
          {key: 'refreshToken', label: 'refresh_token（可选）', type: 'password', secret: true},
        ],
        tips: '站点登录带图片验证码且令牌存在浏览器 localStorage 里，插件没法直接接管登录表单。先在浏览器登录爱丽丝书屋，从 localStorage 复制 access_token（和 refresh_token）填到这里或插件设置里；只浏览和读免费章节不用填。',
      };
    },

    async login(values) {
      const access = text(values?.accessToken);
      const refresh = text(values?.refreshToken);
      if (!access && !refresh) {
        throw host.error('BAD_INPUT', '请填入 access_token');
      }
      let session = {access, refresh, settingsHash: access ? access.slice(-12) : ''};
      if (!access && refresh) {
        session = await refreshSession(values, session) || session;
      }
      await saveSession(session);
      const me = await api(values, '/users/me', {auth: true}).catch(() => null);
      if (!me) {
        sessionMemo = null;
        throw host.error('AUTH_REQUIRED', '令牌无效或已过期，请重新从浏览器复制');
      }
      return {loggedIn: true, session: {token: session.access}};
    },

    async logout() {
      sessionMemo = null;
      try { await host.storage?.remove(SESSION_KEY); } catch { /* ignore */ }
      return {ok: true, message: '已清除本地保存的令牌（设置里填的需手动删）'};
    },

    async profile(input) {
      const session = await loadSession(input);
      if (!session?.access && !session?.refresh) return {loggedIn: false};
      const raw = await api(input, '/users/me', {auth: true}).catch(() => null);
      const me = raw?.user || raw;
      if (!me) return {loggedIn: false};
      return {
        loggedIn: true,
        nickname: text(me.nickname || me.username) || undefined,
        name: text(me.username || me.nickname) || undefined,
      };
    },

    async filters(input) {
      const [categories, tags] = await Promise.all([
        api(input, '/categories').catch(() => []),
        api(input, '/tags').catch(() => []),
      ]);
      const categoryOptions = {};
      for (const category of Array.isArray(categories) ? categories : []) {
        if (category?.id && category?.name) categoryOptions[String(category.id)] = category.name;
      }
      const tagOptions = {};
      for (const tag of Array.isArray(tags) ? tags : []) {
        if (tag?.name) tagOptions[tag.name] = tag.name;
      }
      return {
        items: {
          category: {title: '分类', options: categoryOptions},
          tag: {title: '标签', options: tagOptions},
          status: {
            title: '状态',
            options: {published: '连载中', completed: '已完结'},
          },
          sort: {
            title: '排序', default: 'latest',
            options: {
              latest: '最近更新', hot: '综合热门', popular: '最多阅读',
              favorites: '最多收藏', words: '字数最多', newest: '最新上架',
            },
          },
        },
      };
    },

    async latest(input) {
      const pageNumber = page(input?.page);
      if (text(input?.settings?.discover) === 'latest') {
        const data = await api(input, '/books' + queryString({
          page: pageNumber, page_size: PAGE_SIZE,
          sort_by: 'last_chapter_at', sort_order: 'desc',
        }));
        return bookPage(input, data, pageNumber);
      }
      // Discover = weekly hot ranking (热度榜, period=week). Resolve the
      // operation block id instead of hardcoding it; fall back to the
      // current id if the block list cannot be read.
      let blockId = 18;
      try {
        const blocks = await api(input, '/operations/blocks?placement=ranking');
        const hot = (Array.isArray(blocks) ? blocks : []).find((block) =>
          block?.source === 'hot' && !block?.book_status && block?.id);
        if (hot) blockId = hot.id;
      } catch { /* keep fallback id */ }
      const data = await api(input,
        `/operations/blocks/${encodeURIComponent(blockId)}/books` + queryString({
          page: pageNumber, page_size: PAGE_SIZE, period: 'week',
        }));
      return bookPage(input, data, pageNumber);
    },

    async search(input) {
      const pageNumber = page(input?.page);
      const query = text(input?.query);
      const tag = firstFilter(input, 'tag')
        || (input?.field === 'tag' ? text(input?.tagId) || query : '');
      const data = await api(input, '/books' + queryString({
        page: pageNumber,
        page_size: PAGE_SIZE,
        ...sortParams(input),
        keyword: tag && query === tag ? '' : query,
        category_id: firstFilter(input, 'category'),
        tag,
        status: firstFilter(input, 'status'),
      }));
      return bookPage(input, data, pageNumber);
    },

    async detail(input) {
      const book = await api(input, `/books/${encodeURIComponent(text(input?.itemId))}`);
      const item = toItem(input, book);
      return {
        ...item,
        description: text(book.synopsis, 4000) || item.description || '',
        authors: item.authors || [],
        ...(text(book.last_chapter_title) ? {latestChapter: text(book.last_chapter_title, 200)} : {}),
      };
    },

    async chapters(input) {
      const pageNumber = page(input?.page);
      const rows = await api(input, `/books/${encodeURIComponent(text(input?.itemId))}/chapters`);
      const all = (Array.isArray(rows) ? rows : [])
        .filter((row) => row?.chapter_no)
        .map((row) => ({
          id: String(row.chapter_no),
          title: text(row.display_title || row.title, 200) || `第${row.chapter_number ?? ''}章`,
          vip: Number(row.unlock_price) > 0 && row.is_unlocked !== true,
          ...(row.published_at ? {airDate: String(row.published_at)} : {}),
        }));
      const start = (pageNumber - 1) * CHAPTER_PAGE;
      return {
        items: all.slice(start, start + CHAPTER_PAGE),
        nextPage: start + CHAPTER_PAGE < all.length ? pageNumber + 1 : null,
      };
    },

    async read(input) {
      const chapterNo = encodeURIComponent(text(input?.chapterId));
      const fetchChapter = async (token) => {
        try {
          return await api(input, `/chapters/${chapterNo}`, {
            auth: true,
            headers: {'X-Reader-Client': 'web-reader-1', 'X-Reader-Token': token},
          });
        } catch (error) {
          // Anonymous reading is allowed for free chapters; only insist on
          // auth when the site itself says the chapter is locked.
          if (error?.code === 'AUTH_REQUIRED') {
            return api(input, `/chapters/${chapterNo}`, {
              headers: {'X-Reader-Client': 'web-reader-1', 'X-Reader-Token': token},
            });
          }
          throw error;
        }
      };
      let data;
      let ticket = await readerTicket(input);
      try {
        data = await fetchChapter(ticket);
      } catch (error) {
        if (!/READER_TICKET|阅读票据|浏览器正常访问/.test(String(error?.message || ''))) throw error;
        ticketMemo = null;
        try { await host.storage?.remove(TICKET_KEY); } catch { /* ignore */ }
        ticket = await readerTicket(input);
        data = await fetchChapter(ticket);
      }
      if (data && !text(data.content) && data.content_encoded && data.content_nonce) {
        data = {...data, content: decodeShieldContent(
          String(data.content_encoded), String(data.content_nonce), ticket)};
      }
      if (data?.can_read === false || !text(data?.content)) {
        throw host.error('AUTH_REQUIRED',
          '这一章需要登录或解锁：先在插件设置里填 access_token，付费章还要在站点上解锁');
      }
      return {kind: 'novel', blocks: htmlBlocks(input, String(data.content))};
    },

    async library(input) {
      const pageNumber = page(input?.page);
      const session = await loadSession(input);
      if (!session?.access && !session?.refresh) {
        throw host.error('AUTH_REQUIRED', '看书架要先在插件设置里填 access_token');
      }
      const data = await api(input, '/bookshelf' + queryString({
        page: pageNumber, page_size: PAGE_SIZE,
      }), {auth: true});
      const rows = Array.isArray(data) ? data
        : Array.isArray(data?.items) ? data.items
        : Array.isArray(data?.books) ? data.books
        : Array.isArray(data?.list) ? data.list : [];
      // Shelf rows flatten the book as book_id/book_title/book_author/...;
      // row.id is the shelf entry id, NOT the book id.
      const books = rows.map((row) => {
        if (row?.book?.id) return row.book;
        if (row?.book_id) {
          return {
            id: row.book_id,
            book_no: row.book_no,
            title: row.book_title,
            author_name: row.book_author,
            importer_name: row.importer_name,
            cover_url: row.book_cover_url,
            status: row.book_status,
            chapter_count: row.chapter_count,
            word_count: row.word_count,
            last_chapter_at: row.last_chapter_at,
            tags: row.matched_tags,
            synopsis: row.book_synopsis || row.synopsis,
          };
        }
        return row;
      }).filter((book) => book?.id && book?.title);
      const totalPages = Number(data?.pagination?.total_pages ?? data?.total_pages) || 0;
      return {
        items: books.map((book) => toItem(input, book)),
        nextPage: totalPages && pageNumber < totalPages ? pageNumber + 1
          : rows.length >= PAGE_SIZE ? pageNumber + 1 : null,
      };
    },

    async addToLibrary(input) {
      await api(input, `/bookshelf/books/${encodeURIComponent(text(input?.itemId))}`, {
        method: 'POST', body: {}, auth: true,
      });
      return {ok: true, message: '已加入爱丽丝书屋书架'};
    },

    async removeFromLibrary() {
      // The sandbox only allows GET/POST; the site removes via DELETE.
      throw host.error('ACCESS_DENIED', '插件里暂时移不出书架，请在爱丽丝书屋网站上移除');
    },
  };

  // Some responses ship RC4-encoded content instead of plain HTML:
  // base64 ciphertext, key "nb-rs-v1:{nonce}:{readerTicket}".
  function decodeShieldContent(encoded, nonce, ticket) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const clean = encoded.replace(/\s+/g, '');
    const bytes = [];
    let buffer = 0;
    let bits = 0;
    for (const char of clean) {
      if (char === '=') break;
      const value = alphabet.indexOf(char);
      if (value < 0) continue;
      buffer = (buffer << 6) | value;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((buffer >> bits) & 0xff);
      }
    }
    const key = `nb-rs-v1:${nonce}:${ticket}`;
    const box = Array.from({length: 256}, (_, i) => i);
    let j = 0;
    for (let i = 0; i < 256; i++) {
      j = (j + box[i] + key.charCodeAt(i % key.length)) & 0xff;
      [box[i], box[j]] = [box[j], box[i]];
    }
    let a = 0;
    j = 0;
    const plain = bytes.map((byte) => {
      a = (a + 1) & 0xff;
      j = (j + box[a]) & 0xff;
      [box[a], box[j]] = [box[j], box[a]];
      return byte ^ box[(box[a] + box[j]) & 0xff];
    });
    let result = '';
    for (let i = 0; i < plain.length;) {
      const lead = plain[i++];
      if (lead < 0x80) {
        result += String.fromCharCode(lead);
      } else if ((lead & 0xe0) === 0xc0 && i < plain.length) {
        result += String.fromCharCode(((lead & 0x1f) << 6) | (plain[i++] & 0x3f));
      } else if ((lead & 0xf0) === 0xe0 && i + 1 < plain.length) {
        result += String.fromCharCode(
          ((lead & 0x0f) << 12) | ((plain[i++] & 0x3f) << 6) | (plain[i++] & 0x3f));
      } else if ((lead & 0xf8) === 0xf0 && i + 2 < plain.length) {
        const code = ((lead & 0x07) << 18) | ((plain[i++] & 0x3f) << 12)
          | ((plain[i++] & 0x3f) << 6) | (plain[i++] & 0x3f);
        result += String.fromCodePoint(code);
      } else {
        result += '\uFFFD';
      }
    }
    return result;
  }

  function htmlBlocks(input, html) {
    const blocks = [];
    const decode = (value) => value
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'")
      .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
      .replace(/&amp;/gi, '&');
    const pushText = (raw) => {
      const value = decode(String(raw).replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      if (!value) return;
      for (const part of splitParagraph(value)) {
        blocks.push({type: 'paragraph', text: part});
      }
    };
    const splitMode = text(input?.settings?.splitParagraphs) || 'moderate';
    const splitTarget = splitMode === 'fine' ? 90 : splitMode === 'off' ? 0 : 150;
    function splitParagraph(value) {
      if (!splitTarget || value.length <= splitTarget * 1.5) return [value];
      let units = value.match(/[^。！？…]+(?:[。！？]+|…+)[」』】）)]*|[^。！？…]+$/g) || [value];
      units = units.map((unit) => unit.trim()).filter(Boolean);
      if (units.length <= 1) {
        units = (value.match(/[^；，、]+[；，、]?/g) || [value])
          .map((unit) => unit.trim()).filter(Boolean);
      }
      if (units.length <= 1) return [value];
      const chunks = [];
      let current = '';
      for (const unit of units) {
        if (current && current.length + unit.length > splitTarget * 1.4) {
          chunks.push(current);
          current = unit;
        } else {
          current += unit;
        }
        if (current.length >= splitTarget) {
          chunks.push(current);
          current = '';
        }
      }
      if (current) {
        if (chunks.length && current.length < splitTarget * 0.4) {
          chunks[chunks.length - 1] += current;
        } else {
          chunks.push(current);
        }
      }
      return chunks.length ? chunks : [value];
    }
    const tokenPattern = /<img[^>]+src=["']([^"']+)["'][^>]*>|<p[^>]*>([\s\S]*?)<\/p>|<br\s*\/?>/gi;
    let match;
    let lastIndex = 0;
    let sawMarkup = false;
    while ((match = tokenPattern.exec(html)) !== null) {
      sawMarkup = true;
      if (match.index > lastIndex) pushText(html.slice(lastIndex, match.index));
      if (match[1]) {
        const src = decode(match[1]);
        const url = src.startsWith('/') ? base(input) + src : src;
        if (/^https:\/\/(www\.)?alicesw\d*\.(homes|com)\//.test(url)
          || url.startsWith(base(input) + '/')
          || url.startsWith('https://img.321cdn.com/')) {
          blocks.push({type: 'image', resource: {url}});
        }
      } else if (match[2] !== undefined) {
        pushText(match[2]);
      }
      lastIndex = tokenPattern.lastIndex;
    }
    if (lastIndex < html.length) pushText(html.slice(lastIndex));
    if (!sawMarkup) {
      for (const line of html.split(/\n+/)) pushText(line);
    }
    return blocks.length ? blocks : [{type: 'paragraph', text: '（本章没有可显示的正文）'}];
  }
}
