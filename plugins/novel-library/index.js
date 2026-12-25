// Orbis connector that reads a private GitHub novel-library repository directly.
// No server needed: catalog.json drives search/detail/editions, and read()
// exchanges the file path for GitHub's temporary signed download_url.
// Login options: sign in to GitHub inside the plugin (WebView cookie session),
// or fill a fine-grained PAT limited to this one repository, Contents: Read-only.
// The PAT is the narrower credential; the web session is the simpler login.
export default function createPlugin(host) {
  const API = 'https://api.github.com';
  const PAGE_SIZE = 30;

  function config(input = {}) {
    const repo = String(input.settings?.repo || '').trim();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
      throw host.error('BAD_INPUT', '请在插件设置里填写私有书库仓库（owner/repo 格式）');
    }
    const branch = String(input.settings?.branch || 'main').trim();
    if (!/^[A-Za-z0-9_.\/-]+$/.test(branch)) throw host.error('BAD_INPUT', '分支名无效');
    const token = String(input.settings?.githubToken || '').trim();
    return { repo, branch, token };
  }

  function pageOf(input) {
    const page = input.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1) throw host.error('BAD_INPUT', '页码必须从 1 开始');
    return page;
  }

  async function github(input, path, accept) {
    const { token } = config(input);
    const response = await host.request({
      url: API + path,
      method: 'GET',
      headers: { Accept: accept, Authorization: 'Bearer ' + token },
    });
    if (response.status === 401) throw host.error('AUTH_REQUIRED', 'GitHub 令牌无效或已过期');
    if (response.status === 403) throw host.error('ACCESS_DENIED', 'GitHub 拒绝访问：检查令牌是否只读授权了这个仓库，或稍后再试');
    if (response.status === 404) throw host.error('NOT_FOUND', '仓库或文件不存在，或令牌看不到这个私有仓库');
    if (response.status === 429) throw host.error('RATE_LIMITED', 'GitHub 接口限流，请稍后再试');
    if (response.status < 200 || response.status >= 300) {
      throw host.error('HTTP_ERROR', 'GitHub 暂不可用（HTTP ' + response.status + '）');
    }
    return response.body;
  }

  // Without a token, rely on the GitHub web session captured by loginUi();
  // the host attaches same-origin cookies to github.com requests and downloads.
  async function githubWebRaw(input, path) {
    const { repo, branch } = config(input);
    const response = await host.request({
      url: `https://github.com/${repo}/raw/${branch}/${encodePath(path)}`,
      method: 'GET',
      headers: { Accept: 'text/plain' },
    });
    if (response.status === 404 || response.status === 401 || response.status === 403 ||
        /^\s*</.test(response.body)) {
      throw host.error('AUTH_REQUIRED',
        '还没有登录 GitHub：请在插件里点登录完成网页登录，或在设置里填写只读令牌');
    }
    if (response.status === 429) throw host.error('RATE_LIMITED', 'GitHub 限流，请稍后再试');
    if (response.status < 200 || response.status >= 300) {
      throw host.error('HTTP_ERROR', 'GitHub 暂不可用（HTTP ' + response.status + '）');
    }
    return response.body;
  }

  function encodePath(path) {
    return String(path).split('/').map(encodeURIComponent).join('/');
  }

  function editionTitle(book, filename, single) {
    if (single) return '全本 · TXT';
    let stem = filename.replace(/\.txt$/i, '');
    for (const prefix of [`《${book.title}》-${book.author}-`, `《${book.title}》-`]) {
      if (stem.startsWith(prefix)) { stem = stem.slice(prefix.length); break; }
    }
    return stem + ' · TXT';
  }

  // Synchronous 64-bit hash for stable IDs. Do NOT use host.crypto here:
  // one call per book/edition (700+ on a real catalog) hits the plugin
  // host-request limit ("Plugin request limit reached" on device).
  function stableHex(text) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }

  function transform(rawBooks) {
    return rawBooks.map((book) => {
      const files = book.files?.length ? book.files : [book.path];
      const editions = files.map((path) => {
        const filename = String(path).split('/').pop();
        const stem = filename.replace(/\.txt$/i, '');
        return {
          id: 'e_' + stableHex(stem).slice(0, 12),
          title: editionTitle(book, filename, files.length === 1),
          filename,
          path,
        };
      });
      // Cover lives next to the book files as cover.jpg; catalog may carry
      // an explicit cover path, otherwise derive it from the first edition.
      const firstPath = String(editions[0]?.path || '');
      const cover = String(book.cover || '').trim() ||
        (firstPath.includes('/') ? firstPath.slice(0, firstPath.lastIndexOf('/')) + '/cover.jpg' : 'cover.jpg');
      return {
        id: 'b_' + stableHex(book.title + '\u0000' + book.author),
        title: book.title,
        cover,
        author: book.author,
        category: book.category || '',
        status: book.status || '',
        tags: book.tags || [],
        note: book.note || '',
        chars: book.chars,
        chapters: book.chapters || '',
        last: book.last || '',
        archived_on: book.archived_on || '',
        editions,
      };
    });
  }

  let booksMemo = null;
  async function loadBooks(input) {
    const { repo, branch } = config(input);
    const cacheKey = `orbis-novel-catalog:v4:${repo}@${branch}`;
    if (booksMemo?.key === cacheKey) return booksMemo.promise;
    const promise = loadBooksUncached(input, cacheKey);
    booksMemo = { key: cacheKey, promise };
    try { return await promise; }
    catch (error) { if (booksMemo?.promise === promise) booksMemo = null; throw error; }
  }

  async function loadBooksUncached(input, cacheKey) {
    const { repo, branch } = config(input);
    try {
      const cached = await host.cache?.get(cacheKey, { encoding: 'utf8' });
      if (cached) return JSON.parse(cached);
    } catch { /* cache is optional (Orbis v0.1.2+) */ }

    const { token } = config(input);
    const body = token
      ? await github(input,
          `/repos/${repo}/contents/catalog.json?ref=${encodeURIComponent(branch)}`,
          'application/vnd.github.raw+json')
      : await githubWebRaw(input, 'catalog.json');
    let raw;
    try { raw = JSON.parse(body); }
    catch { throw host.error('PARSE_ERROR', 'catalog.json 不是有效 JSON'); }
    if (!Array.isArray(raw)) throw host.error('PARSE_ERROR', 'catalog.json 应为书目数组');

    const books = transform(raw);
    try { await host.cache?.set(cacheKey, JSON.stringify(books), { ttlMs: 600_000 }); } catch { /* optional */ }
    return books;
  }

  function chapterCount(book) {
    const matches = String(book.chapters || '').match(/(\d+)\s*(?:章|节)/g);
    if (!matches) return undefined;
    return Math.max(...matches.map((s) => Number(s.match(/\d+/)[0])));
  }

  function toItem(input, book) {
    const { repo, branch } = config(input);
    return {
      id: book.id,
      title: book.title,
      url: `https://github.com/${repo}/blob/${branch}/${encodePath(book.editions[0].path)}`,
      // Covers are mirrored to the public plugin repository under hashed
      // filenames (covers/<book id>.jpg): cover resources cannot carry an
      // Authorization header and the host image loader does not attach the
      // web-login cookies, so private-repo cover URLs never displayed.
      // Hashed names keep the book list itself unexposed.
      cover: { url: `https://gh-proxy.org/https://raw.githubusercontent.com/zzh-ziyu/orbis-plugins/main/covers/${book.id}.jpg` },
      authors: [book.author].filter(Boolean),
      description: book.note || '',
      tags: [book.category, book.status, ...book.tags].filter(Boolean).slice(0, 16),
      latestChapter: book.last || undefined,
      chapterCount: chapterCount(book),
      isComplete: book.status === '已完结',
      lastUpdate: book.archived_on || undefined,
    };
  }

  async function listing(input, query) {
    const books = await loadBooks(input);
    const category = input.filter?.category?.[0];
    const status = input.filter?.status?.[0];
    let rows = books.filter((book) =>
      (!category || book.category === category) && (!status || book.status === status));
    const q = String(query || '').trim().toLowerCase();
    if (q) {
      rows = rows.map((book) => {
        const title = book.title.toLowerCase();
        const author = String(book.author || '').toLowerCase();
        const haystack = [title, author, book.category, book.status, ...book.tags].join(' ').toLowerCase();
        if (!haystack.includes(q)) return null;
        const score = title === q ? 100 : title.startsWith(q) ? 80 : title.includes(q) ? 60 : author.includes(q) ? 40 : 20;
        return { book, score };
      }).filter(Boolean)
        .sort((a, b) => b.score - a.score || String(b.book.archived_on).localeCompare(String(a.book.archived_on)))
        .map((row) => row.book);
    } else {
      rows.sort((a, b) => String(b.archived_on).localeCompare(String(a.archived_on)) ||
        a.title.localeCompare(b.title, 'zh-CN'));
    }
    const page = pageOf(input);
    const start = (page - 1) * PAGE_SIZE;
    return {
      items: rows.slice(start, start + PAGE_SIZE).map((book) => toItem(input, book)),
      nextPage: start + PAGE_SIZE < rows.length ? page + 1 : null,
    };
  }

  async function findBook(input, itemId) {
    const books = await loadBooks(input);
    const book = books.find((row) => row.id === itemId);
    if (!book) throw host.error('NOT_FOUND', '书目不存在，目录可能已更新，请重新搜索');
    return book;
  }

  return {
    async settings() {
      return { items: [
        { key: 'githubToken', title: 'GitHub 只读令牌（可选）', type: 'secret', secret: true,
          description: '留空则用插件内网页登录的 GitHub 会话。填令牌时请用细粒度令牌，只授权私有书库仓库、Contents 只读，不要用高权限经典令牌。封面图走公开镜像显示，网页登录和令牌两种方式都能看到。' },
        { key: 'repo', title: '私有书库仓库', type: 'text',
          description: 'owner/repo 格式，例如 your-name/novel-library。' },
        { key: 'branch', title: '分支', type: 'text', defaultValue: 'main' },
      ] };
    },

    async loginUi() {
      return {
        webLoginUrl: 'https://github.com/login',
        captureWebCookies: true,
        requiredCookies: ['user_session', '__Host-user_session_same_site'],
        requireAnyCookie: true,
        cookieProbeUrls: ['https://github.com/'],
        tips: '在网页里登录 GitHub 后返回即可读取私有书库；也可以改用设置里的只读令牌。',
      };
    },

    async profile(input) {
      if (config(input).token) return { loggedIn: true, nickname: '只读令牌' };
      const response = await host.request({
        url: 'https://github.com/',
        method: 'GET',
        headers: { Accept: 'text/html' },
      });
      const match = response.body.match(/name="user-login" content="([^"]+)"/);
      return match ? { loggedIn: true, nickname: match[1] } : { loggedIn: false };
    },

    async filters(input) {
      const books = await loadBooks(input);
      const options = (field) => {
        const counts = new Map();
        for (const book of books) if (book[field]) counts.set(book[field], (counts.get(book[field]) || 0) + 1);
        return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1])
          .map(([name, count]) => [name, `${name}（${count}）`]));
      };
      return { items: {
        category: { title: '分类', default: '', min: 0, max: 1, options: options('category') },
        status: { title: '状态', default: '', min: 0, max: 1, options: options('status') },
      } };
    },

    async latest(input) { return listing(input, ''); },

    async search(input) {
      if (typeof input.query !== 'string') throw host.error('BAD_INPUT', '搜索词必须是文字');
      return listing(input, input.query);
    },

    async detail(input) {
      const book = await findBook(input, input.itemId);
      const meta = [
        book.category, book.status,
        book.chars ? `${Math.round(book.chars / 10000)} 万字` : '',
        book.chapters ? `章节：${book.chapters}` : '',
        book.last ? `最新：${book.last}` : '',
      ].filter(Boolean).join(' · ');
      return { ...toItem(input, book), description: [book.note, meta].filter(Boolean).join('\n\n') };
    },

    async chapters(input) {
      if (pageOf(input) > 1) return { items: [], nextPage: null };
      const book = await findBook(input, input.itemId);
      return {
        items: book.editions.map((edition) => ({ id: edition.id, title: edition.title, editionId: edition.id })),
        nextPage: null,
      };
    },

    async read(input) {
      const { repo, branch, token } = config(input);
      const book = await findBook(input, input.itemId);
      const edition = book.editions.find((row) => row.id === input.chapterId);
      if (!edition) throw host.error('NOT_FOUND', '这个版本不存在，请重新打开目录');
      if (!token) {
        return {
          kind: 'ebook',
          format: 'txt',
          resource: { url: `https://github.com/${repo}/raw/${branch}/${encodePath(edition.path)}` },
          filename: edition.filename,
        };
      }
      const body = await github(input,
        `/repos/${repo}/contents/${encodePath(edition.path)}?ref=${encodeURIComponent(branch)}`,
        'application/vnd.github+json');
      let data;
      try { data = JSON.parse(body); }
      catch { throw host.error('PARSE_ERROR', 'GitHub 没有返回文件信息'); }
      if (!String(data.download_url || '').startsWith('https://raw.githubusercontent.com/')) {
        throw host.error('PARSE_ERROR', 'GitHub 没有返回可用的下载地址');
      }
      return {
        kind: 'ebook',
        format: 'txt',
        resource: { url: data.download_url },
        filename: edition.filename,
      };
    },
  };
}
