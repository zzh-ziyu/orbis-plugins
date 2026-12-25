// Orbis connector that reads a private GitHub novel-library repository directly.
// No server needed: catalog.json drives search/detail/editions, and read()
// exchanges the file path for GitHub's temporary signed download_url.
// Use a fine-grained PAT limited to this one repository, Contents: Read-only.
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
    if (!token) throw host.error('AUTH_REQUIRED', '请在插件设置里填写 GitHub 只读令牌');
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

  async function transform(rawBooks) {
    return Promise.all(rawBooks.map(async (book) => {
      const files = book.files?.length ? book.files : [book.path];
      const editions = await Promise.all(files.map(async (path) => {
        const filename = String(path).split('/').pop();
        const stem = filename.replace(/\.txt$/i, '');
        return {
          id: 'e_' + (await host.crypto.sha256(stem, 'hex')).slice(0, 12),
          title: editionTitle(book, filename, files.length === 1),
          filename,
          path,
        };
      }));
      return {
        id: 'b_' + (await host.crypto.sha256(book.title + '\u0000' + book.author, 'hex')).slice(0, 16),
        title: book.title,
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
    }));
  }

  async function loadBooks(input) {
    const { repo, branch } = config(input);
    const cacheKey = `orbis-novel-catalog:v1:${repo}@${branch}`;
    try {
      const cached = await host.cache?.get(cacheKey, { encoding: 'utf8' });
      if (cached) return JSON.parse(cached);
    } catch { /* cache is optional (Orbis v0.1.2+) */ }

    const body = await github(input,
      `/repos/${repo}/contents/catalog.json?ref=${encodeURIComponent(branch)}`,
      'application/vnd.github.raw+json');
    let raw;
    try { raw = JSON.parse(body); }
    catch { throw host.error('PARSE_ERROR', 'catalog.json 不是有效 JSON'); }
    if (!Array.isArray(raw)) throw host.error('PARSE_ERROR', 'catalog.json 应为书目数组');

    const books = await transform(raw);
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
        { key: 'githubToken', title: 'GitHub 只读令牌', type: 'secret', secret: true,
          description: '细粒度令牌，只授权你的私有书库仓库，Contents 只读。不要用高权限经典令牌。' },
        { key: 'repo', title: '私有书库仓库', type: 'text',
          description: 'owner/repo 格式，例如 your-name/novel-library。' },
        { key: 'branch', title: '分支', type: 'text', defaultValue: 'main' },
      ] };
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
      const { repo, branch } = config(input);
      const book = await findBook(input, input.itemId);
      const edition = book.editions.find((row) => row.id === input.chapterId);
      if (!edition) throw host.error('NOT_FOUND', '这个版本不存在，请重新打开目录');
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
