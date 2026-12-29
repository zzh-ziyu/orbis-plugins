// 起点中文网 (qidian) Orbis plugin. Version 0.1.6.
//
// Site surface (verified 2026-12-28 against m.qidian.com, logged out):
//   GET /rank/{type}/                 SSR榜单, 20本/页 (pageNum被SSR忽略, 只出前20)
//   GET /soushu/{kw}.html?pageNum=N   SSR搜索, 分页有效
//   GET /category/catid{id}/          分类精选页 (主编精选等板块, 非全量列表)
//   GET /book/{bid}/                  详情, 内嵌 pageProps.bookInfo JSON
//   GET /book/{bid}/catalog/          全量目录一页 (卷名+免费/VIP标记)
//   GET /chapter/{bid}/{cid}/         正文SSR; 免费章全文, VIP未订只有预览
//                                     且正文容器带 lock-mask 类
//   GET /user/                        未登录跳转 passport.qidian.com/mobile/login
//   GET /bookshelf/history/           书架页 (未登录显示登录引导)
// www.qidian.com 对脚本请求回 202 反爬页, 本插件只走移动站。
//
// Login: 起点认 cookie, loginUi 给 passport 登录页 + captureWebCookies,
// 粘贴 cookie 为备选 (存 host.storage, 请求时手动带 Cookie 头, 声明
// account 后沙箱放行)。宿主只捕获 requiredCookies 声明过的 cookie,
// 起点登录态靠 ywkey/ywguid (公开资料与移动站前端一致), 另带
// _csrfToken/e1/e2/newstatisticUUID/qdrs/qdgd 等站点 cookie, 必须
// 全部声明, 否则网页登录后插件确认不了 (黄果/QQ音乐真机同病)。
// 登录成功与否以 profile() 实测为准, 不假阳性。
// VIP 章未订阅: read() 抛 VIP_REQUIRED 并提示去起点订阅, 不绕过付费。
/** @param {import('../../../orbis-connector-starter/sdk/fanfan.d.ts').Host} host */
export default function createPlugin(host) {
  const BASE = 'https://m.qidian.com';
  const LOGIN_URL = 'https://passport.qidian.com/mobile/login?appid=13&areaid=31'
    + '&autotime=30&source=m&version=1.0&ticket=1&needRegister=1&unionshow=0'
    + '&returnurl=' + encodeURIComponent(BASE + '/user/');
  const COOKIE_KEY = 'qidian.cookie';
  const LOGGED_OUT_KEY = 'qidian.loggedOut';
  const CHAPTER_PAGE = 1000;
  const RANKS = {
    yuepiao: '月票榜', hotsales: '畅销榜', readindex: '阅读榜',
    newfans: '书友榜', rec: '推荐榜', update: '更新榜',
    sign: '签约榜', newbook: '新书榜', newauthor: '新人榜',
  };
  // Ordered pairs: an object literal would reorder integer-like
  // keys numerically and lose the curated category order.
  const CATEGORY_LIST = [
    [21, '玄幻'], [1, '奇幻'], [2, '武侠'], [22, '仙侠'], [4, '都市'],
    [15, '现实'], [6, '军事'], [5, '历史'], [7, '游戏'], [8, '体育'],
    [9, '科幻'], [10, '悬疑灵异'], [20109, '诸天无限'], [12, '轻小说'],
    [20076, '短篇'],
  ];
  const CATEGORIES = Object.fromEntries(CATEGORY_LIST);

  function text(value, max) {
    const s = String(value ?? '').trim();
    return !max || s.length <= max ? s : s.slice(0, max);
  }
  function pageOf(input) {
    const page = Number(input?.page ?? 1);
    return Number.isSafeInteger(page) && page >= 1 ? Math.min(page, 10000) : 1;
  }
  function decodeEntities(s) {
    // Single pass: chained replaces double-decode (&amp;lt; -> <).
    // NUL and lone-surrogate code points are dropped, not emitted
    // into strings the host may reject as invalid output.
    const named = {nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};
    return String(s ?? '').replace(
      /&(nbsp|amp|lt|gt|quot|apos);|&#(\d+);|&#x([0-9a-f]+);/gi,
      (m, name, dec, hex) => {
        if (name) return named[name.toLowerCase()] ?? m;
        const cp = dec !== undefined ? Number(dec) : parseInt(hex, 16);
        return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
          ? String.fromCodePoint(cp) : '';
      });
  }
  function stripTags(html) {
    return decodeEntities(String(html ?? '').replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ').trim();
  }
  function cleanTitle(raw) {
    return stripTags(raw)
      .replace(/(最新章节在线阅读|在线阅读|最新章节|小说)$/u, '').trim();
  }
  function coverUrl(bid) {
    return 'https://bookcover.yuewen.com/qdbimg/349573/' + bid + '/180';
  }
  function bookIdOf(input) {
    const id = text(input?.itemId ?? input?.id);
    if (!/^\d{1,20}$/.test(id)) throw host.error('BAD_INPUT', '书籍 ID 不正确');
    return id;
  }

  // Volatile host.cache memo for parsed public pages (rank / category /
  // detail / catalog). Catalog keys include a fingerprint of the session
  // cookie because VIP/unpaid markers may be account-dependent; profile,
  // shelf and chapter bodies are never cached, so nothing account-bound
  // outlives logout. Any cache failure falls through to a live fetch.
  const cacheFlights = new Map();
  async function cachedJson(key, ttlMs, load, cacheIf) {
    try {
      const hit = await host.cache?.get(key);
      if (typeof hit === 'string' && hit) {
        const parsed = JSON.parse(hit);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch { /* cache unavailable: fetch live */ }
    // Parallel chapters() pages share one catalog fetch.
    if (cacheFlights.has(key)) return cacheFlights.get(key);
    const flight = (async () => {
      const value = await load();
      if (cacheIf && !cacheIf(value)) return value;
      try {
        const raw = JSON.stringify(value);
        if (raw && raw.length <= 2 * 1024 * 1024) {
          await host.cache?.set(key, raw, {ttlMs});
        }
      } catch { /* live value already in hand */ }
      return value;
    })();
    cacheFlights.set(key, flight);
    try { return await flight; } finally { cacheFlights.delete(key); }
  }

  // ---------- session (stored paste + host jar web-login capture) ----------
  // Logout tombstone: clearing the jar/storage may not stick on the
  // host side, so remember fingerprints of the cookie(s) present at
  // logout and ignore those exact values until an explicit login.
  let loggedOutPrints = null;
  let loggedOutLoad = null; // in-flight load; concurrent callers share it
  function fingerprint(value) {
    // cyrb53-style double hash (see qqmusic); legacy prints below are
    // still honoured so older tombstones keep working after upgrade.
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < value.length; i++) {
      const ch = value.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `${(h2 >>> 0).toString(16)}${(h1 >>> 0).toString(16)}.${value.length}`;
  }
  function legacyFingerprint(value) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return `${(hash >>> 0).toString(16)}.${value.length}`;
  }
  async function loadLoggedOut() {
    if (loggedOutPrints !== null) return loggedOutPrints;
    // A bare [] sentinel here let a concurrent caller read an empty
    // tombstone while storage was still loading and resurrect the
    // logged-out cookie for that call (fixed in qqmusic 0.1.11;
    // this plugin still had it).
    if (!loggedOutLoad) {
      loggedOutLoad = (async () => {
        let prints = [];
        try {
          const raw = await host.storage?.get(LOGGED_OUT_KEY);
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (Array.isArray(parsed?.prints)) {
            prints = parsed.prints.filter((v) => typeof v === 'string');
          }
        } catch { /* in-memory tombstone still applies */ }
        if (loggedOutPrints === null) loggedOutPrints = prints;
        return loggedOutPrints;
      })();
    }
    return loggedOutLoad;
  }
  async function saveLoggedOut(prints) {
    prints = prints.slice(-50);
    loggedOutPrints = prints;
    loggedOutLoad = null;
    try {
      if (prints.length) {
        await host.storage?.set(LOGGED_OUT_KEY, JSON.stringify({prints}));
      } else if (typeof host.storage?.remove === 'function') {
        await host.storage.remove(LOGGED_OUT_KEY);
      } else {
        await host.storage?.set(LOGGED_OUT_KEY, '');
      }
    } catch { /* in-memory tombstone still applies */ }
  }
  async function usableCookie(cookie) {
    const clean = text(cookie);
    // A cookie with CR/LF would break out of the Cookie header.
    if (!clean || clean.length > 16384 || /[\r\n]/.test(clean)) return '';
    const prints = await loadLoggedOut();
    return prints.includes(fingerprint(clean))
      || prints.includes(legacyFingerprint(clean)) ? '' : clean;
  }
  async function pastedCookie() {
    try {
      const stored = await host.storage?.get(COOKIE_KEY);
      return await usableCookie(typeof stored === 'string' ? stored : '');
    } catch { return ''; }
  }
  async function jarCookie() {
    // Merge the jar across the site/passport scopes, first value wins.
    const seen = new Map();
    for (const origin of [BASE + '/', 'https://passport.qidian.com/',
      'https://passport.yuewen.com/', 'https://www.qidian.com/']) {
      try {
        const raw = (await host.cookies?.get(origin)) || '';
        for (const part of String(raw).split(';')) {
          const i = part.indexOf('=');
          if (i > 0) {
            const name = part.slice(0, i).trim();
            if (name && !seen.has(name)) seen.set(name, part.slice(i + 1).trim());
          }
        }
      } catch { /* scope unavailable */ }
    }
    if (!seen.size) return '';
    return usableCookie(
      [...seen.entries()].map(([k, v]) => k + '=' + v).join('; '));
  }
  async function cookieCandidates() {
    const out = [];
    for (const cookie of [await pastedCookie(), await jarCookie()]) {
      if (cookie && !out.includes(cookie)) out.push(cookie);
    }
    return out;
  }
  async function sessionCookie() {
    return (await cookieCandidates())[0] || '';
  }

  async function fetchPage(input, path, cookieOverride) {
    const cookie = cookieOverride !== undefined
      ? cookieOverride : await sessionCookie();
    let response;
    try {
      response = await host.request({
        url: BASE + path,
        headers: {
          // 起点 WAF 按 UA 拦: 非移动 UA 回 x-waf-captcha 拦截页 (实测)。
          'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) '
            + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36',
          Referer: BASE + '/',
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          ...(cookie ? {Cookie: cookie} : {}),
        },
        maxBytes: 8 * 1024 * 1024,
      });
    } catch (error) {
      if (error?.code) throw error;
      throw host.error('NETWORK_ERROR',
        '连不上起点移动站：' + text(error?.message || error, 200));
    }
    if (!response || typeof response.status !== 'number') {
      throw host.error('NETWORK_ERROR', '连不上起点移动站，请稍后重试');
    }
    const body = String(response.body ?? '');
    // WAF 拦截页是几百字节的纯脚本页; 正常页也含 x-waf-captcha-referer
    // 脚本片段, 不能只看字符串。
    if (response?.status === 202
      || (response?.status === 403 && /WAF|拦截/.test(body.slice(0, 4000)))
      || (body.length < 4000 && body.includes('x-waf-captcha'))
      || /访问过于频繁/.test(body.slice(0, 4000))) {
      throw host.error('CAPTCHA_REQUIRED',
        '起点触发了人机验证，请在验证页完成后再试',
        {verifyUrl: BASE + path});
    }
    if (response.status === 429) {
      throw host.error('RATE_LIMITED', '起点请求过于频繁，请稍后重试', {retryAfterMs: 30000});
    }
    if (response.status === 401) {
      throw host.error('AUTH_REQUIRED', '起点登录已失效，请在插件里重新网页登录');
    }
    if (response.status === 403) {
      throw host.error('ACCESS_DENIED',
        '起点拒绝了这次请求（可能触发验证或地区限制），请在验证页完成后再试',
        {verifyUrl: BASE + path});
    }
    if (response.status === 404) throw host.error('NOT_FOUND', '起点没有这个页面');
    if (response.status >= 400) {
      throw host.error('HTTP_ERROR', '起点返回 HTTP ' + response.status);
    }
    // If the host did not follow a redirect, surface its target as
    // the final URL so profile/shelf login detection still works.
    const location = text(response.headers?.location);
    return {body, url: text(response.url)
      || (response.status >= 300 && location ? location : '')};
  }

  // ---------- list parsing (rank / search / category / shelf share shape) ----------
  function parseBookList(html) {
    const items = [];
    const seen = new Set();
    const anchor = /<a\b[^>]*href=(["'])(?:https?:)?\/\/(?:m|www)\.qidian\.com\/(?:book|chapter)\/(\d{1,20})(?:\/\d{1,20})?\/?(?:[?#][^"']*)?\1[^>]*>([\s\S]*?)<\/a>|<a\b[^>]*href=(["'])\/(?:book|chapter)\/(\d{1,20})(?:\/\d{1,20})?\/?(?:[?#][^"']*)?\4[^>]*>([\s\S]*?)<\/a>/g;
    let match;
    while ((match = anchor.exec(html)) !== null) {
      const bid = match[2] || match[5];
      if (seen.has(bid)) continue;
      const inner = match[3] ?? match[6] ?? '';
      const h2 = inner.match(/<h2[^>]*>([\s\S]*?)<\/h2>/);
      const titleAttr = match[0].match(/\btitle="([^"]*)"/);
      const title = text(cleanTitle(h2 ? h2[1] : (titleAttr ? titleAttr[1] : '')), 300);
      if (!title) continue;
      seen.add(bid);
      const desc = inner.match(/<p[^>]*class="[^"]*(?:[Dd]esc)[^"]*"[^>]*>([\s\S]*?)<\/p>/);
      const subtitle = inner.match(/<p[^>]*class="[^"]*(?:[Ss]ubTitle)[^"]*"[^>]*>([\s\S]*?)<\/p>/);
      const authorP = inner.match(/<p[^>]*class="[^"]*(?:[Aa]uthor)[^"]*"[^>]*>([\s\S]*?)<\/p>/);
      const tagPs = [...inner.matchAll(/<div[^>]*class="[^"]*_tags_[^"]*"[^>]*>([\s\S]*?)<\/div>/g)]
        .flatMap((m) => [...m[1].matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
          .map((p) => stripTags(p[1])).filter(Boolean));
      let author = authorP ? stripTags(authorP[1]) : '';
      let category = '';
      let words = '';
      if (subtitle) {
        const parts = stripTags(subtitle[1]).split('·').map((s) => s.trim());
        [author, category, words] = [parts[0] || author, parts[1] || '', parts[2] || ''];
      }
      if (!author) {
        // category curated cards: <figcaption><h2>..</h2></figcaption><p>作者</p>
        const tail = html.slice(anchor.lastIndex, anchor.lastIndex + 300);
        const p = tail.match(/<\/figcaption>(?:<!--\[-->)?<p[^>]*>([\s\S]*?)<\/p>/);
        if (p) author = stripTags(p[1]);
      }
      // Contract: tagIds up to 16 pairs, keys <=64 chars; list tags
      // follow the same bound so a tag-heavy card cannot sink a page.
      const tags = [...new Set([category, ...tagPs]
        .map((t) => text(t, 64)).filter(Boolean))].slice(0, 16);
      items.push({
        id: bid,
        title,
        url: BASE + '/book/' + bid + '/',
        cover: {url: coverUrl(bid)},
        authors: author ? [text(author, 100)] : [],
        description: desc ? text(stripTags(desc[1]), 500) : '',
        tags,
        subtitle: text([author, category, words].filter(Boolean).join(' · '), 300),
        ...(tagPs.includes('完本') || tagPs.includes('完结') ? {isComplete: true} : {}),
      });
    }
    return items;
  }

  function filterValue(input, key) {
    const value = input?.filter?.[key];
    return Array.isArray(value) ? text(value[0]) : text(value);
  }
  // Category filter values are 'cat{id}' (string keys keep their
  // curated order and let '' mean 全部; bare numeric keys would be
  // reordered by JS and could hijack browse as an auto-selected
  // first option). Legacy bare ids from saved filters still work.
  function categoryOf(input) {
    const raw = filterValue(input, 'category').replace(/^cat/, '');
    return CATEGORIES[raw] ? raw : '';
  }

  // ---------- detail ----------
  function extractBookInfo(html) {
    const marker = '"bookInfo":{';
    const start = html.indexOf(marker);
    if (start < 0) return null;
    let i = start + marker.length - 1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (; i < html.length; i += 1) {
      const ch = html[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    try { return JSON.parse(html.slice(start + marker.length - 1, i + 1)); }
    catch { return null; }
  }
  function metaContent(html, property) {
    const m = html.match(new RegExp(
      '<meta[^>]+(?:property|name)="' + property + '"[^>]+content="([^"]*)"'))
      || html.match(new RegExp(
        '<meta[^>]+content="([^"]*)"[^>]+(?:property|name)="' + property + '"'));
    return m ? decodeEntities(m[1]) : '';
  }

  async function detail(input) {
    const bid = bookIdOf(input);
    return cachedJson('qidian.detail.' + bid, 10 * 60 * 1000, () => detailLive(input, bid));
  }

  async function detailLive(input, bid) {
    const {body} = await fetchPage(input, '/book/' + bid + '/');
    const info = extractBookInfo(body);
    const title = text(decodeEntities(text(info?.bookName)) || metaContent(body, 'og:novel:book_name'), 300);
    if (!title) throw host.error('PARSE_ERROR', '没解析到书籍信息，起点页面可能改版了');
    const author = text(decodeEntities(text(info?.authorName)) || metaContent(body, 'og:novel:author'), 100);
    const desc = text((decodeEntities(text(info?.desc)).replace(/<br\s*\/?>/gi, '\n').replace(/[　 ]+/g, ' ').trim()
      || metaContent(body, 'og:description')), 4000);
    const status = text(text(info?.bookStatus) || metaContent(body, 'og:novel:status'), 50);
    const tags = [...new Set([
      text(info?.chanName, 64), text(info?.subCateName, 64),
      ...(Array.isArray(info?.bookLabels)
        ? info.bookLabels.map((t) => text(t?.tagName || t, 64)) : []),
    ].filter(Boolean))].slice(0, 16);
    const chapterCount = Number(body.match(/"cTCnt":(\d+)/)?.[1]);
    const wordCount = Number(info?.wordsCnt);
    const latestChapter = text(decodeEntities(text(info?.updChapterName)), 300);
    const lastUpdate = text(info?.updTime, 100);
    const authorId = (typeof info?.authorId === 'string' || typeof info?.authorId === 'number')
      ? text(info.authorId, 64) : '';
    return {
      id: bid,
      title,
      url: BASE + '/book/' + bid + '/',
      cover: {url: coverUrl(bid)},
      authors: author ? [author] : [],
      ...(/^[A-Za-z0-9_-]{1,64}$/.test(authorId) ? {authorId} : {}),
      description: desc,
      tags,
      tagIds: Object.fromEntries(tags.map((t) => [t, t])),
      ...(/完本|完结/.test(status) ? {isComplete: true}
        : /连载/.test(status) ? {isComplete: false} : {}),
      ...(Number.isSafeInteger(wordCount) && wordCount > 0 ? {wordCount} : {}),
      ...(Number.isSafeInteger(chapterCount) && chapterCount > 0 ? {chapterCount} : {}),
      ...(latestChapter ? {latestChapter} : {}),
      ...(lastUpdate ? {lastUpdate} : {}),
      subtitle: text([author, text(info?.chanName, 64), status,
        text(info?.showWordsCnt, 50) ? text(info.showWordsCnt, 50) + '字' : '']
        .filter(Boolean).join(' · '), 300),
    };
  }

  // ---------- chapters / read ----------
  async function loadChapters(input, bid) {
    // chapters() re-slices the full catalog per 1,000-chapter page;
    // without this memo a 10k-chapter book refetches the whole
    // catalog HTML once per page.
    const cookie = await sessionCookie();
    const key = 'qidian.catalog.' + bid + '.' + (cookie ? fingerprint(cookie) : 'anon');
    return cachedJson(key, 5 * 60 * 1000, () => loadChaptersLive(input, bid));
  }

  async function loadChaptersLive(input, bid) {
    const {body} = await fetchPage(input, '/book/' + bid + '/catalog/');
    const chapters = [];
    const seen = new Set();
    let volume = '';
    const token = /_chapterBar_[^"]*">([^<]+)<\/div>|<a\b[^>]*class="[^"]*_chapterItem_[^"]*"[^>]*href="\/\/m\.qidian\.com\/chapter\/\d+\/(\d+)\/"[^>]*>([\s\S]*?)<\/a>/g;
    let match;
    while ((match = token.exec(body)) !== null) {
      if (match[1] !== undefined) { volume = stripTags(match[1]); continue; }
      const cid = match[2];
      if (seen.has(cid)) continue;
      const anchorTag = match[0].slice(0, match[0].indexOf('>') + 1);
      const vip = /_unPay_/.test(anchorTag);
      const h2 = match[3].match(/<h2[^>]*>([\s\S]*?)<\/h2>/);
      const title = h2 ? text(stripTags(h2[1]), 300) : '';
      // Mark seen only once usable: a title-less first occurrence
      // must not shadow a later well-formed row for the same chapter.
      if (!title) continue;
      seen.add(cid);
      chapters.push({
        id: cid,
        title,
        ...(volume ? {group: volume} : {}),
        vip,
        tags: vip ? ['VIP'] : ['免费'],
      });
    }
    if (!chapters.length) {
      throw host.error('PARSE_ERROR', '没解析到目录，起点页面可能改版了');
    }
    return chapters;
  }

  async function read(input) {
    const bid = bookIdOf(input);
    const cid = text(input?.chapterId);
    if (!/^\d{1,20}$/.test(cid)) throw host.error('BAD_INPUT', '章节 ID 不正确');
    const path = '/chapter/' + bid + '/' + cid + '/';
    let {body} = await fetchPage(input, path);
    // A stale manual cookie both fails auth itself and blocks the
    // host jar from attaching its HttpOnly session. If the chapter
    // came back locked, retry once jar-only before declaring VIP:
    // a subscribed chapter must not read as unpaid because the
    // pasted cookie died. Truly unpaid chapters pay one extra fetch.
    if (/class="content[^"]*lock-mask/.test(body)) {
      const manual = await sessionCookie();
      if (manual) {
        try {
          const retry = await fetchPage(input, path, '');
          if (!/class="content[^"]*lock-mask/.test(retry.body)) body = retry.body;
        } catch (error) {
          if (error?.code === 'CAPTCHA_REQUIRED' || error?.code === 'RATE_LIMITED') throw error;
          /* keep the locked body: VIP_REQUIRED below is the answer */
        }
      }
    }
    const content = body.match(
      /<(?:main|div)[^>]*class="content(?:\s[^"]*)?"[^>]*>([\s\S]*?)<\/(?:main|div)>/);
    const locked = /class="content[^"]*lock-mask/.test(body);
    const html = content ? content[1] : '';
    const paragraphs = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)]
      .map((m) => stripTags(m[1].replace(/<br\s*\/?>/gi, '\n')))
      .filter(Boolean);
    if (locked) {
      const price = body.match(/订阅本章[:：]\s*(\d+)\s*点/)?.[1];
      throw host.error('VIP_REQUIRED',
        '本章是 VIP 章节，尚未订阅' + (price ? '（订阅需 ' + price + ' 起点币）' : '')
        + '。请点插件「登录」登录起点账号后在起点订阅本章，已订阅章节可直接在这里读；未登录时免费章节可直接读。');
    }
    if (!paragraphs.length) {
      throw host.error('PARSE_ERROR', '没解析到正文，起点页面可能改版或触发了验证');
    }
    // Long paragraphs split at sentence ends for reader comfort.
    const blocks = [];
    for (const para of paragraphs) {
      if (para.length <= 220) { blocks.push({type: 'paragraph', text: para}); continue; }
      let rest = para;
      while (rest.length > 220) {
        const cut = Math.max(
          rest.lastIndexOf('。', 220), rest.lastIndexOf('！', 220),
          rest.lastIndexOf('？', 220), rest.lastIndexOf('”', 220));
        if (cut < 80) break;
        blocks.push({type: 'paragraph', text: rest.slice(0, cut + 1).trim()});
        rest = rest.slice(cut + 1).trim();
      }
      if (rest) blocks.push({type: 'paragraph', text: rest});
    }
    return {kind: 'novel', blocks};
  }

  // ---------- account ----------
  async function fetchProfile(input, cookieOverride) {
    // Network/CAPTCHA/HTTP failures throw as themselves: a connection
    // problem must not be misreported as "not logged in".
    const result = await fetchPage(input, '/user/', cookieOverride);
    if (/passport\.(?:qidian|yuewen)\.com/.test(result.url)
      || /mobile\/login/.test(result.url)) {
      return {loggedIn: false};
    }
    const nickname = result.body.match(/"nickName"\s*:\s*"([^"]+)"/)?.[1]
      || result.body.match(/"nickname"\s*:\s*"([^"]+)"/)?.[1]
      || result.body.match(/"userName"\s*:\s*"([^"]+)"/)?.[1]
      || '';
    // Logged-in needs positive evidence (nickname, account id, or a
    // logout affordance). A bare 200 with neither login nor account
    // markers used to count as logged in — a false positive on error
    // or interstitial pages.
    const hasAccountEvidence = Boolean(nickname)
      || /退出登录|注销登录/.test(result.body)
      || /"(?:uid|userId|guid)"\s*:\s*"?\d+/.test(result.body);
    if (hasAccountEvidence) {
      return {loggedIn: true, nickname: text(decodeEntities(nickname), 100)};
    }
    if (/请登录|立即登录|登录\/注册|登录后|未登录/.test(result.body)) {
      return {loggedIn: false};
    }
    throw host.error('PARSE_ERROR',
      '没确认到起点登录状态：页面既没有账号信息也没有登录入口，'
      + '起点页面可能改版或触发了验证，请稍后重试');
  }

  // A stale stored cookie must not shadow a fresh web-login capture in
  // the host jar: if the stored one is definitively logged out and the
  // jar differs, verify the jar and persist it.
  async function fetchProfileWithFallback(input) {
    // '' first = no manual Cookie header, host jar attaches itself.
    const candidates = ['', ...(await cookieCandidates())];
    let lastError = null;
    let sawDefinitiveOut = false;
    for (const cookie of candidates) {
      try {
        const profile = await fetchProfile(input, cookie);
        if (profile.loggedIn) {
          if (cookie) {
            try { await host.storage?.set(COOKIE_KEY, cookie); } catch { /* ignore */ }
          }
          return profile;
        }
        sawDefinitiveOut = true;
      } catch (error) {
        // Trying the next cookie under a captcha wall / rate limit
        // only digs deeper; surface it immediately.
        if (error?.code === 'CAPTCHA_REQUIRED' || error?.code === 'RATE_LIMITED') throw error;
        lastError = error;
      }
    }
    if (lastError && !sawDefinitiveOut) throw lastError;
    return {loggedIn: false};
  }

  // 书架页是 /bookshelf/my/（我的书架）；/bookshelf/history/ 是最近阅读，
  // 旧版只读 history 且手动带 Cookie 头挡住宿主罐附带 HttpOnly ywkey，
  // 真机读不到书架。现两页都试、每页先不带手动 Cookie 头靠罐附带，
  // 再试手动候选；失败文案分清未登录/验证/解析。
  async function loadShelf(input) {
    const candidates = ['', ...(await cookieCandidates())];
    let sawLoginGuide = false;
    let lastError = null;
    for (const path of ['/bookshelf/my/', '/bookshelf/history/']) {
      for (const cookie of candidates) {
        let result;
        try {
          result = await fetchPage(input, path, cookie);
        } catch (error) {
          if (error?.code === 'CAPTCHA_REQUIRED' || error?.code === 'RATE_LIMITED') throw error;
          lastError = error;
          continue;
        }
        if (/passport\.(?:qidian|yuewen)\.com/.test(result.url)
          || /mobile\/login/.test(result.url)) {
          sawLoginGuide = true;
          continue;
        }
        const items = parseBookList(result.body);
        if (items.length) return items;
        // An explicitly empty shelf is a valid empty library, not an
        // auth failure -- and must not fall through to 最近阅读,
        // which would mislabel history as the shelf.
        if (path === '/bookshelf/my/'
          && /书架[^<]{0,20}(空空如也|是空的|暂无|还没有)|暂无书籍|还没有收藏/.test(result.body)
          && !/请登录|立即登录|未登录/.test(result.body)) {
          return [];
        }
        if (/请登录|立即登录|登录后|未登录/.test(result.body)) {
          sawLoginGuide = true;
        }
      }
    }
    if (sawLoginGuide) {
      throw host.error('AUTH_REQUIRED',
        '没读到起点书架：站点判定未登录。点插件「登录」重新网页登录起点账号后，'
        + '再点「读取登录状态」确认已登录，然后看书架；若登录状态已确认仍读不到，'
        + '是宿主会话罐没把登录 cookie 附带上（已向 Orbis 提 issue #2），截图反馈。');
    }
    if (lastError) throw lastError;
    throw host.error('PARSE_ERROR',
      '没解析到起点书架：页面打开了但没有书籍列表，起点页面可能改版，截图反馈。');
  }

  async function categoryItems(input, category) {
    return cachedJson('qidian.category.' + category,
      10 * 60 * 1000, async () => {
        const {body} = await fetchPage(input, '/category/catid' + category + '/');
        return parseBookList(body);
      },
      // An empty category page may be transient; do not pin it.
      (v) => Array.isArray(v) && v.length > 0);
  }

  async function latestImpl(input) {
      // A selected category must work from browse too, not only via
      // empty-query search: filters() offers it on the discover page.
      const category = categoryOf(input);
      if (category) {
        if (pageOf(input) > 1) return {items: [], nextPage: null};
        return {items: await categoryItems(input, category), nextPage: null};
      }
      const rank = filterValue(input, 'rank');
      const type = RANKS[rank] ? rank : 'yuepiao';
      // Rank SSR only ever renders the first 20; pageNum is ignored
      // upstream (verified), so page 2+ is honestly empty.
      if (pageOf(input) > 1) return {items: [], nextPage: null};
      const items = await cachedJson('qidian.rank.' + type, 10 * 60 * 1000, async () => {
        const {body} = await fetchPage(input, '/rank/' + type + '/');
        const parsed = parseBookList(body);
        if (!parsed.length) throw host.error('PARSE_ERROR', '没解析到榜单，起点页面可能改版了');
        return parsed;
      });
      return {items, nextPage: null};
      }

  return {
    async settings() {
      return {items: []};
    },

    async loginUi() {
      return {
        webLoginUrl: LOGIN_URL,
        captureWebCookies: true,
        // Host captures only declared names; ywkey/ywguid carry the
        // login, the rest are site cookies the pages expect alongside.
        // Subsets vary by login route, hence requireAnyCookie.
        requiredCookies: [
          'ywkey', 'ywguid', 'ywGuid', '_csrfToken',
          'e1', 'e2', 'newstatisticUUID', 'qdrs', 'qdgd',
        ],
        requireAnyCookie: true,
        cookieProbeUrls: [
          BASE + '/user/', BASE + '/',
          'https://passport.qidian.com/', 'https://www.qidian.com/',
        ],
        fields: [{
          key: 'cookie', label: 'Cookie（备选）',
          type: 'password', secret: true,
        }],
        tips: '网页登录起点账号后返回即可。登录后可读已订阅章节、看书架；'
          + '备选：电脑浏览器登录后 F12→应用→Cookie，复制含 ywkey 与 ywguid 的整段 Cookie 粘贴到下方备选框'
          + '（ywkey 是 HttpOnly，手机书签脚本读不到）。',
      };
    },

    async login(values) {
      // Same result shape as the other plugins: {loggedIn, nickname?}.
      const cookie = text(values?.cookie);
      if (cookie && (/[\r\n]/.test(cookie) || cookie.length > 16384)) {
        return {loggedIn: false, message: 'Cookie 格式不对：不要带换行，请重新复制'};
      }
      if (cookie) {
        // Validate before storing: a dead cookie must not replace a
        // working session or be reported as a successful login.
        const profile = await fetchProfile({}, cookie);
        if (!profile.loggedIn) {
          return {loggedIn: false, message: 'Cookie 已失效，请重新网页登录或复制新的 Cookie'};
        }
        try { await host.storage?.set(COOKIE_KEY, cookie); } catch { /* ignore */ }
        await saveLoggedOut([]);
        return {
          loggedIn: true,
          nickname: profile.nickname || '起点账号',
          message: '已登录起点账号',
          // Let the host vault the validated session too, so a
          // storage-quota failure above is not a silent logout.
          session: {cookie},
        };
      }
      const profile = await fetchProfileWithFallback({});
      if (profile.loggedIn) await saveLoggedOut([]);
      return profile.loggedIn
        ? {loggedIn: true, nickname: profile.nickname || '起点账号', message: '已登录起点账号'}
        : {loggedIn: false, message: '还没有登录起点账号：请完成网页登录，或粘贴 Cookie'};
    },

    async logout() {
      const prints = new Set(await loadLoggedOut());
      for (const cookie of await cookieCandidates()) {
        prints.add(fingerprint(cookie));
        prints.add(legacyFingerprint(cookie));
      }
      try { await host.storage?.remove(COOKIE_KEY); } catch { /* ignore */ }
      await saveLoggedOut([...prints]);
      // Clear the passport session too, not just the mobile site:
      // leaving passport cookies behind silently re-authenticates.
      for (const origin of [
        BASE + '/',
        'https://passport.qidian.com/',
        'https://passport.yuewen.com/',
        'https://www.qidian.com/',
      ]) {
        try { await host.cookies?.clear(origin); } catch { /* best effort */ }
      }
      return {ok: true, loggedIn: false, message: '已清除本插件保存的起点登录状态'};
    },

    async profile(input) {
      const profile = await fetchProfileWithFallback(input);
      return profile.loggedIn
        ? {loggedIn: true, nickname: profile.nickname || '起点账号'}
        : {loggedIn: false};
    },

    async accountProfile(input) {
      const profile = await fetchProfileWithFallback(input);
      return profile.loggedIn
        ? {signedIn: true, displayName: profile.nickname || '起点账号'}
        : {signedIn: false};
    },

    async filters() {
      return {
        items: {
          rank: {title: '榜单', default: 'yuepiao', options: RANKS},
          category: {
            title: '分类',
            default: '',
            options: {'': '全部（榜单）', ...Object.fromEntries(
              CATEGORY_LIST.map(([id, name]) => ['cat' + id, name]))},
          },
        },
      };
    },

    latest: latestImpl,

    async search(input) {
      const page = pageOf(input);
      const category = categoryOf(input);
      // features declares 'tags' and detail() emits tagIds, so a tag
      // tap arrives here as field:'tag' / tagId (the tag label itself,
      // see detail). A top-level category tag goes to its category
      // page; any other label (sub-category / book label) keyword-
      // searches, which is how the site itself resolves them.
      const tagId = text(input?.tagId, 64);
      const query = text(input?.query, 200) || (input?.field === 'tag' ? tagId : '');
      // Author tap with only an authorId: the author-page shape is
      // unverified, and falling through to the rank list would be a
      // silent wrong answer. With a query (author name) the keyword
      // search below already works.
      if (input?.field === 'author' && !text(input?.query) && text(input?.authorId)) {
        throw host.error('UNSUPPORTED_METHOD',
          '暂不支持按作者跳转，请用作者名搜索');
      }
      const tagCategory = CATEGORIES[tagId] ? tagId
        : Object.keys(CATEGORIES).find((id) => CATEGORIES[id] === tagId);
      if (tagId && tagCategory && !text(input?.query)) {
        if (page > 1) return {items: [], nextPage: null};
        return {items: await categoryItems(input, tagCategory), nextPage: null};
      }
      if (!query && category) {
        if (page > 1) return {items: [], nextPage: null};
        return {items: await categoryItems(input, category), nextPage: null};
      }
      if (!query) {
        const rank = filterValue(input, 'rank');
        return latestImpl({...input, filter: {rank: [rank || 'yuepiao']}});
      }
      const path = '/soushu/' + encodeURIComponent(query) + '.html'
        + (page > 1 ? '?pageNum=' + page : '');
      const {body} = await fetchPage(input, path);
      const items = parseBookList(body);
      const hasNext = new RegExp('pageNum=' + (page + 1) + '(?![0-9])').test(body);
      return {items, nextPage: items.length && hasNext ? page + 1 : null};
    },

    detail,

    async chapters(input) {
      const bid = bookIdOf(input);
      // Contract caps chapters at 30,000 unique IDs in total.
      const all = (await loadChapters(input, bid)).slice(0, 30000);
      const page = pageOf(input);
      const start = (page - 1) * CHAPTER_PAGE;
      return {
        items: all.slice(start, start + CHAPTER_PAGE),
        nextPage: start + CHAPTER_PAGE < all.length ? page + 1 : null,
      };
    },

    read,

    async library(input) {
      // Shelf is a single page; page 2+ is honestly empty and must
      // not refetch (or throw AUTH_REQUIRED) just to say so.
      if (pageOf(input) > 1) return {items: [], nextPage: null};
      const items = await loadShelf(input);
      return {items, nextPage: null};
    },

    async accountCollections(input) {
      let items = [];
      let shelfError = '';
      let shelfOk = false;
      try { items = await loadShelf(input); shelfOk = true; }
      catch (error) { shelfError = text(error?.message || error, 120); }
      return {
        collections: [{
          id: 'qidian-shelf', title: '起点书架', kind: 'shelf',
          // Unknown is not zero / not-contained: omit count and
          // containsItem when the shelf could not be read, so the
          // host does not offer to add a book already shelved.
          ...(shelfOk ? {count: items.length} : {}),
          writable: false, canCreate: false,
          ...(shelfOk && input?.itemId
            ? {containsItem: items.some((item) => item.id === text(input.itemId))}
            : {}),
          subtitle: text(items.length ? '书架共 ' + items.length + ' 本'
            : (shelfError || (shelfOk ? '书架是空的' : '登录后显示书架本数')), 160),
        }],
        canCreate: false,
      };
    },

    async mutateCollection() {
      throw host.error('UNSUPPORTED_METHOD',
        '插件内暂不能增删起点书架，请在起点网站或 App 操作');
    },
  };
}
