// QQ音乐 (y.qq.com) connector for Orbis. Version 0.1.15.
// Domestic-first: every endpoint/CDN here is already domestic
// (qq.com / gtimg.cn / tc.qq.com); resolve hands the host several
// sip CDN hosts as fallback sources.
//
// Verified against the live public endpoints on 2026-12-28 (unauthenticated):
// - musicu.fcg: toplist GetAll/GetDetail, playlist plaza + CgiGetDiss,
//   album detail/song list, song detail, vkey CgiGetVkey.
// - c.y.qq.com: lyric query, smartbox search hints.
// - Playback: CgiGetVkey returns a purl for free songs without login
//   (C400 m4a / M500 128k mp3, full file, Range supported on
//   *.tc.qq.com / *.stream.qqmusic.qq.com over HTTPS). VIP-only songs and
//   M800 320k / F000 FLAC return result 104003 with an empty purl when not
//   logged in as a paying member; those need the user's own QQ login cookie
//   (web login capture or pasted cookie) and, for VIP tracks, 绿钻.
// - Search (DoSearchForQQMusicDesktop) returned empty from the test VM's
//   overseas IP; smartbox worked. Search falls back to smartbox when the
//   main search returns nothing, so it still yields results anywhere.
// No cookie/token is bundled; login state lives in the host session jar or
// the user's own settings, never in this repository.
//
// Web-login capture: the host only captures cookies named in
// requiredCookies. checkProfile needs the uin cookie as well as the key
// cookies, so every login cookie name must be declared (uin/qqmusic_uin/
// p_uin/p_luin, skey/p_skey, qm_keyst/qqmusic_key, pt4_token, plus the
// WeChat-login markers) — declaring only qm_keyst/qqmusic_key left the
// jar without a uin and login could never be confirmed on device.
/** @param {import('../../../orbis-connector-starter/sdk/fanfan.d.ts').Host} host */
export default function createPlugin(host) {
  const PAGE_SIZE = 30;
  const TRACK_PAGE = 50;
  const QUALITIES = {
    auto: '自动',
    flac: '无损',
    '320': '320k',
    '128': '128k',
  };
  // filename prefix -> [label, mimeType]
  const FORMATS = {
    F000: ['无损 FLAC', 'audio/flac'],
    M800: ['320 kbps', 'audio/mpeg'],
    M500: ['128 kbps', 'audio/mpeg'],
    C400: ['AAC', 'audio/mp4'],
  };
  const QUALITY_ORDER = {
    auto: ['F000', 'M800', 'M500', 'C400'],
    flac: ['F000', 'M800', 'M500', 'C400'],
    '320': ['M800', 'M500', 'C400'],
    '128': ['M500', 'C400'],
  };
  const CATEGORIES = {
    '10000000': '全部歌单',
    '6': '流行',
    '59': '甜蜜',
  };

  const rows = (v) => (Array.isArray(v) ? v : []);
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const enc = (v) => encodeURIComponent(String(v));
  const pageOf = (input) => {
    const page = input?.page ?? 1;
    // Cap the page: an absurd page would send a huge sin/offset upstream
    // (and into cache keys) for a list that cannot be that long.
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000) {
      throw host.error('BAD_INPUT', '页码无效');
    }
    return page;
  };
  const capText = (v, max) => text(v).slice(0, max);
  // Descriptions arrive with <br>/tags/entities mixed in on some rows.
  const cleanDesc = (v, max) => text(v)
    .replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
        ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/gi, '&').replace(/[ \t]+/g, ' ').trim().slice(0, max);
  const filterValue = (input, key) => {
    const v = input?.filter?.[key];
    return Array.isArray(v) ? text(v[0]) : text(v);
  };

  // Volatile host.cache memo for public, non-personalised responses
  // (toplists / playlist plaza / song detail / lyrics). Never used for
  // profile, library, daily-30 or vkey playback URLs: those are
  // account-bound or expiring, and a cached copy would outlive logout.
  // Any cache failure falls through to a live fetch.
  const cacheFlights = new Map();
  async function cachedJson(key, ttlMs, load, cacheIf) {
    try {
      const hit = await host.cache?.get(key);
      if (typeof hit === 'string' && hit) {
        const parsed = JSON.parse(hit);
        // A corrupt/foreign entry must be a miss, not a primitive the
        // caller then dereferences into a bare TypeError.
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      }
    } catch { /* cache unavailable: fetch live */ }
    // Concurrent callers for the same key (parallel chapters/detail)
    // share one upstream fetch instead of stampeding musicu.
    if (cacheFlights.has(key)) return cacheFlights.get(key);
    const flight = (async () => {
      const value = await load();
      if (cacheIf && !cacheIf(value)) return value;
      try {
        const raw = JSON.stringify(value);
        if (raw && raw.length <= 1024 * 1024) {
          await host.cache?.set(key, raw, {ttlMs});
        }
      } catch { /* live value already in hand */ }
      return value;
    })();
    cacheFlights.set(key, flight);
    try { return await flight; } finally { cacheFlights.delete(key); }
  }
  // Cached responses are fetched with the session cookie, so their
  // content can be account-shaped (plaza ordering, song pay flags,
  // lyric availability). Key them by a cookie fingerprint so one
  // account's copy never serves another (or a logged-out session).
  // Residual: with no manual cookie the host jar may still attach an
  // HttpOnly session we cannot fingerprint; that copy lands in the
  // 'anon' bucket (see notes).
  async function accountCacheKey(input, base) {
    const cookie = await sessionCookie(input);
    return base + '.' + (cookie ? fingerprint(cookie) : 'anon');
  }

  function cookieOf(input) {
    const fromSettings = text(input?.settings?.cookie);
    return fromSettings && !/[\r\n]/.test(fromSettings) ? fromSettings : '';
  }
  // Logout tombstone: the host settings cookie (legacy paste) cannot be
  // deleted from here, and clearing the cookie jar alone left the old
  // settings cookie readable, so logout looked like it never happened.
  // Remember fingerprints of the cookie(s) present at logout and ignore
  // those exact values afterwards; a different cookie (fresh web login
  // or a new paste via login()) is honoured again.
  const LOGGED_OUT_KEY = 'qqmusic.loggedOut';
  let loggedOutPrints = null; // null = not loaded yet
  let loggedOutLoad = null; // in-flight load; concurrent callers share it
  // (a bare [] sentinel would let a concurrent caller read an empty
  // tombstone while storage is still loading and resurrect the
  // logged-out cookie for that one call).
  function fingerprint(value) {
    // cyrb53-style double hash: the old 32-bit FNV alone collides far
    // sooner, and a tombstone collision would suppress a fresh login
    // cookie (or merge two accounts' cache buckets).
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
    if (!loggedOutLoad) {
      loggedOutLoad = (async () => {
        let prints = [];
        try {
          const raw = await host.storage?.get(LOGGED_OUT_KEY);
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (Array.isArray(parsed?.prints)) {
            prints = parsed.prints.filter((p) => typeof p === 'string');
          }
        } catch { /* in-memory tombstone still applies */ }
        if (loggedOutPrints === null) loggedOutPrints = prints;
        return loggedOutPrints;
      })();
    }
    return loggedOutLoad;
  }
  async function saveLoggedOut(prints) {
    // Cap the tombstone list: it only needs to cover cookies still
    // readable from settings/jar, and an explicit login clears it.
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
    // Oversized values are not a real session cookie; sending one
    // would bloat every request header.
    if (!cookie || cookie.length > 16384 || /[\r\n]/.test(cookie)) return '';
    const prints = await loadLoggedOut();
    // Check the legacy print too: tombstones written by older
    // versions must keep suppressing the logged-out cookie.
    return prints.includes(fingerprint(cookie))
      || prints.includes(legacyFingerprint(cookie)) ? '' : cookie;
  }
  const COOKIE_KEY = 'qqmusic.cookie';
  async function storedCookie() {
    try {
      const raw = await host.storage?.get(COOKIE_KEY);
      return await usableCookie(text(typeof raw === 'string' ? raw : ''));
    } catch { return ''; }
  }
  async function jarCookie() {
    try {
      return await usableCookie((await host.cookies.get('https://y.qq.com/')) || '');
    } catch { return ''; }
  }
  async function persistCookie(cookie) {
    if (!cookie) return;
    try { await host.storage?.set(COOKIE_KEY, cookie); } catch { /* jar still holds it */ }
  }
  function parseCookie(cookie) {
    const out = {};
    for (const part of String(cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    return out;
  }
  // Session candidates, most explicit first: a cookie persisted by a
  // confirmed login, the host jar's fresh web-login capture, then the
  // legacy settings paste. A stale value must not shadow a fresh web
  // login, so profile checks fall through the list (see below).
  async function cookieCandidates(input) {
    const out = [];
    for (const cookie of [
      await storedCookie(),
      await jarCookie(),
      await usableCookie(cookieOf(input)),
    ]) {
      if (cookie && !out.includes(cookie)) out.push(cookie);
    }
    return out;
  }
  async function sessionCookie(input) {
    return (await cookieCandidates(input))[0] || '';
  }
  function normalizeUin(value) {
    // uin cookies look like o0012345; profile responses may return the
    // bare number, an o-prefixed string, or a number.
    const raw = String(value ?? '').trim().replace(/^o/i, '').replace(/^0+(?=\d)/, '');
    // uin 0 is the anonymous placeholder, not an account; absurdly
    // long digit strings are not a QQ number either.
    return /^\d{1,20}$/.test(raw) && raw !== '0' ? raw : '';
  }
  function uinOf(cookie) {
    const map = parseCookie(cookie);
    return normalizeUin(map.uin || map.qqmusic_uin || map.p_uin || map.p_luin || '');
  }
  function gtkOf(cookie) {
    const skey = parseCookie(cookie).p_skey || parseCookie(cookie).skey || '';
    let hash = 5381;
    for (let i = 0; i < skey.length; i++) hash += (hash << 5) + skey.charCodeAt(i);
    return String(hash & 0x7fffffff);
  }

  async function requestJson(url, {method = 'GET', body, cookie} = {}) {
    const headers = {Referer: 'https://y.qq.com/'};
    if (cookie) headers.Cookie = cookie;
    if (body) headers['Content-Type'] = 'application/json';
    let reply;
    try {
      reply = await host.request({url, method, headers, body});
    } catch (error) {
      // Preserve coded host errors (sandbox permission, cancellation);
      // a bare transport failure is a network error, not a raw throw
      // the host cannot classify.
      if (error?.code) throw error;
      throw host.error('NETWORK_ERROR',
        '连不上 QQ音乐，请稍后重试：' + capText(error?.message || error, 200));
    }
    if (!reply || typeof reply.status !== 'number') {
      throw host.error('NETWORK_ERROR', '连不上 QQ音乐，请稍后重试');
    }
    if (reply.status === 429) throw host.error('RATE_LIMITED', 'QQ音乐请求过于频繁，请稍后重试', {retryAfterMs: 30000});
    if (reply.status === 401) {
      throw host.error('AUTH_REQUIRED', 'QQ音乐登录已失效，请在插件里重新网页登录');
    }
    if (reply.status === 403) {
      throw host.error('ACCESS_DENIED',
        'QQ音乐拒绝了这次请求（可能登录已失效、地区限制或触发验证），请重新网页登录后再试');
    }
    if (reply.status < 200 || reply.status >= 300) {
      throw host.error('HTTP_ERROR', 'QQ音乐暂不可用（HTTP ' + reply.status + '）');
    }
    if (typeof reply.body !== 'string') {
      throw host.error('PARSE_ERROR', 'QQ音乐没有返回有效数据');
    }
    try {
      return JSON.parse(reply.body);
    } catch {
      throw host.error('PARSE_ERROR', 'QQ音乐没有返回有效数据');
    }
  }

  async function musicu(input, module, method, param, cookieOverride) {
    const cookie = cookieOverride !== undefined
      ? cookieOverride : await sessionCookie(input);
    const uin = uinOf(cookie);
    const data = await requestJson('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      cookie,
      body: JSON.stringify({
        comm: {ct: 24, cv: 0, ...(uin && Number.isSafeInteger(Number(uin)) ? {uin: Number(uin)} : {})},
        req: {module, method, param},
      }),
    });
    const req = data?.req;
    if (!req || typeof req !== 'object') throw host.error('PARSE_ERROR', 'QQ音乐响应缺少数据');
    return req;
  }
  async function musicuData(input, module, method, param, cookieOverride) {
    const req = await musicu(input, module, method, param, cookieOverride);
    if (req.code !== 0 || !req.data) {
      // Upstream application code, not an HTTP status: SOURCE_ERROR
      // keeps the host from treating it as a transport failure.
      throw host.error('SOURCE_ERROR', 'QQ音乐接口未完成请求（code ' + (req.code ?? '?') + '）');
    }
    return req.data;
  }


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

  function httpsUrl(url) {
    let u = text(url);
    if (!u || u.length > 4096) return '';
    // Protocol-relative and upper-case-scheme covers are common in
    // upstream rows; normalise before the authority check below.
    if (u.startsWith('//')) u = 'https:' + u;
    else if (/^http:\/\//i.test(u)) u = 'https://' + u.slice(7);
    else if (/^https:\/\//i.test(u)) u = 'https://' + u.slice(8);
    if (!u.startsWith('https://')) return '';
    // Only return covers on declared origins; an undeclared host makes the
    // host reject the whole page. Parse the authority strictly: a
    // backslash is a path separator to URL parsers, so
    // https://evil.com\@y.gtimg.cn/ would otherwise pass a naive
    // suffix check while actually pointing at evil.com; userinfo (@)
    // and non-443 ports are likewise not declared origins.
    if (/[\s\\\u0000-\u001f\u007f]/.test(u)) return '';
    const authority = u.slice(8).split(/[/?#]/)[0];
    if (!authority || authority.includes('@')) return '';
    const [hostPart, port] = authority.toLowerCase().split(':');
    if (port !== undefined && port !== '443') return '';
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(hostPart)) return '';
    const allowed = ['y.qq.com', 'y.gtimg.cn', 'p.qpic.cn'].includes(hostPart) ||
      hostPart.endsWith('.y.qq.com') || hostPart.endsWith('.gtimg.cn') ||
      hostPart.endsWith('.qpic.cn');
    return allowed ? encodeCoverUrl(u) : '';
  }
  function albumCover(albumMid) {
    return ID_RE.test(albumMid || '')
      ? {cover: {url: 'https://y.gtimg.cn/music/photo_new/T002R800x800M000' + albumMid + '.jpg'}}
      : {};
  }
  function singerNames(song) {
    return rows(song?.singer || song?.songInfo?.singer)
      .map((s) => capText(s?.name || s?.title, 100)).filter(Boolean).slice(0, 50);
  }
  function singerMidOf(song) {
    for (const s of rows(song?.singer || song?.songInfo?.singer)) {
      const mid = text(s?.mid || s?.singerMid || s?.singer_mid);
      if (ID_RE.test(mid)) return mid;
    }
    return '';
  }
  // Track rows arrive in two shapes: musicu songInfo (mid/name/album.mid)
  // and the older DissInfo/aiDissInfo songlist rows (songmid/songname/
  // albummid/albumname). Normalise both; a row whose mid lands in the
  // wrong field becomes an unplayable item ("曲目标识无效" on device).
  function trackMid(song) {
    return text(song?.mid || song?.songmid || song?.songMid || song?.songInfo?.mid);
  }
  function trackTitle(song) {
    return text(song?.name || song?.title || song?.songname || song?.songName || song?.songInfo?.name);
  }
  function trackAlbumMid(song) {
    return text(song?.album?.mid || song?.albummid || song?.albumMid || song?.songInfo?.album?.mid);
  }
  function trackAlbumName(song) {
    return text(song?.album?.name || song?.album?.title || song?.albumname || song?.albumName || song?.songInfo?.album?.name);
  }
  const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  function songItem(song) {
    const mid = trackMid(song);
    const title = capText(trackTitle(song), 300);
    if (!ID_RE.test(mid) || !title) return null;
    const artists = singerNames(song);
    const albumMid = trackAlbumMid(song);
    return {
      id: 'song:' + mid,
      kind: 'song',
      title,
      url: 'https://y.qq.com/n/ryqq/songDetail/' + mid,
      authors: artists,
      ...(artists.length ? {artist: artists.join(' / ')} : {}),
      // Opaque singer identity for author-scoped search (handled in
      // search()); without it an author tap can only keyword-search.
      ...(singerMidOf(song) ? {authorId: singerMidOf(song)} : {}),
      ...(trackAlbumName(song) ? {subtitle: capText(trackAlbumName(song), 300)} : {}),
      description: '',
      // Track-shaped fields so the host builds a playback queue from
      // discovery/search song lists (like playlist chapters) instead of
      // a single-track session, which renders a stop action (black
      // square) on the lock-screen media card.
      playable: true,
      ...(trackAlbumName(song) ? {album: capText(trackAlbumName(song), 300)} : {}),
      ...(ID_RE.test(albumMid) ? {albumId: 'album:' + albumMid} : {}),
      ...(Number.isFinite(Number(song?.interval)) && Number(song.interval) > 0
        && Number(song.interval) <= 7 * 24 * 3600
        ? {durationMs: Math.round(Number(song.interval) * 1000)} : {}),
      ...albumCover(albumMid),
    };
  }
  function songChapter(song) {
    const mid = trackMid(song);
    const title = capText(trackTitle(song), 300);
    if (!ID_RE.test(mid) || !title) return null;
    const artists = singerNames(song);
    const interval = Number(song?.interval);
    const pay = song?.pay || {};
    const vip = Number(pay.pay_play) > 0 || Number(pay.payplay) > 0;
    return {
      id: mid,
      title,
      ...(artists.length ? {artist: artists.join(' / ')} : {}),
      ...(trackAlbumName(song) ? {album: capText(trackAlbumName(song), 300)} : {}),
      ...(ID_RE.test(trackAlbumMid(song)) ? {albumId: 'album:' + trackAlbumMid(song)} : {}),
      ...(Number.isFinite(interval) && interval > 0 && interval <= 7 * 24 * 3600
        ? {durationMs: Math.round(interval * 1000)} : {}),
      ...(vip ? {vip: true} : {}),
      playable: true,
      ...albumCover(trackAlbumMid(song)),
    };
  }
  function playlistItem(p) {
    const tid = String(p?.tid ?? p?.dissid ?? p?.id ?? '').replace(/^0+(?=\d)/, '');
    const title = capText(p?.title || p?.dissname || p?.name, 300);
    // >15 digits cannot round-trip through Number(tid) in detail, and
    // itemKey would reject the id this item emits (a dead entry).
    if (!/^[1-9]\d{0,14}$/.test(tid) || !title) return null;
    const cover = httpsUrl(p?.cover_url_medium || p?.cover_url_big || p?.logo || p?.picurl);
    const count = Number(p?.song_cnt ?? p?.songnum ?? p?.songNum);
    return {
      id: 'playlist:' + tid,
      kind: 'playlist',
      title,
      url: 'https://y.qq.com/n/ryqq/playlist/' + tid,
      authors: text(p?.creator_info?.nick || p?.nick || p?.nickname || p?.host_nick)
        ? [text(p?.creator_info?.nick || p?.nick || p?.nickname || p?.host_nick)]
        : [],
      description: cleanDesc(p?.desc, 500),
      ...(Number.isSafeInteger(count) && count >= 0 ? {trackCount: count} : {}),
      ...(cover ? {cover: {url: cover}} : {}),
    };
  }
  function albumItem(a) {
    const mid = text(a?.albumMid || a?.mid);
    const title = capText(a?.albumName || a?.name || a?.title, 300);
    if (!ID_RE.test(mid) || !title) return null;
    const artists = rows(a?.singerList || a?.singer)
      .map((s) => capText(s?.name, 100)).filter(Boolean).slice(0, 50);
    const singerName = capText(a?.singerName, 100);
    if (!artists.length && singerName) artists.push(singerName);
    return {
      id: 'album:' + mid,
      kind: 'album',
      title,
      url: 'https://y.qq.com/n/ryqq/albumDetail/' + mid,
      authors: artists,
      ...(artists.length ? {artist: artists.join(' / ')} : {}),
      ...(singerMidOf({singer: a?.singerList || a?.singer})
        ? {authorId: singerMidOf({singer: a?.singerList || a?.singer})} : {}),
      description: cleanDesc(a?.desc, 500),
      ...albumCover(mid),
    };
  }
  function toplistItem(t, groupName) {
    const topId = Number(t?.topId);
    const title = capText(t?.title, 300);
    if (!Number.isSafeInteger(topId) || topId < 1 || topId >= 1e15 || !title) return null;
    const cover = httpsUrl(rows(t?.song)[0]?.cover);
    const count = Number(t?.totalNum);
    return {
      id: 'toplist:' + topId,
      kind: 'playlist',
      title,
      url: 'https://y.qq.com/n/ryqq/toplist/' + topId,
      authors: ['QQ音乐'],
      ...(groupName ? {subtitle: groupName} : {}),
      description: cleanDesc(t?.intro, 500),
      ...(Number.isSafeInteger(count) && count >= 0 ? {trackCount: count} : {}),
      ...(cover ? {cover: {url: cover}} : {}),
    };
  }
  function unique(items) {
    return Array.from(new Map(items.filter(Boolean).map((i) => [i.id, i])).values());
  }
  function itemKey(itemId) {
    const m = /^(song|album|playlist|toplist|singer|daily):(.+)$/.exec(text(itemId));
    if (!m) throw host.error('BAD_INPUT', '作品标识无效');
    // Validate the id shape per kind (the shapes this plugin itself
    // emits) instead of sending NaN/garbage upstream or into cache keys.
    const [, kind, id] = m;
    const ok = kind === 'daily' ? id === '30'
      : (kind === 'playlist' || kind === 'toplist') ? /^\d{1,15}$/.test(id) && /[1-9]/.test(id)
      : ID_RE.test(id);
    if (!ok) throw host.error('BAD_INPUT', '作品标识无效');
    return [kind, (kind === 'playlist' || kind === 'toplist')
      ? id.replace(/^0+(?=\d)/, '') : id];
  }

  async function toplists(input) {
    const data = await cachedJson(await accountCacheKey(input, 'qqmusic.toplists'),
      10 * 60 * 1000, () =>
        musicuData(input, 'musicToplist.ToplistInfoServer', 'GetAll', {}),
      (v) => rows(v?.group).length > 0);
    const out = [];
    for (const group of rows(data.group)) {
      for (const t of rows(group?.toplist)) out.push(toplistItem(t, text(group?.groupName)));
    }
    return unique(out);
  }
  async function plaza(input, page, categoryId) {
    const id = Number(categoryId) || 10000000;
    const data = await cachedJson(
      await accountCacheKey(input, 'qqmusic.plaza.' + id + '.' + page),
      5 * 60 * 1000, () =>
        musicuData(input, 'playlist.PlayListPlazaServer', 'get_playlist_by_tag', {
          id,
          sin: (page - 1) * PAGE_SIZE,
          size: PAGE_SIZE,
          order: 5,
          curPage: page,
        }),
      // An empty plaza page may be transient; do not pin it for 5 min.
      (v) => rows(v?.v_playlist).length > 0);
    const raw = rows(data.v_playlist);
    const items = unique(raw.map(playlistItem));
    const total = Number(data.total) || 0;
    // total missing/0 must not truncate a full page to a single page.
    const more = total > 0 ? page * PAGE_SIZE < total : raw.length >= PAGE_SIZE;
    return {items, nextPage: more && items.length ? page + 1 : null};
  }

  // 每日30首: the account's daily AI playlist is dirid 202 via
  // aiDissInfo/uniform_get_Dissinfo (verified 2026-12-29: logged out
  // returns code 80120 with an empty dirinfo/songlist; the logged-in
  // shape mirrors CgiGetDiss dirinfo+songlist). Try the manual session
  // cookie first, then no manual Cookie header so the host jar can
  // attach HttpOnly cookies itself (a manual header blocks the jar —
  // the Huangguo lesson). Logged out / empty falls back to the 飙升榜
  // top 30 so discovery still shows 30 playable songs, labelled as
  // such; logging in switches it to the account's own daily 30.
  // Discovery returns ONE playlist item; its chapters are the 30 tracks.
  // Song items tapped straight from a list play as a single-track
  // session whose lock-screen card shows a stop action (black square,
  // device-verified 0.1.7); playlist chapters queue like 我喜欢 and
  // render the normal prev/pause/next card.
  async function daily30Songs(input) {
    const param = {dirid: 202, tid: 0, song_begin: 0, song_num: 30,
      userinfo: 1, tag: 1};
    for (const override of [undefined, '']) {
      try {
        const req = await musicu(input, 'music.srfDissInfo.aiDissInfo',
          'uniform_get_Dissinfo', param, override);
        const songs = unique(rows(req?.data?.songlist).map(songChapter));
        if (songs.length) return {songs: songs.slice(0, 30), fallback: false};
      } catch (error) {
        // Retrying (jar attempt + toplist fallback) under rate limit
        // or a captcha wall only makes both worse.
        if (error?.code === 'RATE_LIMITED' || error?.code === 'CAPTCHA_REQUIRED') throw error;
        /* fall through to jar attempt / fallback */
      }
    }
    const data = await toplistDetail(input, 62, 0, 30);
    const songs = unique(rows(data.songInfoList).map(songChapter));
    return {songs: songs.slice(0, 30), fallback: true};
  }
  function daily30Item(songs, fallback) {
    return {
      id: 'daily:30',
      kind: 'playlist',
      title: '每日30首',
      url: 'https://y.qq.com/n/ryqq/toplist/62',
      authors: ['QQ音乐'],
      subtitle: fallback ? '未登录为飙升榜，登录后是你的日推' : '你的日推',
      description: fallback
        ? '未登录时为飙升榜前30首；登录后是账号自己的每日30首。'
        : '账号自己的每日30首。',
      trackCount: songs.length,
      ...(songs[0]?.cover ? {cover: songs[0].cover} : {}),
    };
  }
  async function daily30(input) {
    const {songs, fallback} = await daily30Songs(input);
    return {items: [daily30Item(songs, fallback)], nextPage: null};
  }

  async function searchSongs(input, query, page) {
    const req = await musicu(input, 'music.search.SearchCgiService', 'DoSearchForQQMusicDesktop', {
      num_per_page: PAGE_SIZE,
      page_num: page,
      query,
      search_type: 0,
    });
    if (req.code !== 0 && page > 1) {
      // Page 1 failure still falls back to smartbox in search(); a
      // later page failing must not look like an honest end-of-list.
      throw host.error('SOURCE_ERROR', 'QQ音乐搜索未完成请求（code ' + (req.code ?? '?') + '）');
    }
    const body = req?.data?.body || {};
    const songs = rows(body.song?.list).map(songItem);
    const albums = rows(body.album?.list).map(albumItem);
    const lists = rows(body.songlist?.list).map((p) =>
      playlistItem({tid: p?.dissid ?? p?.tid, title: p?.dissname ?? p?.title, logo: p?.imgurl, song_cnt: p?.song_count}));
    const items = unique([...songs, ...albums, ...lists]);
    const meta = req?.data?.meta || {};
    // meta.nextpage is authoritative when present; the page-size
    // heuristic only fills in when upstream omits it. An empty page
    // always terminates (Page.nextPage null), never loops.
    const more = 'nextpage' in meta
      ? Number(meta.nextpage) > 0
      : rows(body.song?.list).length >= PAGE_SIZE;
    return {items, nextPage: more && items.length ? page + 1 : null};
  }
  async function smartbox(input, query) {
    const cookie = await sessionCookie(input);
    const data = await requestJson(
      'https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=' + enc(query) +
        '&g_tk=' + gtkOf(cookie) + '&format=json&inCharset=utf8&outCharset=utf-8&platform=yqq.json',
      {cookie});
    if (data && 'code' in data && Number(data.code) !== 0) {
      throw host.error('SOURCE_ERROR', 'QQ音乐搜索未完成请求（code ' + data.code + '）');
    }
    const d = data?.data || {};
    const songs = rows(d.song?.itemlist).map((s) =>
      songItem({mid: s?.mid, name: s?.name, singer: [{name: s?.singer}], album: {name: s?.album}}));
    const albums = rows(d.album?.itemlist).map((a) =>
      albumItem({mid: a?.mid, name: a?.name, singerName: a?.singer}));
    const singers = rows(d.singer?.itemlist).map((s) => {
      const mid = text(s?.mid);
      const name = text(s?.name);
      if (!ID_RE.test(mid) || !name) return null;
      const pic = httpsUrl(s?.pic);
      return {
        id: 'singer:' + mid, kind: 'singer', title: name,
        url: 'https://y.qq.com/n/ryqq/singer/' + mid,
        authors: [name], artist: name, description: '',
        ...(pic ? {cover: {url: pic}} : {}),
      };
    });
    return {items: unique([...songs, ...albums, ...singers]), nextPage: null};
  }

  async function songDetail(input, mid) {
    const data = await cachedJson(await accountCacheKey(input, 'qqmusic.song.' + mid),
      10 * 60 * 1000, () =>
        musicuData(input, 'music.pf_song_detail_svr', 'get_song_detail_yqq', {song_mid: mid}),
      // Do not pin a transient wrong/empty track for 10 minutes.
      (v) => text(v?.track_info?.mid) === mid);
    const track = data.track_info;
    if (!track || text(track.mid) !== mid) throw host.error('NOT_FOUND', 'QQ音乐上没有找到这首歌');
    return {track, info: data.info || {}};
  }
  async function playlistDetail(input, tid, begin, num) {
    const data = await musicuData(input, 'music.srfDissInfo.DissInfo', 'CgiGetDiss', {
      disstid: Number(tid), userinfo: 1, tag: 1, song_begin: begin, song_num: num,
    });
    if (!data.dirinfo) throw host.error('NOT_FOUND', 'QQ音乐上没有找到这个歌单');
    return data;
  }
  async function albumDetail(input, mid) {
    const data = await musicuData(input, 'music.musichallAlbum.AlbumInfoServer', 'GetAlbumDetail', {albumMid: mid});
    if (!data.basicInfo) throw host.error('NOT_FOUND', 'QQ音乐上没有找到这张专辑');
    return data;
  }
  async function toplistDetail(input, topId, offset, num) {
    const data = await musicuData(input, 'musicToplist.ToplistInfoServer', 'GetDetail', {
      topId: Number(topId), offset, num, period: '',
    });
    if (!data.data) throw host.error('NOT_FOUND', 'QQ音乐上没有找到这个榜单');
    return data;
  }
  async function singerDetail(input, mid) {
    const data = await musicuData(input, 'music.musichallSinger.SingerInfoInter', 'GetSingerDetail', {
      singer_mids: [mid], ex_singer: 1, wiki_singer: 1, group_singer: 0, pic: 1, photos: 0,
    });
    const singer = rows(data.singer_list)[0];
    if (!singer?.basic_info) throw host.error('NOT_FOUND', 'QQ音乐上没有找到这位歌手');
    return singer;
  }

  async function checkProfile(input, explicitCookie) {
    const cookie = explicitCookie ?? (await sessionCookie(input));
    const map = parseCookie(cookie);
    const uin = uinOf(cookie);
    if (!uin || !(map.qm_keyst || map.qqmusic_key || map.p_skey || map.skey)) {
      return {loggedIn: false};
    }
    // Actually validate the cookie: an expired qm_keyst returns code
    // 1000 with empty data (verified live), and merely having a cookie
    // present must not report logged-in. Transport/HTTP failures throw
    // as themselves so a network problem is not misread as logged out.
    let data;
    try {
      data = await requestJson(
        'https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838&reqfrom=1&reqtype=0' +
          '&hostUin=' + enc(uin) + '&sin=0&size=1&g_tk=' + gtkOf(cookie) +
          '&format=json&inCharset=utf8&outCharset=utf-8&platform=yqq.json&needNewCode=0',
        {cookie});
    } catch (error) {
      if (error?.code) throw error;
      throw host.error('NETWORK_ERROR',
        '连不上 QQ音乐，无法确认登录状态：' + text(error?.message || error));
    }
    const creator = data?.data?.creator || {};
    const nick = text(creator.nick || creator.nickname);
    const creatorUin = normalizeUin(creator.uin);
    // code 0 is itself strong evidence (unauthenticated/expired returns
    // code 1000, verified live). creator.uin may come back in a
    // different shape than the cookie uin (o-prefixed, zero-padded, or
    // an encrypted euin), so a format mismatch must not veto an
    // otherwise positive profile.
    if (data?.code === 0 && (nick || creatorUin || data?.data?.mymusic)) {
      return {loggedIn: true, nickname: nick || 'QQ音乐用户', uin: creatorUin || uin};
    }
    return {loggedIn: false};
  }

  // Try each session candidate: a stale stored/settings cookie failing
  // auth must not hide a fresh web-login capture in the host jar. The
  // winning cookie is persisted so later calls use it directly.
  async function checkProfileWithFallback(input) {
    const candidates = await cookieCandidates(input);
    let lastError = null;
    let sawDefinitiveOut = false;
    for (const cookie of candidates) {
      try {
        const profile = await checkProfile(input, cookie);
        if (profile.loggedIn) {
          await persistCookie(cookie);
          return profile;
        }
        sawDefinitiveOut = true;
      } catch (error) {
        if (error?.code === 'RATE_LIMITED' || error?.code === 'CAPTCHA_REQUIRED') throw error;
        lastError = error;
      }
    }
    // Network failure on every candidate is not "logged out".
    if (lastError && !sawDefinitiveOut) throw lastError;
    return {loggedIn: false};
  }

  // Playback entry points differ by path: playlist chapters carry the
  // bare song mid as chapterId (我喜欢 works), while song items from
  // discovery/search/daily30 reach the player with chapterId/trackId
  // echoing the item id ("song:<mid>") or absent. Accept every shape
  // and fall back to the item's own mid; only a truly unknown id is
  // 曲目标识无效.
  function resolveTrackMid(input) {
    const candidates = [input?.chapterId, input?.trackId, input?.itemId];
    for (const raw of candidates) {
      const value = text(raw).replace(/^(song|track):/, '');
      if (/^[A-Za-z0-9_-]{10,20}$/.test(value)) return value;
    }
    throw host.error('BAD_INPUT', '曲目标识无效');
  }

  async function latestImpl(input) {
      const page = pageOf(input);
      const channel = filterValue(input, 'channel') || 'daily';
      if (channel === 'daily') {
        if (page > 1) return {items: [], nextPage: null};
        return daily30(input);
      }
      if (channel === 'toplist') {
        const all = await toplists(input);
        const start = (page - 1) * PAGE_SIZE;
        return {
          items: all.slice(start, start + PAGE_SIZE),
          nextPage: start + PAGE_SIZE < all.length ? page + 1 : null,
        };
      }
      return plaza(input, page, filterValue(input, 'category') || '10000000');
  }

  // Singer track list shared by chapters() and author-scoped search().
  async function singerSongs(input, id) {
    const singer = await singerDetail(input, id);
    const name = text(singer.basic_info.name);
    if (!name) throw host.error('PARSE_ERROR', 'QQ音乐歌手信息不完整');
    const req = await musicu(input, 'music.search.SearchCgiService', 'DoSearchForQQMusicDesktop', {
      num_per_page: TRACK_PAGE, page_num: 1, query: name, search_type: 0,
    });
    let songs = rows(req?.data?.body?.song?.list);
    const credited = songs.filter((x) => rows(x?.singer).some((y) => text(y?.mid) === id));
    if (credited.length) songs = credited;
    if (!songs.length) {
      const box = await smartbox(input, name);
      return box.items.filter((i) => i.kind === 'song').map((i) => ({
        id: i.id.slice(5), title: i.title,
        ...(i.artist ? {artist: i.artist} : {}),
        playable: true,
        ...(i.cover ? {cover: i.cover} : {}),
      }));
    }
    return unique(songs.map(songChapter));
  }

  return {
    async settings() {
      return {items: [
        {key: 'quality', title: '音质', type: 'radio', defaultValue: 'auto', options: QUALITIES},
      ]};
    },
    async filters() {
      return {items: {
        channel: {title: '发现', default: 'daily', options: {daily: '每日30首', playlist: '推荐歌单', toplist: '排行榜'}},
        category: {title: '歌单分类', default: '10000000', options: CATEGORIES},
      }};
    },
    latest: latestImpl,
    async search(input) {
      const page = pageOf(input);
      const query = capText(input?.query, 200);
      // Author-scoped lookup (authorId is the singer mid song/album
      // items emit): return that singer's tracks, not a mixed keyword
      // page or, with an empty query, the discovery list.
      if (input?.field === 'author') {
        const authorId = text(input?.authorId).replace(/^singer:/, '');
        if (ID_RE.test(authorId)) {
          if (page > 1) return {items: [], nextPage: null};
          const chapters = await singerSongs(input, authorId);
          return {
            items: chapters.map((c) => ({
              id: 'song:' + c.id, kind: 'song', title: c.title,
              url: 'https://y.qq.com/n/ryqq/songDetail/' + c.id,
              authors: c.artist ? c.artist.split(' / ') : [],
              ...(c.artist ? {artist: c.artist} : {}),
              authorId,
              ...(c.album ? {subtitle: c.album, album: c.album} : {}),
              ...(c.albumId ? {albumId: c.albumId} : {}),
              ...(c.durationMs ? {durationMs: c.durationMs} : {}),
              description: '', playable: true,
              ...(c.cover ? {cover: c.cover} : {}),
            })),
            nextPage: null,
          };
        }
        if (query) {
          const result = await searchSongs(input, query, page);
          const mine = result.items.filter((i) =>
            (i.authors || []).some((a) => a === query || a.includes(query)));
          if (mine.length) return {items: mine, nextPage: result.nextPage};
          if (page > 1) return {items: [], nextPage: null};
          // Name shape mismatch: fall through to the keyword page
          // rather than reporting an author with no works.
          return result.items.length ? result : smartbox(input, query);
        }
      }
      if (!query) return latestImpl(input);
      const result = await searchSongs(input, query, page);
      if (result.items.length || page > 1) return result;
      // Main search can come back empty (region/IP dependent); smartbox is
      // the site's own suggestion endpoint and still returns matches.
      return smartbox(input, query);
    },
    async detail(input) {
      const [kind, id] = itemKey(input?.itemId);
      if (kind === 'daily') {
        const {songs, fallback} = await daily30Songs(input);
        return daily30Item(songs, fallback);
      }
      if (kind === 'song') {
        const {track, info} = await songDetail(input, id);
        const item = songItem(track);
        if (!item) throw host.error('PARSE_ERROR', 'QQ音乐歌曲信息不完整');
        const intro = text(rows(info.intro?.content)[0]?.value);
        return {...item, description: cleanDesc(intro, 2000), authors: singerNames(track)};
      }
      if (kind === 'album') {
        const data = await albumDetail(input, id);
        const basic = data.basicInfo;
        const item = albumItem({...basic, albumMid: basic.albumMid || basic.mid || id, singerList: data.singer?.singerList || data.singerList});
        if (!item) throw host.error('PARSE_ERROR', 'QQ音乐专辑信息不完整');
        const count = Number(data.totalNum ?? basic.songNum ?? basic.totalNum);
        return {
          ...item,
          description: cleanDesc(basic.desc, 4000),
          authors: item.authors.length ? item.authors : ['QQ音乐'],
          ...(Number.isSafeInteger(count) && count >= 0 ? {trackCount: count} : {}),
        };
      }
      if (kind === 'playlist') {
        const data = await playlistDetail(input, id, 0, 1);
        const dir = data.dirinfo;
        const item = playlistItem({...dir, tid: dir.id ?? id, title: dir.title, songnum: dir.songnum});
        if (!item) throw host.error('PARSE_ERROR', 'QQ音乐歌单信息不完整');
        return {...item, description: cleanDesc(dir.desc, 4000), authors: item.authors.length ? item.authors : ['QQ音乐']};
      }
      if (kind === 'toplist') {
        const data = await toplistDetail(input, id, 0, 1);
        const item = toplistItem({...data.data, topId: data.data.topId ?? id, song: rows(data.songInfoList).map((s) => ({cover: ''}))}, '');
        if (!item) throw host.error('PARSE_ERROR', 'QQ音乐榜单信息不完整');
        const cover = albumCover(text(rows(data.songInfoList)[0]?.album?.mid));
        return {
          ...item,
          description: cleanDesc(data.data.intro, 4000),
          authors: ['QQ音乐'],
          ...cover,
        };
      }
      const singer = await singerDetail(input, id);
      const basic = singer.basic_info;
      if (!text(basic.name)) throw host.error('PARSE_ERROR', 'QQ音乐歌手信息不完整');
      const pic = ID_RE.test(text(basic.singer_pmid))
        ? 'https://y.gtimg.cn/music/photo_new/T001R300x300M000' + text(basic.singer_pmid) + '.jpg'
        : '';
      return {
        id: 'singer:' + id, kind: 'singer', title: capText(basic.name, 300),
        url: 'https://y.qq.com/n/ryqq/singer/' + id,
        authors: [capText(basic.name, 100)], artist: capText(basic.name, 100),
        description: cleanDesc(singer.ex_info?.desc, 4000),
        ...(pic ? {cover: {url: pic}} : {}),
      };
    },
    async chapters(input) {
      const [kind, id] = itemKey(input?.itemId);
      const page = pageOf(input);
      const offset = (page - 1) * TRACK_PAGE;
      if (kind === 'daily') {
        if (page > 1) return {items: [], nextPage: null};
        const {songs} = await daily30Songs(input);
        return {items: songs, nextPage: null};
      }
      if (kind === 'song') {
        if (page > 1) return {items: [], nextPage: null};
        const {track} = await songDetail(input, id);
        const chapter = songChapter(track);
        return {items: chapter ? [chapter] : [], nextPage: null};
      }
      if (kind === 'album') {
        const data = await musicuData(input, 'music.musichallAlbum.AlbumSongList', 'GetAlbumSongList', {
          albumMid: id, begin: offset, num: TRACK_PAGE, order: 2,
        });
        const raw = rows(data.songList);
        const items = unique(raw.map((row) => songChapter(row?.songInfo || row)));
        const total = Number(data.totalNum) || 0;
        const more = total > 0 ? offset + TRACK_PAGE < total : raw.length >= TRACK_PAGE;
        return {items, nextPage: more && items.length ? page + 1 : null};
      }
      if (kind === 'playlist') {
        const data = await playlistDetail(input, id, offset, TRACK_PAGE);
        const raw = rows(data.songlist);
        const items = unique(raw.map(songChapter));
        const total = Number(data.total_song_num ?? data.dirinfo?.songnum) || 0;
        const more = total > 0 ? offset + TRACK_PAGE < total : raw.length >= TRACK_PAGE;
        return {items, nextPage: more && items.length ? page + 1 : null};
      }
      if (kind === 'toplist') {
        const data = await toplistDetail(input, id, offset, TRACK_PAGE);
        const raw = rows(data.songInfoList);
        const items = unique(raw.map(songChapter));
        const total = Number(data.data?.totalNum) || 0;
        const more = total > 0 ? offset + TRACK_PAGE < total : raw.length >= TRACK_PAGE;
        return {items, nextPage: more && items.length ? page + 1 : null};
      }
      // Singer: no stable public song-list module; use search by name and
      // keep only tracks credited to this singer when mids are present.
      if (page > 1) return {items: [], nextPage: null};
      return {items: await singerSongs(input, id), nextPage: null};
    },
    async resolve(input) {
      const mid = resolveTrackMid(input);
      if (!/^[A-Za-z0-9_-]{10,20}$/.test(mid)) throw host.error('BAD_INPUT', '曲目标识无效');
      const {track} = await songDetail(input, mid);
      const mediaMid = ID_RE.test(text(track.file?.media_mid))
        ? text(track.file.media_mid) : mid;
      const quality = Object.hasOwn(QUALITY_ORDER, input?.settings?.quality)
        ? input.settings.quality : 'auto';
      const order = QUALITY_ORDER[quality];
      const extOf = (prefix) => (prefix === 'F000' ? '.flac' : prefix === 'C400' ? '.m4a' : '.mp3');
      // A stale stored/settings cookie must not shadow a fresh jar
      // session: try each candidate, then no manual header so the
      // host jar can attach HttpOnly cookies itself. Extra attempts
      // happen only when the previous one yielded no playable purl
      // (or a definitive auth rejection); transport/rate failures
      // propagate instead of amplifying.
      const candidates = (await cookieCandidates(input)).slice(0, 2);
      if (!candidates.includes('')) candidates.push('');
      let data = null;
      let byPrefix = {};
      let chosen = null;
      for (const cookie of candidates) {
        const uin = uinOf(cookie);
        const guid = String(1000000000 + Math.floor(Math.random() * 9000000000));
        try {
          data = await musicuData(input, 'vkey.GetVkeyServer', 'CgiGetVkey', {
            guid,
            songmid: order.map(() => mid),
            songtype: order.map(() => 0),
            uin: uin || '0',
            loginflag: 1,
            platform: '20',
            filename: order.map((prefix) => prefix + mediaMid + extOf(prefix)),
          }, cookie);
        } catch (error) {
          if (error?.code === 'AUTH_REQUIRED' && cookie !== candidates[candidates.length - 1]) continue;
          throw error;
        }
        byPrefix = {};
        const fallbackByPrefix = {};
        for (const info of rows(data.midurlinfo)) {
          const filename = text(info?.filename);
          const prefix = filename.slice(0, 4);
          if (!order.includes(prefix)) continue;
          // A usable purl is a signed path+query: no whitespace/
          // control/backslash (those would be %-encoded in a real
          // signed URL), no leading ?/# (no file), bounded length.
          // A malformed top-quality purl must fall through to the
          // next quality instead of becoming a dead primary source.
          const purl = text(info?.purl).replace(/^\/+/, '');
          if (!purl || purl.length > 4096 || /[\s\\\u0000-\u001f\u007f]/.test(purl)
            || purl.startsWith('?') || purl.startsWith('#')) continue;
          // Prefer the row for exactly the filename we requested; a
          // shuffled/extra row for another media_mid must not win.
          // An ID-shaped middle segment is kept only as a fallback
          // for when media_mid itself had to be guessed.
          if (filename === prefix + mediaMid + extOf(prefix)) {
            if (!byPrefix[prefix]) byPrefix[prefix] = purl;
          } else if (filename.endsWith(extOf(prefix))
            && ID_RE.test(filename.slice(4, -extOf(prefix).length))
            && !fallbackByPrefix[prefix]) {
            fallbackByPrefix[prefix] = purl;
          }
        }
        for (const prefix of order) {
          if (!byPrefix[prefix] && fallbackByPrefix[prefix]) byPrefix[prefix] = fallbackByPrefix[prefix];
        }
        chosen = order.find((prefix) => byPrefix[prefix]);
        if (chosen) break;
      }
      if (!chosen) {
        // Only call it VIP when the track itself is pay-to-play;
        // a free track with no purl is usually region/copyright,
        // and telling the user to buy 绿钻 would be wrong.
        const pay = track.pay || {};
        const vipTrack = Number(pay.pay_play) > 0 || Number(pay.payplay) > 0;
        if (vipTrack) {
          throw host.error('VIP_REQUIRED',
            'QQ音乐未返回播放地址：这首歌需要登录或绿钻会员。请在插件里网页登录 QQ音乐（VIP 歌曲需绿钻）后再播。');
        }
        throw host.error('ACCESS_DENIED',
          'QQ音乐未返回这首歌的播放地址（可能因版权或地区限制，或登录已失效）。'
          + '可先在插件里重新网页登录 QQ音乐再试；仍不行就是这首歌当前不可播。');
      }
      // All QQ endpoints/CDNs are domestic already; hand the host
      // every distinct sip CDN host as its own source (same signed
      // purl) so one dead CDN falls back to the next instead of
      // failing playback. Hosts are lower-cased and label-validated
      // (empty/hyphen-edge labels would be dead primaries shadowing
      // good fallbacks); the known default host is appended as the
      // last fallback when a slot remains. No cookie header is sent
      // to any CDN — only the signed purl and a Referer.
      const sipHosts = [];
      for (const sip of rows(data.sip)) {
        const m = /^https?:\/\/([a-z0-9.-]+)(?::443)?(?:\/|$)/i.exec(text(sip));
        if (!m) continue;
        const sipHost = m[1].toLowerCase();
        if ((sipHost.endsWith('.tc.qq.com') || sipHost.endsWith('.stream.qqmusic.qq.com'))
          && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(sipHost)
          && !sipHosts.includes(sipHost)) {
          sipHosts.push(sipHost);
        }
      }
      if (sipHosts.length < 3 && !sipHosts.includes('aqqmusic.tc.qq.com')) {
        sipHosts.push('aqqmusic.tc.qq.com');
      }
      const [label, mimeType] = FORMATS[chosen];
      // vkey validity is not stated upstream; a conservative finite
      // expiry (shared by every fallback source) makes the host
      // re-resolve instead of replaying a dead signed URL (null =
      // unknown risks the host caching it indefinitely).
      const expiresAt = Date.now() + 30 * 60 * 1000;
      return {
        kind: 'audio',
        sources: sipHosts.slice(0, 3).map((sipHost, index) => ({
          id: chosen.toLowerCase() + (index ? '-' + (index + 1) : ''),
          label: index ? label + '（备用线路' + index + '）' : label,
          mimeType,
          url: 'https://' + sipHost + '/' + byPrefix[chosen],
          headers: {Referer: 'https://y.qq.com/'},
          expiresAt,
        })),
      };
    },
    async lyrics(input) {
      const mid = resolveTrackMid(input);
      // Lyrics are public and stable; cache the shaped result.
      return cachedJson(await accountCacheKey(input, 'qqmusic.lyrics.' + mid), 60 * 60 * 1000, async () => {
        const cookie = await sessionCookie(input);
        const data = await requestJson(
          'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=' + enc(mid) +
            '&format=json&nobase64=1&g_tk=' + gtkOf(cookie) +
            '&inCharset=utf8&outCharset=utf-8&platform=yqq.json',
          {cookie});
        const lyric = text(data?.lyric);
        const trans = text(data?.trans);
        if (!lyric) {
          // An upstream error code with no lyric is not "instrumental".
          if (data && 'code' in data && Number(data.code) !== 0) {
            throw host.error('SOURCE_ERROR', 'QQ音乐歌词接口未完成请求（code ' + data.code + '）');
          }
          return {format: 'lrc', text: '', instrumental: true};
        }
        const timed = /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/.test(lyric);
        const plain = lyric
          .replace(/\[[^\]]*\]/g, '')
          .split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n');
        // Placeholder-only lyric ("纯音乐，请欣赏") is instrumental,
        // not a one-line song the host should scroll.
        if (/^(纯音乐|instrumental)/i.test(plain) && plain.length <= 20) {
          return {format: 'lrc', text: '', instrumental: true, plainText: plain};
        }
        return {
          format: 'lrc',
          text: lyric.slice(0, 262144),
          // Contract: translation is its own LRC string; drop a
          // duplicate of the original instead of echoing it.
          ...(trans && trans !== lyric ? {translation: trans.slice(0, 262144)} : {}),
          ...(!timed && plain ? {plainText: plain.slice(0, 262144)} : {}),
          instrumental: false,
        };
      }, (v) => Boolean(v?.text || v?.plainText));
    },
    async loginUi() {
      return {
        webLoginUrl: 'https://y.qq.com/',
        captureWebCookies: true,
        // Host captures only declared names; uin is required by
        // checkProfile, and QQ vs WeChat login set different subsets,
        // hence requireAnyCookie with the full name list.
        requiredCookies: [
          'uin', 'qqmusic_uin', 'p_uin', 'p_luin', 'euin',
          'skey', 'p_skey', 'qm_keyst', 'qqmusic_key', 'pt4_token',
          'tmeLoginType', 'wxopenid', 'wxunionid',
        ],
        requireAnyCookie: true,
        cookieProbeUrls: ['https://y.qq.com/', 'https://c.y.qq.com/'],
        fields: [
          {key: 'cookie', label: 'Cookie', type: 'password', secret: true},
        ],
        tips: '网页登录 QQ音乐后返回。备选：电脑浏览器登录后 F12→应用→Cookie，复制含 uin 与 qm_keyst 的整段 Cookie 粘贴（qm_keyst 是 HttpOnly，手机书签脚本读不到）。免费歌不登录可播 128k；320k、无损、VIP 需绿钻。',
      };
    },
    async login(values) {
      // Same result shape as the other plugins: {loggedIn, nickname?}.
      const cookie = text(values?.cookie);
      if (cookie && (/[\r\n]/.test(cookie) || cookie.length > 16384)) {
        return {loggedIn: false, message: 'Cookie 格式不对：不要带换行，请重新复制'};
      }
      if (!cookie) {
        // Web-login path: the host captured cookies into its jar.
        // Validate them for real; an explicit login also lifts the
        // logout tombstone for the session the user just created.
        let jar = '';
        try { jar = (await host.cookies.get('https://y.qq.com/')) || ''; } catch { /* no jar */ }
        if (!jar) return {loggedIn: false, message: '还没有登录 QQ音乐：请完成网页登录，或粘贴 Cookie'};
        const profile = await checkProfile(values, jar);
        if (!profile.loggedIn) {
          return {loggedIn: false, message: '网页登录状态已失效，请重新登录 QQ音乐'};
        }
        await saveLoggedOut([]);
        await persistCookie(jar);
        return {loggedIn: true, nickname: profile.nickname, session: {cookie: jar}};
      }
      const profile = await checkProfile(values, cookie);
      if (!profile.loggedIn) {
        return {loggedIn: false, message: 'Cookie 已失效或不完整，请重新网页登录或复制新的 Cookie'};
      }
      await saveLoggedOut([]);
      await persistCookie(cookie);
      return {loggedIn: true, nickname: profile.nickname, session: {cookie}};
    },
    async profile(input) {
      const p = await checkProfileWithFallback(input);
      return p.loggedIn ? {loggedIn: true, nickname: p.nickname} : {loggedIn: false};
    },
    async accountProfile(input) {
      const p = await checkProfileWithFallback(input);
      return p.loggedIn
        ? {signedIn: true, displayName: p.nickname, ...(p.uin ? {handle: 'QQ ' + p.uin} : {})}
        : {signedIn: false};
    },
    async library(input) {
      const page = pageOf(input);
      // Same stale-cookie shadowing as profile/resolve: try each
      // candidate, then the host jar alone. A code-0 response with
      // creator evidence but no playlists is an honestly empty
      // library, not a dead login.
      const candidates = (await cookieCandidates(input)).slice(0, 2);
      if (!candidates.includes('')) candidates.push('');
      let sawUin = false;
      for (const cookie of candidates) {
        const uin = uinOf(cookie);
        if (!uin && cookie) continue;
        if (uin) sawUin = true;
        // '' candidate: hostUin unknown here; only usable when a
        // manual candidate already gave us the uin to ask about.
        const askUin = uin || candidates.map(uinOf).find(Boolean) || '';
        if (!askUin) continue;
        const data = await requestJson(
          'https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?cid=205360838&reqfrom=1&reqtype=0' +
            '&hostUin=' + enc(askUin) + '&sin=' + (page - 1) * PAGE_SIZE + '&size=' + PAGE_SIZE +
            '&g_tk=' + gtkOf(cookie) + '&format=json&inCharset=utf8&outCharset=utf-8&platform=yqq.json&needNewCode=0',
          {cookie});
        const code = 'code' in (data || {}) ? Number(data.code) : 0;
        const mine = rows(data?.data?.mymusic);
        const items = unique(mine.map((p) => playlistItem({
          tid: p?.id ?? p?.dissid ?? p?.tid,
          title: p?.title ?? p?.dissname ?? p?.name,
          logo: p?.picurl ?? p?.logo ?? p?.cover,
          songnum: p?.songnum ?? p?.song_cnt,
          nick: data?.data?.creator?.nick,
        })));
        if (items.length) {
          return {items, nextPage: mine.length >= PAGE_SIZE ? page + 1 : null};
        }
        if (code === 0 && page === 1
          && (text(data?.data?.creator?.nick) || data?.data?.creator?.uin
            || Array.isArray(data?.data?.mymusic))) {
          return {items: [], nextPage: null};
        }
        if (code !== 0 && code !== 1000) {
          throw host.error('SOURCE_ERROR', 'QQ音乐歌单接口未完成请求（code ' + data.code + '）');
        }
        // code 1000 / no evidence: this candidate is dead, try next.
      }
      if (page > 1) return {items: [], nextPage: null};
      if (!sawUin) {
        throw host.error('AUTH_REQUIRED', '请先在插件里网页登录 QQ音乐，再看我的歌单');
      }
      throw host.error('AUTH_REQUIRED', '没有读到我的歌单：登录可能已失效，请重新网页登录 QQ音乐');
    },
    async logout(input) {
      // Suppress the exact cookie(s) being logged out (settings paste
      // and/or host jar) so neither is read back as a live session.
      const prints = new Set(await loadLoggedOut());
      const fromSettings = cookieOf(input);
      if (fromSettings) {
        prints.add(fingerprint(fromSettings));
        prints.add(legacyFingerprint(fromSettings));
      }
      for (const cookie of await cookieCandidates(input)) {
        prints.add(fingerprint(cookie));
        prints.add(legacyFingerprint(cookie));
      }
      try { await host.storage?.remove(COOKIE_KEY); } catch { /* ignore */ }
      await saveLoggedOut([...prints]);
      // Clear the API and SSO scopes too: leaving ptlogin/WeChat
      // session cookies in the jar silently re-authenticates the
      // same account on the next web login (no account switching).
      for (const origin of [
        'https://y.qq.com/', 'https://c.y.qq.com/',
        'https://ptlogin2.qq.com/', 'https://graph.qq.com/',
        'https://open.weixin.qq.com/',
      ]) {
        try { await host.cookies.clear(origin); } catch { /* best effort */ }
      }
      return {ok: true, loggedIn: false, message: '已退出 QQ音乐登录'};
    },
  };
}
