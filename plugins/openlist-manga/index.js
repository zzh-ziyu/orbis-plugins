// OpenList manga connector: browse a self-hosted OpenList drive and
// read image folders as manga chapters. Self-contained: no Node, DOM,
// fetch, URL or Buffer globals (Orbis sandbox).
/** @param {import('../../../orbis-connector-starter/sdk/fanfan.d.ts').Host} host */
export default function createPlugin(host) {
  const SESSION_KEY = 'openlist.session.v1';
  const CONFIG_KEY = 'openlist.config.v1';
  // Owner's OpenList server, prefilled at his request so no manual
  // entry is needed. No credentials in code; login still required.
  const DEFAULT_SERVER = 'https://139.196.155.138';
  const IMAGE_RE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i;
  const ARCHIVE_RE = /\.(cbz|zip|cbr|rar|7z)$/i;
  const PAGE_SIZE = 60;

  const text = (v, max = 512) =>
    (typeof v === 'string' ? v.trim().slice(0, max) : '');

  // Host settings shapes vary (real device: the value shown in the
  // settings UI was not under input.settings, so the plugin claimed
  // it was unset). Merge every plausible layer: the input itself,
  // .settings, and values/fields/data/credentials/input either as the
  // settings dict itself or wrapping one, plus [{key, value}] arrays.
  function settingsOf(input) {
    const merged = {};
    const absorb = (layer) => {
      if (!layer || typeof layer !== 'object') return;
      if (Array.isArray(layer)) {
        for (const row of layer) {
          if (row && typeof row === 'object' && typeof row.key === 'string'
            && typeof row.value === 'string' && row.value.trim()
            && !(row.key in merged)) merged[row.key] = row.value;
        }
        return;
      }
      for (const key of ['server', 'rootPath']) {
        if (typeof layer[key] === 'string' && layer[key].trim()
          && !(key in merged)) merged[key] = layer[key];
      }
    };
    if (input && typeof input === 'object') {
      const layers = [input, input.settings, input.values, input.fields,
        input.data, input.credentials, input.input];
      for (const layer of layers) {
        absorb(layer);
        if (layer && typeof layer === 'object' && !Array.isArray(layer)) {
          absorb(layer.settings);
          absorb(layer.values);
        }
      }
    }
    return merged;
  }

  // Manual URL parsing: sandbox has no URL global.
  function parseServer(raw) {
    const value = text(raw, 300).replace(/\/+$/, '');
    if (!value) {
      throw host.error('BAD_INPUT',
        '未填 OpenList 服务器地址：请在登录页或插件设置填写（如 https://你的域名）');
    }
    const match = /^(https?):\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::(\d{1,5}))?(\/[^\s?#]*)?$/
      .exec(value);
    if (!match) {
      throw host.error('BAD_INPUT',
        `服务器地址格式不对：${value}，请填 https://域名 或 https://IP，不要带账号密码`);
    }
    return {base: value, scheme: match[1], hostName: match[2]};
  }

  function assertTrust(parsed) {
    // The prefilled server is declared in manifest baseUrl/origins,
    // so the host allows it without trust mode; any other address
    // the user types still needs unrestricted network.
    if (parsed.base === DEFAULT_SERVER) return;
    if (host.runtime?.unrestricted) return;
    throw host.error('ACCESS_DENIED',
      `无法连接 ${parsed.base}：自建 OpenList 地址不在插件声明域名内，`
      + '请在插件详情开启信任模式（宽松网络）后再试。'
      + '若服务器是自签证书，系统仍可能拒绝连接，建议配域名与正规证书。');
  }

  async function storageGetJson(key) {
    try {
      const raw = await host.storage?.get(key);
      if (!raw) return null;
      return typeof raw === 'object' ? raw : JSON.parse(raw);
    } catch { return null; }
  }
  async function storageSetJson(key, value) {
    try { await host.storage?.set(key, JSON.stringify(value)); } catch { /* best effort */ }
  }
  async function storageRemove(key) {
    try { await host.storage?.remove(key); } catch { /* best effort */ }
  }

  let sessionMemo = null;
  async function session(input) {
    if (!sessionMemo) sessionMemo = await storageGetJson(SESSION_KEY);
    const configured = text(settingsOf(input).server, 300).replace(/\/+$/, '');
    // Only an explicitly configured address can stale the session;
    // the prefilled default must not invalidate a login made against
    // another address typed on the login page.
    if (sessionMemo && configured && configured !== sessionMemo.server) {
      return {...sessionMemo, stale: true, previousServer: sessionMemo.server,
        server: configured};
    }
    return sessionMemo;
  }

  async function requireSession(input) {
    const current = await session(input);
    if (!current?.token) {
      throw host.error('AUTH_REQUIRED',
        '未登录 OpenList：请点登录填账号密码（服务器地址已预填）');
    }
    if (current.stale) {
      throw host.error('AUTH_REQUIRED',
        `服务器地址已变更（${current.previousServer} → ${current.server}），请重新登录`);
    }
    assertTrust(parseServer(current.server));
    return current;
  }

  async function api(current, path, body) {
    let response;
    try {
      response = await host.request({
        url: current.server + path,
        method: 'POST',
        headers: {'Content-Type': 'application/json',
          ...(current.token ? {Authorization: current.token} : {})},
        body: JSON.stringify(body || {}),
      });
    } catch (error) {
      throw host.error('NETWORK_ERROR',
        `连不上 OpenList 服务器 ${current.server}：${text(error?.message, 200) || '网络错误'}。`
        + '若是自签证书，系统会拒绝连接，请给服务器配域名与正规证书；'
        + '也请确认已开启信任模式。');
    }
    let data = null;
    try { data = JSON.parse(response.body); } catch { /* handled below */ }
    const code = data?.code ?? response.status;
    if (code === 401 || response.status === 401) {
      throw host.error('AUTH_REQUIRED',
        'OpenList 登录已失效或账号密码不对，请重新登录');
    }
    if (code !== 200 || !data) {
      throw host.error('HTTP_ERROR',
        `OpenList 请求失败（${code}）：${text(data?.message, 200) || '服务器没有返回有效数据'}`);
    }
    return data.data;
  }

  async function rootPath(input) {
    let raw = text(settingsOf(input).rootPath, 300);
    if (!raw) raw = text((await storageGetJson(CONFIG_KEY))?.rootPath, 300);
    if (!raw) return '/';
    return raw.startsWith('/') ? raw.replace(/\/+$/, '') || '/' : '/' + raw;
  }

  const joinPath = (parent, name) =>
    (parent === '/' ? '' : parent) + '/' + name;
  const baseName = (path) => path.split('/').filter(Boolean).pop() || path;
  const idOf = (path) => encodeURIComponent(path);
  function pathOf(id) {
    if (typeof id !== 'string' || !id) {
      throw host.error('BAD_INPUT', '缺少漫画或章节标识');
    }
    try {
      const path = decodeURIComponent(id);
      if (!path.startsWith('/')) throw new Error('bad');
      return path;
    } catch {
      throw host.error('BAD_INPUT', '漫画或章节标识无效');
    }
  }

  function naturalCompare(a, b) {
    const chunks = (s) => s.split(/(\d+)/);
    const ca = chunks(a); const cb = chunks(b);
    for (let i = 0; i < Math.max(ca.length, cb.length); i++) {
      if (ca[i] === undefined) return -1;
      if (cb[i] === undefined) return 1;
      const na = /^\d+$/.test(ca[i]) ? Number(ca[i]) : null;
      const nb = /^\d+$/.test(cb[i]) ? Number(cb[i]) : null;
      if (na !== null && nb !== null) {
        if (na !== nb) return na - nb;
      } else if (ca[i] !== cb[i]) {
        return ca[i] < cb[i] ? -1 : 1;
      }
    }
    return 0;
  }

  async function listDir(current, path) {
    const data = await api(current, '/api/fs/list', {
      path, password: '', page: 1, per_page: 0, refresh: false,
    });
    return Array.isArray(data?.content) ? data.content : [];
  }

  function itemOf(current, path, entry) {
    const archive = !entry.is_dir && ARCHIVE_RE.test(entry.name || '');
    return {
      id: idOf(path),
      url: current.server + path.split('/').map(encodeURIComponent).join('/'),
      title: text(entry.name, 300) || baseName(path),
      description: entry.is_dir ? '文件夹漫画' : (archive
        ? '压缩包（需先在网盘解压成图片文件夹才能读）' : ''),
      tags: entry.is_dir ? ['文件夹'] : ['压缩包'],
    };
  }

  function pageSlice(items, pageNumber) {
    const page = Number.isSafeInteger(pageNumber) && pageNumber >= 1
      ? pageNumber : 1;
    const start = (page - 1) * PAGE_SIZE;
    const slice = items.slice(start, start + PAGE_SIZE);
    return {items: slice,
      nextPage: start + PAGE_SIZE < items.length ? page + 1 : null};
  }

  const plugin = {
    async settings(input) {
      const server = text(settingsOf(input).server, 300)
        || text((await storageGetJson(CONFIG_KEY))?.server, 300)
        || DEFAULT_SERVER;
      return {
        items: [
          {key: 'server', title: '服务器地址', type: 'text', role: 'baseUrl',
            defaultValue: DEFAULT_SERVER,
            description: 'OpenList 地址，已预填主人服务器，一般不用改。'
              + `当前：${server}。裸 IP 需开启信任模式。`},
          {key: 'rootPath', title: '起始目录', type: 'text',
            description: '发现页从哪个目录开始列，如 /OneDrive/漫画；留空为根目录。'},
        ],
      };
    },

    async loginUi(input) {
      const server = text(settingsOf(input).server, 300)
        || text((await storageGetJson(CONFIG_KEY))?.server, 300)
        || DEFAULT_SERVER;
      // Form login only, no webLoginUrl: with a web entry the host
      // opens that page first and hides the form behind manual login
      // (real device: it opened the placeholder origin and failed).
      // origin scopes the credential vault to the declared server.
      return {
        origin: DEFAULT_SERVER,
        captureWebCookies: false,
        fields: [
          {key: 'server', label: '服务器地址（已预填）', type: 'text',
            defaultValue: server},
          {key: 'username', label: 'OpenList 用户名', type: 'text'},
          {key: 'password', label: '密码', type: 'password', secret: true},
        ],
        tips: `直接填账号密码登录 ${server}，不打开网页；凭据只发往这个地址，密码不保存。`
          + '若宿主拦截裸 IP，再到插件详情开启信任模式。',
      };
    },

    async login(input) {
      const root = (input && typeof input === 'object') ? input : {};
      const layers = [root, root.values, root.fields, root.data,
        root.credentials, root.input]
        .filter((layer) => layer && typeof layer === 'object'
          && !Array.isArray(layer));
      const pick = (key) => {
        for (const layer of layers) {
          const value = layer[key] ?? layer.settings?.[key];
          if (typeof value === 'string' && value.trim()) return value;
        }
        return '';
      };
      const username = text(pick('username'), 200);
      const password = pick('password');
      if (!username || !password) {
        throw host.error('BAD_INPUT', '请输入 OpenList 用户名和密码');
      }
      const parsed = parseServer(pick('server')
        || settingsOf(input).server
        || text((await storageGetJson(CONFIG_KEY))?.server, 300)
        || DEFAULT_SERVER);
      assertTrust(parsed);
      const data = await api({server: parsed.base, token: ''},
        '/api/auth/login', {username, password});
      if (!data?.token) {
        throw host.error('AUTH_REQUIRED',
          'OpenList 没有返回登录令牌，请核对账号密码');
      }
      sessionMemo = {server: parsed.base, token: data.token, username};
      await storageSetJson(SESSION_KEY, sessionMemo);
      // Remember the address actually used, so later calls work even
      // when the host does not pass settings back to the plugin.
      await storageSetJson(CONFIG_KEY, {server: parsed.base,
        rootPath: text(settingsOf(input).rootPath, 300)});
      return {loggedIn: true, server: parsed.base, username,
        message: `已登录 ${parsed.base}（用户 ${username}）`};
    },

    async profile(input) {
      const current = await session(input);
      if (!current?.token) {
        return {loggedIn: false, message: '未登录 OpenList，请点登录（服务器地址已预填）'};
      }
      if (current.stale) {
        return {loggedIn: false, server: current.server,
          message: '服务器地址已变更，旧登录已失效，请重新登录'};
      }
      try {
        assertTrust(parseServer(current.server));
        await api(current, '/api/fs/list',
          {path: '/', password: '', page: 1, per_page: 1, refresh: false});
      } catch (error) {
        if (error?.code === 'AUTH_REQUIRED') {
          return {loggedIn: false, server: current.server,
            message: 'OpenList 登录已失效，请重新登录'};
        }
        throw error;
      }
      return {loggedIn: true, nickname: current.username,
        username: current.username, server: current.server,
        message: `已登录 ${current.server}（用户 ${current.username}）`};
    },

    async accountProfile(input) {
      const state = await plugin.profile(input);
      if (!state.loggedIn) return {signedIn: false};
      const name = text(state.username, 512);
      return {signedIn: true,
        ...(name ? {displayName: name, handle: name} : {})};
    },

    async logout() {
      sessionMemo = null;
      await storageRemove(SESSION_KEY);
      return {loggedIn: false, message: '已退出 OpenList 登录'};
    },

    async latest(input) {
      const current = await requireSession(input);
      const root = await rootPath(input);
      const entries = await listDir(current, root);
      const items = entries
        .filter((e) => e.is_dir || ARCHIVE_RE.test(e.name || ''))
        .sort((a, b) => (b.is_dir - a.is_dir) || naturalCompare(a.name || '', b.name || ''))
        .map((e) => itemOf(current, joinPath(root, e.name), e));
      return pageSlice(items, input?.page);
    },

    async search(input) {
      const query = text(input?.query, 200);
      if (!query) throw host.error('BAD_INPUT', '请输入搜索词');
      const current = await requireSession(input);
      const data = await api(current, '/api/fs/search', {
        parent: await rootPath(input), keywords: query, scope: 0,
        page: 1, per_page: 200,
      });
      const rows = Array.isArray(data?.content) ? data.content : [];
      const items = rows
        .filter((e) => e.is_dir || ARCHIVE_RE.test(e.name || ''))
        .map((e) => itemOf(current, joinPath(e.parent || '/', e.name), e));
      return pageSlice(items, input?.page);
    },

    async detail(input) {
      const current = await requireSession(input);
      const path = pathOf(input?.itemId);
      const data = await api(current, '/api/fs/get',
        {path, password: ''});
      const entry = {name: data?.name || baseName(path),
        is_dir: Boolean(data?.is_dir)};
      return {...itemOf(current, path, entry),
        description: entry.is_dir
          ? `OpenList 文件夹：${path}。子文件夹作章节，图片按页阅读。`
          : `OpenList 压缩包：${path}。沙箱内解不了 cbz/zip，`
            + '请先在网盘里解压成图片文件夹再读。'};
    },

    async chapters(input) {
      const current = await requireSession(input);
      const path = pathOf(input?.itemId);
      if (ARCHIVE_RE.test(path)) {
        return {items: [{id: idOf(path),
          title: '全册（压缩包，需先解压）'}], nextPage: null};
      }
      const entries = await listDir(current, path);
      const images = entries.filter((e) => !e.is_dir
        && IMAGE_RE.test(e.name || ''));
      const folders = entries.filter((e) => e.is_dir)
        .sort((a, b) => naturalCompare(a.name || '', b.name || ''));
      const items = [];
      if (images.length) {
        items.push({id: idOf(path), title: `正文（${images.length} 页）`});
      }
      for (const folder of folders) {
        items.push({id: idOf(joinPath(path, folder.name)),
          title: text(folder.name, 300)});
      }
      if (!items.length) {
        throw host.error('NOT_FOUND',
          '这个文件夹里没有图片或子文件夹，不是可读的漫画目录');
      }
      return pageSlice(items, input?.page);
    },

    async read(input) {
      const current = await requireSession(input);
      const path = pathOf(input?.chapterId || input?.itemId);
      if (ARCHIVE_RE.test(path)) {
        throw host.error('BAD_INPUT',
          'cbz/zip 压缩包在 Orbis 沙箱内解不了：请先在 OpenList 里'
          + '把压缩包解压成图片文件夹，再回来读。');
      }
      const entries = await listDir(current, path);
      const images = entries
        .filter((e) => !e.is_dir && IMAGE_RE.test(e.name || ''))
        .sort((a, b) => naturalCompare(a.name || '', b.name || ''));
      if (!images.length) {
        throw host.error('NOT_FOUND', '这一章里没有图片');
      }
      const pages = [];
      for (const image of images.slice(0, 500)) {
        const filePath = joinPath(path, image.name);
        const data = await api(current, '/api/fs/get',
          {path: filePath, password: ''});
        const url = text(data?.raw_url, 2000)
          || (current.server + '/d'
            + filePath.split('/').map(encodeURIComponent).join('/')
            + (data?.sign ? `?sign=${encodeURIComponent(data.sign)}` : ''));
        pages.push({url, headers: {Referer: current.server + '/'}});
      }
      return {kind: 'manga', pages};
    },
  };
  return plugin;
}
