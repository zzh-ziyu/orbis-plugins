// Orbis connector that reads a private GitHub novel-library repository directly.
// No server needed: catalog.json drives search/detail/editions, and read()
// exchanges the file path for GitHub's temporary signed download_url.
// Login options: sign in to GitHub inside the plugin (WebView cookie session),
// or fill a fine-grained PAT limited to this one repository, Contents: Read-only.
// The PAT is the narrower credential; the web session is the simpler login.
//
// Domestic-first (主人规矩 2026-12-29): covers go through the jsDelivr CDN
// (explicit raw.githubusercontent / github.com cover URLs are rewritten
// onto it too). A gh-proxy nested URL (https://gh-proxy.org/https://...)
// was rejected by the host library-sync cover validator as malformed
// (主人真机 2026-12-31 「封面地址格式有误」), so cover URLs must be
// plain canonical https URLs with no nested scheme in the path. The private catalog
// and book files have no domestic mirror: sending the read-only token
// or the web-login cookie through a third-party proxy would hand the
// credential to that proxy, so private content stays on GitHub itself;
// if api.github.com cannot connect, catalog fetch falls back to the
// github.com web session when one exists.
//
// UNVERIFIED (web-login mode): catalog fetch goes through host.request, but
// whether the host ebook downloader attaches the web-login cookies when it
// fetches the raw github.com URL returned by read() has NOT been verified on
// a real device. If opening a book in web-login mode fails or shows blank /
// login HTML, fill a read-only token instead: token mode exchanges the path
// for a signed download_url and does not depend on cookies at all.
export default function createPlugin(host) {
  const API = 'https://api.github.com';
  // Host discover does not paginate latest/search (real-device report:
// only the first 30 showed), so return the whole catalog in one page.
// 354 books serialize to roughly 300 KB, far under host response caps;
// the 1000 cap matches the SDK per-page item limit and keeps nextPage
// semantics for larger libraries.
  const PAGE_SIZE = 1000;
  const PLUGIN_VERSION = '0.3.19';
  const TOKEN_KEY = 'novel-library.githubToken';
  const LOGGED_OUT_KEY = 'novel-library.loggedOutToken';
  const MEMO_TTL_MS = 600_000; // 10 minutes, same as the host-cache TTL below
  // Hosts declared in manifest.json network origins; an explicit catalog
  // cover URL is only honoured when it points at one of these.
  const DECLARED_HOSTS = new Set([
    'api.github.com',
    'raw.githubusercontent.com',
    'media.githubusercontent.com',
    'github.com',
    'gh-proxy.org',
    'cdn.jsdelivr.net',
  ]);
  // Default public cover mirror, used ONLY when coverRepo is left empty AND
  // the library repo belongs to this owner. Anyone else's library gets no
  // cover (host placeholder) instead of somebody else's covers, unless they
  // configure their own coverRepo. See settings() description.
  const DEFAULT_COVER_OWNER = 'zzh-ziyu';
  const DEFAULT_COVER_REPO = 'zzh-ziyu/orbis-plugins';

  // The Orbis sandbox is plain ECMAScript: no URL / URLSearchParams
  // globals (contract). Parse http(s) URLs by hand; returns null for
  // anything malformed instead of throwing.
  function parseHttpUrl(raw) {
    const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)([^?#]*)(?:\?([^#]*))?(?:#[\s\S]*)?$/i
      .exec(String(raw || '').trim());
    if (!match) return null;
    const protocol = match[1].toLowerCase() + ':';
    if (protocol !== 'http:' && protocol !== 'https:') return null;
    let authority = match[2];
    let username = '';
    let password = '';
    const at = authority.lastIndexOf('@');
    if (at >= 0) {
      const userinfo = authority.slice(0, at);
      authority = authority.slice(at + 1);
      const colon = userinfo.indexOf(':');
      username = colon >= 0 ? userinfo.slice(0, colon) : userinfo;
      password = colon >= 0 ? userinfo.slice(colon + 1) : '';
    }
    let hostname = '';
    let port = '';
    if (authority.startsWith('[')) {
      const close = authority.indexOf(']');
      if (close < 0) return null;
      hostname = authority.slice(0, close + 1).toLowerCase();
      const rest = authority.slice(close + 1);
      if (rest) {
        if (!/^:\d+$/.test(rest)) return null;
        port = rest.slice(1);
      }
    } else {
      const colon = authority.lastIndexOf(':');
      if (colon >= 0) {
        hostname = authority.slice(0, colon).toLowerCase();
        port = authority.slice(colon + 1);
        if (!/^\d+$/.test(port)) return null;
      } else {
        hostname = authority.toLowerCase();
      }
    }
    if (!hostname || /[\s\\]/.test(hostname)) return null;
    const isDefaultPort = (protocol === 'https:' && port === '443')
      || (protocol === 'http:' && port === '80');
    const origin = protocol + '//' + hostname
      + (port && !isDefaultPort ? ':' + port : '');
    return {
      protocol, hostname, port: isDefaultPort ? '' : port,
      username, password,
      pathname: match[3] || '/',
      search: match[4] ? '?' + match[4] : '',
      origin,
      href: String(raw).trim(),
    };
  }

  // ---------- generic shape helpers ----------
  // Every public method tolerates null / non-object input: it degrades to a
  // coded host error or a logged-out profile, never a native TypeError.
  function isRecord(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }
  function asInput(input) {
    return isRecord(input) ? input : {};
  }
  function scalarText(value) {
    return (typeof value === 'string' || typeof value === 'number')
      ? String(value).trim() : '';
  }
  // Length cap that never leaves a lone high surrogate at the cut point
  // (tag keys are capped at 64 chars by the SDK; a split pair could make
  // the host reject the whole item).
  function capText(value, max) {
    const text = String(value ?? '');
    if (text.length <= max) return text;
    let cut = text.slice(0, max);
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return cut;
  }
  // Settings may arrive under settings / values / fields / data depending on
  // which host surface calls us (loginUi vs. browse vs. profile); accept all.
  function settingsOf(input) {
    const src = asInput(input);
    for (const key of ['settings', 'values', 'fields', 'data']) {
      if (isRecord(src[key])) return src[key];
    }
    if ('repo' in src || 'githubToken' in src || 'branch' in src || 'coverRepo' in src) {
      return src;
    }
    return {};
  }

  // ---------- normalization helpers (ID inputs; keep stable) ----------
  // Title/author normalization: NFC, trim, collapse internal whitespace.
  // Author arrays are normalized item-wise and joined with '、'.
  function normalizeText(value) {
    if (typeof value === 'string' || typeof value === 'number') {
      return String(value).normalize('NFC').trim().replace(/\s+/g, ' ');
    }
    return '';
  }
  function normalizeAuthor(value) {
    if (Array.isArray(value)) {
      return value.map(normalizeText).filter(Boolean).join('、');
    }
    return normalizeText(value);
  }
  function authorList(value) {
    const list = Array.isArray(value)
      ? value.slice(0, 64).map(normalizeText).filter(Boolean)
      : [normalizeText(value)].filter(Boolean);
    return [...new Set(list.map((name) => capText(name, 128)))].slice(0, 16);
  }
  // Path normalization: NFC, trim, backslashes to slashes, percent-decode
  // each segment (catalog paths may already be URL-encoded; decoding here
  // prevents double-encoding later), drop empty and '.' segments (covers
  // leading slashes and './'). A '..' (or longer pure-dot) segment makes
  // the path invalid (''). Catalog paths are normally already in this
  // form, so normalization is the identity there and IDs stay stable.
  function normalizePath(value) {
    if (typeof value !== 'string') return '';
    const segments = [];
    for (const rawSegment of value.normalize('NFC').trim().replace(/\\/g, '/').split('/')) {
      let segment = rawSegment;
      try { segment = decodeURIComponent(rawSegment); } catch { /* literal %: keep */ }
      // A decoded %2F or %5C is a separator, not filename characters.
      for (const part of segment.replace(/\\/g, '/').split('/')) {
        if (part === '' || part === '.') continue;
        if (/^\.{2,}$/.test(part)) return '';
        segments.push(part);
      }
    }
    return segments.join('/');
  }
  function hasDotSegment(path) {
    return path.split('/').some((segment) => /^\.+$/.test(segment));
  }
  function normalizeChars(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return Math.round(value);
    }
    if (typeof value === 'string') {
      const parsed = Number(value.replace(/[,\s]/g, ''));
      if (Number.isFinite(parsed) && parsed >= 0 && value.trim() !== '') {
        return Math.round(parsed);
      }
    }
    return undefined;
  }
  function normalizeTags(value) {
    let list;
    if (Array.isArray(value)) {
      list = value.map((tag) => scalarText(tag));
    } else if (typeof value === 'string') {
      // A tags string is one tag, or several split on explicit delimiters;
      // it is never spread into single characters.
      list = value.split(/[,，、;；/|]+/).map((tag) => tag.trim());
    } else {
      const single = scalarText(value);
      list = single ? [single] : [];
    }
    return [...new Set(list.filter(Boolean)
      .map((tag) => capText(tag, 256)))].slice(0, 32);
  }
  function isCompleteStatus(status) {
    const s = String(status || '').trim();
    if (!s || /未完|连载|更新中|ongoing|serial/i.test(s)) return false;
    return /已完结|完结|完本|全书完|已完成|complete|completed|finished/i.test(s);
  }
  // archived_on is only trusted as an ISO date/datetime. Anything else
  // (free text, 2026/12/12, 2026-02-30) yields null: it sorts last and is
  // not reported as lastUpdate, instead of lexicographically floating to
  // the top or being handed to the host as a bogus timestamp.
  function parseArchived(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/
      .exec(String(value || '').trim());
    if (!match) return null;
    const [, y, mo, d, hh, mm, ss, tz] = match;
    const year = Number(y); const month = Number(mo); const day = Number(d);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 ||
        probe.getUTCDate() !== day) return null;
    if (hh === undefined) return { time: probe.getTime(), iso: `${y}-${mo}-${d}` };
    if (Number(hh) > 23 || Number(mm) > 59 || Number(ss || 0) > 59) return null;
    const normalizedTz = !tz ? 'Z'
      : tz === 'Z' ? 'Z'
      : tz.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
    const parsed = new Date(
      `${y}-${mo}-${d}T${hh}:${mm}:${ss || '00'}${normalizedTz}`);
    if (Number.isNaN(parsed.getTime())) return null;
    return { time: parsed.getTime(), iso: parsed.toISOString() };
  }
  function archivedTime(book) {
    return parseArchived(book.archived_on)?.time ?? Number.MIN_SAFE_INTEGER;
  }
  // Search normalization: NFKC, lowercase, book-title marks and punctuation
  // become separators, whitespace collapses. Applied to both the query
  // (then split into terms) and the haystack, so 《书名》 作者 and
  // spacing differences still match.
  function normalizeSearchText(value) {
    return String(value ?? '').normalize('NFKC').toLowerCase()
      .replace(/[《》〈〉「」『』【】[\]（）()·・\-_/\\|，。、；：？！'"“”‘’`~]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // ---------- config ----------
  function validRepoSlug(slug) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) return false;
    // Reject pure-dot segments ('.', '..', ...) in owner or repo name.
    return !slug.split('/').some((segment) => /^\.+$/.test(segment));
  }
  function config(input, storedToken = '') {
    const settings = settingsOf(input);
    const repo = scalarText(settings.repo);
    if (repo.length > 200 || !validRepoSlug(repo)) {
      throw host.error('BAD_INPUT', '请在插件设置里填写私有书库仓库（owner/repo 格式）');
    }
    // A blank / whitespace-only branch means the default branch.
    const branch = scalarText(settings.branch) || 'main';
    if (branch.length > 255 || !/^[A-Za-z0-9_.\/-]+$/.test(branch) || branch.includes('..') ||
        branch.startsWith('/') || branch.endsWith('/') || branch.includes('//') ||
        hasDotSegment(branch)) {
      throw host.error('BAD_INPUT', '分支名无效');
    }
    // Tokens pasted from a wrapped display may carry newlines/spaces inside;
    // a real token contains no whitespace, so strip it all.
    const token = scalarText(settings.githubToken).replace(/\s+/g, '')
      || scalarText(storedToken).replace(/\s+/g, '');
    let coverRepo = scalarText(settings.coverRepo);
    if (coverRepo.toLowerCase() === 'none') coverRepo = 'none';
    if (coverRepo && coverRepo !== 'none' &&
        (coverRepo.length > 200 || !validRepoSlug(coverRepo))) {
      throw host.error('BAD_INPUT', '封面仓库无效（owner/repo 格式，留空用默认规则，填 none 关闭封面）');
    }
    return { repo, branch, token, coverRepo };
  }

  // Token entered on the login page (0.3.10 removed it from settings)
  // is kept in host storage; a legacy settings token is still read and
  // migrated here on sight so dropping the field cannot log anyone out.
  let storedTokenMemo = null; // null = not loaded yet, '' = none stored
  async function loadStoredToken() {
    if (storedTokenMemo !== null) return storedTokenMemo;
    try {
      const raw = await host.storage?.get(TOKEN_KEY);
      storedTokenMemo = typeof raw === 'string' ? raw
        : scalarText(raw?.token);
    } catch { storedTokenMemo = ''; }
    return storedTokenMemo;
  }
  async function saveStoredToken(token) {
    storedTokenMemo = token;
    try { await host.storage?.set(TOKEN_KEY, token); } catch { /* memo only */ }
  }
  // Logout tombstone for a legacy settings token: it cannot be deleted
  // from here, so without this the old token was read (and migrated)
  // straight back after logout. Suppress that exact token until a new
  // one is explicitly entered on the login page.
  let loggedOutPrints = null; // null = not loaded yet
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
  async function configAsync(input) {
    const settingsToken = scalarText(settingsOf(input).githubToken)
      .replace(/\s+/g, '');
    const suppressed = settingsToken
      && (await loadLoggedOut()).includes(stableHex(settingsToken));
    const usableSettingsToken = suppressed ? '' : settingsToken;
    // config() reads the settings token itself, so hand it a sanitized
    // copy when the tombstone suppresses the legacy value.
    const effectiveInput = suppressed
      ? {...asInput(input),
          settings: {...settingsOf(input), githubToken: ''}}
      : input;
    if (usableSettingsToken) {
      // Migrate only into an empty store: an unvalidated legacy token
      // must never overwrite a working login-page token.
      if (!await loadStoredToken()) await saveStoredToken(usableSettingsToken);
      return config(effectiveInput);
    }
    return config(effectiveInput, await loadStoredToken());
  }

  function pageOf(input) {
    const page = asInput(input).page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1) throw host.error('BAD_INPUT', '页码必须从 1 开始');
    return page;
  }

  // ---------- HTTP ----------
  function headerOf(response, name) {
    const headers = response?.headers;
    if (!headers) return undefined;
    if (typeof headers.get === 'function') {
      const value = headers.get(name) ?? headers.get(name.toLowerCase());
      if (value != null) return String(value);
    }
    if (typeof headers === 'object') {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === name.toLowerCase()) return String(headers[key]);
      }
    }
    return undefined;
  }
  function isRateLimited(response) {
    if (response.status === 429) return true;
    if (response.status !== 403) return false;
    // GitHub signals rate limiting on 403 via these headers; a plain 403
    // without them is a permission problem, not throttling. Secondary
    // rate limits sometimes carry only a message body, so check that too.
    if (headerOf(response, 'x-ratelimit-remaining') === '0' ||
        headerOf(response, 'retry-after') !== undefined) return true;
    return /rate limit|abuse detection|too many requests/i
      .test(bodyText(response).slice(0, 2000));
  }
  // Milliseconds until the limit resets, from retry-after (seconds or
  // HTTP-date) or x-ratelimit-reset (epoch seconds). Undefined when the
  // response carries neither, so no retry hint is invented.
  function retryAfterMsOf(response) {
    const retryAfter = headerOf(response, 'retry-after');
    if (retryAfter !== undefined) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds) && seconds > 0) {
        return Math.min(3_600_000, Math.round(seconds * 1000));
      }
      const when = Date.parse(retryAfter);
      if (Number.isFinite(when) && when > Date.now()) {
        return Math.min(3_600_000, when - Date.now());
      }
    }
    const reset = Number(headerOf(response, 'x-ratelimit-reset'));
    if (Number.isFinite(reset) && reset > 0) {
      const ms = reset * 1000 - Date.now();
      if (ms > 0) return Math.min(3_600_000, Math.round(ms));
    }
    return undefined;
  }
  function rateLimitedError(response, message) {
    const retryAfterMs = retryAfterMsOf(response);
    return host.error('RATE_LIMITED', message,
      retryAfterMs ? {retryAfterMs} : undefined);
  }
  // Transport failures are NETWORK_ERROR (cross-plugin convention), never
  // misreported as an auth problem. Already-coded host errors pass through.
  async function hostRequest(request) {
    // Every request this plugin makes is an idempotent GET, so one
    // polite retry (host.sleep backoff) on a transport failure or a
    // transient 502/503/504 is safe. Coded host errors and 429s are
    // never retried here; rate limits surface with retryAfterMs.
    const politeSleep = async () => {
      try { await host.sleep(600); } catch (error) {
        if (error?.code === 'CANCELLED') throw error;
        // A broken sleep must not mask the failure being retried.
      }
    };
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await host.request(request);
      } catch (error) {
        if (error && typeof error.code === 'string' && error.code) throw error;
        if (attempt === 0 && typeof host.sleep === 'function') {
          await politeSleep();
          continue;
        }
        throw host.error('NETWORK_ERROR', '网络请求失败，请检查网络后重试');
      }
      if (!isRecord(response) || !Number.isFinite(response.status)) {
        throw host.error('NETWORK_ERROR', 'GitHub 无响应，请检查网络后重试');
      }
      if (attempt === 0 && [502, 503, 504].includes(response.status)
          && typeof host.sleep === 'function') {
        await politeSleep();
        continue;
      }
      return response;
    }
  }
  function bodyText(response) {
    if (typeof response.body === 'string') return response.body;
    if (response.body == null) return '';
    try { return JSON.stringify(response.body); } catch { return String(response.body); }
  }

  async function github(input, path, accept, tokenOverride) {
    const { token } = tokenOverride !== undefined
      ? {token: tokenOverride} : await configAsync(input);
    const headers = { Accept: accept };
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await hostRequest({ url: API + path, method: 'GET', headers });
    if (isRateLimited(response)) {
      throw rateLimitedError(response, 'GitHub 接口限流，请稍后再试');
    }
    if (response.status === 401) throw host.error('AUTH_REQUIRED', 'GitHub 令牌无效或已过期');
    if (response.status === 403) throw host.error('ACCESS_DENIED', 'GitHub 拒绝访问：检查令牌是否只读授权了这个仓库，或稍后再试');
    if (response.status === 404) throw host.error('NOT_FOUND', '仓库或文件不存在，或令牌看不到这个私有仓库');
    if (response.status < 200 || response.status >= 300) {
      throw host.error('HTTP_ERROR', 'GitHub 暂不可用（HTTP ' + response.status + '）');
    }
    return bodyText(response);
  }

  // Without a token, catalog fetch relies on the GitHub web session captured
  // by loginUi() and goes through host.request. Whether the separate ebook
  // downloader also attaches those cookies is unverified; see header note.
  // Status is judged before the body: a 429/5xx HTML error page is a
  // rate-limit/server error, not "not logged in". Only a 2xx HTML body
  // (the login page served after a redirect) means the session is gone.
  async function githubWebRaw(input, path) {
    const { repo, branch } = await configAsync(input);
    const response = await hostRequest({
      url: `https://github.com/${repo}/raw/${encodePath(branch)}/${encodePath(path)}`,
      method: 'GET',
      headers: { Accept: 'text/plain' },
    });
    if (isRateLimited(response)) {
      throw rateLimitedError(response, 'GitHub 限流，请稍后再试');
    }
    if (response.status === 401 || response.status === 403) {
      throw host.error('AUTH_REQUIRED',
        '还没有登录 GitHub：请在插件里点登录完成网页登录，或在登录页填只读令牌');
    }
    if (response.status === 404) {
      throw host.error('AUTH_REQUIRED',
        '读不到书库目录：可能还没有登录 GitHub，也可能仓库或分支填错了。请先网页登录或填写只读令牌，并检查设置里的仓库与分支');
    }
    if (response.status < 200 || response.status >= 300) {
      throw host.error('HTTP_ERROR', 'GitHub 暂不可用（HTTP ' + response.status + '）');
    }
    const body = bodyText(response);
    if (/^\s*</.test(body)) {
      throw host.error('AUTH_REQUIRED',
        '还没有登录 GitHub：请在插件里点登录完成网页登录，或在登录页填只读令牌');
    }
    return body;
  }

  // Web-login state probe. Returns {state:'in',nickname} only on positive
  // evidence, {state:'out'} on an explicit 401, and {state:'unknown'} when
  // the page shape is not recognised (markup change etc.) so callers can
  // degrade safely instead of misreporting logged-out. Rate-limit / server
  // errors throw, so 429/500 are never reported as "not logged in".
  async function webLoginState() {
    const response = await hostRequest({
      url: 'https://github.com/',
      method: 'GET',
      headers: { Accept: 'text/html' },
    });
    if (isRateLimited(response)) {
      throw rateLimitedError(response, 'GitHub 限流，请稍后再试');
    }
    if (response.status === 401) return { state: 'out' };
    if (response.status < 200 || response.status >= 300) {
      throw host.error('HTTP_ERROR', 'GitHub 暂不可用（HTTP ' + response.status + '）');
    }
    const body = bodyText(response);
    const match = body.match(/name="user-login"\s+content="([^"]+)"/) ||
      body.match(/content="([^"]+)"\s+name="user-login"/);
    if (match) return { state: 'in', nickname: match[1] };
    return { state: 'unknown' };
  }

  function encodePath(path) {
    return String(path).split('/').map(encodeURIComponent).join('/');
  }

  function extensionOf(filename) {
    const match = /\.([A-Za-z0-9]{1,10})$/.exec(String(filename || ''));
    return match ? match[1].toLowerCase() : '';
  }
  // Edition label from the filename suffix and the real extension. A lone
  // file is only called 全本 when its name says so (完本/正文/… or nothing
  // left after stripping the book prefix); a lone 上册 stays 上册.
  function editionTitle(title, author, filename) {
    const ext = extensionOf(filename);
    const label = ext ? ext.toUpperCase() : '文件';
    let stem = ext ? filename.slice(0, -(ext.length + 1)) : filename;
    const prefixes = [
      `《${title}》-${author}-`, `《${title}》-`,
      ...(author ? [`${title}-${author}-`] : []), `${title}-`,
    ];
    for (const prefix of prefixes) {
      if (prefix && stem.startsWith(prefix)) { stem = stem.slice(prefix.length); break; }
    }
    const suffix = stem.replace(/^[-_·\s]+|[-_·\s]+$/g, '');
    if (!suffix || /^(完本|全本|全册|正文|全文|完结|已完结|complete|full)$/i.test(suffix)) {
      return `全本 · ${label}`;
    }
    return capText(`${suffix} · ${label}`, 512);
  }

  // Synchronous 64-bit hash for stable IDs. Do NOT use host.crypto here:
  // one call per book/edition (700+ on a real catalog) hits the plugin
  // host-request limit ("Plugin request limit reached" on device).
  // Output: 16 lowercase hex chars.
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

  // ID formulas (cover mirror filenames are <book id>.jpg, keep in sync):
  //   book id    = 'b_' + stableHex(title + '\u0000' + author + '\u0000' + firstPath)
  //                title/author normalized as above (author array joined '、'),
  //                firstPath = first of the normalized file paths sorted in
  //                plain code-unit (lexicographic) order -- NOT catalog
  //                order, so reordering files in catalog.json never changes
  //                the id (or the cover filename). book.path is used when
  //                files is missing. Full 16 hex chars. Cover sync must
  //                replicate exactly: sorted(normalized paths)[0].
  //   edition id = 'e_' + stableHex(full normalized path)  (16 hex chars;
  //                hashing only the filename stem collided across books)
  function transform(rawBooks) {
    const books = [];
    const seenIds = new Set();
    const seenPaths = new Set();
    let skipped = 0;
    for (const raw of rawBooks) {
      if (!isRecord(raw)) { skipped++; continue; }
      const title = normalizeText(raw.title);
      if (!title) { skipped++; continue; }
      const author = normalizeAuthor(raw.author);
      let rawFiles = [];
      if (Array.isArray(raw.files)) rawFiles = raw.files;
      else if (typeof raw.files === 'string' && raw.files.trim()) rawFiles = [raw.files];
      else if (typeof raw.path === 'string' && raw.path.trim()) rawFiles = [raw.path];
      const files = [];
      for (const entry of rawFiles) {
        const path = normalizePath(entry);
        if (!path) continue;
        // Duplicate paths (including spellings that normalize to the same
        // path, e.g. ./a.txt vs a.txt vs an encoded spelling) collapse.
        if (!files.includes(path)) files.push(path);
      }
      if (!files.length) { skipped++; continue; }
      // Duplicate entries (same book id, or sharing any file path with an
      // earlier kept book) keep only the first occurrence.
      const id = 'b_' + stableHex(
        title + '\u0000' + author + '\u0000' + [...files].sort()[0]);
      if (seenIds.has(id) || files.some((path) => seenPaths.has(path))) {
        skipped++; continue;
      }
      seenIds.add(id);
      for (const path of files) seenPaths.add(path);
      const editions = files.map((path) => {
        const filename = path.split('/').pop();
        return {
          id: 'e_' + stableHex(path),
          title: editionTitle(title, author, filename),
          filename,
          path,
          format: extensionOf(filename) || 'txt',
        };
      });
      // Natural order (第2册 before 第10册) for display only; the book ID
      // hashes the code-unit-sorted first path (see formula above), which
      // is independent of both catalog order and this display order.
      editions.sort((a, b) =>
        a.path.localeCompare(b.path, 'zh-CN', { numeric: true, sensitivity: 'base' }));
      books.push({
        id,
        // Stored caps (id above already hashed the full title/author):
        // toItem caps title at 1024 anyway, and unbounded category/
        // status/author would bloat subtitle, filters and the cache.
        title: capText(title, 1024),
        // Explicit catalog cover, kept verbatim; honoured in coverUrl()
        // only when it is an https URL on a declared origin. A relative
        // path (e.g. 已完结/《x》/cover.jpg in the private repo) cannot be
        // loaded by the host image loader without auth, so it falls
        // through to the cover mirror instead.
        cover: scalarText(raw.cover).length <= 2048 ? scalarText(raw.cover) : '',
        author: capText(author, 512),
        authors: authorList(raw.author),
        category: capText(scalarText(raw.category), 256),
        status: capText(scalarText(raw.status), 256),
        tags: normalizeTags(raw.tags),
        note: capText(scalarText(raw.note), 8000),
        chars: normalizeChars(raw.chars),
        chapters: capText(scalarText(raw.chapters), 512),
        last: capText(scalarText(raw.last), 512),
        archived_on: capText(scalarText(raw.archived_on), 64),
        editions,
      });
    }
    if (!books.length && rawBooks.length) {
      throw host.error('PARSE_ERROR',
        `catalog.json 里 ${rawBooks.length} 条书目全部无效（缺书名或文件路径），请检查目录文件`);
    }
    // Bad entries are skipped individually (counted in `skipped`) so one
    // malformed row cannot take down the whole library.
    void skipped;
    return books;
  }

  // Identity fingerprint for cache keys: first 8 hex of the token hash, or
  // 'web' for cookie mode. The token itself is never stored in a key.
  function identityOf(token) {
    return token ? 'tok:' + stableHex(token).slice(0, 8) : 'web';
  }
  function cacheKeyOf(cfg) {
    // Binds plugin version (auto-invalidates on upgrade), repo, branch and
    // login identity, so switching repo/token/account never serves the
    // previous catalog.
    return `orbis-novel-catalog:v${PLUGIN_VERSION}:${cfg.repo}@${cfg.branch}:${identityOf(cfg.token)}`;
  }

  // Host-cache contents are untrusted (older shape, corruption, another
  // writer): validate the full shape transform() produces, and discard the
  // whole entry on any mismatch so a poisoned cache cannot crash listing
  // or stick around. An empty array is not served either (a genuinely
  // empty catalog simply refetches). Duplicate book/edition ids are NOT a
  // bad shape: later duplicates are dropped before judging, so a cache
  // written from a catalog with duplicate entries still serves instead of
  // forcing a cold refetch. Returns the deduped books, or null.
  function validCachedBooks(parsed) {
    if (!Array.isArray(parsed) || !parsed.length || parsed.length > 20000) {
      return null;
    }
    const books = [];
    const bookIds = new Set();
    for (const book of parsed) {
      if (isRecord(book) && /^b_[0-9a-f]{16}$/.test(book.id || '') &&
          bookIds.has(book.id)) continue;
      if (!isRecord(book)) return null;
      if (!/^b_[0-9a-f]{16}$/.test(book.id || '')) return null;
      bookIds.add(book.id);
      if (typeof book.title !== 'string' || !book.title
        || book.title.length > 1024) return null;
      const fieldCaps = {cover: 2048, author: 512, category: 256,
        status: 256, note: 8000, chapters: 512, last: 512, archived_on: 64};
      for (const [field, cap] of Object.entries(fieldCaps)) {
        if (typeof book[field] !== 'string' || book[field].length > cap) {
          return null;
        }
      }
      if (!Array.isArray(book.authors) || book.authors.length > 16 ||
          !book.authors.every((a) => typeof a === 'string' && a.length <= 128)) return null;
      if (!Array.isArray(book.tags) || book.tags.length > 32 ||
          !book.tags.every((t) => typeof t === 'string' && t.length <= 256)) return null;
      if (book.chars !== undefined &&
          !(typeof book.chars === 'number' && Number.isFinite(book.chars) && book.chars >= 0)) {
        return null;
      }
      if (!Array.isArray(book.editions) || !book.editions.length
        || book.editions.length > 30000) return null;
      const editionIds = new Set();
      const editions = [];
      for (const edition of book.editions) {
        if (isRecord(edition) && /^e_[0-9a-f]{16}$/.test(edition.id || '') &&
            editionIds.has(edition.id)) continue;
        if (!isRecord(edition)) return null;
        if (!/^e_[0-9a-f]{16}$/.test(edition.id || '')) return null;
        editionIds.add(edition.id);
        if (typeof edition.title !== 'string' || !edition.title
          || edition.title.length > 512) return null;
        if (typeof edition.filename !== 'string' || !edition.filename
          || edition.filename.length > 4096) return null;
        if (typeof edition.path !== 'string' || !edition.path
          || edition.path.length > 8192 ||
            normalizePath(edition.path) !== edition.path) return null;
        if (edition.format !== undefined
          && (typeof edition.format !== 'string'
            || edition.format.length > 16)) return null;
        editions.push(edition);
      }
      if (!editions.length) return null;
      books.push(editions.length === book.editions.length
        ? book : { ...book, editions });
    }
    return books.length ? books : null;
  }

  // host.cache.get may hand back the stored JSON string, an already-parsed
  // value (array), or null/undefined -- accept string|array|null alike.
  function parseCachedBooks(cached) {
    let parsed = cached;
    if (typeof cached === 'string') {
      if (!cached) return null;
      try { parsed = JSON.parse(cached); } catch { return null; }
    }
    return validCachedBooks(parsed);
  }

  let booksMemo = null;
  async function loadBooks(input) {
    const cfg = await configAsync(input);
    const cacheKey = cacheKeyOf(cfg);
    if (booksMemo?.key === cacheKey && Date.now() < booksMemo.expiresAt) {
      return booksMemo.promise;
    }
    const promise = loadBooksUncached(input, cfg, cacheKey);
    booksMemo = { key: cacheKey, promise, expiresAt: Date.now() + MEMO_TTL_MS };
    try { return await promise; }
    catch (error) { if (booksMemo?.promise === promise) booksMemo = null; throw error; }
  }

  async function loadBooksUncached(input, cfg, cacheKey) {
    const { repo, branch, token } = cfg;
    let cachedBooks = null;
    try {
      const cached = await host.cache?.get(cacheKey, { encoding: 'utf8' });
      cachedBooks = parseCachedBooks(cached);
    } catch { /* cache is optional (Orbis v0.1.2+) and may be corrupt */ }

    if (cachedBooks) {
      if (token) return cachedBooks;
      // No credential: only serve the cached catalog on positive evidence
      // of a live web session. Logged out -> refuse; unknown page shape ->
      // fall through and fetch fresh (the fetch itself is the real check).
      let login = null;
      try { login = await webLoginState(); } catch { /* probe failed: fetch fresh */ }
      if (login?.state === 'in') return cachedBooks;
      if (login?.state === 'out') {
        throw host.error('AUTH_REQUIRED',
          '还没有登录 GitHub：请在插件里点登录完成网页登录，或在登录页填只读令牌');
      }
    }

    let body;
    if (!token) {
      body = await githubWebRaw(input, 'catalog.json');
    } else {
      try {
        body = await github(input,
          `/repos/${repo}/contents/catalog.json?ref=${encodeURIComponent(branch)}`,
          'application/vnd.github.raw+json');
      } catch (error) {
        // api.github.com unreachable: fall back to the github.com web
        // session if the user also web-logged-in. If that fails on
        // auth grounds there is no session to fall back to, so the
        // original connection error is the honest one to surface.
        if (error?.code !== 'NETWORK_ERROR' && error?.code !== 'TIMEOUT'
          && !(error?.code === 'HTTP_ERROR')) throw error;
        try {
          body = await githubWebRaw(input, 'catalog.json');
        } catch (fallbackError) {
          if (fallbackError?.code === 'AUTH_REQUIRED') throw error;
          throw fallbackError;
        }
      }
    }
    if (/^\s*version https:\/\/git-lfs\.github\.com\/spec\//.test(body)) {
      throw host.error('PARSE_ERROR',
        'catalog.json 是 Git LFS 指针文件，读不到目录内容：请把 catalog.json 改为普通文件提交（不要走 LFS）');
    }
    let raw;
    try { raw = JSON.parse(body); }
    catch { throw host.error('PARSE_ERROR', 'catalog.json 不是有效 JSON'); }
    if (!Array.isArray(raw)) throw host.error('PARSE_ERROR', 'catalog.json 应为书目数组');

    const books = transform(raw);
    try { await host.cache?.set(cacheKey, JSON.stringify(books), { ttlMs: MEMO_TTL_MS }); } catch { /* optional */ }
    return books;
  }

  function chapterCount(book) {
    const matches = String(book.chapters || '').match(/(\d+)\s*(?:章|节)/g);
    if (!matches) return undefined;
    const count = Math.max(...matches.map((s) => Number(s.match(/\d+/)[0])));
    return Number.isSafeInteger(count) && count > 0 ? count : undefined;
  }

  // Cover resolution, in order:
  // 1. Explicit catalog cover that is an https URL on a declared origin.
  // 2. Public mirror <coverRepo>/covers/<book id>.jpg (main branch) via
  //    jsDelivr CDN. Cover resources cannot carry an Authorization header and
  //    the host image loader does not attach web-login cookies, so
  //    private-repo cover URLs never display; the mirror is the workaround.
  //    coverRepo empty -> default mirror only for the default owner's
  //    library; any other library gets no cover (host placeholder, no
  //    broken image, no cross-library covers). coverRepo 'none' disables.
  // Privacy, honestly: hashed filenames only avoid listing book titles in
  // plain text. Anyone who guesses a book's title, author and sorted-first
  // file path can recompute its id and fetch that cover; treat covers as public.
  // raw.githubusercontent.com/<o>/<r>/<branch>/<path> and
  // github.com/<o>/<r>/(blob|raw)/<branch>/<path> -> jsDelivr GH CDN.
  // Plain canonical https URL (no nested scheme) so host cover
  // validators (library sync) accept the address format.
  function encodeCoverUrl(url) {
    // u flag: whole code points, so emoji encode instead of being
    // deleted per UTF-16 unit; backslash/# encoded as well.
    return String(url).replace(/[^\x21-\x7e]|["<>^`{|}\\#]/gu, (ch) => {
      try { return encodeURIComponent(ch); } catch { return ''; }
    });
  }
  // Only rewrite when the branch boundary is known: the configured
  // library branch or main/master. A branch containing '/' cannot be
  // told apart from the file path in a raw/blob URL, and jsDelivr's
  // @<branch>/<path> form would misplace it (cover 404) -- return ''
  // so the caller falls back to the plain direct URL instead.
  function jsdelivrCover(url, knownBranch) {
    const seg = String(url.pathname || '').split('/').filter(Boolean);
    let owner; let repo; let rest;
    if (url.hostname === 'raw.githubusercontent.com' && seg.length >= 4) {
      [owner, repo] = seg; rest = seg.slice(2);
    } else if (url.hostname === 'github.com' && seg.length >= 5
      && (seg[2] === 'blob' || seg[2] === 'raw')) {
      [owner, repo] = seg; rest = seg.slice(3);
    } else if (url.hostname === 'media.githubusercontent.com'
      && seg[0] === 'media' && seg.length >= 5) {
      owner = seg[1]; repo = seg[2]; rest = seg.slice(3);
    } else return '';
    // Configured branch itself contains '/': if the URL is on that
    // branch, do not let a main/master prefix match misplace it.
    if (knownBranch && knownBranch.includes('/')) {
      const parts = knownBranch.split('/');
      if (parts.every((part, i) => rest[i] === part)) return '';
    }
    for (const branch of [knownBranch, 'main', 'master']) {
      if (!branch || branch.includes('/')) continue;
      if (rest.length > 1 && rest[0] === branch) {
        return encodeCoverUrl('https://cdn.jsdelivr.net/gh/' + owner + '/'
          + repo + '@' + branch + '/' + rest.slice(1).join('/')
          + (url.search || ''));
      }
    }
    return '';
  }
  function coverUrl(cfg, book) {
    const { repo, branch, coverRepo } = cfg;
    if (coverRepo === 'none') return '';
    const explicit = String(book.cover || '').trim();
    // Whitespace/control/backslash inside the URL: host URL parsers
    // normalize these differently than parseHttpUrl, so never honour
    // such a cover verbatim; fall through to the mirror.
    if (explicit && explicit.length <= 2048
      && !/[\s\u0000-\u001f\u007f\\]/.test(explicit)) {
      const url = parseHttpUrl(explicit);
      if (url && DECLARED_HOSTS.has(url.hostname)) {
        // Userinfo aimed at the proxy/CDN, or an already-proxied URL
        // wrapping a credential-bearing (or undeclared-host) inner
        // URL, would hand that credential to gh-proxy: fall through
        // to the mirror instead of honouring it verbatim.
        const credentialNames = new Set(['token', 'access_token',
          'access-token', 'auth', 'auth_token', 'authorization',
          'signature', 'sig', 'key', 'api_key', 'apikey', 'password',
          'secret', 'jwt', 'x-amz-signature', 'x-amz-credential']);
        const hasCredentialQuery = (search) => String(search || '')
          .replace(/^\?/, '').split('&').some((pair) => {
            let name = pair.split('=')[0].toLowerCase();
            try { name = decodeURIComponent(name); } catch { /* keep raw */ }
            return credentialNames.has(name);
          });
        if (((url.hostname === 'gh-proxy.org'
              || url.hostname === 'media.githubusercontent.com')
            && (url.username || url.password))
          || (url.hostname === 'gh-proxy.org'
            && hasCredentialQuery(url.search))) {
          // fall through to mirror
        } else if (url.hostname === 'gh-proxy.org'
          && /^\/(?:https?:\/\/)/i.test(url.pathname)) {
          const inner = parseHttpUrl(
            url.pathname.slice(1) + url.search);
          if (!inner || inner.username || inner.password || inner.port
            || hasCredentialQuery(inner.search)
            || !['raw.githubusercontent.com', 'github.com',
              'media.githubusercontent.com'].includes(inner.hostname)) {
            // fall through to mirror
          } else {
            // Unwrap the nested proxy URL even when no jsDelivr
            // form applies (e.g. media.githubusercontent.com):
            // returning the nested form is what the host cover
            // validator rejects.
            return jsdelivrCover(inner, branch)
              || encodeCoverUrl('https://' + inner.hostname
                + inner.pathname + inner.search);
          }
        } else {
        // An api.github.com cover needs an Authorization header the
        // image loader never sends; it can only show as a broken
        // image, so fall through to the mirror instead.
        if (url.hostname !== 'api.github.com') {
          // A cover hosted on GitHub itself is served
          // through the jsDelivr CDN, same as the mirror covers --
          // but only a plain public URL may be handed to the proxy.
          // Embedded userinfo, a non-default port, or a credential-
          // bearing query (signed/token URL) stays direct, exactly as
          // before the proxy rewrite: the proxy must never receive a
          // credential. The proxied form is rebuilt from parsed parts
          // (scheme/host normalized, fragment dropped, http upgraded)
          // so case/whitespace variants proxy the same as canonical
          // ones; a github.com /blob/ page URL (HTML, never an image)
          // becomes its /raw/ form first.
          const credentialQuery = hasCredentialQuery(url.search);
          if ((url.hostname === 'raw.githubusercontent.com'
              || url.hostname === 'github.com')
              && !url.username && !url.password && !url.port
              && !credentialQuery) {
            return jsdelivrCover(url, branch)
              || encodeCoverUrl(
                'https://' + url.hostname + url.pathname + url.search);
          }
          if (url.protocol === 'https:') return encodeCoverUrl(explicit);
        }
        }
      }
      // Relative path, junk, http on a non-GitHub host, or an
      // api.github.com URL: fall through to mirror.
    }
    let mirror = coverRepo;
    if (!mirror) {
      const owner = repo.split('/')[0].toLowerCase();
      if (owner !== DEFAULT_COVER_OWNER) return '';
      mirror = DEFAULT_COVER_REPO;
    }
    return encodeCoverUrl(
      `https://cdn.jsdelivr.net/gh/${mirror}@main/covers/${book.id}.jpg`);
  }

  // cfg is resolved once by the caller: listing() maps up to PAGE_SIZE
  // books, and re-running config()/coverUrl()'s config() per book was
  // 2,000 redundant settings parses for a full page.
  function toItem(cfg, book) {
    const { repo, branch } = cfg;
    const cover = coverUrl(cfg, book);
    const authors = [...new Set(
      (Array.isArray(book.authors) && book.authors.length ? book.authors : [book.author])
        .map((a) => capText(scalarText(a), 128)).filter(Boolean))].slice(0, 16);
    const tags = [...new Set(
      [book.category, book.status, ...(Array.isArray(book.tags) ? book.tags : [])]
        .map((tag) => capText(scalarText(tag), 64)).filter(Boolean))].slice(0, 16);
    const count = chapterCount(book);
    const archived = parseArchived(book.archived_on);
    const chars = Number(String(book.chars ?? '').replace(/[,\s]/g, ''));
    const wordCount = Number.isSafeInteger(chars) && chars > 0 ? chars : 0;
    const subtitle = [
      book.category,
      book.status,
      wordCount >= 10000
        ? `${Math.round(wordCount / 10000)} 万字`
        : wordCount ? `${wordCount} 字` : '',
    ].map((part) => scalarText(part)).filter(Boolean).join(' · ');
    // Optional fields are omitted, never present-but-undefined (SDK shape).
    return {
      id: book.id,
      title: capText(String(book.title || ''), 1024),
      url: `https://github.com/${repo}/blob/${encodePath(branch)}/${encodePath(book.editions[0]?.path || '')}`,
      ...(cover ? { cover: { url: cover } } : {}),
      authors,
      // Opaque author identity for scoped search (SDK: 1-1024 chars);
      // the author name itself is the identity in this catalog.
      ...(authors.length ? {authorId: authors[0]} : {}),
      description: capText(String(book.note || ''), 500),
      ...(subtitle ? { subtitle } : {}),
      ...(wordCount ? { wordCount } : {}),
      tags,
      tagIds: Object.fromEntries(tags.map((tag) => [tag, tag])),
      ...(book.last ? { latestChapter: capText(String(book.last), 512) } : {}),
      ...(count !== undefined ? { chapterCount: count } : {}),
      isComplete: isCompleteStatus(book.status),
      ...(archived ? { lastUpdate: archived.iso } : {}),
    };
  }

  // Filter values may arrive as an array (SDK), a bare string, or junk;
  // a bare string is the whole value, never its first character, and
  // non-string junk is ignored instead of filtering everything out.
  function filterValue(input, name) {
    const raw = asInput(input).filter?.[name];
    const value = Array.isArray(raw)
      ? raw.find((entry) => typeof entry === 'string')
      : raw;
    return typeof value === 'string' ? value.trim() : '';
  }

  async function listing(input, query, scope = {}) {
    const books = await loadBooks(input);
    const cfg = config(input);
    const category = filterValue(input, 'category');
    const status = filterValue(input, 'status');
    let rows = books.filter((book) =>
      (!category || book.category === category) && (!status || book.status === status));
    // Scoped lookups (SDK search field/authorId/tagId): exact match on
    // the identity toItem emitted (author name / tag label), applied
    // before the free-text terms so a tag tap never degrades to a
    // substring search that also matches notes.
    if (scope.tag) {
      // toItem caps tag labels at 64 chars; compare capped forms so a
      // long tag still matches the identity the host sends back.
      rows = rows.filter((book) => capText(book.category, 64) === scope.tag
        || capText(book.status, 64) === scope.tag
        || (Array.isArray(book.tags)
          && book.tags.some((tag) => capText(tag, 64) === scope.tag)));
    }
    if (scope.author) {
      rows = rows.filter((book) => capText(book.author, 128) === scope.author
        || (Array.isArray(book.authors)
          && book.authors.some((name) => capText(name, 128) === scope.author)));
    }
    const terms = normalizeSearchText(query).split(' ').filter(Boolean);
    if (terms.length) {
      const joined = terms.join('');
      rows = rows.map((book) => {
        const title = normalizeSearchText(book.title).replace(/ /g, '');
        const author = normalizeSearchText(
          [book.author, ...(Array.isArray(book.authors) ? book.authors : [])].join(' '))
          .replace(/ /g, '');
        // The 简介 (note) is searchable too, along with category/status/tags.
        const haystack = normalizeSearchText([
          book.title, book.author,
          ...(Array.isArray(book.authors) ? book.authors : []),
          book.category, book.status,
          ...(Array.isArray(book.tags) ? book.tags : []),
          book.note, book.last, book.chapters,
        ].join(' ')).replace(/ /g, '');
        if (scope.titleOnly) {
          if (!terms.every((term) => title.includes(term))) return null;
        } else if (!terms.every((term) => haystack.includes(term))) {
          return null;
        }
        const score = title === joined ? 100
          : title.startsWith(joined) ? 80
          : title.includes(joined) ? 60
          : terms.every((term) => author.includes(term)) ? 40 : 20;
        return { book, score };
      }).filter(Boolean)
        .sort((a, b) => b.score - a.score ||
          archivedTime(b.book) - archivedTime(a.book) ||
          a.book.title.localeCompare(b.book.title, 'zh-CN'))
        .map((row) => row.book);
    } else {
      rows.sort((a, b) => archivedTime(b) - archivedTime(a) ||
        a.title.localeCompare(b.title, 'zh-CN'));
    }
    const page = pageOf(input);
    const start = (page - 1) * PAGE_SIZE;
    return {
      items: rows.slice(start, start + PAGE_SIZE).map((book) => toItem(cfg, book)),
      nextPage: start + PAGE_SIZE < rows.length ? page + 1 : null,
    };
  }

  async function findBook(input, itemId) {
    const books = await loadBooks(input);
    const book = typeof itemId === 'string'
      ? books.find((row) => row.id === itemId) : undefined;
    if (!book) throw host.error('NOT_FOUND', '书目不存在，目录可能已更新，请重新搜索');
    return book;
  }

  // Download filename, prefixed with the book id so same-named files from
  // different books never collide in the host download folder. The stem is
  // capped, the extension always survives.
  function downloadFilename(book, edition) {
    const ext = extensionOf(edition.filename);
    const stem = ext ? edition.filename.slice(0, -(ext.length + 1)) : edition.filename;
    const capped = [...stem].slice(0, 160).join('');
    return `${book.id}_${capped}${ext ? '.' + ext : ''}`;
  }

  const plugin = {
    async settings() {
      // Repo first, preferences after; the token lives on the login
      // page only (legacy settings tokens are still read + migrated).
      return { items: [
        { key: 'repo', title: '书库仓库', type: 'text',
          description: 'owner/repo', placeholder: 'your-name/novel-library' },
        { key: 'branch', title: '分支', type: 'text', defaultValue: 'main',
          placeholder: 'main' },
        { key: 'coverRepo', title: '封面仓库（可选）', type: 'text',
          description: '留空用默认镜像，填 none 关闭封面' },
      ] };
    },

    async loginUi(input) {
      const repo = scalarText(settingsOf(input).repo);
      const repoReady = validRepoSlug(repo);
      return {
        webLoginUrl: 'https://github.com/login',
        captureWebCookies: true,
        // Host captures only declared names: user_session is the auth
        // cookie, _gh_sess/logged_in/dotcom_user ride along on github.com
        // and some flows check them, so declare the full login set.
        requiredCookies: [
          'user_session', '__Host-user_session_same_site',
          '_gh_sess', 'logged_in', 'dotcom_user',
        ],
        requireAnyCookie: true,
        cookieProbeUrls: ['https://github.com/'],
        fields: [
          {key: 'githubToken', label: '只读令牌（可选）',
            type: 'password', secret: true},
        ],
        tips: (repoReady ? '' :
          '请先在设置里填书库仓库（owner/repo），再登录。') +
          '网页登录 GitHub 即可；也可填只读令牌（细粒度、只授权书库仓库 Contents 只读）。' +
          '网页模式正文下载是否带 Cookie 未经真机验证，打开正文失败时请填令牌。',
      };
    },

    async login(values) {
      const root = isRecord(values) ? values : {};
      const layers = [root, root.values, root.fields, root.data, root.input]
        .filter(isRecord);
      const pick = (key) => {
        for (const layer of layers) {
          if (scalarText(layer[key])) return scalarText(layer[key]);
          if (scalarText(layer.settings?.[key])) {
            return scalarText(layer.settings[key]);
          }
        }
        return '';
      };
      const token = pick('githubToken').replace(/\s+/g, '');
      if (!token) {
        // Web-login path: cookies are captured by the host; confirm the
        // session is really there instead of claiming success blindly.
        const state = await webLoginState();
        if (state.state === 'in') {
          return {loggedIn: true, nickname: capText(state.nickname, 512),
            message: `已网页登录 GitHub（${capText(state.nickname, 512)}）`};
        }
        throw host.error('AUTH_REQUIRED', state.state === 'out'
          ? '还没有登录 GitHub：请完成网页登录，或填只读令牌'
          : '未能确认网页登录状态：请在插件里完成网页登录后重试，或填只读令牌');
      }
      const settings = {};
      for (const layer of [...layers].reverse()) {
        if (isRecord(layer.settings)) Object.assign(settings, layer.settings);
      }
      if (!validRepoSlug(scalarText(settings.repo))) {
        throw host.error('BAD_INPUT',
          '请先在设置里填书库仓库（owner/repo），再填令牌登录');
      }
      if (token.length > 512) {
        throw host.error('BAD_INPUT', '令牌过长，请确认只粘贴了令牌本身');
      }
      const input = {...root, settings};
      const {repo} = config(input);
      // Validate before storing: a wrong token must not replace a
      // working one (tokenOverride keeps configAsync from migrating
      // the unvalidated token into storage first).
      try {
        await github(input, `/repos/${repo}`,
          'application/vnd.github+json', token);
      } catch (error) {
        // A token that cannot see the repo is a login problem with
        // guidance, not a bare NOT_FOUND/ACCESS_DENIED; rate-limit
        // and network errors keep their own codes.
        if (['AUTH_REQUIRED', 'NOT_FOUND', 'ACCESS_DENIED']
          .includes(error?.code)) {
          throw host.error('AUTH_REQUIRED',
            '令牌无效，或看不到这个书库仓库：请检查仓库名，并确认令牌已授权该仓库 Contents 只读');
        }
        throw error;
      }
      await saveLoggedOut([]); // explicit re-entry lifts the tombstone
      await saveStoredToken(token);
      booksMemo = null;
      return {loggedIn: true, nickname: `只读令牌 · ${repo}`,
        message: `已用只读令牌登录 GitHub（${repo}）`};
    },

    async profile(input) {
      let cfg;
      try {
        cfg = await configAsync(input);
      } catch (error) {
        // Not configured yet (e.g. repo not filled in) is "not logged in"
        // with a hint, not a thrown BAD_INPUT.
        if (error?.code === 'BAD_INPUT') {
          return { loggedIn: false, message: error.message };
        }
        throw error;
      }
      const { repo, token } = cfg;
      if (token) {
        // Lightweight validation: the token must actually see this repo.
        // An invalid/expired token reports logged-out with guidance so
        // the host source check can show the login state; network and
        // other errors still surface as themselves.
        try {
          await github(input, `/repos/${repo}`, 'application/vnd.github+json');
        } catch (error) {
          if (error?.code === 'AUTH_REQUIRED') {
            return { loggedIn: false,
              message: 'GitHub 令牌无效或已过期：请点「登录」换新的只读令牌，或网页登录 GitHub' };
          }
          // The token is valid but cannot see this repo (404 hides
          // private repos) or is denied (403, e.g. SSO/scope): for
          // this plugin that is not a working login, so report
          // logged-out with guidance instead of throwing. Rate-limit
          // and network errors still surface as themselves below, so
          // a transient failure is never misreported as logged-out.
          if (error?.code === 'NOT_FOUND' || error?.code === 'ACCESS_DENIED') {
            return { loggedIn: false,
              message: '只读令牌看不到这个书库仓库：请检查设置里的仓库名，'
                + '并确认令牌已授权该仓库 Contents 只读，或改用网页登录 GitHub' };
          }
          throw error;
        }
        return { loggedIn: true, nickname: `只读令牌 · ${repo}`,
          name: `只读令牌 · ${repo}`,
          message: `已用只读令牌登录 GitHub（${repo}）` };
      }
      const login = await webLoginState();
      // 'unknown' (unrecognised page shape) degrades to logged-out rather
      // than claiming a session we cannot confirm; catalog fetch remains
      // the definitive check and still works if the session is real.
      // The nickname carries the repo so the account row identifies which
      // library this login serves (cross-plugin convention).
      return login.state === 'in'
        ? { loggedIn: true,
            nickname: capText(`${login.nickname} · ${repo}`, 512),
            name: capText(`${login.nickname} · ${repo}`, 512),
            message: `已网页登录 GitHub（${capText(login.nickname, 512)} · ${repo}）` }
        : { loggedIn: false,
            message: '还没登录 GitHub：点插件「登录」网页登录，'
              + '或在登录页填只读令牌' };
    },

    async accountProfile(input) {
      const state = await plugin.profile(input);
      if (!state.loggedIn) return { signedIn: false };
      return { signedIn: true,
        displayName: capText(String(state.nickname || ''), 512) };
    },

    // Clears the stored token, the in-memory memo and the host-cached
    // catalog. A legacy token still present in settings cannot be
    // deleted from here, so it is tombstone-suppressed instead of
    // being read back as a live session.
    async logout(input) {
      const settingsToken = scalarText(settingsOf(input).githubToken)
        .replace(/\s+/g, '');
      const storedToken = await loadStoredToken();
      const prints = new Set(await loadLoggedOut());
      if (settingsToken) prints.add(stableHex(settingsToken));
      if (storedToken) prints.add(stableHex(storedToken));
      if (prints.size) await saveLoggedOut([...prints].slice(-20));
      booksMemo = null;
      try {
        // The catalog may be cached under the settings-token, stored-
        // token, or web identity depending on how it was fetched
        // (configAsync after the tombstone above would only name one
        // of them); clear every variant so logout really drops it.
        // HostCache contract: remove(key), there is no delete().
        if (typeof host.cache?.remove === 'function') {
          const { repo, branch } = config(input);
          const keys = new Set([settingsToken, storedToken, '']
            .map((token) => cacheKeyOf({repo, branch, token})));
          for (const key of keys) {
            try { await host.cache.remove(key); } catch { /* best effort */ }
          }
        }
      } catch { /* unconfigured or cache unavailable: memo already cleared */ }
      storedTokenMemo = '';
      try {
        if (typeof host.storage?.remove === 'function') {
          await host.storage.remove(TOKEN_KEY);
        } else {
          await host.storage?.set(TOKEN_KEY, '');
        }
      } catch { /* memo already cleared */ }
      return {
        ok: true,
        loggedIn: false,
        message: '已退出登录，本地保存的令牌与目录缓存已清除。' +
          (settingsToken
            ? '旧版设置里的令牌已被屏蔽，不会再被读到；'
            : '') +
          '网页登录的 Cookie 需在插件登录页或宿主里清除。',
      };
    },

    async filters(input) {
      const books = await loadBooks(input);
      const options = (field) => {
        const counts = new Map();
        for (const book of books) if (book[field]) counts.set(book[field], (counts.get(book[field]) || 0) + 1);
        // The default '' is itself an option （全部）, so the host can
        // always render and reselect the default state.
        return Object.fromEntries([['', '全部'], ...[...counts]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
          .map(([name, count]) => [name, `${name}（${count}）`])]);
      };
      return { items: {
        category: { title: '分类', default: '', min: 0, max: 1, options: options('category') },
        status: { title: '状态', default: '', min: 0, max: 1, options: options('status') },
      } };
    },

    async latest(input) { return listing(asInput(input), ''); },

    async search(input) {
      const src = asInput(input);
      // Filter-only browsing may arrive with no query at all; that is
      // an empty search, not bad input. A non-string query still is.
      if (src.query !== undefined && src.query !== null
          && typeof src.query !== 'string') {
        throw host.error('BAD_INPUT', '搜索词必须是文字');
      }
      const query = (typeof src.query === 'string' ? src.query : '')
        .slice(0, 512);
      const scope = {};
      const tagId = scalarText(src.tagId);
      const authorId = scalarText(src.authorId);
      if (src.field === 'tag' || tagId) scope.tag = tagId || query.trim();
      if (src.field === 'author' || authorId) {
        scope.author = authorId || query.trim();
      }
      if (src.field === 'title') scope.titleOnly = true;
      // A scoped lookup with no identity at all is an empty result,
      // not the whole catalog.
      if ((src.field === 'tag' && !scope.tag)
        || (src.field === 'author' && !scope.author)) {
        pageOf(src);
        return {items: [], nextPage: null};
      }
      // A scoped lookup whose identity is the query itself must not
      // also run as free text (it would re-filter on notes etc.).
      const scopedOnly = (scope.tag && scope.tag === query.trim())
        || (scope.author && scope.author === query.trim());
      return listing(src, scopedOnly ? '' : query, scope);
    },

    // Same category first, then shared tags, newest first; purely
    // local over the cached catalog, no extra GitHub request.
    async related(input) {
      const src = asInput(input);
      const page = pageOf(src);
      const books = await loadBooks(src);
      const cfg = config(src);
      const self = typeof src.itemId === 'string'
        ? books.find((row) => row.id === src.itemId) : undefined;
      if (!self) throw host.error('NOT_FOUND', '书目不存在，目录可能已更新，请重新搜索');
      const selfTags = new Set(Array.isArray(self.tags) ? self.tags : []);
      const scored = books
        .filter((book) => book.id !== self.id)
        .map((book) => {
          const shared = (Array.isArray(book.tags) ? book.tags : [])
            .filter((tag) => selfTags.has(tag)).length;
          const sameAuthor = Boolean(self.author) && book.author === self.author;
          const score = (self.category && book.category === self.category ? 4 : 0)
            + shared * 2 + (sameAuthor ? 3 : 0);
          return {book, score};
        })
        .filter((row) => row.score > 0)
        .sort((a, b) => b.score - a.score
          || archivedTime(b.book) - archivedTime(a.book)
          || a.book.title.localeCompare(b.book.title, 'zh-CN'));
      const start = (page - 1) * PAGE_SIZE;
      return {
        items: scored.slice(start, start + PAGE_SIZE)
          .map((row) => toItem(cfg, row.book)),
        nextPage: start + PAGE_SIZE < scored.length ? page + 1 : null,
      };
    },

    async detail(input) {
      const src = asInput(input);
      const book = await findBook(src, src.itemId);
      const charsText = book.chars
        ? (book.chars >= 10000 ? `${Math.round(book.chars / 10000)} 万字` : `${book.chars} 字`)
        : '';
      const meta = [
        book.category, book.status, charsText,
        book.chapters ? `章节：${book.chapters}` : '',
        book.last ? `最新：${book.last}` : '',
      ].filter(Boolean).join(' · ');
      return {
        ...toItem(config(src), book),
        description: capText([book.note, meta].filter(Boolean).join('\n\n'), 8000),
      };
    },

    async chapters(input) {
      const src = asInput(input);
      const page = pageOf(src);
      // Validate the book even on page 2+: an unknown itemId is NOT_FOUND,
      // not an empty page.
      const book = await findBook(src, src.itemId);
      // Page properly instead of returning everything on page 1: the
      // SDK caps chapters at 1,000 per page, and a many-volume book
      // must not lose editions past the cap.
      const start = (page - 1) * PAGE_SIZE;
      return {
        items: book.editions.slice(start, start + PAGE_SIZE)
          .map((edition) => ({ id: edition.id, title: edition.title, editionId: edition.id })),
        nextPage: start + PAGE_SIZE < book.editions.length ? page + 1 : null,
      };
    },

    async read(input) {
      const src = asInput(input);
      const { repo, branch, token } = await configAsync(src);
      const book = await findBook(src, src.itemId);
      const edition = book.editions.find((row) => row.id === src.chapterId);
      if (!edition) throw host.error('NOT_FOUND', '这个版本不存在，请重新打开目录');
      const rawFormat = String(edition.format
        || extensionOf(edition.filename) || 'txt').trim().toLowerCase();
      // EbookContent.format is only 'epub' | 'txt' in the SDK; handing
      // back e.g. 'mobi'/'pdf' risks OUTPUT_INVALID for the whole read.
      if (rawFormat !== 'epub' && rawFormat !== 'txt') {
        throw host.error('UNSUPPORTED_MEDIA',
          `这个版本是 ${capText(rawFormat, 16)} 格式，阅读器只支持 epub / txt，请选其他版本`);
      }
      const format = rawFormat;
      const filename = downloadFilename(book, edition);
      if (!token) {
        // Web-login mode: hand the host the raw github.com URL. Whether its
        // downloader attaches the login cookies is UNVERIFIED (see header).
        // Only block when we positively know the session is gone, so the
        // existing on-device path is not broken; the error then points at
        // the token fallback explicitly.
        let login = null;
        try { login = await webLoginState(); } catch { /* probe is advisory */ }
        if (login?.state === 'out') {
          throw host.error('AUTH_REQUIRED',
            '网页登录已失效，且网页模式正文下载可能不带 Cookie：请重新网页登录，或在登录页填只读令牌（令牌模式不依赖 Cookie）');
        }
        return {
          kind: 'ebook',
          format,
          resource: { url: `https://github.com/${repo}/raw/${encodePath(branch)}/${encodePath(edition.path)}` },
          filename,
        };
      }
      const body = await github(src,
        `/repos/${repo}/contents/${encodePath(edition.path)}?ref=${encodeURIComponent(branch)}`,
        'application/vnd.github+json');
      let data;
      try { data = JSON.parse(body); }
      catch { throw host.error('PARSE_ERROR', 'GitHub 没有返回文件信息'); }
      // download_url is a temporary signed URL: validate its origin against
      // the whitelist (raw + LFS media host) and never log or echo it.
      // Parsed by hand: the sandbox has no URL global, and a thrown
      // ReferenceError here used to be swallowed into "no download URL"
      // on device while Node tests (which have URL) stayed green.
      const rawDownload = typeof data?.download_url === 'string'
        ? data.download_url.trim() : '';
      const parsed = parseHttpUrl(rawDownload);
      if (parsed && parsed.protocol === 'https:'
          && !parsed.username && !parsed.password && !parsed.port
          && !/[\s\u0000-\u001f\u007f\\]/.test(rawDownload) &&
          (parsed.hostname === 'raw.githubusercontent.com' ||
           parsed.hostname === 'media.githubusercontent.com')) {
        return {
          kind: 'ebook',
          format,
          resource: { url: rawDownload },
          filename,
        };
      }
      // Fallback instead of a dead end: the contents API itself serves
      // the raw file with the token in a header (api.github.com is a
      // declared origin). Covers download_url null (oversized files),
      // an undeclared download host, and malformed values alike; the
      // reason is named in a header-free way for screenshot diagnosis
      // via the filename suffix only when the shape is truly broken.
      if (data && data.type && data.type !== 'file') {
        throw host.error('PARSE_ERROR',
          `GitHub 返回的不是文件（type=${String(data.type).slice(0, 32)}），请重新打开目录再试`);
      }
      return {
        kind: 'ebook',
        format,
        resource: {
          url: `${API}/repos/${repo}/contents/${encodePath(edition.path)}`
            + `?ref=${encodeURIComponent(branch)}`,
          headers: {
            Authorization: 'Bearer ' + token,
            Accept: 'application/vnd.github.raw+json',
          },
        },
        filename,
      };
    },
  };
  return plugin;
}
