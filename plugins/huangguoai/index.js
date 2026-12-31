// 黄果短剧 (huangguoai) Orbis plugin. Version 0.1.19.
//
// Site surface (verified 2026-12-28 against huangguoai.com, logged out):
//   GET  /api/home/latest?page=N        最新 (20/页, data.total)
//   GET  /api/home/recommends?page=N    推荐
//   GET  /api/ranks/hot                 热播榜 (20条, 无分页)
//   GET  /api/videos/sort/{popular,new}?page=N
//   GET  /api/videos/category/{route}?page=N   route: ai-duanju/ai-manju
//        (ai-mogai/ai-huanlian 持续 410, 0.1.17 起不再暴露入口)
//   GET  /api/videos/tag/{标签名}?page=N       按标签名, slug 不行
//   GET  /api/search?q=&page=N          搜索 (data.pagination)
//   GET  /api/videos/{id}               详情+全量选集 episodes[]
//   POST /api/videos/{id}/episodes/{ep}/playback {}
//        未登录即返回 streams.main 的 m3u8 (auth_key 签名, *.bustvg.cn;
//        分片/密钥在 *.bnghgs.cn 同样签名), episodes_meta.playable_ranges
//        标可播集数。明文 POST 可用, 不必走站点加密通道。
//   GET  /api/account/me                未登录 401 {status:0,msg:unauthorized}
//   POST /api/account/loginByPassword   {username,password} JSON
//   POST /api/account/logout
//   GET  /api/users/me/collects|history 未登录 401
// 封面 pic.bnghgs.cn 带 auth_key 签名, 去掉签名参数也能取 (实测 200),
// 插件统一去签名保持 URL 稳定。
//
// Login: 站点登录是首页弹窗 (无独立登录页, /login/ 跳回首页), token 在
// HttpOnly cookie _USER_TOKEN_ 里, 可见标记 cookie 为 _LOGIN_。
// 宿主沙箱语义 (starter host-helpers + 教程核对, 0.1.7 根因):
// 默认沙箱不透传 Set-Cookie (response.setCookies 为空、响应头过滤),
// 登录响应的 cookie 由宿主收进 per-plugin 隔离罐, 且只在插件请求
// 没手动带 Cookie 头时自动附带。旧版 login 后拿 host.cookies.get
// 的可见标记手动带 Cookie 验 /api/account/me, 把罐里真 token 挡在
// 外面恒 401; 又以 return {success:false,message} 报失败, 宿主只
// 显示笼统「来源未接受登录资料」。修法: 登录后不带 Cookie 头靠罐
// 自动附带验 me; 失败一律 throw host.error 带具体原因 (同 Emby);
// 手动 Cookie 只用于粘贴的完整 cookie。logout 清存储+罐并墓碑屏蔽。
// 0.1.7 真机: 账号密码正确但罐里没确认到登录——真机宿主没有把
// loginByPassword 响应的 Set-Cookie 收进罐 (或收了不附带), 响应体
// 也不带 token (前端代码确认: 会话只靠 HttpOnly cookie)。0.1.8
// 登录先试 cookieMode:'manual' 直接拿 response.setCookies, 把
// _USER_TOKEN_/_LOGIN_ 种回罐并存为手动会话; 沙箱拒绝 manual
// (PERMISSION_DENIED) 或 setCookies 被剥时, 再走隔离罐老路, 罐
// 验证失败再读 cookies.get 的完整串手动验。
// 0.1.8 真机三路仍失败。0.1.9: loginUi 先引导开信任模式
// (host.runtime.unrestricted; manual 抓 setCookies 与完整响应头
// 都只在 unrestricted/宽松模式有保证), 失败文案按 unrestricted
// 信号与 manual 结果 (被拒 / setCookies 为空 / 无令牌 / 令牌被站点
// 拒) 分开报, 截图即可定位。宿主侧缺口已向 Orbis 提 issue。
// 0.1.10 审计修版: 信任模式只是引导不是门禁——文案如实说明非信任
// 模式也会把账号密码发往 huangguoai.com 尝试 (不硬堵: 真机信任
// 模式也登不上, 硬门禁只会堵死宿主修好后的路, Cookie 粘贴也不
// 需要信任模式); decodeImage 按 URL 抓取只允许 https
// pic.bnghgs.cn/*.bnghgs.cn, 播放流只允许 manifest 声明域名。
// 会话 cookie 存 host.storage 是明文 (插件无安全存储可用, 代码内
// 加密无意义), 只存会话 cookie、绝不存密码。
/** @param {import('../../../orbis-connector-starter/sdk/fanfan.d.ts').Host} host */
export default function createPlugin(host) {
  const BASE = 'https://huangguoai.com';
  const PIC = 'https://pic.bnghgs.cn';
  const COOKIE_KEY = 'huangguoai.cookie';
  const LOGGED_OUT_KEY = 'huangguoai.loggedOut';
  const FEEDS = {
    latest: '最新', recommend: '推荐', hot: '热播榜',
    popular: '当前最热', new: '最近更新',
  };
  // ai-mogai/ai-huanlian 分类接口持续 410 (2026-12-30 实测仍失效),
  // 主人点头删除两个入口, 只留短剧/漫剧。旧筛选值不在表里时
  // listing() 自然落回发现页, 不会再请求失效路由。
  const CATEGORIES = {
    'ai-duanju': '短剧', 'ai-manju': '漫剧',
  };

  function text(value, max) {
    const s = String(value ?? '').trim();
    return !max || s.length <= max ? s : s.slice(0, max);
  }
  function pageOf(input) {
    const page = Number(input?.page ?? 1);
    return Number.isSafeInteger(page) && page >= 1
      ? Math.min(page, 10000) : 1;
  }
  function filterValue(input, key) {
    const value = input?.filter?.[key];
    return Array.isArray(value) ? text(value[0]) : text(value);
  }
  function videoIdOf(input) {
    const id = text(input?.itemId ?? input?.id);
    if (!/^\d+$/.test(id)) throw host.error('BAD_INPUT', '短剧 ID 不正确');
    return id;
  }

  // ---------- session ----------
  // Logout tombstone: clearing the jar/storage alone can leave the host
  // cookie jar readable, so logout looked like it never happened (QQ
  // 音乐 audit). Remember fingerprints of the cookie(s) present at
  // logout and ignore those exact values; a fresh explicit login lifts it.
  let loggedOutPrints = null;
  function fingerprint(value) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16) + '.' + value.length;
  }
  async function loadLoggedOut() {
    if (loggedOutPrints !== null) return loggedOutPrints;
    loggedOutPrints = [];
    try {
      const raw = await host.storage?.get(LOGGED_OUT_KEY);
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(parsed?.prints)) {
        loggedOutPrints = parsed.prints.filter((p) => typeof p === 'string');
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
    if (!clean || /[\r\n]/.test(clean)) return '';
    const prints = await loadLoggedOut();
    return prints.includes(fingerprint(clean)) ? '' : clean;
  }
  async function storedCookie() {
    try { return await usableCookie(await host.storage?.get(COOKIE_KEY)); }
    catch { return ''; }
  }
  async function rawJarCookie() {
    try { return text((await host.cookies?.get(BASE + '/')) || ''); }
    catch { return ''; }
  }
  async function jarCookie() {
    return usableCookie(await rawJarCookie());
  }
  // Trust mode (信任模式/宽松网络) signal. Manual cookie capture and
  // full response headers are only guaranteed when unrestricted, so
  // login guidance and failure wording key off this flag.
  function unrestricted() {
    return host.runtime?.unrestricted === true;
  }
  const TRUST_GUIDE = '来源管理→黄果短剧→扩展设置里开启信任模式（宽松网络）';
  // host.cache (volatile, per-plugin) JSON helpers: best-effort,
  // survives plugin re-instantiation. Only public data is cached
  // (hot tags); session-bearing responses are never put here.
  async function hostCacheGetJson(key) {
    try {
      if (typeof host.cache?.get !== 'function') return null;
      const raw = await host.cache.get(key);
      if (!raw || typeof raw !== 'string') return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch { return null; }
  }
  async function hostCacheSetJson(key, value, ttlMs) {
    try {
      if (typeof host.cache?.set !== 'function') return;
      await host.cache.set(key, JSON.stringify(value), {ttlMs});
    } catch { /* best effort */ }
  }
  // URL allowlists (audit): decodeImage must not fetch arbitrary URLs
  // the host hands it, and playback sources must stay on the origins
  // declared in the manifest. Manual parse: sandbox has no URL global.
  // Host part is anchored so userinfo/port tricks cannot slip through.
  function hostOf(url) {
    const raw = text(url);
    // Whitespace/backslash can make the player's URL parser see a
    // different authority than this anchored parse; reject outright.
    if (/[\s\\]/.test(raw)) return '';
    const m = /^https:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::443)?(?:[/?#]|$)/i
      .exec(raw);
    return m ? m[1].toLowerCase() : '';
  }
  function isCoverUrl(url) {
    const host = hostOf(url);
    return host === 'pic.bnghgs.cn' || host.endsWith('.bnghgs.cn')
      || host === 'pic.efzstic.cn' || host.endsWith('.efzstic.cn');
  }
  function isStreamUrl(url) {
    const host = hostOf(url);
    // Exactly the manifest origins: huangguoai.com is declared
    // without a wildcard, so subdomains are not allowed here.
    return host === 'huangguoai.com'
      || host.endsWith('.bustvg.cn') || host.endsWith('.bnghgs.cn');
  }
  // ---------- HTTP ----------
  // cookie option: undefined = default session (stored pasted cookie
  // first, host jar on 401 retry); 'jar' or '' = send no manual Cookie
  // header so the host attaches its isolated jar (which holds the
  // HttpOnly token the plugin can neither read nor set itself);
  // a string = manual Cookie header (pasted full cookie). A manual
  // header suppresses jar attachment, so never hand-send the visible
  // _LOGIN_ marker alone — that was the 0.1.6 login failure.
  async function api(path, options = {}) {
    if (options.cookie !== undefined) return apiOnce(path, options);
    const stored = await storedCookie();
    if (!stored) return apiOnce(path, {...options, cookie: 'jar'});
    try {
      return await apiOnce(path, {...options, cookie: stored});
    } catch (error) {
      if (error?.code !== 'AUTH_REQUIRED') throw error;
      return apiOnce(path, {...options, cookie: 'jar'});
    }
  }
  function retryAfterMsOf(response) {
    const raw = response?.headers?.['retry-after'];
    const cap = 5 * 60 * 1000;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.round(seconds * 1000), cap);
    }
    const when = Date.parse(String(raw || ''));
    if (Number.isFinite(when) && when > Date.now()) {
      return Math.min(when - Date.now(), cap);
    }
    return null;
  }
  async function apiOnce(path, {method = 'GET', body, cookie, cookieMode} = {}) {
    const session = (typeof cookie === 'string' && cookie !== 'jar')
      ? cookie : '';
    let response;
    for (let attempt = 0; ; attempt++) {
    try {
      response = await host.request({
        url: BASE + path,
        method,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) '
            + 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36',
          Referer: BASE + '/',
          Accept: 'application/json',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
          ...(session ? {Cookie: session} : {}),
        },
        ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
        ...(cookieMode ? {cookieMode} : {}),
        maxBytes: 8 * 1024 * 1024,
      });
    } catch (error) {
      // Host-coded errors (e.g. PERMISSION_DENIED when the sandbox
      // rejects cookieMode:'manual') must keep their code so callers
      // can fall back; only uncoded failures are network errors.
      if (error?.code) throw error;
      throw host.error('NETWORK_ERROR',
        '连不上黄果短剧：' + text(error?.message || error, 200));
    }
    // One polite retry for idempotent GETs on 429/503 via host.sleep,
    // bounded by Retry-After when the server sends it. POSTs (login,
    // playback, logout) are never retried.
    if (method === 'GET' && attempt === 0
      && (response?.status === 429 || response?.status === 503)
      && typeof host.sleep === 'function') {
      const wait = Math.min(Math.max(
        retryAfterMsOf(response) || 1000, 250), 3000);
      try { await host.sleep(wait); } catch { /* retry anyway */ }
      continue;
    }
    break;
    }
    let payload = null;
    try { payload = JSON.parse(String(response?.body ?? '')); } catch { /* below */ }
    if (response?.status === 401 || payload?.msg === 'unauthorized') {
      throw host.error('AUTH_REQUIRED',
        '未登录黄果账号，点插件「登录」网页登录后可看收藏与历史');
    }
    if (!payload || typeof payload !== 'object') {
      // A non-JSON body (WAF/HTML error page) still carries an HTTP
      // status: map it instead of flattening everything to
      // PARSE_ERROR, which hides retry/denied/gone from the host.
      const status = Number(response?.status) || 0;
      if (status === 429) {
        const retryAfterMs = retryAfterMsOf(response);
        throw host.error('RATE_LIMITED', '黄果短剧请求太频繁，稍后再试',
          retryAfterMs ? {retryAfterMs} : undefined);
      }
      if (status === 403) {
        throw host.error('ACCESS_DENIED',
          '黄果短剧拒绝访问（HTTP 403），站点可能触发了验证');
      }
      if (status === 404) {
        throw host.error('NOT_FOUND', '黄果短剧上找不到这个内容');
      }
      if (status >= 500) {
        throw host.error('HTTP_ERROR',
          '黄果短剧服务器异常（HTTP ' + status + '），稍后再试');
      }
      throw host.error('PARSE_ERROR',
        '黄果短剧接口返回异常（HTTP ' + (response?.status ?? '?')
        + '），站点可能改版或触发了验证');
    }
    if (payload.status !== 1) {
      const msg = text(payload.msg) || '接口返回失败';
      // Map HTTP status to contract ErrorCodes instead of flattening
      // everything to SOURCE_ERROR: 429/403/404/5xx mean different
      // things to the host (retry, denied, gone, server fault).
      if (response?.status === 429) {
        const retryAfterMs = retryAfterMsOf(response);
        throw host.error('RATE_LIMITED', '黄果短剧请求太频繁，稍后再试',
          retryAfterMs ? {retryAfterMs} : undefined);
      }
      if (response?.status === 403) {
        throw host.error('ACCESS_DENIED', '黄果短剧拒绝访问：' + msg);
      }
      if (response?.status === 404 || /不存在|无效/.test(msg)) {
        throw host.error('NOT_FOUND', msg);
      }
      if (Number(response?.status) >= 500) {
        throw host.error('HTTP_ERROR',
          '黄果短剧服务器异常（HTTP ' + response.status + '）：' + msg);
      }
      throw host.error('SOURCE_ERROR', msg);
    }
    return {data: payload.data, response};
  }

  // ---------- items ----------

  // Percent-encode non-ASCII / unsafe chars in a cover URL path+query so
  // host cover validators (library sync 「封面地址格式有误」) accept it;
  // existing %XX escapes are preserved.
  function encodeCoverUrl(url) {
    // u flag: match whole code points so astral chars (emoji surrogate
    // pairs) encode instead of throwing per UTF-16 unit and being
    // deleted. Backslash and # are encoded too: parsers treat them as
    // path separator / fragment start, host validators may reject raw.
    return String(url).replace(/[^\x21-\x7e]|["<>^`{|}\\#]/gu, (ch) => {
      try { return encodeURIComponent(ch); } catch { return ''; }
    });
  }

  function coverOf(raw) {
    const cover = text(raw).replace(/ /g, '%20');
    if (!cover || /[\r\n\\]/.test(cover)) return undefined;
    let url;
    if (cover.startsWith('//')) url = 'https:' + cover;
    else if (/^https?:\/\//i.test(cover)) url = cover;
    // Any other scheme (data:, javascript:, a bare 'http...' string
    // with a colon) is not a cover path; never emit it as a cover.
    else if (/^[a-z][a-z0-9+.-]*:/i.test(cover)) return undefined;
    else url = PIC + (cover.startsWith('/') ? cover : '/' + cover);
    // Manifest declares https cover origins only; an http cover URL
    // on the same CDN would be blocked by the host image loader.
    if (url.startsWith('http://') && isCoverUrl('https://' + url.slice(7))) {
      url = 'https://' + url.slice(7);
    }
    // Detail payloads carry absolute covers on pic.efzstic.cn while
    // lists use relative paths; same path serves on pic.bnghgs.cn
    // (verified 2026-12-29). Normalize known cover CDNs (any
    // subdomain depth, or the bare CDN domain) onto the declared
    // PIC origin: an undeclared cover origin made the host source
    // check report 「来源未提供封面」 on device. An absolute cover
    // on any other origin is dropped rather than emitted: the host
    // image loader must not fetch arbitrary upstream-supplied URLs.
    const cdn = /^https:\/\/(?:[a-z0-9-]+\.)*(?:bnghgs|efzstic)\.cn(\/[^?#]*)?(?:[?#]|$)/i
      .exec(url);
    if (cdn) url = PIC + (cdn[1] || '/');
    else if (!url.startsWith(PIC + '/')) return undefined;
    // Signed auth_key expires; the unsigned cover URL works (verified).
    // Bytes are AES-128-CBC encrypted (no plain-cover domain or field on
    // the site, verified 2026-12-28); decodeImage below returns the
    // plain image if the host invokes it. Do NOT attach an identity
    // imageTransform to route covers into the image pipeline: 0.1.4 did
    // (grid 1x1) and the real host rejected the whole latest list with
    // 「插件文字字段缺失或超过长度限制」 even though the starter
    // validator accepts it. mimeType/Referer help route it as an image.
    return {
      url: encodeCoverUrl(url.split(/[?#]/)[0]),
      mimeType: 'image/jpeg',
      headers: {Referer: BASE + '/'},
    };
  }
  // Owner rule (2026-12-29, corrected same day): 男同-tagged videos
  // never enter the plugin (an earlier 蓝果 filter was a mishearing
  // and is rolled back). Tags is a string array and cate_name is
  // usually null, so match broadly — tags, category, title, author
  // or description mentioning 男同 drops the row from every listing
  // (discover/charts/category/search/collections), and the 男同 tag
  // itself is kept out of the hot-tag filter. Detail of an
  // already-saved item still opens; it just never surfaces.
  // Tag census 2026-12-29 (~2900 rows scanned + tag endpoint probes):
  // the site taxonomy has exactly one such tag, 男同 (322 videos);
  // 耽美/BL/同性/双男主/纯爱/男男/gay are not tags (tag endpoint 0)
  // and only leak via title/description, so block those spellings
  // too. 双男主/纯爱 stay allowed: search samples are mostly normal
  // 大男主/甜宠 rows. BL/gay match as standalone tokens only, so
  // English words containing those letters are not dropped.
  const BLOCKED_WORDS = ['男同', '耽美', '同性恋', '男男', '基情', '攻受'];
  const BLOCKED_TOKEN = /(^|[^a-z])(bl|gay)([^a-z]|$)/i;
  function blockedText(value) {
    const s = text(value);
    return BLOCKED_WORDS.some((w) => s.includes(w))
      || BLOCKED_TOKEN.test(s);
  }
  function isBlocked(row) {
    if (!row || typeof row !== 'object') return false;
    const fields = [row.title, row.cate_name, row.author?.name,
      row.description, row.desc];
    if (fields.some((f) => blockedText(f))) return true;
    const tags = Array.isArray(row.tags) ? row.tags : [];
    return tags.some((t) => blockedText(
      t && typeof t === 'object' ? (t.name ?? t.title) : t));
  }
  function toItem(row) {
    const id = text(row?.id ?? row?.video_id);
    // Clamp every text field well inside the contract limits (title
    // 1024, tags/tagIds 16 entries of 64 chars, latestChapter 512):
    // one overlong upstream row must not fail the whole list on device.
    const title = text(row?.title, 512);
    if (!/^\d+$/.test(id) || !title) return null;
    const author = text(row?.author?.name, 128);
    const tags = [...new Set([
      text(row?.cate_name, 64),
      ...(Array.isArray(row?.tags) ? row.tags.map((t) => text(
        t && typeof t === 'object' ? (t.name ?? t.title) : t, 64)) : []),
    ].filter(Boolean))].slice(0, 16);
    const episodeCount = Number(row?.episode_count);
    const episodes = Number.isSafeInteger(episodeCount) && episodeCount > 0
      ? episodeCount : undefined;
    const finished = row?.is_finished === true || row?.is_finished === 1
      || row?.is_finished === '1';
    const finishedKnown = finished || row?.is_finished === false
      || row?.is_finished === 0 || row?.is_finished === '0';
    const score = Number(row?.score);
    const subtitle = text([author, text(row?.cate_name, 64),
      episodes ? episodes + '集' : '',
      finished ? '已完结' : ''].filter(Boolean).join(' · '), 160);
    const cover = coverOf(row?.cover);
    const description = text(row?.description || row?.desc, 500);
    const lastUpdate = text(
      row?.play_at || row?.last_ep_at || row?.created_at, 64);
    // Optional fields are omitted, never explicit undefined, so a
    // strict host validator cannot reject the whole list over one row.
    return {
      id,
      title,
      url: BASE + '/video/' + id + '/',
      authors: author ? [author] : [],
      ...(cover ? {cover} : {}),
      ...(row?.author?.id ? {authorId: text(row.author.id, 128)} : {}),
      ...(description ? {description} : {}),
      ...(tags.length ? {
        tags,
        tagIds: Object.fromEntries(tags.map((t) => [t, t])),
      } : {}),
      ...(Number.isFinite(score) && score > 0 && score <= 10
        ? {rating: score} : {}),
      ...(episodes ? {chapterCount: episodes, latestChapter: '共' + episodes + '集'} : {}),
      ...(finishedKnown ? {isComplete: finished} : {}),
      ...(lastUpdate ? {lastUpdate} : {}),
      ...(subtitle ? {subtitle} : {}),
    };
  }
  const PAGE_SIZE = 20;
  // Repeat-page guard: an upstream that ignores ?page= returns the
  // same full page forever, and the full-page heuristic below would
  // page endlessly through duplicates. Remember each route's last
  // page signature; a page identical to its predecessor terminates.
  const lastPageSig = new Map();
  function repeatPage(route, page, rows) {
    if (!route || !rows.length) return false;
    const sig = rows.map((row) => text(
      row?.id ?? row?.video_id ?? row?.video?.id)).join(',');
    const prev = lastPageSig.get(route);
    if (lastPageSig.size >= 32) lastPageSig.clear();
    lastPageSig.set(route, {page, sig});
    return Boolean(prev && prev.page === page - 1 && prev.sig === sig
      && sig.replace(/,/g, ''));
  }
  function pageResult(data, page, {fullPageNext = true, route = ''} = {}) {
    const rows = Array.isArray(data?.items) ? data.items : [];
    // Blocked rows shrink the page; nextPage still follows the
    // upstream pagination so browsing continues past them.
    const items = rows.filter((row) => !isBlocked(row))
      .map(toItem).filter(Boolean);
    const pagination = data?.pagination;
    let nextPage = null;
    if (pagination && Number.isFinite(Number(pagination.pages))) {
      // Explicit page count is authoritative, including termination.
      if (Number(pagination.pages) > page) nextPage = page + 1;
    } else if (Number(data?.total) > 0) {
      if (Number(data.total) > page * (Number(data?.size) || PAGE_SIZE)) {
        nextPage = page + 1;
      }
    } else if (fullPageNext && rows.length >= PAGE_SIZE) {
      // No pagination metadata at all (some category/tag/sort feeds):
      // a full page probably has a successor. The next fetch returns
      // a short/empty page and terminates with nextPage:null, instead
      // of silently truncating browsing at page 1. The hot chart is
      // a fixed 20 with no paging, so its caller opts out.
      nextPage = page + 1;
    }
    // An empty upstream page, or a repeat of the previous page,
    // terminates even when pagination metadata claims more.
    if (!rows.length || repeatPage(route, page, rows)) nextPage = null;
    return {items, nextPage};
  }

  async function listing(input) {
    const page = pageOf(input);
    const category = filterValue(input, 'category');
    const tag = text(filterValue(input, 'tag'), 128);
    if (category && CATEGORIES[category]) {
      const {data} = await api(
        '/api/videos/category/' + category + '?page=' + page);
      return pageResult(data, page, {route: 'category:' + category});
    }
    if (tag) {
      if (blockedText(tag)) return {items: [], nextPage: null};
      const {data} = await api(
        '/api/videos/tag/' + encodeURIComponent(tag) + '?page=' + page);
      return pageResult(data, page, {route: 'tag:' + tag});
    }
    const feed = FEEDS[filterValue(input, 'feed')]
      ? filterValue(input, 'feed') : 'latest';
    if (feed === 'hot') {
      if (page > 1) return {items: [], nextPage: null};
      const {data} = await api('/api/ranks/hot');
      return pageResult(data, page, {fullPageNext: false, route: 'hot'});
    }
    const path = feed === 'latest' ? '/api/home/latest?page=' + page
      : feed === 'recommend' ? '/api/home/recommends?page=' + page
      : '/api/videos/sort/' + feed + '?page=' + page;
    const {data} = await api(path);
    return pageResult(data, page, {route: 'feed:' + feed});
  }

  // Short in-instance memo: detail(), chapters() and checkUpdate()
  // all need the same payload and the host often calls them back to
  // back. Keyed by stored-cookie fingerprint so a pasted-cookie
  // login/logout cannot serve the previous session's payload; a
  // jar-only session change can be stale for at most the TTL.
  // resolve() never uses this (signed playback URLs stay fresh).
  const detailMemo = new Map();
  async function loadDetail(id) {
    const stored = await storedCookie();
    const key = id + '|' + (stored ? fingerprint(stored) : 'jar');
    const hit = detailMemo.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.data;
    const {data} = await api('/api/videos/' + id);
    if (!data || !text(data.title)) {
      throw host.error('PARSE_ERROR', '没解析到短剧详情，站点可能改版了');
    }
    if (detailMemo.size >= 8) detailMemo.clear();
    detailMemo.set(key, {data, expiresAt: Date.now() + 60 * 1000});
    return data;
  }

  // ---------- account ----------
  async function checkProfile(cookieOverride) {
    // /api/account/me is the evidence: 401/unauthorized = not logged in,
    // status 1 = logged in. Network failures throw as themselves so a
    // connection problem is never misreported as signed out.
    // cookieOverride 'jar' = no manual header, host jar attaches.
    let data;
    try {
      ({data} = await api('/api/account/me',
        {cookie: cookieOverride !== undefined ? cookieOverride : 'jar'}));
    } catch (error) {
      if (error?.code === 'AUTH_REQUIRED') return {loggedIn: false, reason: 'unauthorized'};
      throw error;
    }
    const user = (data && typeof data === 'object' && !Array.isArray(data))
      ? (data.user && typeof data.user === 'object' ? data.user
        : data.account && typeof data.account === 'object' ? data.account
        : data) : {};
    const nickname = text(user.nickname || user.name || user.username
      || user.user_name || user.nick || user.display_name, 128);
    const hasIdentity = Boolean(nickname || user.id || user.uid
      || user.user_id || user.account_id);
    // status 1 with an empty payload is not positive evidence.
    if (!hasIdentity) return {loggedIn: false, reason: 'empty-profile'};
    return {loggedIn: true, nickname: nickname || '黄果账号'};
  }

  // Jar first (password login and web capture both land there; the
  // token is HttpOnly so the jar is the only carrier), then the
  // stored pasted cookie, then the readable jar string manually
  // (hosts that expose the full jar via cookies.get but do not
  // auto-attach). A tombstoned jar string skips the jar checks so a
  // failed jar clear cannot resurrect a logged-out session.
  async function checkProfileWithFallback() {
    const stored = await storedCookie();
    const jar = await jarCookie();
    const rawJar = await rawJarCookie();
    const prints = await loadLoggedOut();
    // Compare the raw jar string: usableCookie already hid a
    // tombstoned value, which must still block jar auto-attach.
    const jarTombstoned = Boolean(rawJar)
      && prints.includes(fingerprint(rawJar));
    if (!jarTombstoned) {
      const jarProfile = await checkProfile('jar');
      if (jarProfile.loggedIn) return jarProfile;
    }
    if (stored) {
      const storedProfile = await checkProfile(stored);
      if (storedProfile.loggedIn) return storedProfile;
    }
    if (jar && !jarTombstoned && jar !== stored) {
      const manualProfile = await checkProfile(jar);
      if (manualProfile.loggedIn) {
        try { await host.storage?.set(COOKIE_KEY, jar); } catch { /* ignore */ }
        await saveLoggedOut([]);
        return manualProfile;
      }
    }
    return {loggedIn: false};
  }

  async function loadCollection(kind, page) {
    const {data} = await api('/api/users/me/' + kind + '?page=' + page);
    const rows = Array.isArray(data?.items) ? data.items
      : Array.isArray(data) ? data : [];
    // Collect/history rows may nest the video object.
    const items = rows.map((row) => row?.video || row)
      .filter((row) => !isBlocked(row)).map(toItem).filter(Boolean);
    const pagination = data?.pagination;
    const rawTotal = Number(pagination?.total ?? data?.total);
    // Unknown total stays null: reporting this page's length as the
    // collection size understates it whenever more pages exist.
    const total = Number.isFinite(rawTotal) && rawTotal >= 0
      ? rawTotal : null;
    let nextPage = null;
    if (pagination && Number.isFinite(Number(pagination.pages))) {
      if (Number(pagination.pages) > page) nextPage = page + 1;
    } else if (Number.isFinite(rawTotal) && rawTotal > 0) {
      const size = Number(pagination?.size ?? data?.size) || PAGE_SIZE;
      if (rawTotal > page * size) nextPage = page + 1;
    } else if (rows.length >= PAGE_SIZE) {
      nextPage = page + 1;
    }
    if (!rows.length || repeatPage('collection:' + kind, page, rows)) {
      nextPage = null;
    }
    return {items, total, nextPage};
  }

  // A pasted Set-Cookie line carries attributes (Path/HttpOnly/...)
  // that are not cookie pairs; strip them so the Cookie header sent
  // back contains only name=value pairs.
  function normalizeCookieHeader(cookie) {
    const attrs = new Set(['path', 'domain', 'expires', 'max-age',
      'httponly', 'secure', 'samesite', 'priority', 'partitioned']);
    return text(cookie).split(';').map((part) => text(part))
      .filter((pair) => pair
        && !attrs.has(pair.split('=')[0].trim().toLowerCase()))
      .join('; ');
  }

  return {
    async settings() {
      return {items: []};
    },

    async loginUi() {
      // 主人定: 直接在插件里填账号密码登。官方教程: 表单登录用 fields
      // 替代网页入口——带 webLoginUrl 时宿主先开网页、表单藏在「手动登录」
      // 后面, 且网页捕获真机确认不了。只给表单, 登录页直接显示账号密码。
      return {
        // Scope the credential vault to the site origin only, so the
        // host login-domain picker does not offer the cover CDN.
        origin: BASE,
        fields: [
          {key: 'username', label: '黄果账号', type: 'text'},
          {key: 'password', label: '黄果密码', type: 'password', secret: true},
          {key: 'cookie', label: 'Cookie（备选）', type: 'password', secret: true},
        ],
        tips: (unrestricted()
          ? '已检测到信任模式：直接填黄果账号密码点保存登录即可，密码只发往 huangguoai.com。'
          : '建议先到' + TRUST_GUIDE + '再填账号密码：不开信任模式也会把账号密码'
            + '发往 huangguoai.com 尝试登录，只是宿主大概率不给插件登录会话、'
            + '账号密码正确也登不上。')
          + '备选：电脑浏览器登录黄果后 F12→应用→Cookie，复制 _USER_TOKEN_ 与 _LOGIN_ 两项粘贴到 Cookie 框'
          + '（令牌是 HttpOnly，手机书签脚本读不到）。插件不保存密码（宿主表单可能保存，'
          + '介意请在宿主里清除登录资料）；登录会话 cookie 存在插件本地存储。不登录也能看和播，登录后可看收藏与历史。',
      };
    },

    async login(input) {
      // A login attempt may change the session; cached detail
      // payloads from the previous session must not be served.
      detailMemo.clear();
      // Host form shapes (real device, 0.1.5): the credential-vault
      // form does not pass fields flat at the top level — they arrive
      // nested (values / fields / data / credentials, possibly under
      // the login origin or settings), same as Emby/爱丽丝 handle.
      // Reading only values.username saw an empty form and the host
      // reported 「来源未接受登录资料」. Top level wins over nested.
      const root = (input && typeof input === 'object') ? input : {};
      const layers = [root, root.values, root.fields, root.data,
        root.credentials, root.input, root[BASE], root[BASE + '/'],
        root.huangguoai, root['huangguoai.com']]
        .filter((layer) => layer && typeof layer === 'object'
          && !Array.isArray(layer));
      const pick = (...keys) => {
        for (const layer of layers) {
          for (const key of keys) {
            const value = layer[key] ?? layer.settings?.[key];
            if (typeof value === 'string' && value.trim()) return value;
            if (value && typeof value === 'object' && !Array.isArray(value)) {
              // Cookie may arrive as a name→value record.
              const joined = Object.entries(value)
                .filter(([, v]) => typeof v === 'string' && v)
                .map(([k, v]) => k + '=' + v).join('; ');
              if (joined) return joined;
            }
          }
        }
        return '';
      };
      const cookie = text(pick('cookie', 'cookies'));
      const username = text(pick('username', 'account', 'user'));
      const password = pick('password');
      // Failures throw host.error with the concrete reason (Emby
      // precedent): returning {success:false, message} made the host
      // show only the generic 来源未接受登录资料 on device.
      if (cookie && /[\r\n]/.test(cookie)) {
        throw host.error('BAD_INPUT',
          'Cookie 格式不对：不要带换行，请重新复制');
      }
      if ((username && !password) || (!username && password)) {
        throw host.error('BAD_INPUT', '账号和密码要一起填');
      }
      if (username && password) {
        const loginOnce = async (options) => {
          try {
            return await api('/api/account/loginByPassword', {
              method: 'POST', cookie: 'jar',
              body: {username, password}, ...options,
            });
          } catch (error) {
            if (error?.code === 'AUTH_REQUIRED') {
              // apiOnce's generic 未登录 wording would misreport a
              // rejected password login.
              throw host.error('AUTH_REQUIRED',
                '登录失败：账号或密码不对，或站点拒绝登录，请核对后重试');
            }
            if (error?.code === 'SOURCE_ERROR' || error?.code === 'NOT_FOUND') {
              throw host.error('AUTH_REQUIRED', '登录失败：' + error.message);
            }
            if (error?.code === 'NETWORK_ERROR') {
              throw host.error('NETWORK_ERROR',
                '登录失败：网络错误，连不上黄果，请检查网络后重试');
            }
            throw error;
          }
        };
        const setCookieLines = (result) => [
          ...(Array.isArray(result?.response?.setCookies)
            ? result.response.setCookies : []),
          ...[].concat(result?.response?.headers?.['set-cookie']
            || result?.response?.headers?.['Set-Cookie'] || []),
        ].map((line) => String(line)).filter((line) => line.includes('='));
        const pairsOf = (lines) => lines
          .map((line) => text(line.split(';')[0]))
          .filter((pair) => pair.includes('='))
          .join('; ');
        // A captured session cookie is the durable carrier: store it
        // for manual sends and seed the jar so jar-first checks agree.
        const acceptSession = async (session, lines) => {
          const profile = await checkProfile(session);
          if (!profile.loggedIn) return null;
          try { await host.storage?.set(COOKIE_KEY, session); } catch { /* ignore */ }
          for (const line of lines || [session]) {
            try { await host.cookies?.set(BASE + '/', line); } catch { /* ignore */ }
          }
          await saveLoggedOut([]);
          return {
            loggedIn: true, success: true, nickname: profile.nickname,
            message: '已登录黄果账号', session: {cookie: session},
          };
        };

        // Route 1 (0.1.8): cookieMode:'manual' exposes the login
        // response's Set-Cookie lines, so the HttpOnly token can be
        // captured directly. On device (0.1.7) the isolated jar never
        // confirmed the login, and the body carries no token (site
        // frontend: session is the HttpOnly cookie only). Sandbox
        // hosts reject manual mode with PERMISSION_DENIED — that, or
        // stripped setCookies, falls through to the jar route. Wrong
        // credentials throw before any retry, so no double login.
        // Track exactly how route 1 failed so the final message can
        // separate manual-denied from empty setCookies (0.1.8 lumped
        // them together and the screenshot could not locate it).
        let manualOutcome = '';
        let manualResult = null;
        try {
          manualResult = await loginOnce({cookieMode: 'manual'});
        } catch (error) {
          if (error?.code !== 'PERMISSION_DENIED'
            && error?.code !== 'UNSUPPORTED_METHOD') throw error;
          manualOutcome = 'denied:' + error.code;
        }
        if (manualResult) {
          const lines = setCookieLines(manualResult);
          const session = pairsOf(lines);
          if (session.includes('_USER_TOKEN_=')) {
            const accepted = await acceptSession(session, lines);
            if (accepted) return accepted;
            manualOutcome = 'token-rejected';
          } else {
            manualOutcome = lines.length ? 'no-token' : 'empty-setcookies';
          }
        }

        // Route 2: isolated jar. Login again (the manual attempt did
        // not seed the jar), then verify me with no manual Cookie
        // header so the jar's token attaches. (Hand-sending the
        // visible _LOGIN_ marker suppresses attachment — 0.1.6 bug.)
        const result = await loginOnce({});
        const jarProfile = await checkProfile('jar');
        if (jarProfile.loggedIn) {
          // Jar is the session now; drop any stale pasted cookie so
          // it cannot shadow the fresh login.
          try { await host.storage?.remove(COOKIE_KEY); } catch { /* ignore */ }
          await saveLoggedOut([]);
          return {
            loggedIn: true, success: true, nickname: jarProfile.nickname,
            message: '已登录黄果账号',
          };
        }
        // Route 3: whatever cookie material is reachable — response
        // headers/body token on unrestricted hosts, or the full jar
        // string via cookies.get if the host ingested but does not
        // auto-attach. Only a string carrying _USER_TOKEN_ can work;
        // the _LOGIN_ marker alone never authenticates.
        const dataToken = text(result.data?.token
          || result.data?.access_token || result.data?.accessToken
          || result.data?.session || result.data?._USER_TOKEN_);
        const candidates = [...new Set([
          pairsOf(setCookieLines(result)),
          dataToken ? '_USER_TOKEN_=' + dataToken : '',
          await rawJarCookie(),
        ].filter((session) => session.includes('_USER_TOKEN_=')))];
        for (const session of candidates) {
          const accepted = await acceptSession(session);
          if (accepted) return accepted;
        }
        const manualDetail = manualOutcome.startsWith('denied:')
          ? '手动抓取被宿主拒绝（' + manualOutcome.slice(7) + '）'
          : manualOutcome === 'empty-setcookies'
            ? '手动抓取返回的 setCookies 为空'
            : manualOutcome === 'no-token'
              ? '手动抓取的 setCookies 里没有登录令牌 _USER_TOKEN_'
              : manualOutcome === 'token-rejected'
                ? '手动抓到了登录令牌但站点判定未登录'
                : '手动抓取没确认到登录';
        throw host.error('AUTH_REQUIRED', unrestricted()
          ? '账号密码正确，但没拿到登录会话：已开信任模式，' + manualDetail
            + '，宿主会话罐也没确认到。请截图反馈（已向 Orbis 提 issue）'
          : '账号密码正确，但没拿到登录会话：当前未开信任模式，' + manualDetail
            + '，宿主会话罐也没确认到。请先到' + TRUST_GUIDE
            + '，再填账号密码保存；已开仍失败请截图反馈');
      }
      if (cookie) {
        const normalized = normalizeCookieHeader(cookie);
        const profile = await checkProfile(normalized);
        if (!profile.loggedIn) {
          throw host.error('AUTH_REQUIRED', profile.reason === 'unauthorized'
            ? 'Cookie 站点判定未登录（401），请重新复制新的 Cookie'
            : 'Cookie 验证没确认到账号信息，请重新复制新的 Cookie');
        }
        try { await host.storage?.set(COOKIE_KEY, normalized); } catch { /* ignore */ }
        // Seed the jar too so jar-first checks see the same session.
        try { await host.cookies?.set(BASE + '/', normalized); } catch { /* ignore */ }
        await saveLoggedOut([]);
        return {
          loggedIn: true, success: true, nickname: profile.nickname,
          message: '已登录黄果账号', session: {cookie: normalized},
        };
      }
      // Empty form = 读取登录状态: verify whatever the jar holds
      // (web-login capture) without a manual Cookie header.
      const profile = await checkProfileWithFallback();
      if (!profile.loggedIn) {
        throw host.error('BAD_INPUT', unrestricted()
          ? '还没登录：请填黄果账号密码点保存登录'
          : '还没登录：建议先到' + TRUST_GUIDE + '，再填黄果账号密码点保存登录');
      }
      await saveLoggedOut([]);
      return {
        loggedIn: true, success: true, nickname: profile.nickname,
        message: '已登录黄果账号',
      };
    },

    async logout() {
      detailMemo.clear();
      const prints = new Set(await loadLoggedOut());
      const stored = await storedCookie();
      if (stored) prints.add(fingerprint(stored));
      const jar = await jarCookie();
      if (jar) prints.add(fingerprint(jar));
      // Revoke server-side too, best effort, before dropping locally.
      try {
        await api('/api/account/logout', {method: 'POST', body: {}});
      } catch { /* local logout still applies */ }
      try { await host.storage?.remove(COOKIE_KEY); } catch { /* ignore */ }
      await saveLoggedOut([...prints].slice(-50));
      try { await host.cookies?.clear(BASE + '/'); } catch { /* best effort */ }
      return {ok: true, loggedIn: false, message: '已退出黄果账号登录'};
    },

    async profile() {
      const profile = await checkProfileWithFallback();
      return profile.loggedIn
        ? {loggedIn: true, nickname: profile.nickname}
        : {loggedIn: false};
    },

    async accountProfile() {
      const profile = await checkProfileWithFallback();
      return profile.loggedIn
        ? {signedIn: true, displayName: profile.nickname}
        : {signedIn: false};
    },

    async filters() {
      // Hot tags are public and change slowly, but filters() runs on
      // every Discover open: cache in host.cache for 10 minutes.
      // Failures are not cached and still degrade to no tag group.
      let tags = {};
      const cachedTags = await hostCacheGetJson('huangguoai.hotTags.v1');
      if (cachedTags?.tags && typeof cachedTags.tags === 'object'
        && !Array.isArray(cachedTags.tags)) {
        for (const name of Object.keys(cachedTags.tags)) {
          if (name && name.length <= 128 && !blockedText(name)) tags[name] = name;
          if (Object.keys(tags).length >= 100) break;
        }
      }
      if (!Object.keys(tags).length) {
        try {
          const {data} = await api('/api/search/tags/hot');
          for (const row of Array.isArray(data?.items) ? data.items : []) {
            const name = text(row?.name);
            if (name && name.length <= 128 && !blockedText(name)) tags[name] = name;
            if (Object.keys(tags).length >= 100) break;
          }
          if (Object.keys(tags).length) {
            await hostCacheSetJson(
              'huangguoai.hotTags.v1', {tags}, 10 * 60 * 1000);
          }
        } catch { tags = {}; }
      }
      return {
        items: {
          feed: {title: '发现', default: 'latest', min: 0, max: 1, options: FEEDS},
          category: {title: '分类', min: 0, max: 1, options: CATEGORIES},
          ...(Object.keys(tags).length
            ? {tag: {title: '标签', min: 0, max: 1, options: tags}} : {}),
        },
      };
    },

    latest: listing,

    async search(input) {
      const query = text(input?.query, 200);
      const page = pageOf(input);
      const tagId = text(input?.tagId, 128);
      // Tag search (features: tags + tagSearch): the host may call
      // with field:'tag' + tagId/query instead of a keyword. Route
      // to the tag listing (clearing feed/category, which listing()
      // would otherwise let win) instead of keyword-searching the
      // tag name. Author search has no known endpoint; field:'author'
      // falls through to keyword search on the query.
      const tag = input?.field === 'tag' ? (tagId || query)
        : (!query ? tagId : '');
      if (tag) {
        return listing({...input, filter: {tag: [tag]}});
      }
      if (!query) return listing(input);
      const {data} = await api(
        '/api/search?q=' + encodeURIComponent(query) + '&page=' + page);
      return pageResult(data, page, {route: 'search:' + query});
    },

    async detail(input) {
      const id = videoIdOf(input);
      const data = await loadDetail(id);
      // Detail payload may omit id (or carry it as video_id): anchor
      // to the requested id instead of crashing on a null item.
      const item = toItem({...data, id: data.id ?? data.video_id ?? id})
        || {id, title: text(data.title, 512), url: BASE + '/video/' + id + '/',
          authors: []};
      return {
        ...item,
        // Detail.description/authors are required by the contract.
        description: text(data.description || data.desc, 4000)
          || item.description || '',
        authors: item.authors || [],
      };
    },

    async checkUpdate(input) {
      // Lightweight freshness for saved items; any failure means
      // "unknown" ({}), never a failed host poll.
      try {
        const data = await loadDetail(videoIdOf(input));
        const count = Number(data.episode_count)
          || (Array.isArray(data.episodes) ? data.episodes.length : 0);
        const finished = data.is_finished === true
          || data.is_finished === 1 || data.is_finished === '1';
        const parts = [count ? '共' + count + '集' : '',
          finished ? '已完结' : ''].filter(Boolean);
        return parts.length ? {update: text(parts.join(' · '), 128)} : {};
      } catch { return {}; }
    },

    async chapters(input) {
      const id = videoIdOf(input);
      const data = await loadDetail(id);
      const episodes = Array.isArray(data.episodes) ? data.episodes : [];
      const seen = new Set();
      const items = episodes.map((ep) => {
        const num = Number(ep?.ep_num);
        // Chapter ids must be unique within the item: drop duplicate
        // episode numbers instead of emitting colliding ids.
        if (!Number.isSafeInteger(num) || num < 1 || seen.has(num)) return null;
        seen.add(num);
        const epTitle = text(ep?.title || ep?.name, 100);
        const durationRaw = Number(ep?.duration);
        // duration is seconds; a value over 6h is really
        // milliseconds (short-drama episodes are minutes long).
        const durationMs = Number.isFinite(durationRaw) && durationRaw > 0
          ? Math.round(durationRaw > 21600 ? durationRaw : durationRaw * 1000)
          : 0;
        return {
          id: String(num),
          title: text('第' + num + '集' + (epTitle ? ' · ' + epTitle : ''), 200),
          episodeNumber: num,
          ...(durationMs && durationMs <= 12 * 60 * 60 * 1000
            ? {durationMs} : {}),
          playable: ep?.status === 1 || ep?.status === '1'
            || ep?.status === true,
        };
      }).filter(Boolean)
        .sort((a, b) => a.episodeNumber - b.episodeNumber);
      if (!items.length) {
        throw host.error('PARSE_ERROR', '没解析到选集，站点可能改版了');
      }
      const page = pageOf(input);
      const start = (page - 1) * 1000;
      return {
        items: items.slice(start, start + 1000),
        nextPage: start + 1000 < items.length ? page + 1 : null,
      };
    },

    async resolve(input) {
      const id = videoIdOf(input);
      const ep = text(input?.chapterId) || '1';
      if (!/^\d+$/.test(ep) || Number(ep) < 1) {
        throw host.error('BAD_INPUT', '集数不正确');
      }
      const {data} = await api(
        '/api/videos/' + id + '/episodes/' + ep + '/playback',
        {method: 'POST', body: {}});
      const ranges = data?.episodes_meta?.playable_ranges;
      const playable = !Array.isArray(ranges) || ranges.some(
        (range) => Array.isArray(range)
          && Number(ep) >= Number(range[0]) && Number(ep) <= Number(range[1]));
      const mainRaw = text(data?.streams?.main);
      const hevcRaw = text(data?.streams?.hevc);
      const main = isStreamUrl(mainRaw) ? mainRaw : '';
      const hevc = isStreamUrl(hevcRaw) ? hevcRaw : '';
      if ((mainRaw || hevcRaw) && !main && !hevc && playable) {
        throw host.error('SOURCE_ERROR',
          '播放地址域名不在插件声明范围内，已拒绝');
      }
      if (!playable || (!main && !hevc)) {
        throw host.error('VIP_REQUIRED',
          '这一集暂时不能播放，可能需要登录黄果账号或付费解锁；'
          + '点插件「登录」登录后重试，插件不会绕过付费。');
      }
      // timestamp may be epoch seconds or milliseconds; normalize,
      // and cap the claimed lifetime so a bogus far-future value
      // cannot make the host cache a signed URL indefinitely.
      const rawTs = Number(data?.timestamp);
      const tsMs = rawTs > 1e12 ? rawTs : rawTs * 1000;
      const expiresAt = tsMs > Date.now()
        ? Math.min(tsMs, Date.now() + 6 * 60 * 60 * 1000)
        : Date.now() + 30 * 60 * 1000;
      const mimeOf = (url) => (/\.mp4(?:[?#]|$)/i.test(url)
        ? 'video/mp4' : 'application/vnd.apple.mpegurl');
      const sources = [];
      if (main) {
        sources.push({
          id: 'main', label: '默认', url: main,
          mimeType: mimeOf(main),
          headers: {Referer: BASE + '/'},
          expiresAt,
        });
      }
      if (hevc && hevc !== main) {
        sources.push({
          id: 'hevc', label: 'HEVC', url: hevc,
          mimeType: mimeOf(hevc),
          headers: {Referer: BASE + '/'},
          expiresAt,
        });
      }
      return {kind: 'video', sources, subtitles: []};
    },

    async library(input) {
      const {items, nextPage} = await loadCollection('collects', pageOf(input));
      return {items, nextPage};
    },

    async accountCollections(input) {
      const collections = [];
      for (const [kind, id, title, collectionKind] of [
        ['collects', 'huangguoai-collects', '我的收藏', 'favorite'],
        // History is not a favorite list; 'custom' is the honest kind.
        ['history', 'huangguoai-history', '观看历史', 'custom'],
      ]) {
        let total = null;
        let containsItem;
        let signedIn = false;
        let failure = '';
        try {
          let result = await loadCollection(kind, 1);
          signedIn = true;
          total = result.total;
          if (input?.itemId) {
            const want = text(input.itemId);
            containsItem = result.items.some((item) => item.id === want);
            // Page 1 alone cannot prove absence: scan a bounded
            // number of further pages, and if the collection is
            // longer than that, report unknown (omit) not false.
            let scanned = 1;
            while (!containsItem && result.nextPage && scanned < 5) {
              result = await loadCollection(kind, result.nextPage);
              scanned++;
              containsItem = result.items.some((item) => item.id === want);
            }
            if (!containsItem && result.nextPage) containsItem = undefined;
          }
        } catch (error) {
          // Only AUTH_REQUIRED means signed out; a network/server
          // failure must not be reported as 「登录后显示」.
          if (error?.code !== 'AUTH_REQUIRED') failure = '获取失败，稍后重试';
        }
        collections.push({
          id, title, kind: collectionKind,
          ...(total !== null ? {count: total} : {}),
          // writable:false is the contract signal; mutateCollection
          // stays UNSUPPORTED until the site's collect-write API is
          // captured (do not guess endpoints with user credentials).
          writable: false, canCreate: false,
          ...(containsItem !== undefined ? {containsItem} : {}),
          subtitle: failure || (!signedIn ? '登录后显示'
            : total === null ? '已登录' : '共 ' + total + ' 部'),
        });
      }
      return {collections, canCreate: false};
    },

    async decodeImage(input) {
      // Covers on pic.bnghgs.cn are AES-128-CBC encrypted (site's public
      // frontend protocol, key/IV published in crypto-image-protocol.js).
      // The host may hand us the fetched bytes, or only the URL (cover
      // path) — fetch the bytes ourselves in that case.
      if (!host.crypto?.aesDecrypt) return null;
      let data = text(input?.dataBase64).replace(/\s+/g, '');
      if (!data && text(input?.url) && isCoverUrl(input.url)) {
        try {
          const response = await host.request({
            url: text(input.url),
            headers: {Referer: BASE + '/'},
            responseEncoding: 'base64',
            maxBytes: 8 * 1024 * 1024,
          });
          if (response?.status === 200) {
            data = text(response.body).replace(/\s+/g, '');
          }
        } catch { /* fall through to null */ }
      }
      if (!data) return null;
      // Already a plain image: hand it back untouched.
      const plainMime = data.startsWith('/9j/') ? 'image/jpeg'
        : data.startsWith('iVBOR') ? 'image/png'
        : data.startsWith('UklGR') ? 'image/webp'
        : data.startsWith('R0lGOD') ? 'image/gif' : '';
      if (plainMime) return {dataBase64: data, mimeType: plainMime};
      let plain;
      try {
        plain = await host.crypto.aesDecrypt({
          mode: 'cbc', padding: 'pkcs7',
          key: 'f5d965df75336270', keyEncoding: 'utf8',
          iv: '97b60394abc2fbe1', ivEncoding: 'utf8',
          data, dataEncoding: 'base64', outputEncoding: 'base64',
        });
      } catch { return null; }
      plain = text(plain).replace(/\s+/g, '');
      const mimeType = plain.startsWith('/9j/') ? 'image/jpeg'
        : plain.startsWith('iVBOR') ? 'image/png'
        : plain.startsWith('UklGR') ? 'image/webp'
        : plain.startsWith('R0lGOD') ? 'image/gif' : '';
      // Only claim success when the result really looks like an image.
      return mimeType ? {dataBase64: plain, mimeType} : null;
    },

    async mutateCollection() {
      throw host.error('UNSUPPORTED_METHOD',
        '插件内暂不能增删黄果收藏，请在黄果网站操作');
    },
  };
}
