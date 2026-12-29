// 起点中文网 (qidian) Orbis plugin. Version 0.1.5.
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
  const CATEGORIES = {
    21: '玄幻', 1: '奇幻', 2: '武侠', 22: '仙侠', 4: '都市', 15: '现实',
    6: '军事', 5: '历史', 7: '游戏', 8: '体育', 9: '科幻', 10: '悬疑灵异',
    20109: '诸天无限', 12: '轻小说', 20076: '短篇',
  };

  function text(value, max) {
    const s = String(value ?? '').trim();
    return !max || s.length <= max ? s : s.slice(0, max);
  }
  function pageOf(input) {
    const page = Number(input?.page ?? 1);
    return Number.isSafeInteger(page) && page >= 1 ? page : 1;
  }
  function decodeEntities(s) {
    return String(s ?? '')
      .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'")
      .replace(/&#(\d+);/g, (_, n) => {
        const cp = Number(n);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      })
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
        const cp = parseInt(n, 16);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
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
    if (!/^\d+$/.test(id)) throw host.error('BAD_INPUT', '书籍 ID 不正确');
    return id;
  }

  // Volatile host.cache memo for parsed public pages (rank / category /
  // detail / catalog). Catalog keys include a fingerprint of the session
  // cookie because VIP/unpaid markers may be account-dependent; profile,
  // shelf and chapter bodies are never cached, so nothing account-bound
  // outlives logout. Any cache failure falls through to a live fetch.
  async function cachedJson(key, ttlMs, load) {
    try {
      const hit = await host.cache?.get(key);
      if (typeof hit === 'string' && hit) return JSON.parse(hit);
    } catch { /* cache unavailable: fetch live */ }
    const value = await load();
    try {
      const raw = JSON.stringify(value);
      if (raw && raw.length <= 2 * 1024 * 1024) {
        await host.cache?.set(key, raw, {ttlMs});
      }
    } catch { /* live value already in hand */ }
    return value;
  }

  // ---------- session (stored paste + host jar web-login capture) ----------
  // Logout tombstone: clearing the jar/storage may not stick on the
  // host side, so remember fingerprints of the cookie(s) present at
  // logout and ignore those exact values until an explicit login.
  let loggedOutPrints = null;
  function fingerprint(value) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return `${(hash >>> 0).toString(16)}.${value.length}`;
  }
  async function loadLoggedOut() {
    if (loggedOutPrints !== null) return loggedOutPrints;
    loggedOutPrints = [];
    try {
      const raw = await host.storage?.get(LOGGED_OUT_KEY);
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(parsed?.prints)) {
        loggedOutPrints = parsed.prints.filter((v) => typeof v === 'string');
      }
    } catch { /* in-memory tombstone still applies */ }
    return loggedOutPrints;
  }
  async function saveLoggedOut(prints) {
    loggedOutPrints = prints;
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
    if (!clean || /[\r\n]/.test(clean)) return '';
    const prints = await loadLoggedOut();
    return prints.includes(fingerprint(clean)) ? '' : clean;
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
      throw host.error('NETWORK_ERROR',
        '连不上起点移动站：' + text(error?.message || error, 200));
    }
    const body = String(response?.body ?? '');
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
    if (response?.status === 429) {
      throw host.error('RATE_LIMITED', '起点请求过于频繁，请稍后重试', {retryAfterMs: 30000});
    }
    if (response?.status === 404) throw host.error('NOT_FOUND', '起点没有这个页面');
    if (response?.status >= 400) {
      throw host.error('HTTP_ERROR', '起点返回 HTTP ' + response.status);
    }
    return {body, url: text(response?.url)};
  }

  // ---------- list parsing (rank / search / category / shelf share shape) ----------
  function parseBookList(html) {
    const items = [];
    const seen = new Set();
    const anchor = /<a\b[^>]*href="(?:https?:)?\/\/(?:m|www)\.qidian\.com\/(?:book|chapter)\/(\d+)(?:\/\d+)?\/?"[^>]*>([\s\S]*?)<\/a>|<a\b[^>]*href="\/(?:book|chapter)\/(\d+)(?:\/\d+)?\/?"[^>]*>([\s\S]*?)<\/a>/g;
    let match;
    while ((match = anchor.exec(html)) !== null) {
      const bid = match[1] || match[3];
      if (seen.has(bid)) continue;
      const inner = match[2] ?? match[4] ?? '';
      const h2 = inner.match(/<h2[^>]*>([\s\S]*?)<\/h2>/);
      const titleAttr = match[0].match(/\btitle="([^"]*)"/);
      const title = cleanTitle(h2 ? h2[1] : (titleAttr ? titleAttr[1] : ''));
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
      const tags = [...new Set([category, ...tagPs].filter(Boolean))];
      items.push({
        id: bid,
        title,
        url: BASE + '/book/' + bid + '/',
        cover: {url: coverUrl(bid)},
        authors: author ? [author] : [],
        description: desc ? text(stripTags(desc[1]), 500) : '',
        tags,
        subtitle: [author, category, words].filter(Boolean).join(' · '),
        ...(tagPs.includes('完本') || tagPs.includes('完结') ? {isComplete: true} : {}),
      });
    }
    return items;
  }

  function filterValue(input, key) {
    const value = input?.filter?.[key];
    return Array.isArray(value) ? text(value[0]) : text(value);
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
    const title = text(info?.bookName) || metaContent(body, 'og:novel:book_name');
    if (!title) throw host.error('PARSE_ERROR', '没解析到书籍信息，起点页面可能改版了');
    const author = text(info?.authorName) || metaContent(body, 'og:novel:author');
    const desc = text(info?.desc).replace(/<br\s*\/?>/gi, '\n').replace(/[　 ]+/g, ' ').trim()
      || metaContent(body, 'og:description');
    const status = text(info?.bookStatus) || metaContent(body, 'og:novel:status');
    const tags = [...new Set([
      text(info?.chanName), text(info?.subCateName),
      ...(Array.isArray(info?.bookLabels) ? info.bookLabels.map((t) => text(t?.tagName || t)) : []),
    ].filter(Boolean))];
    const chapterCount = Number(body.match(/"cTCnt":(\d+)/)?.[1]);
    const wordCount = Number(info?.wordsCnt);
    const latestChapter = text(info?.updChapterName);
    const lastUpdate = text(info?.updTime);
    return {
      id: bid,
      title,
      url: BASE + '/book/' + bid + '/',
      cover: {url: coverUrl(bid)},
      authors: author ? [author] : [],
      ...(info?.authorId ? {authorId: String(info.authorId)} : {}),
      description: desc,
      tags,
      tagIds: Object.fromEntries(tags.map((t) => [t, t])),
      ...(/完本|完结/.test(status) ? {isComplete: true}
        : /连载/.test(status) ? {isComplete: false} : {}),
      ...(Number.isFinite(wordCount) && wordCount > 0 ? {wordCount} : {}),
      ...(Number.isSafeInteger(chapterCount) && chapterCount > 0 ? {chapterCount} : {}),
      ...(latestChapter ? {latestChapter} : {}),
      ...(lastUpdate ? {lastUpdate} : {}),
      subtitle: [author, text(info?.chanName), status,
        text(info?.showWordsCnt) ? text(info.showWordsCnt) + '字' : '']
        .filter(Boolean).join(' · '),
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
      seen.add(cid);
      const anchorTag = match[0].slice(0, match[0].indexOf('>') + 1);
      const vip = /_unPay_/.test(anchorTag);
      const h2 = match[3].match(/<h2[^>]*>([\s\S]*?)<\/h2>/);
      const title = h2 ? stripTags(h2[1]) : '';
      if (!title) continue;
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
    if (!/^\d+$/.test(cid)) throw host.error('BAD_INPUT', '章节 ID 不正确');
    const {body} = await fetchPage(input, '/chapter/' + bid + '/' + cid + '/');
    const content = body.match(
      /<(?:main|div)[^>]*class="content [^"]*"[^>]*>([\s\S]*?)<\/(?:main|div)>/);
    const locked = /class="content [^"]*lock-mask/.test(body);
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
      return {loggedIn: true, nickname: decodeEntities(nickname)};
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

  async function latestImpl(input) {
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
      if (cookie && /[\r\n]/.test(cookie)) {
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
            options: Object.fromEntries(
              Object.entries(CATEGORIES).map(([id, name]) => [id, name])),
          },
        },
      };
    },

    latest: latestImpl,

    async search(input) {
      const page = pageOf(input);
      const category = filterValue(input, 'category');
      // features declares 'tags' and detail() emits tagIds, so a tag
      // tap arrives here as field:'tag' / tagId (the tag label itself,
      // see detail). A top-level category tag goes to its category
      // page; any other label (sub-category / book label) keyword-
      // searches, which is how the site itself resolves them.
      const tagId = text(input?.tagId);
      const query = text(input?.query) || (input?.field === 'tag' ? tagId : '');
      const tagCategory = CATEGORIES[tagId] ? tagId
        : Object.keys(CATEGORIES).find((id) => CATEGORIES[id] === tagId);
      if (tagId && tagCategory && !text(input?.query)) {
        if (page > 1) return {items: [], nextPage: null};
        const items = await cachedJson('qidian.category.' + tagCategory,
          10 * 60 * 1000, async () => {
            const {body} = await fetchPage(input, '/category/catid' + tagCategory + '/');
            return parseBookList(body);
          });
        return {items, nextPage: null};
      }
      if (!query && category && CATEGORIES[category]) {
        if (page > 1) return {items: [], nextPage: null};
        const items = await cachedJson('qidian.category.' + category,
          10 * 60 * 1000, async () => {
            const {body} = await fetchPage(input, '/category/catid' + category + '/');
            return parseBookList(body);
          });
        return {items, nextPage: null};
      }
      if (!query) {
        const rank = filterValue(input, 'rank');
        return latestImpl({...input, filter: {rank: [rank || 'yuepiao']}});
      }
      const path = '/soushu/' + encodeURIComponent(query) + '.html'
        + (page > 1 ? '?pageNum=' + page : '');
      const {body} = await fetchPage(input, path);
      const items = parseBookList(body);
      const hasNext = body.includes('pageNum=' + (page + 1));
      return {items, nextPage: items.length && hasNext ? page + 1 : null};
    },

    detail,

    async chapters(input) {
      const bid = bookIdOf(input);
      const all = await loadChapters(input, bid);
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
      try { items = await loadShelf(input); }
      catch (error) { shelfError = text(error?.message || error, 120); }
      return {
        collections: [{
          id: 'qidian-shelf', title: '起点书架', kind: 'shelf',
          count: items.length, writable: false, canCreate: false,
          ...(input?.itemId
            ? {containsItem: items.some((item) => item.id === text(input.itemId))}
            : {}),
          subtitle: items.length ? '书架共 ' + items.length + ' 本'
            : (shelfError || '登录后显示书架本数'),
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
