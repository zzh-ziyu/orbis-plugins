// Emby Orbis plugin (video).
//
// Connects to a self-hosted Emby server the user configures in settings.
// The manifest only declares the default origin https://c2.zdz.plus.
// Any other server (another public HTTPS domain, a LAN address, or http)
// is not declared, so it needs Orbis relaxed network mode (per-plugin
// trust / 信任模式); server() says so explicitly instead of failing
// silently inside the sandbox.
//
// Credential safety:
// - The default server is only a login-time fallback. A non-login call
//   with no settings.server uses the server bound to the stored account
//   session (or the API-key binding) — the address the user already
//   confirmed at login. With neither a filled address nor a bound
//   session it errors (profile reports loggedIn:false) instead of
//   silently connecting to the default, so a token or API key is never
//   sent to an address the user did not confirm.
// - Login shows the effective server address (the one filled in settings,
//   or the default when empty) and credentials are only sent there.
// - An account session is bound to the server it logged in to; changing
//   the server setting invalidates it instead of sending the old token
//   to the new address.
// - An API key is bound to the first server it is used with (only a
//   fingerprint is stored). Changing the address does not send the old
//   key to the new server; logout clears the binding so the user can
//   explicitly re-confirm a new pairing.
// - Media URLs (cover / stream / subtitles) must carry a token in the
//   api_key query parameter (that is Emby's URL scheme); the value is
//   the user's revocable AccessToken whenever account login is used.
//   Server API keys only end up in those URLs in API-key mode, which the
//   login tips warn about. Stream URLs get a finite expiresAt so
//   the host re-resolves instead of caching a token URL forever.
//
// Playback reporting (Playing/Progress/Stopped) is deferred: the host
// contract has no playback-progress callback, so watch state / resume
// points are not synced back to Emby yet.
//
// Emby API used:
//   POST /emby/Users/AuthenticateByName {Username, Pw}
//   GET  /emby/Users/{userId}           (profile verification)
//   GET  /emby/Users/{userId}/Views
//   GET  /emby/Users/{userId}/Items?...  (browse / search / favorites)
//   GET  /emby/Users/{userId}/Items?Ids=&Fields=  (single item, lean;
//        Id validated, falls back to /Users/{userId}/Items/{itemId})
//   GET  /emby/Shows/{seriesId}/Episodes?UserId=&StartIndex=&Limit=
//   POST /emby/Items/{itemId}/PlaybackInfo?UserId=
//   GET  /emby/Videos/{itemId}/stream.{container}?Static=true&api_key=
//   POST|DELETE /emby/Users/{userId}/FavoriteItems/{itemId}
/** @param {import('../../../orbis-connector-starter/sdk/fanfan.d.ts').Host} host */
export default function createPlugin(host) {
  const VERSION = '0.1.18';
  const DEFAULT_SERVER = 'https://c2.zdz.plus';
  const PAGE_SIZE = 24;
  const CHAPTER_PAGE = 200;
  const SESSION_KEY = 'emby.session';
  const DEVICE_ID_KEY = 'emby.deviceId';
  const API_BINDING_KEY = 'emby.apiKeyBinding';
  const API_USER_KEY = 'emby.apiKeyUser';
  const API_KEY_KEY = 'emby.apiKeyLogin'; // login-page API key, bound to its server
  const LOGGED_OUT_KEY = 'emby.loggedOutApiKey'; // fingerprints suppressed at logout
  // Finite stream-URL lifetime: the token itself may live longer, but the
  // host should re-resolve after this instead of caching a token URL.
  const STREAM_TTL_MS = 6 * 60 * 60 * 1000;
  const MAX_SUBTITLES = 20;
  // Local-pagination cache: a full/overshoot result set is kept briefly,
  // bound to server + user + query + credential fingerprint.
  const PAGE_CACHE_TTL_MS = 5 * 60 * 1000;
  const PAGE_CACHE_MAX = 8;
  // Cap continuation requests per page fetch: a server that caps Limit
  // at 1 (or ignores paging) must not amplify one page into hundreds of
  // requests. If the budget runs out before the page/total is filled,
  // the result carries the existing partial/truncated warning instead.
  const MAX_CONTINUATION_REQUESTS = 5;
  const TYPE_WHITELIST = {movie: 'Movie', series: 'Series'};
  // Discover sort keys (filters()) -> Emby SortBy fields, all descending.
  const SORT_WHITELIST = {
    premiere: 'PremiereDate',
    added: 'DateCreated',
    rating: 'CommunityRating',
    year: 'ProductionYear',
  };

  function text(value, max) {
    const s = String(value ?? '').trim();
    return max && s.length > max ? s.slice(0, max) : s;
  }

  function page(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 1 ? Math.min(n, 10000) : 1;
  }

  function badInput(message) {
    return host.error('BAD_INPUT', message);
  }

  // --- server address parsing / trust -------------------------------------

  // The Orbis sandbox is plain ECMAScript: no URL / URLSearchParams
  // globals (contract). Parse http(s) URLs by hand; null when malformed.
  function parseHttpUrl(raw) {
    const match = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]+)([^?#]*)(?:\?([^#]*))?(?:#([\s\S]*))?$/i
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
    if (!hostname || /[\s\\%]/.test(hostname)) return null;
    if (port) {
      const portNum = Number(port);
      if (!Number.isSafeInteger(portNum) || portNum < 1 || portNum > 65535) {
        return null;
      }
      port = String(portNum); // canonical: 0443 is the default port
    }
    const isDefaultPort = (protocol === 'https:' && port === '443')
      || (protocol === 'http:' && port === '80');
    const origin = protocol + '//' + hostname
      + (port && !isDefaultPort ? ':' + port : '');
    return {
      protocol, hostname, port: isDefaultPort ? '' : port,
      username, password,
      pathname: match[3] || '/',
      search: match[4] ? '?' + match[4] : '',
      hash: match[5] ? '#' + match[5] : '',
      origin,
    };
  }

  function queryHas(search, key) {
    return String(search || '').replace(/^\?/, '').split('&')
      .some((pair) => pair.split('=')[0] === key);
  }
  function querySet(search, key, value) {
    const pairs = String(search || '').replace(/^\?/, '').split('&')
      .filter((pair) => pair && pair.split('=')[0] !== key);
    pairs.push(key + '=' + encodeURIComponent(value));
    return '?' + pairs.join('&');
  }
  function queryDelete(search, key) {
    const pairs = String(search || '').replace(/^\?/, '').split('&')
      .filter((pair) => pair && pair.split('=')[0] !== key);
    return pairs.length ? '?' + pairs.join('&') : '';
  }

  function isPrivateHost(hostname) {
    const h = String(hostname || '').toLowerCase()
      .replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!h) return true;
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')
      || h.endsWith('.lan') || h.endsWith('.home') || h.endsWith('.internal')) {
      return true;
    }
    if (h.includes(':')) {
      // IPv6 (URL parsing already normalized integer/hex IPv4 forms).
      if (h === '::1' || h === '::') return true;
      if (/^fe[89ab]/.test(h)) return true; // link-local fe80::/10
      if (/^f[cd]/.test(h)) return true; // unique-local fc00::/7
      const mapped = h.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
      return mapped ? isPrivateHost(mapped[1]) : false;
    }
    // Alternate IPv4 spellings a URL parser may still resolve
    // (single integer / hex / octal / short forms): the hand parser
    // does not normalize them, so recognize them here or a bare
    // 2130706433 (127.0.0.1) looks like a public hostname and gets
    // an https:// default instead of http://.
    const single = h.match(/^(0x[0-9a-f]+|\d+)$/);
    if (single) {
      const n = Number(single[1]);
      if (Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff) {
        return isPrivateHost([n >>> 24, (n >>> 16) & 255,
          (n >>> 8) & 255, n & 255].join('.'));
      }
      return false;
    }
    const quad = h.split('.');
    if (quad.length >= 2 && quad.length <= 4
      && quad.every((p) => /^(0x[0-9a-f]+|\d+)$/.test(p))
      && (quad.length < 4 || quad.some((p) => p.startsWith('0x')
        || /^0\d+$/.test(p)))) {
      const nums = quad.map((p) => (p.startsWith('0x')
        ? parseInt(p, 16)
        : /^0[0-7]+$/.test(p) ? parseInt(p, 8) : Number(p)));
      if (nums.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 255)) {
        return isPrivateHost(nums.concat([0, 0, 0]).slice(0, 4).join('.'));
      }
    }
    const parts = h.split('.');
    if (parts.length === 4 && parts.every((p) => /^\d+$/.test(p))) {
      const [a, b] = parts.map(Number);
      return a === 0 || a === 10 || a === 127
        || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168)
        || (a === 100 && b >= 64 && b <= 127) // CGNAT 100.64/10
        || (a === 198 && (b === 18 || b === 19)) // benchmarking
        || a >= 224; // multicast / reserved
    }
    return false;
  }

  // Parse a raw settings value into a normalized base URL. Throws
  // BAD_INPUT for malformed addresses; does not check trust. An empty
  // value only falls back to the default when allowDefault is set
  // (login and the login/settings UI); other callers must go through
  // configuredServer(), which refuses an unconfigured address.
  function parseServer(rawValue, allowDefault = false) {
    const filled = text(rawValue);
    let raw = filled || (allowDefault ? DEFAULT_SERVER : '');
    if (!raw) throw unconfiguredError();
    if (raw.length > 2048) {
      throw badInput('Emby 服务器地址太长，请检查是否粘贴了多余内容');
    }
    if (/[\s\\\u0000-\u001f\u007f]/.test(raw)) {
      throw badInput(`Emby 服务器地址格式不对：${text(raw, 120)}`);
    }
    if (!/^https?:\/\//i.test(raw)) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
        throw badInput('Emby 服务器地址只支持 http:// 或 https://');
      }
      // Bare host: LAN / IP / .local defaults to http (typical Emby port
      // setup), a public hostname defaults to https.
      const hostPart = raw.split('/')[0].split(':')[0];
      raw = (isPrivateHost(hostPart) ? 'http://' : 'https://') + raw;
    }
    const url = parseHttpUrl(raw);
    if (!url) {
      throw badInput(`Emby 服务器地址格式不对：${text(raw, 120)}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw badInput('Emby 服务器地址只支持 http:// 或 https://');
    }
    if (url.username || url.password) {
      throw badInput('Emby 服务器地址里不能嵌入账号密码，请只填地址本身');
    }
    if (url.search || url.hash) {
      throw badInput('Emby 服务器地址不能带 ?参数 或 #片段，请只填地址本身');
    }
    if (!url.hostname) throw badInput('Emby 服务器地址缺少主机名');
    let path = url.pathname.replace(/\/+$/, '');
    if (/\/emby$/i.test(path)) {
      path = path.slice(0, -'/emby'.length).replace(/\/+$/, '');
    }
    const base = url.origin + path;
    const declared = url.protocol === 'https:'
      && url.hostname.toLowerCase() === 'c2.zdz.plus' && !url.port;
    return {
      base,
      origin: url.origin,
      filled: Boolean(filled),
      isDefault: base === DEFAULT_SERVER,
      declared,
      isPrivate: isPrivateHost(url.hostname),
      isHttp: url.protocol === 'http:',
    };
  }

  function trustWarning(parsed) {
    const parts = [];
    if (!parsed.declared) {
      parts.push(`该地址不在插件声明的域名内（仅声明 ${DEFAULT_SERVER}），`
        + '连接非默认服务器需在插件详情开启信任模式（宽松网络）');
    }
    if (parsed.isHttp) {
      parts.push('http 为明文传输，账号密码与令牌可能被窃听，仅建议在可信局域网使用');
    }
    return parts.join('；');
  }

  function assertTrust(parsed) {
    if (host.runtime?.unrestricted || parsed.declared) return;
    throw host.error('ACCESS_DENIED',
      `无法连接 Emby 服务器 ${parsed.base}：${trustWarning(parsed)}。开启后再试。`);
  }

  function unconfiguredError() {
    const error = host.error('BAD_INPUT',
      '未配置 Emby 服务器地址且没有已登录会话：请先在插件里点登录'
      + `（未填地址时登录默认连接 ${DEFAULT_SERVER}，登录后浏览会自动使用会话绑定的服务器），`
      + '或在插件设置填写服务器地址。未登录时不会自动连接默认服务器，'
      + '以免把令牌或 API 密钥发往未确认的地址');
    error.unconfigured = true;
    return error;
  }

  function settingsOf(input) {
    if (!input || typeof input !== 'object') return null;
    // Contract shape is input.settings; the login form may nest it
    // under values/fields/data/credentials on some hosts.
    for (const layer of [input, input.values, input.fields, input.data,
      input.credentials]) {
      if (layer && typeof layer === 'object'
        && layer.settings && typeof layer.settings === 'object') {
        return layer.settings;
      }
    }
    return null;
  }

  // host.cache (volatile, per-plugin) helpers: best-effort JSON cache
  // that survives plugin re-instantiation, unlike closure memos.
  // Every failure falls back to a live fetch; nothing credential-
  // bearing is stored (callers key by credential fingerprint).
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

  // Server for a non-login call: settings.server must be filled in.
  // No default fallback here, and format/trust problems throw instead
  // of being masked as "not logged in".
  function configuredServer(input) {
    const parsed = parseServer(settingsOf(input)?.server);
    assertTrust(parsed);
    return parsed;
  }

  // Login is the one place an empty address falls back to the default;
  // loginUi shows that effective address before credentials are sent.
  function loginServer(input) {
    const parsed = parseServer(settingsOf(input)?.server, true);
    assertTrust(parsed);
    return parsed;
  }

  // Effective-server description for login/settings UI. Returns null when
  // the host did not pass settings at all (then the UI text explains the
  // rule instead of naming an address).
  function effectiveServerInfo(input) {
    const settings = settingsOf(input);
    if (!settings) return null;
    try {
      const parsed = parseServer(settings.server, true);
      return {...parsed, error: ''};
    } catch (error) {
      return {error: error?.message || '地址格式不对', raw: text(settings.server, 120)};
    }
  }

  // --- storage helpers ------------------------------------------------------

  // Host storage.get may return the stored JSON string or an already
  // parsed object (host-dependent); accept string | object | null.
  async function storageGetJson(key) {
    try {
      const raw = await host.storage?.get(key);
      if (!raw) return null;
      if (typeof raw === 'object') return raw;
      return typeof raw === 'string' ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  async function storageSetJson(key, value) {
    try { await host.storage?.set(key, JSON.stringify(value)); } catch { /* best effort */ }
  }

  async function storageRemove(key) {
    try { await host.storage?.remove(key); } catch { /* best effort */ }
  }

  // Non-cryptographic fingerprint: only used to detect that the configured
  // API key changed, so the key itself is never copied into storage.
  function fingerprint(value) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return `${(hash >>> 0).toString(16)}.${value.length}`;
  }

  let deviceIdMemo = null;
  async function deviceId() {
    if (deviceIdMemo) return deviceIdMemo;
    let stored = null;
    try { stored = await host.storage?.get(DEVICE_ID_KEY); } catch { /* ignore */ }
    if (typeof stored === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(stored)) {
      deviceIdMemo = stored;
      return deviceIdMemo;
    }
    const random = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
      + `-${Math.random().toString(36).slice(2, 12)}`;
    deviceIdMemo = `orbis-${random}`;
    try { await host.storage?.set(DEVICE_ID_KEY, deviceIdMemo); } catch { /* per-run id */ }
    return deviceIdMemo;
  }

  async function clientHeader() {
    return 'MediaBrowser Client="Orbis", Device="Android", '
      + `DeviceId="${await deviceId()}", Version="${VERSION}"`;
  }

  // --- session --------------------------------------------------------------

  let sessionMemo = null;

  async function clearAccountSession() {
    sessionMemo = null;
    await storageRemove(SESSION_KEY);
  }

  async function storedAccountSession() {
    if (sessionMemo) return sessionMemo;
    const raw = await storageGetJson(SESSION_KEY);
    if (raw?.token && raw?.server && raw?.userId) {
      sessionMemo = {
        kind: 'account', server: raw.server, token: raw.token,
        userId: raw.userId, userName: raw.userName || '',
      };
      return sessionMemo;
    }
    return null;
  }

  // API key entered on the login page (0.1.15 removed it from
  // settings; a legacy settings key is still read as fallback).
  let apiKeyMemo = null; // null = not loaded, false = none stored
  async function storedApiKey() {
    if (apiKeyMemo !== null) return apiKeyMemo || null;
    const raw = await storageGetJson(API_KEY_KEY);
    apiKeyMemo = (raw?.apiKey && raw?.server) ? raw : false;
    return apiKeyMemo || null;
  }

  // Logout tombstone for a legacy settings API key: the settings value
  // cannot be deleted from here, so without this the old key was read
  // straight back after logout. Suppress that exact key until it is
  // explicitly re-entered on the login page (or changed in settings).
  let loggedOutPrints = null; // null = not loaded yet
  async function loadLoggedOut() {
    if (loggedOutPrints !== null) return loggedOutPrints;
    const raw = await storageGetJson(LOGGED_OUT_KEY);
    loggedOutPrints = Array.isArray(raw?.prints)
      ? raw.prints.filter((value) => typeof value === 'string') : [];
    return loggedOutPrints;
  }
  async function saveLoggedOut(prints) {
    loggedOutPrints = prints;
    if (prints.length) await storageSetJson(LOGGED_OUT_KEY, {prints});
    else await storageRemove(LOGGED_OUT_KEY);
  }
  async function usableSettingsKey(settings) {
    const key = text(settings?.apiKey);
    if (!key) return '';
    return (await loadLoggedOut()).includes(fingerprint(key)) ? '' : key;
  }

  // Resolve the current session, enforcing server binding:
  // - account session for the current server wins over a configured API
  //   key (media URLs then carry the revocable AccessToken);
  // - account session for a different server is invalidated, never sent
  //   to the new address;
  // - API key bound to a different server is refused, never sent.
  // Returns null when logged out, or {stale:true,...} right after an
  // address change invalidated the account session.
  async function session(input) {
    const settings = settingsOf(input);
    const stored = await storedAccountSession();
    // Empty settings.server (including the host not passing settings at
    // all): fall back to the server bound to the stored account session,
    // or to the API-key binding when the configured key matches it. That
    // address was confirmed at login / first key use, so reusing it does
    // not send credentials anywhere new. Only with no bound session at
    // all is this "unconfigured" — never a silent default connection.
    if (!text(settings?.server)) {
      if (stored) {
        let parsed = null;
        try { parsed = parseServer(stored.server); } catch { parsed = null; }
        if (parsed) {
          assertTrust(parsed);
          return {...stored, server: parsed.base};
        }
      }
      const keyRecord = await storedApiKey();
      const settingsKey = await usableSettingsKey(settings);
      const apiKey = settingsKey || text(keyRecord?.apiKey);
      if (apiKey) {
        // Login-page key carries its bound server; a legacy settings
        // key must match the recorded binding fingerprint.
        const boundServer = settingsKey
          ? (await storageGetJson(API_BINDING_KEY))?.server
          : keyRecord?.server;
        const binding = await storageGetJson(API_BINDING_KEY);
        if (boundServer && (settingsKey
          ? binding?.fingerprint === fingerprint(apiKey) : true)) {
          const parsed = parseServer(boundServer);
          assertTrust(parsed);
          return {
            kind: 'apiKey', server: parsed.base, token: apiKey,
            userId: text(settings?.userId) || text(keyRecord?.userId),
            userName: text(keyRecord?.userName),
            apiKeyFingerprint: fingerprint(apiKey),
          };
        }
      }
      throw unconfiguredError();
    }
    // Format/trust problems throw instead of being mistaken for
    // "not logged in".
    const parsed = configuredServer(input);
    let stale = null;
    if (stored) {
      let storedBase = null;
      try { storedBase = parseServer(stored.server).base; } catch { storedBase = null; }
      if (storedBase === parsed.base) return {...stored, server: parsed.base};
      await clearAccountSession();
      stale = {stale: true, previousServer: stored.server, server: parsed.base};
    }
    const keyRecord = await storedApiKey();
    const settingsKey = await usableSettingsKey(settings);
    const apiKey = settingsKey || text(keyRecord?.apiKey);
    if (apiKey) {
      const fp = fingerprint(apiKey);
      if (!settingsKey && keyRecord?.server
        && keyRecord.server !== parsed.base) {
        throw host.error('AUTH_REQUIRED',
          `服务器地址已变更：API 密钥绑定的是 ${keyRecord.server}，`
          + `未向 ${parsed.base} 发送。确认改用新服务器，`
          + '请先点退出登录清除绑定，再在登录页重新填密钥；'
          + '或把服务器地址改回旧地址。');
      }
      const binding = await storageGetJson(API_BINDING_KEY);
      if (binding?.server && binding.server !== parsed.base
        && binding.fingerprint === fp) {
        throw host.error('AUTH_REQUIRED',
          `服务器地址已变更：API 密钥绑定的是 ${binding.server}，`
          + `为避免把密钥发往未确认的服务器，未向 ${parsed.base} 发送。`
          + '确认要改用新服务器，请先点退出登录清除绑定后再试；'
          + '或把服务器地址改回旧地址。');
      }
      if (!binding || binding.server !== parsed.base || binding.fingerprint !== fp) {
        // First use (including pre-binding existing configs), or a new
        // key entered for this server: record the pairing.
        await storageSetJson(API_BINDING_KEY, {server: parsed.base, fingerprint: fp});
      }
      return {
        kind: 'apiKey', server: parsed.base, token: apiKey,
        userId: text(settings?.userId) || text(keyRecord?.userId),
        userName: text(keyRecord?.userName), apiKeyFingerprint: fp,
      };
    }
    return stale;
  }

  async function requireSession(input, known) {
    const current = known !== undefined ? known : await session(input);
    if (current?.stale) {
      throw host.error('AUTH_REQUIRED',
        `服务器地址已变更（${current.previousServer} → ${current.server}），`
        + '旧登录会话已失效，请重新登录');
    }
    if (!current?.token) {
      let where = current?.server || '';
      if (!where) {
        try { where = configuredServer(input).base; } catch { where = DEFAULT_SERVER; }
      }
      throw host.error('AUTH_REQUIRED',
        `请先登录 Emby（当前服务器 ${where}）：在插件设置确认地址后点登录，`
        + '或在登录页填 API 密钥');
    }
    if (!current.userId) {
      // API-key mode without a user id: first enabled user on the server,
      // cached in storage and bound to that server + key.
      const cached = await storageGetJson(API_USER_KEY);
      if (cached?.userId && cached.server === current.server
        && cached.fingerprint === current.apiKeyFingerprint) {
        current.userId = cached.userId;
        current.userName = cached.userName || '';
        return current;
      }
      const users = await request(input, current, '/emby/Users');
      const first = (Array.isArray(users) ? users : [])
        .find((user) => user?.Id && !user?.Policy?.IsDisabled);
      if (!first) {
        throw host.error('AUTH_REQUIRED',
          `服务器 ${current.server} 上没有可用用户，请在登录页填用户 ID`);
      }
      current.userId = first.Id;
      current.userName = first.Name || '';
      await storageSetJson(API_USER_KEY, {
        server: current.server, fingerprint: current.apiKeyFingerprint,
        userId: current.userId, userName: current.userName,
      });
    }
    return current;
  }

  // --- HTTP -----------------------------------------------------------------

  // Unified NETWORK_ERROR wording, distinguishing why it failed:
  // unreachable (连不上) vs blocked (被拦) vs certificate (证书问题).
  function networkError(base, error, token) {
    let detail = text(error?.message || error, 160);
    if (token) detail = detail.split(token).join('***');
    const lower = detail.toLowerCase();
    const suffix = detail ? `（${detail}）` : '';
    if (/超过大小限制|超出.*限制|响应.*(过大|上限|大小)|too large|maxbytes|size limit|entity too large/i.test(detail)) {
      return host.error('HTTP_ERROR',
        `Emby 返回的数据过大，超过 Orbis 响应大小限制（服务器 ${base}）${suffix}。`
        + '这不是连接问题：该条目元数据异常庞大，插件已精简请求字段，'
        + '仍超限请截图反馈，并注明是哪个条目。');
    }
    if (/cert|ssl|tls|handshake|self[- ]signed|unable to verify|证书/.test(lower)) {
      return host.error('NETWORK_ERROR',
        `无法连接 Emby 服务器 ${base}：证书问题${suffix}。`
        + '请检查服务器 HTTPS 证书是否有效、域名是否与证书一致、系统时间是否正确；'
        + '自签名证书请换受信任证书，或在可信局域网改用 http 并开启信任模式（宽松网络）。');
    }
    if (/blocked|forbidden|cors|mixed content|cleartext|not allowed|permission|denied|undeclared|拦截|被拦|信任模式/.test(lower)) {
      return host.error('NETWORK_ERROR',
        `无法连接 Emby 服务器 ${base}：连接被拦${suffix}。`
        + '非默认域名、局域网或 http 地址需在插件详情开启信任模式（宽松网络）；'
        + '也请检查防火墙、代理或服务器的访问限制。');
    }
    return host.error('NETWORK_ERROR',
      `无法连接 Emby 服务器 ${base}：连不上${suffix}。`
      + '请检查服务器地址与端口、服务器是否在运行、网络与 DNS；'
      + '非默认域名、局域网或 http 地址还需在插件详情开启信任模式（宽松网络）。');
  }

  function retryAfterMsOf(response) {
    const raw = response?.headers?.['retry-after'];
    const cap = 5 * 60 * 1000;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.round(seconds * 1000), cap);
    }
    // Retry-After may also be an HTTP-date.
    const when = Date.parse(String(raw || ''));
    if (Number.isFinite(when) && when > Date.now()) {
      return Math.min(when - Date.now(), cap);
    }
    return null;
  }

  async function request(input, current, path, {method = 'GET', body, authMessage} = {}) {
    // No default fallback: every caller passes the session/login server.
    const base = current?.server;
    if (!base) throw unconfiguredError();
    let response;
    for (let attempt = 0; ; attempt++) {
      try {
        response = await host.request({
          url: base + path,
          method,
          // Host standard response cap is below the sandbox maximum;
          // declare 8 MiB (the default-sandbox ceiling in the SDK) so
          // legitimately large listings are not cut off early. Field
          // trimming below is still the primary size control.
          maxBytes: 8 * 1024 * 1024,
          headers: {
            'Accept': 'application/json',
            'Accept-Language': 'zh-CN,zh;q=0.9',
            'X-Emby-Authorization': await clientHeader(),
            ...(current?.token ? {'X-Emby-Token': current.token} : {}),
            ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
          },
          ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
        });
      } catch (error) {
        // Host-coded failures keep their code (contract ErrorCode):
        // PERMISSION_DENIED / UNSUPPORTED_METHOD is how the default
        // sandbox rejects e.g. DELETE (unfavorite) or an undeclared
        // origin, and masking it as NETWORK_ERROR hides that trust
        // mode is the fix. Message is token-scrubbed either way.
        const coded = ['PERMISSION_DENIED', 'UNSUPPORTED_METHOD',
          'CANCELLED', 'TIMEOUT', 'RATE_LIMITED'];
        if (error?.code && coded.includes(error.code)) {
          let detail = text(error.message || error.code, 200);
          if (current?.token) detail = detail.split(current.token).join('***');
          throw host.error(error.code,
            `Emby 请求被宿主拒绝（服务器 ${base}）：${detail}。`
            + '取消收藏（DELETE）、非默认域名/局域网/http 地址需在插件详情'
            + '开启信任模式（宽松网络）后重试。',
            Number.isFinite(error.retryAfterMs)
              ? {retryAfterMs: error.retryAfterMs} : undefined);
        }
        throw networkError(base, error, current?.token);
      }
      // One polite retry for idempotent GETs on 429/503, bounded by
      // the server's Retry-After (capped) via host.sleep.
      if (method === 'GET' && attempt === 0
        && (response.status === 429 || response.status === 503)
        && typeof host.sleep === 'function') {
        const wait = Math.min(Math.max(retryAfterMsOf(response) || 1000, 250), 3000);
        try { await host.sleep(wait); } catch { /* retry anyway */ }
        continue;
      }
      break;
    }
    if (response.status === 401) {
      if (authMessage) throw host.error('AUTH_REQUIRED', authMessage);
      if (current?.kind === 'apiKey') {
        throw host.error('AUTH_REQUIRED',
          `Emby 拒绝了 API 密钥（服务器 ${base}），请检查密钥是否有效、是否属于这台服务器`);
      }
      if (current?.kind === 'account') await clearAccountSession();
      throw host.error('AUTH_REQUIRED', `Emby 登录已失效（服务器 ${base}），请重新登录`);
    }
    if (response.status === 403) {
      throw host.error('ACCESS_DENIED', authMessage
        ? `${authMessage}（HTTP 403，账号可能被禁用或受限）`
        : `Emby 拒绝访问（服务器 ${base}）`);
    }
    if (response.status === 404) {
      throw host.error('NOT_FOUND', `Emby 上找不到这个内容（服务器 ${base}）`);
    }
    if (response.status === 429) {
      const retryAfterMs = retryAfterMsOf(response);
      throw host.error('RATE_LIMITED',
        `Emby 请求太频繁（服务器 ${base}），稍后再试`,
        retryAfterMs ? {retryAfterMs} : undefined);
    }
    if (response.status < 200 || response.status >= 300) {
      throw host.error('HTTP_ERROR',
        `Emby 请求失败（服务器 ${base}，HTTP ${response.status}）`
        + ([502, 503, 504].includes(response.status)
          ? '，服务器暂时不可用，稍后再试' : ''));
    }
    if (!response.body) return null;
    try {
      return JSON.parse(response.body);
    } catch {
      throw host.error('PARSE_ERROR',
        `Emby 没有返回有效 JSON（服务器 ${base}），请检查服务器地址是否正确`);
    }
  }

  function queryString(params) {
    const parts = [];
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    }
    return parts.length ? '?' + parts.join('&') : '';
  }

  // --- item mapping -----------------------------------------------------------

  function coverUrl(current, item) {
    if (!item?.Id) return undefined;
    const candidates = [
      ['Primary', item.ImageTags?.Primary],
      ['Thumb', item.ImageTags?.Thumb],
      ['Backdrop', Array.isArray(item.BackdropImageTags)
        ? item.BackdropImageTags[0] : undefined],
    ];
    const found = candidates.find(([, tag]) => tag);
    if (!found) return undefined;
    const [kind, tag] = found;
    const wide = kind !== 'Primary' || item.Type === 'Episode';
    return `${current.server}/emby/Items/${encodeURIComponent(item.Id)}/Images/${kind}`
      + queryString({
        fillWidth: wide ? 640 : 400, fillHeight: wide ? 360 : 600,
        quality: 90, tag, api_key: current.token,
      });
  }

  function runtimeText(ticks) {
    const minutes = Math.round(Number(ticks || 0) / 600000000);
    if (!Number.isFinite(minutes) || !minutes) return '';
    return minutes >= 60
      ? `${Math.floor(minutes / 60)}小时${minutes % 60 ? `${minutes % 60}分` : ''}`
      : `${minutes}分钟`;
  }

  function durationMsOf(ticks) {
    const ms = Math.round(Number(ticks) / 10000);
    return Number.isFinite(ms) && ms > 0 && ms <= 48 * 60 * 60 * 1000
      ? ms : 0;
  }

  function toItem(current, item) {
    if (!item?.Id) return null;
    const rating = Number(item.CommunityRating);
    const typeLabel = item.Type === 'Series' ? '剧集'
      : item.Type === 'Movie' ? '电影'
        : item.Type === 'Episode' ? '单集' : '';
    const epLabel = item.Type === 'Episode'
      && Number.isSafeInteger(item.ParentIndexNumber)
      && Number.isSafeInteger(item.IndexNumber)
      ? `S${String(item.ParentIndexNumber).padStart(2, '0')}`
        + `E${String(item.IndexNumber).padStart(2, '0')}` : '';
    const yearNum = Number(item.ProductionYear);
    const year = Number.isSafeInteger(yearNum)
      && yearNum >= 1800 && yearNum <= 2100 ? yearNum : '';
    const ratingOk = Number.isFinite(rating) && rating > 0 && rating <= 10;
    // RecursiveItemCount counts seasons + episodes; subtract the direct
    // children (seasons) when the server reports them.
    let chapterCount;
    if (item.Type === 'Series'
      && Number.isSafeInteger(Number(item.RecursiveItemCount))
      && Number(item.RecursiveItemCount) > 0) {
      const recursive = Number(item.RecursiveItemCount);
      const children = Number(item.ChildCount);
      chapterCount = Number.isSafeInteger(children) && children > 0
        && recursive > children ? recursive - children : recursive;
    }
    const subtitle = [
      item.Type === 'Episode' ? text(item.SeriesName, 80) : '',
      epLabel,
      year,
      typeLabel,
      chapterCount ? `共${chapterCount}集` : '',
      ratingOk ? `★ ${rating.toFixed(1)}` : '',
      runtimeText(item.RunTimeTicks),
    ].filter(Boolean).join(' · ');
    const cover = coverUrl(current, item);
    const tags = [];
    const tagSeen = new Set();
    for (const genre of Array.isArray(item.Genres) ? item.Genres : []) {
      const tag = text(genre, 64);
      if (!tag || tagSeen.has(tag.toLowerCase())) continue;
      tagSeen.add(tag.toLowerCase());
      tags.push(tag);
      if (tags.length >= 12) break;
    }
    const description = text(item.Overview, 500);
    const lastUpdate = text(item.DateLastMediaAdded || item.DateCreated, 64);
    // Optional fields are omitted, never explicit undefined; authors is
    // always an array (detail fills it, lists do not fetch People).
    return {
      id: String(item.Id),
      title: text(item.Name, 200) || '未命名',
      url: `${current.server}/web/index.html#!/item?id=${encodeURIComponent(item.Id)}`,
      authors: [],
      ...(cover ? {cover: {url: cover}} : {}),
      ...(description ? {description} : {}),
      ...(subtitle ? {subtitle: text(subtitle, 160)} : {}),
      ...(typeLabel ? {kind: typeLabel} : {}),
      ...(ratingOk ? {rating} : {}),
      ...(tags.length ? {
        tags,
        tagIds: Object.fromEntries(tags.map((tag) => [tag, tag])),
        metadata: {genre: tags[0], genres: tags},
      } : {}),
      ...(chapterCount
        ? {chapterCount, latestChapter: `共${chapterCount}集`} : {}),
      ...(lastUpdate ? {lastUpdate} : {}),
    };
  }

  // List fields stay lean: no Overview (detail fetches it), no People.
  const ITEM_FIELDS = 'Genres,ProductionYear,CommunityRating,'
    + 'RunTimeTicks,DateCreated,DateLastMediaAdded,RecursiveItemCount,'
    + 'ChildCount,ImageTags,BackdropImageTags,'
    + 'SeriesName,ParentIndexNumber,IndexNumber';

  // Detail adds Overview/PremiereDate only. People is deliberately
  // excluded: Emby has no people-count limit parameter, and a
  // long-running series (e.g. The Simpsons) returns thousands of cast
  // entries, blowing the host response-size cap and making the detail
  // page unopenable. authors stays [] rather than risking that.
  const DETAIL_FIELDS = ITEM_FIELDS + ',Overview,PremiereDate,ProviderIds';

  // --- pagination -----------------------------------------------------------
  //
  // Servers in the wild paginate three ways, and each is handled without
  // skipping or repeating items; `total` (TotalRecordCount) is the
  // authority for whether more pages exist:
  // 1. Limit/StartIndex honored: plain server paging. A short page with
  //    total saying more means Limit was capped, so continuation requests
  //    (StartIndex advanced by what actually arrived) fill the page.
  // 2. Limit ignored on page 1 (returned more than PAGE_SIZE): local
  //    pagination is enabled only from that page-1 detection, and the
  //    returned set is cached (bound to server + user + query +
  //    credential fingerprint, short TTL) for subsequent pages.
  // 3. The returned set is truncated (fewer than total): the cache holds
  //    what arrived, later pages try to extend it with continuation
  //    requests, and if the rest cannot be fetched the result carries a
  //    visible warning instead of silently missing items.
  // A page > 1 with no cache that returns more than a page is verified
  // with a page-1 request before any local slicing, so a tail response
  // (StartIndex honored, Limit ignored) is never mistaken for the full
  // set or vice versa.
  const pageCache = new Map();

  function cacheGet(key) {
    const entry = pageCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      pageCache.delete(key);
      return null;
    }
    return entry;
  }

  function cacheSet(key, entry) {
    entry.expiresAt = Date.now() + PAGE_CACHE_TTL_MS;
    pageCache.delete(key);
    pageCache.set(key, entry);
    while (pageCache.size > PAGE_CACHE_MAX) {
      pageCache.delete(pageCache.keys().next().value);
    }
  }

  function normalizeTotal(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }

  // Drop rows without an id and duplicate ids, preserving order.
  function dedupeRaw(raw) {
    const seen = new Set();
    const rows = [];
    for (const row of Array.isArray(raw) ? raw : []) {
      if (!row?.Id && row?.Id !== 0) continue;
      const id = String(row.Id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      rows.push(row);
    }
    return rows;
  }

  function truncatedWarning(total, reachable) {
    return `服务器共 ${total} 条，但只取到 ${reachable} 条，后续条目未能取全`
      + '（服务器分页返回被截断），已显示取到的部分，请检查服务器或稍后重试。';
  }

  function partialCacheWarning(total, cached) {
    return `服务器共 ${total} 条，一次只返回 ${cached} 条，已缓存这部分；`
      + '继续翻页会尝试补取后续条目，补不到时会明确提示缺项。';
  }

  // Serve one page from a cache entry, extending it with continuation
  // requests when the page reaches past what is cached.
  async function serveFromCache(key, entry, pageNumber, size, fetchPage, attemptsUsed = 0) {
    const offset = (pageNumber - 1) * size;
    let attempts = attemptsUsed;
    while (offset + size > entry.baseOffset + entry.items.length
      && !entry.complete && !entry.exhausted
      && attempts < MAX_CONTINUATION_REQUESTS) {
      attempts++;
      const start = entry.baseOffset + entry.items.length;
      const data = await fetchPage(start, offset + size - start);
      const total = normalizeTotal(data?.total);
      if (total) entry.total = Math.max(entry.total || 0, total);
      const known = new Set(entry.items.map((row) => String(row.Id)));
      const fresh = dedupeRaw(data?.raw)
        .filter((row) => !known.has(String(row.Id)));
      if (!fresh.length) {
        entry.exhausted = true;
        break;
      }
      entry.items.push(...fresh);
      entry.expiresAt = Date.now() + PAGE_CACHE_TTL_MS;
      if (entry.total && entry.baseOffset + entry.items.length >= entry.total) {
        entry.complete = true;
      }
    }
    cacheSet(key, entry);
    const reachable = entry.baseOffset + entry.items.length;
    const slice = entry.items.slice(
      offset - entry.baseOffset, offset - entry.baseOffset + size);
    const hasMore = offset + size < reachable
      || (!entry.complete && !entry.exhausted
        && (entry.total == null || offset + size < entry.total));
    let warning = '';
    if (entry.total && reachable < entry.total) {
      warning = entry.exhausted
        ? truncatedWarning(entry.total, reachable)
        : partialCacheWarning(entry.total, reachable);
    }
    return {
      rawItems: slice,
      nextPage: hasMore ? pageNumber + 1 : null,
      total: entry.total,
      warning,
    };
  }

  async function fetchPaged(key, pageNumber, size, fetchPage) {
    const offset = (pageNumber - 1) * size;
    const cached = cacheGet(key);
    if (cached && cached.baseOffset <= offset) {
      return serveFromCache(key, cached, pageNumber, size, fetchPage);
    }
    const data = await fetchPage(offset, size);
    let total = normalizeTotal(data?.total);
    const raw = dedupeRaw(data?.raw);

    if (raw.length > size) {
      if (pageNumber === 1) {
        // Local pagination is enabled only from this page-1 detection.
        const entry = {
          baseOffset: 0,
          items: raw,
          total: total ? Math.max(total, raw.length) : raw.length,
          complete: !total || raw.length >= total,
          exhausted: false,
        };
        return serveFromCache(key, entry, pageNumber, size, fetchPage);
      }
      // No cache and an overshoot page: verify with a page-1 request.
      const first = await fetchPage(0, size);
      const firstRaw = dedupeRaw(first?.raw);
      const firstTotal = normalizeTotal(first?.total);
      if (firstRaw.length > size) {
        const entry = {
          baseOffset: 0,
          items: firstRaw,
          total: firstTotal || total
            ? Math.max(firstTotal || 0, total || 0, firstRaw.length)
            : firstRaw.length,
          complete: !(firstTotal || total)
            || firstRaw.length >= (firstTotal || total),
          exhausted: false,
        };
        return serveFromCache(key, entry, pageNumber, size, fetchPage);
      }
      // StartIndex honored, Limit ignored: raw is the tail from offset.
      const entry = {
        baseOffset: offset,
        items: raw,
        total: total ? Math.max(total, offset + raw.length) : null,
        complete: Boolean(total) && offset + raw.length >= total,
        exhausted: false,
      };
      return serveFromCache(key, entry, pageNumber, size, fetchPage);
    }

    // Normal or Limit-capped page: fill a short page with continuation
    // requests while total says more exists, advancing StartIndex by
    // what actually arrived so nothing is skipped or repeated.
    const collected = [...raw];
    let exhausted = false;
    let attempts = 0;
    while (collected.length < size && total
      && offset + collected.length < total
      && attempts < MAX_CONTINUATION_REQUESTS) {
      attempts++;
      const more = await fetchPage(
        offset + collected.length, size - collected.length);
      const moreTotal = normalizeTotal(more?.total);
      if (moreTotal) total = Math.max(total, moreTotal);
      const known = new Set(collected.map((row) => String(row.Id)));
      const fresh = dedupeRaw(more?.raw)
        .filter((row) => !known.has(String(row.Id)));
      if (!fresh.length) {
        exhausted = true;
        break;
      }
      collected.push(...fresh);
    }
    if (collected.length > size
      || (collected.length < size && total
        && offset + collected.length < total && !exhausted)) {
      // Overshoot, or continuation budget ran out mid-page: cache the
      // contiguous sequence so the next page continues exactly where
      // this one stopped instead of skipping the gap.
      const entry = {
        baseOffset: offset,
        items: collected,
        total,
        complete: Boolean(total) && offset + collected.length >= total,
        exhausted,
      };
      // Carry the spent budget over so one page fetch never exceeds
      // MAX_CONTINUATION_REQUESTS continuation requests in total.
      return serveFromCache(key, entry, pageNumber, size, fetchPage, attempts);
    }
    const reachable = offset + collected.length;
    let warning = '';
    if (exhausted && total && reachable < total) {
      warning = truncatedWarning(total, reachable);
    }
    return {
      rawItems: collected,
      nextPage: total
        ? (reachable < total && !exhausted ? pageNumber + 1 : null)
        : (collected.length === size ? pageNumber + 1 : null),
      total,
      warning,
    };
  }

  function pageResult(items, paged) {
    return {
      items,
      nextPage: paged.nextPage,
      ...(paged.total ? {total: paged.total} : {}),
      ...(paged.warning ? {message: paged.warning, warning: paged.warning} : {}),
    };
  }

  function dedupeById(rows) {
    const seen = new Set();
    return rows.filter((row) => {
      if (!row || seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    });
  }

  async function listItems(input, extra, {favoriteOnly = false} = {}) {
    const current = await requireSession(input);
    const pageNumber = page(input?.page);
    // JSON key: a SearchTerm/Genres value containing '&' or '='
    // must not collide with a different query's cache entry.
    const cacheKey = JSON.stringify([current.server, current.userId,
      fingerprint(current.token), 'items', PAGE_SIZE,
      Object.keys(extra).sort().map((key) => [key, String(extra[key])])]);
    const paged = await fetchPaged(cacheKey, pageNumber, PAGE_SIZE,
      async (startIndex, limit) => {
        const data = await request(input, current,
          `/emby/Users/${encodeURIComponent(current.userId)}/Items`
          + queryString({
            Recursive: 'true',
            IncludeItemTypes: 'Movie,Series',
            Fields: ITEM_FIELDS,
            ...(favoriteOnly ? {EnableUserData: 'true'} : {}),
            StartIndex: startIndex,
            Limit: limit,
            ...extra,
          }));
        return {raw: data?.Items, total: data?.TotalRecordCount};
      });
    let rawItems = paged.rawItems;
    if (favoriteOnly && rawItems.length
      && rawItems.every((item) => item?.UserData)) {
      // Some servers ignore Filters=IsFavorite (the same class of server
      // that ignores paging/Ids), which would flood the host favorites
      // page with the whole library. When every row carries UserData,
      // trust it over the server filter; a mixed/absent UserData page
      // trusts the server filter instead of dropping unknown rows.
      rawItems = rawItems.filter((item) => item?.UserData?.IsFavorite === true);
    }
    return pageResult(
      dedupeById(rawItems.map((item) => toItem(current, item))), paged);
  }

  function firstFilter(input, key) {
    const value = input?.filter?.[key];
    return Array.isArray(value) ? text(value[0]) : text(value);
  }

  // The host sends FilterValues as Record<string, string[]>; a key that
  // is present with '' (全部） is an explicit choice and must not be
  // confused with the key being absent (use the group default).
  function hasFilter(input, key) {
    const filter = input?.filter;
    return Boolean(filter) && typeof filter === 'object'
      && Object.prototype.hasOwnProperty.call(filter, key)
      && filter[key] !== undefined && filter[key] !== null;
  }

  function typeFilter(input) {
    const raw = firstFilter(input, 'type');
    if (!raw) return '';
    const canonical = TYPE_WHITELIST[raw.toLowerCase()];
    if (!canonical) throw badInput(`不支持的类型筛选：${text(raw, 40)}`);
    return canonical;
  }

  function sortFilter(input) {
    const raw = firstFilter(input, 'sort');
    if (!raw) return '';
    // Unknown sort values (stale host state, older plugin versions)
    // fall back to the default ordering instead of failing the page.
    return SORT_WHITELIST[raw.toLowerCase()] || '';
  }

  // Discover (latest) defaults mirror the filters() group defaults:
  // movies only, newest premiere first. An explicit type '' means
  // 全部 (Movie,Series); an absent type/sort falls back to the default.
  // Search passes discover=false: no movie restriction and name order
  // unless the filter explicitly picks a type/sort.
  function browseExtra(input, discover) {
    const library = firstFilter(input, 'library');
    const type = typeFilter(input);
    const sort = sortFilter(input);
    const extra = {};
    if (library) extra.ParentId = library;
    if (type) {
      extra.IncludeItemTypes = type;
    } else if (hasFilter(input, 'type')) {
      extra.IncludeItemTypes = 'Movie,Series';
    } else if (discover) {
      extra.IncludeItemTypes = 'Movie';
    }
    if (sort) {
      extra.SortBy = sort;
      extra.SortOrder = 'Descending';
    } else if (discover) {
      extra.SortBy = SORT_WHITELIST.premiere;
      extra.SortOrder = 'Descending';
    }
    return extra;
  }

  // Contract shape is {items: {<key>: FilterGroup}} (fanfan.d.ts
  // filters()); returning the groups bare leaves the host category
  // panel empty. Group order: 分类 (libraries) / 类型 / 排序.
  function filterGroups(libraries = {}) {
    return {items: {
      library: {
        title: '分类', default: '', min: 0, max: 1,
        options: {'': '全部', ...libraries},
      },
      type: {
        title: '类型', default: 'Movie', min: 0, max: 1,
        options: {'': '全部', Movie: '电影', Series: '剧集'},
      },
      sort: {
        title: '排序', default: 'premiere', min: 0, max: 1,
        options: {
          premiere: '最近上映', added: '最近入库',
          rating: '评分最高', year: '年份最新',
        },
      },
    }};
  }

  function requireItemId(input, key = 'itemId') {
    const id = text(input?.[key]);
    if (!id) throw badInput('缺少内容 ID');
    if (id.length > 256) throw badInput('内容 ID 不正确');
    return id;
  }

  // Single-item fetch, strategy chain with strict Id validation at
  // every step (the host rejects a detail whose id differs from the
  // requested itemId, and using a wrong item would corrupt chapters /
  // favorite read-back just as badly):
  // 1. List endpoint with Ids + lean Fields. Preferred because
  //    GET /Users/{id}/Items/{itemId} returns the entire item DTO
  //    (People, MediaStreams, Chapters, ...; Fields is a list-endpoint
  //    parameter per Emby's docs), which can exceed the host
  //    response-size cap for cast-heavy series.
  // 2. Some servers ignore Ids (and Limit) without ParentId and return
  //    the first library item instead. If no returned row matches the
  //    requested Id, fall back to the single-item endpoint, still
  //    passing Fields (harmless where ignored) under the declared
  //    8 MiB maxBytes, and validate its Id too.
  // 3. If both return a different item, fail loudly with the ids seen
  //    rather than faking the requested id onto wrong data.
  async function fetchItem(input, current, itemId, fields = DETAIL_FIELDS) {
    const want = String(itemId);
    const matches = (row) => row?.Id !== undefined && row?.Id !== null
      && String(row.Id) === want;
    const data = await request(input, current,
      `/emby/Users/${encodeURIComponent(current.userId)}/Items`
      + queryString({
        Ids: itemId, Fields: fields, EnableUserData: 'true', Limit: 1,
      }));
    const rows = Array.isArray(data?.Items) ? data.Items
      : (data?.Id !== undefined && data?.Id !== null ? [data] : []);
    const hit = rows.find(matches);
    if (hit) return hit;
    const idsReturned = rows[0]?.Id !== undefined && rows[0]?.Id !== null
      ? String(rows[0].Id) : '';
    const single = await request(input, current,
      `/emby/Users/${encodeURIComponent(current.userId)}`
      + `/Items/${encodeURIComponent(itemId)}`
      + queryString({Fields: fields, EnableUserData: 'true', EnableImages: 'false'}));
    const singleRows = Array.isArray(single?.Items) ? single.Items
      : (single?.Id !== undefined && single?.Id !== null ? [single] : []);
    const item = singleRows.find(matches) || singleRows[0];
    if (!item?.Id) {
      throw host.error('NOT_FOUND',
        `Emby 返回了空内容（服务器 ${current.server}），该条目可能已被删除`);
    }
    if (!matches(item)) {
      throw host.error('PARSE_ERROR',
        `Emby 返回了别的条目（服务器 ${current.server}）：请求 ID ${want}，`
        + `Ids 查询返回 ${idsReturned || '空'}，单条目接口返回 ${String(item.Id)}，`
        + '已拒绝使用错位数据，请截图反馈');
    }
    return item;
  }

  // --- plugin surface ---------------------------------------------------------

  const plugin = {
    async settings(input) {
      // Server address only; account/API key live on the login page
      // (legacy settings apiKey/userId are still read as fallback).
      const info = effectiveServerInfo(input);
      const description = info?.error
        ? `地址有问题：${info.raw || info.error}`
        : info?.filled
          ? `当前：${info.base}。非默认地址需信任模式，http 为明文。`
          : `留空登录默认 ${DEFAULT_SERVER}。非默认地址需信任模式。`;
      return {
        items: [
          {
            key: 'server', title: '服务器地址', type: 'text', role: 'baseUrl',
            description,
          },
        ],
      };
    },

    async loginUi(input) {
      const info = effectiveServerInfo(input);
      let tips;
      if (info?.error) {
        tips = `设置中的服务器地址有问题（${info.raw || info.error}），`
          + '请先在设置里修正再登录。';
      } else if (info) {
        const warning = trustWarning(info);
        tips = `将连接 ${info.base}，凭据只发往这个地址。`
          + (warning ? `${warning}。` : '')
          + '账号登录优先；API 密钥会出现在媒体 URL 中，不如账号安全。';
      } else {
        tips = '将连接设置中的服务器地址，未填时为默认 '
          + `${DEFAULT_SERVER}；凭据只发往该地址。`
          + '非默认地址需信任模式，http 为明文。'
          + 'API 密钥会出现在媒体 URL 中，不如账号安全。';
      }
      return {
        fields: [
          {key: 'username', label: '用户名', type: 'text'},
          {key: 'password', label: '密码', type: 'password', secret: true},
          {key: 'apiKey', label: 'API 密钥（可选，代替账号）',
            type: 'password', secret: true},
          {key: 'userId', label: '用户 ID（可选）', type: 'text'},
        ],
        tips,
      };
    },

    async login(input) {
      // Host form shapes vary (see huangguoai 0.1.5): fields may be
      // flat or nested under values/fields/data/credentials/input,
      // possibly with settings alongside. Top level wins.
      const root = (input && typeof input === 'object') ? input : {};
      const layers = [root, root.values, root.fields, root.data,
        root.credentials, root.input]
        .filter((layer) => layer && typeof layer === 'object'
          && !Array.isArray(layer));
      const pick = (...keys) => {
        for (const layer of layers) {
          for (const key of keys) {
            const value = layer[key] ?? layer.settings?.[key];
            if (typeof value === 'string' && value.trim()) return value;
          }
        }
        return '';
      };
      const username = text(pick('username'));
      const password = pick('password');
      const apiKey = text(pick('apiKey'));
      const parsed = loginServer(input);
      const base = parsed.base;
      // A filled API key with no password is a key login even when a
      // username was autofilled; a key with no username is a key
      // login even when a password was autofilled. Only a complete
      // username+password pair takes the account route.
      if (apiKey && (!password || !username)) {
        // API-key login: validate against the server and resolve the
        // user before storing anything.
        const users = await request(input,
          {server: base, kind: 'apiKey', token: apiKey}, '/emby/Users',
          {authMessage: `登录 ${base} 失败：API 密钥无效或不属于这台服务器`});
        const rows = Array.isArray(users) ? users : [];
        const wanted = text(pick('userId'));
        const user = wanted
          ? rows.find((row) => String(row?.Id) === wanted)
          : rows.find((row) => row?.Id && !row?.Policy?.IsDisabled);
        if (!user?.Id) {
          throw host.error('AUTH_REQUIRED', wanted
            ? `服务器 ${base} 上没有用户 ID ${wanted}`
            : `服务器 ${base} 上没有可用用户，请填用户 ID`);
        }
        pageCache.clear();
        await clearAccountSession(); // explicit key login takes over
        await saveLoggedOut([]); // explicit re-entry lifts the tombstone
        apiKeyMemo = {
          server: base, apiKey, userId: user.Id,
          userName: text(user.Name, 100),
        };
        await storageSetJson(API_KEY_KEY, apiKeyMemo);
        await storageSetJson(API_BINDING_KEY,
          {server: base, fingerprint: fingerprint(apiKey)});
        return {
          loggedIn: true, server: base, username: apiKeyMemo.userName,
          message: `已用 API 密钥登录 ${base}（用户 ${apiKeyMemo.userName || user.Id}）`,
        };
      }
      if (!username) throw badInput('请输入 Emby 用户名，或填 API 密钥');
      const data = await request(input, {server: base, kind: 'login'},
        '/emby/Users/AuthenticateByName',
        {method: 'POST', body: {Username: username, Pw: password},
          authMessage: `登录 ${base} 失败：Emby 用户名或密码不对，请核对后重试`});
      if (!data?.AccessToken || !data?.User?.Id) {
        throw host.error('AUTH_REQUIRED',
          `登录 ${base} 失败：Emby 没有返回登录令牌，请检查用户名和密码`);
      }
      pageCache.clear();
      // Account login takes over from any stored login-page API key
      // (mirroring key login clearing the account session):
      // otherwise the key silently resurrects when the account
      // token expires and media URLs carry the server key again.
      // A legacy settings key is tombstoned the same way logout
      // does, since it cannot be deleted from here.
      apiKeyMemo = false;
      await storageRemove(API_KEY_KEY);
      await storageRemove(API_BINDING_KEY);
      await storageRemove(API_USER_KEY);
      const legacyKey = text(settingsOf(input)?.apiKey);
      if (legacyKey) {
        const prints = new Set(await loadLoggedOut());
        prints.add(fingerprint(legacyKey));
        await saveLoggedOut([...prints].slice(-50));
      }
      sessionMemo = {
        kind: 'account',
        server: base,
        token: data.AccessToken,
        userId: data.User.Id,
        userName: text(data.User.Name, 100) || username,
      };
      await storageSetJson(SESSION_KEY, {
        server: base, token: data.AccessToken,
        userId: data.User.Id, userName: sessionMemo.userName,
      });
      return {
        loggedIn: true,
        server: base,
        username: sessionMemo.userName,
        message: `已登录 ${base}（用户 ${sessionMemo.userName}）`,
        session: {token: data.AccessToken},
      };
    },

    async profile(input) {
      // Unconfigured / not logged in returns loggedIn:false (with the
      // configured server when there is one); an unreachable server
      // throws NETWORK_ERROR and config/trust problems throw, so the
      // states are distinguishable and config errors are not masked.
      let current;
      try {
        current = await session(input);
      } catch (error) {
        if (error?.unconfigured) {
          return {
            loggedIn: false,
            message: '未配置 Emby 服务器地址且没有已登录会话：请先点登录'
              + `（未填地址时登录默认连接 ${DEFAULT_SERVER}），或在插件设置填写地址`,
          };
        }
        if (error?.code === 'AUTH_REQUIRED') {
          // API key bound to another server: explicit, not sent anywhere.
          let base = '';
          try { base = configuredServer(input).base; } catch { /* keep empty */ }
          return {
            loggedIn: false,
            ...(base ? {server: base} : {}),
            message: error.message,
          };
        }
        throw error;
      }
      let base = current?.server || '';
      if (!base) {
        try { base = configuredServer(input).base; } catch { base = DEFAULT_SERVER; }
      }
      if (!current) {
        return {
          loggedIn: false,
          server: base,
          message: `未登录 ${base}，请先登录或在登录页填 API 密钥`,
        };
      }
      if (current.stale) {
        return {
          loggedIn: false,
          server: current.server,
          message: `服务器地址已变更（${current.previousServer} → ${current.server}），`
            + '旧登录会话已失效，请重新登录',
        };
      }
      let ready;
      try {
        ready = await requireSession(input, current);
      } catch (error) {
        if (error?.code === 'AUTH_REQUIRED') {
          return {loggedIn: false, server: base, message: error.message};
        }
        throw error;
      }
      try {
        const user = await request(input, ready,
          `/emby/Users/${encodeURIComponent(ready.userId)}`);
        const username = text(user?.Name, 100) || text(ready.userName, 100)
          || 'Emby 用户';
        return {
          loggedIn: true,
          nickname: username,
          username,
          server: ready.server,
          message: `已登录 ${ready.server}（用户 ${username}）`,
        };
      } catch (error) {
        if (error?.code === 'AUTH_REQUIRED') {
          return {
            loggedIn: false,
            server: ready.server,
            message: `Emby 登录已失效（服务器 ${ready.server}），请重新登录`,
          };
        }
        throw error;
      }
    },

    async accountProfile(input) {
      const state = await plugin.profile(input);
      if (!state.loggedIn) return {signedIn: false};
      const displayName = text(state.nickname || state.username, 512);
      return {
        signedIn: true,
        ...(displayName ? {displayName, handle: displayName} : {}),
      };
    },

    async logout(input) {
      await clearAccountSession();
      apiKeyMemo = false;
      await storageRemove(API_KEY_KEY);
      await storageRemove(API_BINDING_KEY);
      await storageRemove(API_USER_KEY);
      pageCache.clear();
      try { await host.cache?.clear(); } catch { /* best effort */ }
      const settingsKey = text(settingsOf(input)?.apiKey);
      if (settingsKey) {
        // Suppress the legacy settings key itself: it cannot be
        // deleted from here and must not resurrect the session.
        const prints = new Set(await loadLoggedOut());
        prints.add(fingerprint(settingsKey));
        await saveLoggedOut([...prints].slice(-50));
      }
      let base = '';
      try { base = parseServer(settingsOf(input)?.server).base; } catch { /* unconfigured */ }
      return {
        loggedIn: false,
        ok: true,
        ...(base ? {server: base} : {}),
        message: settingsKey
          ? '已退出登录；旧版设置里的 API 密钥已被屏蔽，不会再被读到，重新登录时在登录页填密钥即可'
          : '已退出登录',
      };
    },

    async latest(input) {
      // Discover default: 最近上映的电影 (Movie + PremiereDate desc),
      // matching the filters() defaults; explicit filter choices win.
      // Items without a PremiereDate sort last server-side.
      return listItems(input, browseExtra(input, true));
    },

    async search(input) {
      // Tag search (features: tags + tagSearch): toItem emits genre
      // names as tagIds, and the host may call back with field:'tag'
      // and/or tagId instead of a keyword. Route that to Emby's
      // Genres filter; a keyword SearchTerm for a genre name (or an
      // empty query listing the whole library) is wrong. Author
      // search is not declared (no People fetch), so field:'author'
      // falls back to a keyword search rather than failing.
      const tag = text(input?.tagId, 128)
        || (input?.field === 'tag' ? text(input?.query, 128) : '');
      if (tag) {
        return listItems(input, {
          Genres: tag,
          SortBy: 'SortName',
          SortOrder: 'Ascending',
          ...browseExtra(input, false),
        });
      }
      const query = text(input?.query, 200);
      // Author search is not declared and authors are never fetched:
      // an author lookup with no keyword must not dump the library.
      if (input?.field === 'author' && !query) {
        return {items: [], nextPage: null};
      }
      return listItems(input, {
        SearchTerm: query,
        SortBy: 'SortName',
        SortOrder: 'Ascending',
        ...browseExtra(input, false),
      });
    },

    async filters(input) {
      let current;
      try {
        current = await requireSession(input);
      } catch (error) {
        // Not logged in (unconfigured, filled address without a
        // session, or session invalidated by an address change):
        // full static groups with 分类 = 全部 only, so the category
        // panel still renders; nothing connects to any server.
        // Malformed / trust problems throw instead of being masked.
        if (error?.code === 'AUTH_REQUIRED' || error?.unconfigured) {
          return filterGroups();
        }
        throw error;
      }
      // Media-library list changes rarely and filters() runs on every
      // Discover open: cache it in host.cache (5 min, keyed by
      // server + user + credential fingerprint so it can never leak
      // across servers/accounts; cleared on logout). Any cache
      // failure falls back to the live Views request below.
      const viewsKey = 'emby.views.v1.'
        + fingerprint(`${current.server}|${current.userId}|${current.token}`);
      const cachedViews = await hostCacheGetJson(viewsKey);
      if (cachedViews?.libraries
        && typeof cachedViews.libraries === 'object'
        && !Array.isArray(cachedViews.libraries)) {
        const libraries = {};
        for (const [id, name] of Object.entries(cachedViews.libraries)) {
          // Skip overlong ids instead of truncating them into a
          // ParentId that matches nothing.
          if (id && id.length <= 128 && typeof name === 'string' && name) {
            libraries[id] = text(name, 80);
          }
          if (Object.keys(libraries).length >= 64) break;
        }
        return filterGroups(libraries);
      }
      // Unreachable server throws here instead of looking like logged out.
      const views = await request(input, current,
        `/emby/Users/${encodeURIComponent(current.userId)}/Views`);
      const libraries = {};
      for (const view of views?.Items || []) {
        if (view?.Id && String(view.Id).length <= 128 && view?.Name
          && ['movies', 'tvshows', 'mixed'].includes(view.CollectionType || 'mixed')) {
          libraries[String(view.Id)] = text(view.Name, 80);
          if (Object.keys(libraries).length >= 64) break;
        }
      }
      await hostCacheSetJson(viewsKey, {libraries}, 5 * 60 * 1000);
      return filterGroups(libraries);
    },

    async detail(input) {
      const current = await requireSession(input);
      const item = await fetchItem(input, current, requireItemId(input));
      // No People fetch (see DETAIL_FIELDS): authors stays empty so
      // cast-heavy series detail pages always open.
      const authors = [];
      const description = text(item.Overview, 5000);
      // ProviderIds (Imdb/Tmdb/...) as contract externalIds, so the
      // host can match ratings/related across sources. Bounded.
      const externalIds = {};
      if (item.ProviderIds && typeof item.ProviderIds === 'object') {
        for (const [key, value] of Object.entries(item.ProviderIds)) {
          const clean = text(value, 64);
          if (key && clean) externalIds[text(key, 32)] = clean;
          if (Object.keys(externalIds).length >= 8) break;
        }
      }
      return {
        ...toItem(current, item),
        // Detail.description is required by the contract: always a
        // string, even when the server has no Overview.
        description,
        authors,
        ...(Object.keys(externalIds).length ? {externalIds} : {}),
      };
    },

    async chapters(input) {
      const current = await requireSession(input);
      const itemId = requireItemId(input);
      const pageNumber = page(input?.page);
      const item = await fetchItem(input, current, itemId, 'RunTimeTicks');
      if (item.Type !== 'Series') {
        const durationMs = durationMsOf(item.RunTimeTicks);
        return {
          items: [{
            id: String(item.Id),
            title: '正片',
            playable: true,
            ...(durationMs ? {durationMs} : {}),
          }],
          nextPage: null,
        };
      }
      const cacheKey = JSON.stringify([current.server, current.userId,
        fingerprint(current.token), 'episodes', itemId, CHAPTER_PAGE]);
      const paged = await fetchPaged(cacheKey, pageNumber, CHAPTER_PAGE,
        async (startIndex, limit) => {
          const data = await request(input, current,
            `/emby/Shows/${encodeURIComponent(itemId)}/Episodes` + queryString({
              UserId: current.userId,
              Fields: 'PremiereDate,ImageTags,RunTimeTicks,Overview',
              StartIndex: startIndex,
              Limit: limit,
            }));
          return {raw: data?.Items, total: data?.TotalRecordCount};
        });
      const items = dedupeById(paged.rawItems.map((episode) => {
        const season = Number.isSafeInteger(episode.ParentIndexNumber)
          && episode.ParentIndexNumber >= 0 ? episode.ParentIndexNumber : null;
        const number = Number.isSafeInteger(episode.IndexNumber)
          && episode.IndexNumber >= 0 ? episode.IndexNumber : null;
        const label = season != null && number != null
          ? `S${String(season).padStart(2, '0')}E${String(number).padStart(2, '0')} `
          : '';
        const cover = coverUrl(current, episode);
        const synopsis = text(episode.Overview, 300);
        const airDateRaw = text(episode.PremiereDate, 64);
        const airDate = /^\d{4}-\d{2}-\d{2}/.test(airDateRaw)
          ? airDateRaw.slice(0, 10) : airDateRaw;
        const durationMs = durationMsOf(episode.RunTimeTicks);
        return {
          id: String(episode.Id),
          title: text(label + (text(episode.Name) || '未命名'), 200),
          playable: true,
          ...(season != null ? {
            group: season === 0 ? '特别篇' : `第${season}季`,
            seasonNumber: season,
          } : {}),
          ...(number != null ? {episodeNumber: number} : {}),
          ...(airDate ? {airDate} : {}),
          ...(synopsis ? {synopsis} : {}),
          ...(durationMs ? {durationMs} : {}),
          ...(cover ? {cover: {url: cover}} : {}),
        };
      }));
      return pageResult(items, paged);
    },

    async resolve(input) {
      const current = await requireSession(input);
      const itemId = text(input?.chapterId || input?.itemId);
      if (!itemId) throw badInput('缺少内容 ID');
      const data = await request(input, current,
        `/emby/Items/${encodeURIComponent(itemId)}/PlaybackInfo`
        + queryString({UserId: current.userId}),
        {
          method: 'POST',
          body: {
            UserId: current.userId,
            MaxStreamingBitrate: 40000000,
            EnableDirectPlay: true,
            EnableDirectStream: true,
            EnableTranscoding: true,
            DeviceProfile: {
              // Only claim combinations a typical Android player decodes:
              // no avi/wmv/flv containers, no mpeg4, no dts/flac audio.
              DirectPlayProfiles: [{
                Type: 'Video',
                Container: 'mp4,mkv,webm,mov,ts,m2ts',
                VideoCodec: 'h264,hevc,vp9,av1',
                AudioCodec: 'aac,mp3,ac3,eac3,opus,vorbis',
              }],
              TranscodingProfiles: [{
                Type: 'Video', Context: 'Streaming', Protocol: 'hls',
                Container: 'ts', VideoCodec: 'h264', AudioCodec: 'aac',
                MaxAudioChannels: '6',
              }],
              SubtitleProfiles: [
                {Format: 'vtt', Method: 'External'},
                {Format: 'srt', Method: 'External'},
                {Format: 'ass', Method: 'External'},
              ],
            },
          },
        });
      // Proper container -> mime mapping. The host mime whitelist does
      // not include video/x-msvideo (avi) or video/x-ms-wmv (wmv), so
      // those direct sources are ranked after HLS and emitted with a
      // whitelisted fallback mime instead of failing validation.
      const mimeByContainer = {
        mp4: 'video/mp4', m4v: 'video/mp4', mkv: 'video/x-matroska',
        webm: 'video/webm', mov: 'video/quicktime', ts: 'video/mp2t',
        m2ts: 'video/mp2t', mts: 'video/mp2t', flv: 'video/x-flv',
        avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv', asf: 'video/x-ms-asf',
        '3gp': 'video/3gpp', mpg: 'video/mpeg', mpeg: 'video/mpeg',
        ogv: 'video/ogg',
      };
      const hostMimeWhitelist = new Set([
        'video/mp4', 'video/x-flv', 'video/x-matroska', 'video/webm',
        'video/quicktime', 'video/mp2t',
        'application/vnd.apple.mpegurl', 'application/dash+xml',
      ]);
      const expiresAt = Date.now() + STREAM_TTL_MS;
      const ranked = [];
      const subtitles = [];
      const subtitleSeen = new Set();
      for (const source of data?.MediaSources || []) {
        if (!source?.Id) continue;
        const container = text(source.Container).toLowerCase() || 'mp4';
        const properMime = mimeByContainer[container];
        const mimeType = properMime && hostMimeWhitelist.has(properMime)
          ? properMime : 'video/mp4';
        const videoStream = (source.MediaStreams || [])
          .find((stream) => stream?.Type === 'Video');
        const height = Number(videoStream?.Height);
        const bandwidth = Number(source.Bitrate || videoStream?.BitRate);
        const qualityFields = {
          ...(Number.isSafeInteger(height) && height > 0 && height <= 10000
            ? {height, quality: `${height}p`} : {}),
          ...(Number.isFinite(bandwidth) && bandwidth > 0
            ? {bandwidth: Math.min(Math.round(bandwidth), 1000000000)} : {}),
        };
        if (source.SupportsDirectPlay || source.SupportsDirectStream) {
          // Static=true (raw file) only for true DirectPlay; a
          // DirectStream-only source is requested without Static so the
          // server remuxes instead of serving an undecodable file.
          const directPlay = Boolean(source.SupportsDirectPlay);
          ranked.push({
            rank: properMime && hostMimeWhitelist.has(properMime)
              ? (directPlay ? 0 : 1) : 3,
            source: {
              id: `direct-${source.Id}`,
              label: text(`${directPlay ? '直连' : '直串'} ${container.toUpperCase()}`
                + (source.Name ? ` · ${text(source.Name, 80)}` : ''), 120),
              url: `${current.server}/emby/Videos/${encodeURIComponent(itemId)}`
                + `/stream.${encodeURIComponent(container)}` + queryString({
                  ...(directPlay ? {Static: 'true'} : {}),
                  MediaSourceId: source.Id, api_key: current.token,
                }),
              mimeType,
              ...qualityFields,
              expiresAt,
            },
          });
        }
        if (source.TranscodingUrl) {
          const url = transcodingUrl(current, source.TranscodingUrl);
          if (url) {
            ranked.push({
              rank: 2,
              source: {
                id: `hls-${source.Id}`,
                label: '转码 HLS',
                url,
                mimeType: 'application/vnd.apple.mpegurl',
                expiresAt,
              },
            });
          }
        }
        for (const stream of (subtitles.length < MAX_SUBTITLES
          ? (source.MediaStreams || []) : [])) {
          const streamIndex = Number(stream.Index);
          if (stream.Type !== 'Subtitle'
            || !Number.isSafeInteger(streamIndex) || streamIndex < 0) {
            continue;
          }
          // External subtitles only; embedded ones ride the transcode.
          // Legacy responses without either field are treated as external.
          const external = stream.IsExternal === true
            || stream.DeliveryMethod === 'External'
            || (stream.IsExternal === undefined
              && stream.DeliveryMethod === undefined);
          if (!external) continue;
          const language = text(stream.Language, 32) || 'und';
          const label = text(stream.DisplayTitle, 100) || language
            || `字幕 ${streamIndex}`;
          const key = `${language}|${label}|${text(stream.Codec)}`.toLowerCase();
          if (subtitleSeen.has(key)) continue;
          subtitleSeen.add(key);
          subtitles.push({
            url: `${current.server}/emby/Videos/${encodeURIComponent(itemId)}`
              + `/${encodeURIComponent(source.Id)}/Subtitles/${streamIndex}/Stream.vtt`
              + queryString({api_key: current.token}),
            language,
            label: label.slice(0, 100),
            mimeType: 'text/vtt',
          });
          if (subtitles.length >= MAX_SUBTITLES) break;
        }
      }
      const sources = dedupeById(
        ranked.sort((a, b) => a.rank - b.rank).map((entry) => entry.source),
      ).slice(0, 30);
      if (!sources.length) {
        throw host.error('NOT_FOUND',
          `Emby 没有返回可播放的媒体源（服务器 ${current.server}）`);
      }
      const chineseFirst = (sub) => (/^(chi|zho|zh)/i.test(sub.language) ? 0 : 1);
      subtitles.sort((a, b) => chineseFirst(a) - chineseFirst(b));
      return {kind: 'video', sources, subtitles: subtitles.slice(0, MAX_SUBTITLES)};
    },

    async related(input) {
      // Emby Similar endpoint; paged through the same fetchPaged
      // machinery as lists, so Limit-capping / Limit-ignoring
      // servers and nextPage:null termination behave identically.
      const current = await requireSession(input);
      const itemId = requireItemId(input);
      const pageNumber = page(input?.page);
      const cacheKey = JSON.stringify([current.server, current.userId,
        fingerprint(current.token), 'similar', itemId, PAGE_SIZE]);
      let paged;
      try {
        paged = await fetchPaged(cacheKey, pageNumber, PAGE_SIZE,
        async (startIndex, limit) => {
          const data = await request(input, current,
            `/emby/Items/${encodeURIComponent(itemId)}/Similar`
            + queryString({
              UserId: current.userId,
              Fields: ITEM_FIELDS,
              StartIndex: startIndex,
              Limit: limit,
            }));
          return {raw: data?.Items, total: data?.TotalRecordCount};
        });
      } catch (error) {
        // Older servers without the Similar endpoint (or a deleted
        // item) degrade to no recommendations instead of an error
        // block on the detail page.
        if (error?.code === 'NOT_FOUND') return {items: [], nextPage: null};
        throw error;
      }
      const items = dedupeById(paged.rawItems
        // Similar can return Season/BoxSet/Person rows, which have
        // no playable chapter shape here; keep playable types only
        // (rows without a Type are kept, as before).
        .filter((item) => !item?.Type
          || ['Movie', 'Series', 'Episode'].includes(item.Type))
        .map((item) => toItem(current, item))
        .filter((item) => item && item.id !== String(itemId)));
      return pageResult(items, paged);
    },

    async checkUpdate(input) {
      // Lightweight freshness for saved items. Any failure (logged
      // out, unconfigured, unreachable, deleted) means "unknown",
      // reported as {} instead of failing the host's poll.
      try {
        const current = await requireSession(input);
        const item = await fetchItem(input, current, requireItemId(input),
          'RecursiveItemCount,ChildCount,DateLastMediaAdded,DateCreated');
        const mapped = toItem(current, item);
        const parts = [
          mapped?.chapterCount ? `共${mapped.chapterCount}集` : '',
          mapped?.lastUpdate ? `更新 ${String(mapped.lastUpdate).slice(0, 10)}` : '',
        ].filter(Boolean);
        return parts.length ? {update: text(parts.join(' · '), 128)} : {};
      } catch { return {}; }
    },

    async library(input) {
      return listItems(input, {
        Filters: 'IsFavorite',
        IncludeItemTypes: 'Movie,Series,Episode',
        SortBy: 'SortName',
        SortOrder: 'Ascending',
      }, {favoriteOnly: true});
    },

    async addToLibrary(input) {
      return setFavorite(input, true);
    },

    async removeFromLibrary(input) {
      return setFavorite(input, false);
    },
  };
  return plugin;

  // Resolve a server-provided TranscodingUrl. The token is only appended
  // when the URL stays on the configured server origin; a cross-origin
  // URL is returned without a token (and with any embedded api_key
  // stripped) so credentials never leak to a third-party host.
  function transcodingUrl(current, rawUrl) {
    const raw = text(rawUrl);
    if (!raw) return null;
    let url;
    if (/^https?:\/\//i.test(raw)) {
      url = parseHttpUrl(raw);
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
      return null;
    } else {
      const base = parseHttpUrl(current.server);
      if (!base) return null;
      const path = raw.startsWith('/')
        ? (base.pathname && base.pathname !== '/'
          && !raw.startsWith(base.pathname + '/')
          ? base.pathname + raw : raw)
        : `/emby/${raw}`;
      url = parseHttpUrl(base.origin + path);
    }
    if (!url) return null;
    const serverOrigin = parseHttpUrl(current.server)?.origin;
    let search = url.search;
    if (url.origin === serverOrigin) {
      if (!queryHas(search, 'api_key')) {
        search = querySet(search, 'api_key', current.token);
      }
    } else {
      search = queryDelete(search, 'api_key');
    }
    return url.origin + url.pathname + search + url.hash;
  }

  async function setFavorite(input, expected) {
    const current = await requireSession(input);
    const itemId = requireItemId(input);
    await request(input, current,
      `/emby/Users/${encodeURIComponent(current.userId)}`
      + `/FavoriteItems/${encodeURIComponent(itemId)}`,
      {method: expected ? 'POST' : 'DELETE'});
    // Favorite state changed: drop cached list pages so library/latest
    // re-request instead of showing the stale favorite state.
    pageCache.clear();
    // Read back to confirm the sync actually landed. The mismatch flag
    // is a local variable, not a property hung on the host error object
    // (host errors may be frozen or stripped crossing the sandbox).
    let syncMismatch = false;
    try {
      const item = await fetchItem(input, current, itemId, 'RunTimeTicks');
      const actual = item?.UserData?.IsFavorite;
      if (typeof actual === 'boolean' && actual !== expected) {
        syncMismatch = true;
        throw host.error('HTTP_ERROR',
          `Emby 收藏状态未同步（服务器 ${current.server}），请稍后重试`);
      }
    } catch (error) {
      // Only a confirmed state mismatch fails the call; a read-back
      // fetch error (oversize, wrong-item guard, ...) must not report
      // failure for a favorite write that already landed.
      if (syncMismatch) throw error;
      return {
        ok: true,
        message: `${expected ? '已收藏到 Emby' : '已取消 Emby 收藏'}（同步确认失败，可稍后刷新查看）`,
      };
    }
    return {ok: true, message: expected ? '已收藏到 Emby' : '已取消 Emby 收藏'};
  }
}
