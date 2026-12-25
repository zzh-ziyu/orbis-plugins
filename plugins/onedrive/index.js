// Orbis connector for browsing a personal OneDrive and reading txt/epub files.
// Auth: your own Microsoft Entra app (public client) + a refresh token obtained
// once via device-code login (see scripts/onedrive_device_login.py in the
// subscription repository). The plugin exchanges it for short-lived access
// tokens and persists rotated refresh tokens in host.storage.
// Browsing model: folders and txt/epub files are items; a folder's chapters
// are its readable files, subfolders appear under "related" and in search.
export default function createPlugin(host) {
  const GRAPH = 'https://graph.microsoft.com/v1.0';
  const TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
  const PAGE_SIZE = 30;
  const SELECT = 'id,name,size,folder,file,lastModifiedDateTime,parentReference,webUrl';
  const READABLE = /\.(txt|epub)$/i;

  function config(input = {}) {
    const clientId = String(input.settings?.clientId || '').trim();
    const refreshToken = String(input.settings?.refreshToken || '').trim();
    if (!clientId || !refreshToken) {
      throw host.error('AUTH_REQUIRED', '请在插件设置里填写 Entra 应用的 Client ID 和刷新令牌');
    }
    return {
      clientId,
      refreshToken,
      clientSecret: String(input.settings?.clientSecret || '').trim(),
      rootPath: String(input.settings?.rootPath || '').trim().replace(/^\/+|\/+$/g, ''),
    };
  }

  function pageOf(input) {
    const page = input.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1) throw host.error('BAD_INPUT', '页码必须从 1 开始');
    return page;
  }

  function form(fields) {
    return Object.entries(fields)
      .filter(([, value]) => value !== undefined && value !== '')
      .map(([key, value]) => encodeURIComponent(key) + '=' + encodeURIComponent(value))
      .join('&');
  }

  async function accessToken(input, forceRefresh = false) {
    const cfg = config(input);
    const settingsHash = (await host.crypto.sha256(cfg.clientId + '\u0000' + cfg.refreshToken, 'hex')).slice(0, 16);
    let stored = null;
    try {
      const raw = await host.storage?.get('onedrive.session');
      if (raw) stored = JSON.parse(raw);
    } catch { stored = null; }
    const sameSettings = stored?.settingsHash === settingsHash;
    if (!forceRefresh && sameSettings && stored.accessToken && stored.expiresAt > Date.now() + 60_000) {
      return stored.accessToken;
    }
    const refreshToken = sameSettings && stored.refreshToken ? stored.refreshToken : cfg.refreshToken;
    const response = await host.request({
      url: TOKEN_URL,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret || undefined,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        scope: 'Files.Read offline_access User.Read',
      }),
    });
    let data;
    try { data = JSON.parse(response.body); } catch { data = null; }
    if (response.status < 200 || response.status >= 300 || !data?.access_token) {
      throw host.error('AUTH_REQUIRED',
        '微软授权已失效：检查 Client ID/刷新令牌，或重新运行设备码登录获取新令牌');
    }
    try {
      await host.storage?.set('onedrive.session', JSON.stringify({
        settingsHash,
        accessToken: data.access_token,
        refreshToken: data.refresh_token || refreshToken,
        expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
      }));
    } catch { /* storage is best-effort; token still works for this call */ }
    return data.access_token;
  }

  async function graph(input, path) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await accessToken(input, attempt === 1);
      const response = await host.request({
        url: GRAPH + path,
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: 'Bearer ' + token },
      });
      if (response.status === 401 && attempt === 0) continue;
      if (response.status === 401 || response.status === 403) {
        throw host.error('AUTH_REQUIRED', 'OneDrive 授权被拒绝，请重新登录获取刷新令牌');
      }
      if (response.status === 404) throw host.error('NOT_FOUND', '文件或文件夹不存在，路径可能已变化');
      if (response.status === 429) throw host.error('RATE_LIMITED', '微软接口限流，请稍后再试');
      if (response.status < 200 || response.status >= 300) {
        throw host.error('HTTP_ERROR', 'OneDrive 暂不可用（HTTP ' + response.status + '）');
      }
      try { return JSON.parse(response.body); }
      catch { throw host.error('PARSE_ERROR', '微软接口没有返回有效 JSON'); }
    }
    throw host.error('AUTH_REQUIRED', 'OneDrive 授权已失效');
  }

  function encodePath(path) {
    return String(path).split('/').map(encodeURIComponent).join('/');
  }

  function childrenPath(input, itemId) {
    if (itemId) return `/me/drive/items/${encodeURIComponent(itemId)}/children?$select=${SELECT}&$top=200`;
    const { rootPath } = config(input);
    return rootPath
      ? `/me/drive/root:/${encodePath(rootPath)}:/children?$select=${SELECT}&$top=200`
      : `/me/drive/root/children?$select=${SELECT}&$top=200`;
  }

  async function children(input, itemId) {
    const data = await graph(input, childrenPath(input, itemId));
    return { items: Array.isArray(data.value) ? data.value : [], truncated: Boolean(data['@odata.nextLink']) };
  }

  function isFolder(item) { return Boolean(item.folder); }
  function isReadable(item) { return !item.folder && READABLE.test(item.name || ''); }
  function extOf(name) { return (String(name).match(/\.([^.]+)$/)?.[1] || '').toLowerCase(); }

  function displayPath(item) {
    const parent = decodeURIComponent(item.parentReference?.path || '').replace(/^\/drive\/root:?/, '');
    return (parent ? parent + '/' : '/') + item.name;
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
    return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  }

  function toItem(item) {
    const folder = isFolder(item);
    return {
      id: (folder ? 'd:' : 'f:') + item.id,
      title: folder ? item.name : item.name.replace(/\.(txt|epub)$/i, ''),
      url: item.webUrl || 'https://onedrive.live.com/',
      authors: [],
      description: [
        displayPath(item),
        folder ? `文件夹 · ${item.folder.childCount ?? '?'} 项` : formatSize(item.size),
        item.lastModifiedDateTime ? '更新于 ' + item.lastModifiedDateTime.slice(0, 10) : '',
      ].filter(Boolean).join('\n'),
      tags: folder ? ['文件夹'] : [extOf(item.name).toUpperCase()],
      lastUpdate: item.lastModifiedDateTime || undefined,
    };
  }

  function paginate(input, items) {
    const page = pageOf(input);
    const start = (page - 1) * PAGE_SIZE;
    return {
      items: items.slice(start, start + PAGE_SIZE).map(toItem),
      nextPage: start + PAGE_SIZE < items.length ? page + 1 : null,
    };
  }

  function parseItemId(itemId) {
    const match = String(itemId || '').match(/^([df]):(.+)$/);
    if (!match) throw host.error('BAD_INPUT', '条目标识无效，请重新搜索');
    return { folder: match[1] === 'd', id: match[2] };
  }

  async function itemMeta(input, id) {
    return graph(input, `/me/drive/items/${encodeURIComponent(id)}?$select=${SELECT}`);
  }

  async function latestItems(input) {
    const { items } = await children(input, null);
    const visible = items.filter((item) => isFolder(item) || isReadable(item));
    visible.sort((a, b) =>
      Number(isFolder(b)) - Number(isFolder(a)) ||
      String(b.lastModifiedDateTime || '').localeCompare(String(a.lastModifiedDateTime || '')));
    return paginate(input, visible);
  }

  return {
    async settings() {
      return { items: [
        { key: 'clientId', title: 'Entra 应用 Client ID', type: 'text',
          description: '你自己注册的 Microsoft Entra 应用（公共客户端）的应用程序 ID。' },
        { key: 'refreshToken', title: '刷新令牌', type: 'secret', secret: true,
          description: '用订阅仓库里的 scripts/onedrive_device_login.py 设备码登录一次后获得，只填在这里。' },
        { key: 'clientSecret', title: 'Client Secret（可选）', type: 'secret', secret: true,
          description: '仅当你的应用是机密客户端时填写；公共客户端留空。' },
        { key: 'rootPath', title: '起始文件夹', type: 'text',
          description: '例如 Archive/04_阅读；留空从 OneDrive 根目录浏览。' },
      ] };
    },

    async latest(input) { return latestItems(input); },

    async search(input) {
      if (typeof input.query !== 'string') throw host.error('BAD_INPUT', '搜索词必须是文字');
      const query = input.query.trim();
      if (!query) return latestItems(input);
      const { rootPath } = config(input);
      const escaped = query.replace(/'/g, "''");
      const data = await graph(input,
        `/me/drive/root/search(q='${encodeURIComponent(escaped)}')?$select=${SELECT}&$top=200`);
      let rows = (Array.isArray(data.value) ? data.value : [])
        .filter((item) => isFolder(item) || isReadable(item));
      if (rootPath) {
        rows = rows.filter((item) => displayPath(item).startsWith('/' + rootPath + '/') ||
          displayPath(item) === '/' + rootPath);
      }
      const q = query.toLowerCase();
      rows.sort((a, b) => {
        const score = (item) => {
          const name = item.name.toLowerCase();
          return name === q ? 3 : name.startsWith(q) ? 2 : name.includes(q) ? 1 : 0;
        };
        return score(b) - score(a) || Number(isFolder(b)) - Number(isFolder(a));
      });
      return paginate(input, rows);
    },

    async detail(input) {
      const { folder, id } = parseItemId(input.itemId);
      const item = await itemMeta(input, id);
      const base = toItem(item);
      if (!folder) return { ...base, description: base.description };
      const { items, truncated } = await children(input, id);
      const subfolders = items.filter(isFolder);
      const readable = items.filter(isReadable);
      const others = items.filter((row) => !isFolder(row) && !isReadable(row));
      const lines = [base.description, ''];
      lines.push(`可读文件 ${readable.length} 个（txt/epub），子文件夹 ${subfolders.length} 个，其他文件 ${others.length} 个。`);
      if (subfolders.length) lines.push('子文件夹：' + subfolders.map((row) => row.name).join('、'));
      if (others.length) {
        lines.push('其他文件（暂不能在 Orbis 里读）：' +
          others.slice(0, 30).map((row) => row.name).join('、') + (others.length > 30 ? ' …' : ''));
      }
      if (truncated) lines.push('（该文件夹项目超过 200 个，列表已截断）');
      return { ...base, description: lines.join('\n') };
    },

    async related(input) {
      const { folder, id } = parseItemId(input.itemId);
      if (!folder) return { items: [], nextPage: null };
      const { items } = await children(input, id);
      const visible = items.filter((item) => isFolder(item) || isReadable(item));
      visible.sort((a, b) => Number(isFolder(b)) - Number(isFolder(a)) ||
        a.name.localeCompare(b.name, 'zh-CN'));
      return paginate(input, visible);
    },

    async chapters(input) {
      if (pageOf(input) > 1) return { items: [], nextPage: null };
      const { folder, id } = parseItemId(input.itemId);
      if (!folder) {
        const item = await itemMeta(input, id);
        return { items: [{ id: item.id, title: '全本 · ' + extOf(item.name).toUpperCase() }], nextPage: null };
      }
      const { items } = await children(input, id);
      const readable = items.filter(isReadable)
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
      return {
        items: readable.map((item) => ({
          id: item.id,
          title: item.name.replace(/\.(txt|epub)$/i, '') + ' · ' + extOf(item.name).toUpperCase(),
        })),
        nextPage: null,
      };
    },

    async read(input) {
      const data = await graph(input, `/me/drive/items/${encodeURIComponent(input.chapterId)}`);
      const format = extOf(data.name);
      if (format !== 'txt' && format !== 'epub') {
        throw host.error('UNSUPPORTED_MEDIA', '这个文件不是 txt/epub，暂时不能在 Orbis 里读');
      }
      const url = data['@microsoft.graph.downloadUrl'];
      if (!url) throw host.error('PARSE_ERROR', 'OneDrive 没有返回下载地址');
      return { kind: 'ebook', format, resource: { url }, filename: data.name };
    },
  };
}
