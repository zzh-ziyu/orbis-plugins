// Orbis connector for browsing OneDrive and reading txt/epub files.
// Auth (default): web login. loginUi opens onedrive.live.com in the host
// web view and captures the Microsoft session cookies; API calls then go
// to the OneDrive web backend (_api/v2.0, the Graph-shaped internal API
// the web UI uses), same-domain cookie auth first, drive-addressed and
// Badger-token forms as fallbacks. No Entra app registration needed. This is an
// undocumented internal API: shapes are parsed defensively and errors say
// which stage failed. Fallback: your own Microsoft Entra app. Sign in inside the plugin via
// device-code login (loginUi/qrLoginStart/qrLoginPoll); the refresh token
// is persisted in host.storage (memory fallback) and rotated automatically.
// A refresh token pasted in settings still works as a fallback; logout
// clears the stored session and tombstones the unchanged settings token so
// it does not silently log straight back in.
// Scope honesty: the delegated scope is Files.Read over the WHOLE drive.
// rootPath ("起始文件夹") is only a browse starting point, not an
// authorization boundary. As a UX guard the plugin refuses detail/read of
// items whose known own-drive path lies outside rootPath when it is set;
// shared-drive items and items whose path cannot be determined are allowed
// (documented exception, so shared shortcuts keep working).
// Browsing model: folders and txt/epub files are items. latest() walks a
// bounded depth below the starting folder for recent files; a folder's
// chapters recursively collect readable files from subfolders (bounded).
export default function createPlugin(host) {
  const CLOUDS = {
    global: {
      login: 'https://login.microsoftonline.com',
      graph: 'https://graph.microsoft.com',
    },
    // 世纪互联 (21Vianet) sovereign cloud.
    china: {
      login: 'https://login.partner.microsoftonline.cn',
      graph: 'https://microsoftgraph.chinacloudapi.cn',
    },
    usgov: {
      login: 'https://login.microsoftonline.us',
      graph: 'https://graph.microsoft.us',
    },
  };
  const PAGE_SIZE = 30;
  const CHAPTER_PAGE_SIZE = 100;
  const MAX_GRAPH_PAGES = 5; // per folder listing
  const MAX_GRAPH_ITEMS = 1000; // per folder listing
  const MAX_READ_BYTES = 64 * 1024 * 1024;
  const LATEST_MAX_DEPTH = 3;
  const LATEST_MAX_FOLDERS = 40;
  const LATEST_PAGE_BUDGET = 60;
  const LATEST_MAX_ITEMS = 1000;
  const CHAPTER_MAX_DEPTH = 5;
  const CHAPTER_MAX_FOLDERS = 100;
  const CHAPTER_PAGE_BUDGET = 120;
  const CHAPTER_MAX_ITEMS = 3000;
  const SELECT = 'id,name,size,folder,file,lastModifiedDateTime,parentReference,webUrl,remoteItem';
  const READABLE_EXT = /\.(txt|epub)$/i;
  const MIME_FORMAT = {
    'text/plain': 'txt',
    'application/epub+zip': 'epub',
  };
  const SESSION_KEY = 'onedrive.session';
  const WEB_API = 'https://my.microsoftpersonalcontent.com/_api/v2.0';
  const BADGER_TOKEN_URL = 'https://api-badgerp.svc.ms/v1.0/token';
  const BADGER_APP_ID = '1141147648'; // OneDrive web app id (public)
  let badgerMemo = { token: '', expiresAt: 0 };

  // In-flight token refreshes, keyed by client/tenant/cloud + settings
  // token hash + refresh token, so parallel calls share one refresh instead
  // of racing rotations of the refresh token.
  const tokenFlights = new Map();
  // Memory session: authoritative within this process, and the fallback
  // when host.storage is missing or throws (then a restart needs re-login).
  let sessionMemo = null;
  let sessionSaveError = null;
  let cryptoFallback = false;
  let ownDriveCache = { key: '', id: null };
  // Short-TTL memo of recursive walks so paging latest/chapters does not
  // re-walk the tree (up to 60/120 Graph pages) on every page.
  const WALK_CACHE_TTL_MS = 60_000;
  const WALK_CACHE_MAX = 20;
  const walkCache = new Map();

  function makeError(code, message, extra) {
    if (typeof host?.error === 'function') return host.error(code, message, extra);
    return Object.assign(new Error(message), { code, ...(extra || {}) });
  }

  function text(value, max) {
    const s = String(value ?? '').trim();
    return max && s.length > max ? s.slice(0, max) : s;
  }

  // Paste cleanup for ids/tenant: surrounding quotes, {GUID} braces, stray
  // whitespace/commas from copying out of JSON or the Entra portal.
  function cleanPasted(value) {
    let s = String(value ?? '').trim();
    s = s.replace(/^["']+|["',]+$/g, '').trim();
    if (/^\{.*\}$/.test(s)) s = s.slice(1, -1).trim();
    return s.replace(/^["']+|["']+$/g, '').trim();
  }

  // rootPath tolerance: backslashes, duplicate slashes, '.' segments are
  // normalized; '..' pops a segment but may not escape the drive root.
  function normalizeRootPath(raw) {
    const cleaned = cleanPasted(raw).replace(/\\/g, '/');
    if (!cleaned) return '';
    const segments = [];
    for (const part of cleaned.split('/')) {
      const segment = part.trim();
      if (!segment || segment === '.') continue;
      if (segment === '..') {
        if (!segments.length) {
          throw makeError('BAD_INPUT',
            '起始文件夹不能用 .. 跳到 OneDrive 根目录之外，请填写根目录内的文件夹路径');
        }
        segments.pop();
        continue;
      }
      segments.push(segment);
    }
    return segments.join('/');
  }

  function config(input = {}, { requireClient = true } = {}) {
    const settings = input?.settings || {};
    // Settings may not be passed at all (host-dependent) or Client ID may
    // be blank after a device-code login: the stored session carries the
    // binding (clientId/tenant/cloud) confirmed at login, so reuse it
    // instead of demanding the settings again. Explicit settings always
    // win; rootPath/refreshToken/secret only ever come from settings.
    const bound = sessionMemo && !sessionMemo.loggedOut ? sessionMemo : null;
    const clientId = cleanPasted(settings.clientId)
      || cleanPasted(bound?.clientId);
    if (requireClient && !clientId) {
      throw makeError('AUTH_REQUIRED',
        '还没有登录 OneDrive：请在插件里点登录，在网页里登录微软账号后返回浏览' +
        '（无需注册 Entra 应用；填了 Client ID 则改用设备码登录）');
    }
    const tenant = cleanPasted(settings.tenant)
      || cleanPasted(bound?.tenant) || 'common';
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(tenant)) {
      throw makeError('BAD_INPUT',
        '租户填写不正确：填 common、organizations、consumers、租户 ID 或租户域名');
    }
    const cloud = text(settings.cloud) || text(bound?.cloud) || 'global';
    if (!CLOUDS[cloud]) {
      throw makeError('BAD_INPUT', '云环境选择不正确：global、china（世纪互联）或 usgov');
    }
    return {
      webMode: !clientId,
      clientId,
      refreshToken: cleanPasted(settings.refreshToken),
      clientSecret: String(settings.clientSecret || '').trim(),
      rootPath: normalizeRootPath(settings.rootPath),
      tenant,
      cloud,
      loginBase: CLOUDS[cloud].login,
      graphBase: CLOUDS[cloud].graph,
    };
  }

  function pageOf(input) {
    const page = input?.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1) {
      throw makeError('BAD_INPUT', '页码必须从 1 开始');
    }
    return page;
  }

  function form(fields) {
    return Object.entries(fields)
      .filter(([, value]) => value !== undefined && value !== '')
      .map(([key, value]) => encodeURIComponent(key) + '=' + encodeURIComponent(value))
      .join('&');
  }

  function safeCode(value) {
    const code = String(value || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
    return code || 'unknown';
  }

  function retryAfterMs(response) {
    const headers = response?.headers || {};
    const raw = headers['retry-after'] ?? headers['Retry-After'];
    if (raw === undefined || raw === null || raw === '') return undefined;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const when = Date.parse(String(raw));
    if (Number.isFinite(when)) return Math.max(0, when - Date.now());
    return undefined;
  }

  function rateLimited(response, what) {
    const ms = retryAfterMs(response);
    const hint = ms ? `，请约 ${Math.ceil(ms / 1000)} 秒后再试` : '，请稍后再试';
    return makeError('RATE_LIMITED', what + '限流' + hint,
      ms ? { retryAfterMs: ms } : undefined);
  }

  // Single HTTP choke point: transport failures become NETWORK_ERROR
  // everywhere (graph, token, device-code) instead of leaking raw throws.
  async function request(options) {
    let response;
    try {
      response = await host.request(options);
    } catch (error) {
      if (error?.code === 'NETWORK_ERROR') throw error;
      throw makeError('NETWORK_ERROR',
        '网络请求失败：请检查网络连接后重试（' +
        text(error?.message || error || 'unknown', 80) + '）');
    }
    if (!response || typeof response !== 'object') {
      throw makeError('NETWORK_ERROR', '网络请求没有返回有效响应，请稍后重试');
    }
    return {
      status: Number(response.status) || 0,
      headers: response.headers || {},
      body: typeof response.body === 'string'
        ? response.body
        : (response.body == null ? '' : JSON.stringify(response.body)),
    };
  }

  function parseJson(body) {
    try {
      const data = JSON.parse(body);
      return data && typeof data === 'object' ? data : null;
    } catch { return null; }
  }

  // --- session storage (storage + memo, both optional-host safe) -----------

  async function loadSession() {
    if (sessionMemo) return sessionMemo;
    try {
      if (typeof host.storage?.get !== 'function') return null;
      const raw = await host.storage.get(SESSION_KEY);
      // Hosts differ: storage.get may return the stored string or an
      // already-parsed object (or null). Accept both.
      const parsed = typeof raw === 'string'
        ? (raw ? JSON.parse(raw) : null)
        : (raw && typeof raw === 'object' ? raw : null);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        sessionMemo = parsed;
        return parsed;
      }
      return null;
    } catch { return null; }
  }

  // Returns true when persisted. The memo always holds the session so the
  // plugin keeps working in-process; failure is surfaced, not swallowed.
  async function saveSession(session) {
    sessionMemo = session;
    if (typeof host.storage?.set !== 'function') {
      sessionSaveError = '宿主未提供 storage，会话仅保存在内存，重启后需重新登录';
      return false;
    }
    try {
      await host.storage.set(SESSION_KEY, JSON.stringify(session));
      sessionSaveError = null;
      return true;
    } catch (error) {
      sessionSaveError = '会话保存失败（' +
        text(error?.message || error || 'storage unavailable', 80) +
        '），下次打开可能需重新登录';
      return false;
    }
  }

  async function clearSession(tombstone) {
    sessionMemo = tombstone || null;
    tokenFlights.clear();
    walkCache.clear();
    ownDriveCache = { key: '', id: null };
    try {
      if (tombstone && typeof host.storage?.set === 'function') {
        await host.storage.set(SESSION_KEY, JSON.stringify(tombstone));
        sessionSaveError = null;
        return true;
      }
      if (typeof host.storage?.remove === 'function') {
        await host.storage.remove(SESSION_KEY);
        if (tombstone) {
          sessionSaveError =
            '宿主 storage 不支持写入，退出状态仅在本次运行内有效，重启后设置里的令牌可能恢复登录';
          return false;
        }
        sessionSaveError = null;
        return true;
      }
      if (typeof host.storage?.set === 'function') {
        await host.storage.set(SESSION_KEY, '');
        sessionSaveError = null;
        return true;
      }
      sessionSaveError = '宿主未提供 storage，退出仅在本次运行内有效';
      return false;
    } catch (error) {
      sessionSaveError = '清除会话失败（' +
        text(error?.message || error || 'storage unavailable', 80) + '）';
      return false;
    }
  }

  function warnings() {
    const list = [];
    if (sessionSaveError) list.push(sessionSaveError);
    if (cryptoFallback) {
      list.push('宿主未提供 crypto，已用本地指纹检测令牌变化（不影响登录）');
    }
    return list;
  }

  // Change-detection fingerprint for the settings token. host.crypto is
  // preferred; without it a non-cryptographic hash still detects edits, so
  // the plugin degrades instead of failing outright.
  function fingerprint(value) {
    const s = String(value ?? '');
    let h1 = 0x811c9dc5;
    let h2 = 5381;
    for (let i = 0; i < s.length; i++) {
      h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0;
      h2 = ((Math.imul(h2, 33) ^ s.charCodeAt(i)) >>> 0);
    }
    return 'fnv:' + h1.toString(16) + '.' + h2.toString(16) + '.' + s.length;
  }

  async function settingsTokenHash(cfg, legacy = false) {
    // Legacy (pre-tenant/cloud) material was [clientId, refreshToken];
    // sessions stored by older versions carry that hash and must still
    // match, or the rotated refresh token would be discarded in favour
    // of the stale settings token (upgrade = logged out).
    const material = (legacy
      ? [cfg.clientId, cfg.refreshToken]
      : [cfg.clientId, cfg.tenant, cfg.cloud, cfg.refreshToken]).join('\u0000');
    try {
      if (typeof host.crypto?.sha256 !== 'function') throw new Error('no crypto');
      return (await host.crypto.sha256(material, 'hex')).slice(0, 16);
    } catch {
      cryptoFallback = true;
      return fingerprint(material);
    }
  }

  // Resolve the current settings-token hash against a stored session.
  // Returns { hash, matches }: matches is true when the stored hash is
  // the current hash OR the legacy hash; a legacy match is migrated in
  // place to the current hash so later reads take the fast path.
  async function resolveSettingsHash(cfg, stored) {
    const hash = await settingsTokenHash(cfg);
    if (!stored?.settingsTokenHash || stored.settingsTokenHash === hash) {
      return { hash, matches: stored?.settingsTokenHash === hash };
    }
    const legacy = await settingsTokenHash(cfg, true);
    if (stored.settingsTokenHash !== legacy) return { hash, matches: false };
    stored.settingsTokenHash = hash;
    await saveSession(stored);
    return { hash, matches: true };
  }

  function sessionMatchesCfg(session, cfg) {
    return Boolean(session) && !session.loggedOut &&
      session.clientId === cfg.clientId &&
      (session.tenant || 'common') === cfg.tenant &&
      (session.cloud || 'global') === cfg.cloud;
  }

  // --- account identity ------------------------------------------------------

  function accountOf(me) {
    if (!me || typeof me !== 'object' || Array.isArray(me)) return null;
    const account = {
      id: text(me.id, 128),
      displayName: text(me.displayName, 120),
      userPrincipalName: text(me.userPrincipalName, 160),
      mail: text(me.mail, 160),
    };
    return (account.id || account.displayName ||
      account.userPrincipalName || account.mail) ? account : null;
  }

  function accountKey(account) {
    if (!account) return '';
    return (account.id || account.userPrincipalName || account.mail ||
      account.displayName || '').toLowerCase();
  }

  function accountLabel(account) {
    if (!account) return '';
    const name = account.displayName || account.userPrincipalName ||
      account.mail || 'OneDrive 账号';
    const login = account.userPrincipalName || account.mail;
    return login && login !== name ? `${name}（${login}）` : name;
  }

  // Best effort: identity is for display/switch detection, never a reason
  // to fail a login or refresh that otherwise succeeded.
  async function fetchAccount(cfg, accessToken) {
    try {
      const response = await request({
        url: cfg.graphBase + '/v1.0/me?$select=id,displayName,userPrincipalName,mail',
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: 'Bearer ' + accessToken },
      });
      if (response.status < 200 || response.status >= 300) return null;
      return accountOf(parseJson(response.body));
    } catch { return null; }
  }

  // --- token handling --------------------------------------------------------

  function tokenError(response, data) {
    if (response.status === 429) return rateLimited(response, '微软登录接口');
    const code = safeCode(data?.error);
    if (code === 'invalid_grant' || code === 'interaction_required' ||
        code === 'consent_required') {
      return makeError('AUTH_REQUIRED', '微软授权已失效：请在插件里重新点登录授权');
    }
    if (code === 'invalid_client' || code === 'unauthorized_client') {
      return makeError('AUTH_REQUIRED',
        '微软拒绝了应用凭据（' + code + '）：检查 Client ID、Client Secret、租户与公共客户端流设置');
    }
    // Safe summary only: status + machine error code, never token material
    // or the free-text error_description.
    return makeError('HTTP_ERROR',
      '微软令牌接口暂不可用（HTTP ' + response.status + '，' + code + '），请稍后重试');
  }

  async function refreshAccessToken(cfg, hash, refreshToken, account) {
    const response = await request({
      url: `${cfg.loginBase}/${encodeURIComponent(cfg.tenant)}/oauth2/v2.0/token`,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form({
        client_id: cfg.clientId,
        // Confidential clients: the secret from settings rides along on
        // refresh and device-code poll, as the settings copy promises.
        client_secret: cfg.clientSecret || undefined,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        scope: 'Files.Read offline_access User.Read',
      }),
    });
    const data = parseJson(response.body);
    if (response.status < 200 || response.status >= 300 || !data?.access_token) {
      throw tokenError(response, data);
    }
    await saveSession({
      clientId: cfg.clientId,
      tenant: cfg.tenant,
      cloud: cfg.cloud,
      settingsTokenHash: hash,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || refreshToken,
      expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
      ...(account ? { account } : {}),
    });
    return data.access_token;
  }

  async function accessToken(input, forceRefresh = false) {
    const stored = await loadSession();
    const cfg = config(input);
    const { hash, matches: hashMatches } = await resolveSettingsHash(cfg, stored);
    if (stored?.loggedOut) {
      const sameBinding = stored.clientId === cfg.clientId &&
        (stored.tenant || 'common') === cfg.tenant &&
        (stored.cloud || 'global') === cfg.cloud;
      if (sameBinding && hashMatches) {
        throw makeError('AUTH_REQUIRED',
          '已退出登录：设置里仍填有刷新令牌，未自动恢复登录；' +
          '重新点登录授权，或删掉/更换设置里的刷新令牌');
      }
      // Settings changed since logout: the tombstone is stale.
      await clearSession(null);
    }
    const sameBinding = sessionMatchesCfg(stored, cfg);
    const settingsReplaced = Boolean(cfg.refreshToken) && !hashMatches;
    if (!forceRefresh && sameBinding && !settingsReplaced &&
        stored.accessToken && stored.expiresAt > Date.now() + 60_000) {
      return stored.accessToken;
    }
    const refreshToken = settingsReplaced
      ? cfg.refreshToken
      : (sameBinding && stored.refreshToken) || cfg.refreshToken;
    if (!refreshToken) {
      throw makeError('AUTH_REQUIRED',
        '还没有登录 OneDrive：请在插件里点登录，按提示输入设备代码授权');
    }
    // Carry the known account only when the session binding is unchanged;
    // a replaced settings token may belong to a different account.
    const account = sameBinding && !settingsReplaced ? stored.account : null;
    const key = [cfg.clientId, cfg.tenant, cfg.cloud, hash, refreshToken].join('\u0000');
    let flight = tokenFlights.get(key);
    if (!flight) {
      flight = refreshAccessToken(cfg, hash, refreshToken, account)
        .finally(() => { if (tokenFlights.get(key) === flight) tokenFlights.delete(key); });
      tokenFlights.set(key, flight);
    }
    return flight;
  }

  // --- Graph -----------------------------------------------------------------

  function graphError(response) {
    const data = parseJson(response.body);
    const code = safeCode(data?.error?.code);
    if (response.status === 401 || code === 'unauthenticated') {
      return makeError('AUTH_REQUIRED', 'OneDrive 授权被拒绝，请重新登录获取刷新令牌');
    }
    if (response.status === 403) {
      if (code === 'accessDenied' || code === 'notAllowed') {
        return makeError('ACCESS_DENIED',
          'OneDrive 拒绝访问（' + code + '）：该项目可能未共享给你，或应用缺少 Files.Read 权限');
      }
      if (code === 'malwareDetected') {
        return makeError('ACCESS_DENIED', 'OneDrive 已拦截该文件（malwareDetected，疑似恶意文件）');
      }
      if (code === 'quotaLimitReached') {
        return makeError('ACCESS_DENIED', 'OneDrive 存储配额已满（quotaLimitReached）');
      }
      return makeError('ACCESS_DENIED', 'OneDrive 拒绝访问（HTTP 403，' + code + '）');
    }
    if (response.status === 404) {
      return makeError('NOT_FOUND', '文件或文件夹不存在，路径可能已变化');
    }
    if (response.status === 429) return rateLimited(response, '微软接口');
    if (response.status === 400) {
      return makeError('BAD_INPUT',
        'OneDrive 拒绝了请求（HTTP 400' + (code !== 'unknown' ? '，' + code : '') +
        '）：请检查起始文件夹路径或搜索词');
    }
    return makeError('HTTP_ERROR',
      'OneDrive 暂不可用（HTTP ' + response.status +
      (code !== 'unknown' ? '，' + code : '') + '）');
  }


  // --- web-login transport -------------------------------------------------
  // 0.2.4 assumed the Badger token was bound to the signed-in account; it
  // is not: api-badgerp.svc.ms mints an ANONYMOUS session token (public
  // sources + anonymous reproduction: Badger + /drive/root/children =
  // HTTP 500 generalException, exactly the on-device failure). Badger only
  // authorizes share-link redemption. The account session lives in the
  // captured live.com cookies, so requests are tried in this order:
  //   1. same-domain cookie API: onedrive.live.com/_api/v2.0/... (the host
  //      cookie jar sends the login cookies; anonymous = 403 accessDenied)
  //   2. drive-addressed API: parse cid/driveId from the signed-in page,
  //      then /drives/{cid}/items/... on both hosts with Badger +
  //      Prefer: autoredeem (the shape the web UI itself uses)
  //   3. legacy Badger /drive/... on my.microsoftpersonalcontent.com
  // The first strategy that succeeds is memoised; failures carry the stage
  // name so a screenshot identifies which step broke.
  let webDriveMemo = { id: '', expiresAt: 0 };
  let webStrategyMemo = '';

  async function badgerToken(force = false) {
    if (!force && badgerMemo.token && badgerMemo.expiresAt > Date.now() + 30_000) {
      return badgerMemo.token;
    }
    const response = await request({
      url: BADGER_TOKEN_URL,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        AppId: BADGER_APP_ID,
        Origin: 'https://onedrive.live.com',
        Referer: 'https://onedrive.live.com/',
      },
      body: JSON.stringify({ appId: BADGER_APP_ID }),
    });
    const data = parseJson(response.body);
    const token = text(data?.token);
    if (response.status < 200 || response.status >= 300 || !token) {
      throw makeError('AUTH_REQUIRED',
        '网页登录第 1 步（换令牌）失败（HTTP ' + response.status +
        '）：请在插件里点登录，在网页里登录微软账号后返回再试');
    }
    badgerMemo = { token, expiresAt: Date.now() + 10 * 60_000 };
    return token;
  }

  // Pull the signed-in OneDrive page with the captured cookies and extract
  // the account drive id (cid). Returns '' when the page is a sign-in page
  // or carries no recognisable id; never throws for shape reasons.
  async function webDriveId() {
    if (webDriveMemo.id && webDriveMemo.expiresAt > Date.now()) {
      return webDriveMemo.id;
    }
    let body = '';
    try {
      const response = await request({
        url: 'https://onedrive.live.com/',
        method: 'GET',
        headers: { Accept: 'text/html', Referer: 'https://onedrive.live.com/' },
      });
      if (response.status >= 200 && response.status < 300) body = response.body;
    } catch { /* page probe is advisory; other strategies still run */ }
    const match = body.match(/userhexcid["']?\s*[:=]\s*["']([0-9a-fA-F]{8,32})["']/)
      || body.match(/["']cid["']\s*:\s*["']([0-9a-fA-F]{8,32})["']/)
      || body.match(/[?&]cid=([0-9a-fA-F]{8,32})\b/)
      || body.match(/["']driveId["']\s*:\s*["']([0-9a-fA-F]{8,32})["']/);
    const id = match ? match[1].toUpperCase() : '';
    if (id) webDriveMemo = { id, expiresAt: Date.now() + 10 * 60_000 };
    return id;
  }

  function webStageError(stage, response) {
    const data = parseJson(response.body);
    const code = safeCode(data?.error?.code || data?.error?.innerError?.code);
    const detail = 'HTTP ' + response.status +
      (code !== 'unknown' ? '，' + code : '');
    if (response.status === 401 || response.status === 403) {
      return makeError('AUTH_REQUIRED',
        '网页登录第 ' + stage + ' 步未通过（' + detail +
        '）：请在插件里点登录，在网页里登录微软账号，看到 OneDrive 文件列表后返回再试');
    }
    if (response.status === 404) {
      return makeError('NOT_FOUND', '文件或文件夹不存在，路径可能已变化（第 ' + stage + ' 步，' + detail + '）');
    }
    if (response.status === 429) return rateLimited(response, '微软接口');
    if (response.status === 400) {
      return makeError('BAD_INPUT',
        'OneDrive 拒绝了请求（第 ' + stage + ' 步，' + detail +
        '）：请检查起始文件夹路径或搜索词');
    }
    return makeError('HTTP_ERROR',
      'OneDrive 网页接口第 ' + stage + ' 步暂不可用（' + detail +
      '），接口形状可能已变化，请截图反馈');
  }

  function webPath(path) {
    let p = path;
    if (p.startsWith('/me/drive')) p = '/drive' + p.slice('/me/drive'.length);
    // The web backend rejects Graph's field list; select=* is what the
    // web UI itself sends, and yields @content.downloadUrl for read().
    p = p.replace(/\$select=[^&]*/g, 'select=*');
    return p;
  }

  // /drive/... -> /drives/{cid}/items/... (web UI addressing).
  function webDrivePath(path, driveId) {
    let p = webPath(path);
    if (p === '/drive' || p.startsWith('/drive?')) {
      return '/drives/' + driveId + p.slice('/drive'.length);
    }
    p = p.replace(/^\/drive\/root(?=[/?:]|$)/, '/drives/' + driveId + '/items/root');
    p = p.replace(/^\/drive\/items\//, '/drives/' + driveId + '/items/');
    return p;
  }

  async function webGraph(path) {
    const stored = await loadSession();
    if (stored?.loggedOut && stored.webMode) {
      throw makeError('AUTH_REQUIRED',
        '已退出登录：请在插件里点登录，在网页里重新登录微软账号');
    }
    if (/^https:\/\//i.test(path)) {
      if (!path.startsWith('https://my.microsoftpersonalcontent.com/') &&
          !path.startsWith('https://onedrive.live.com/')) {
        throw makeError('SOURCE_ERROR', 'OneDrive 返回了未声明域名的分页地址，已拒绝跟随');
      }
      return webFetch([{ stage: '分页', url: path, auth: 'badger' }]);
    }
    if (/^\/me(\?|$)/.test(path)) {
      // No /me on the web backend: synthesize from the drive owner.
      const drive = await webGraph('/drive?select=id,owner');
      const user = drive?.owner?.user || {};
      return {
        id: text(user.id),
        displayName: text(user.displayName),
        userPrincipalName: text(user.email || user.userPrincipalName),
        mail: text(user.email),
      };
    }
    const driveId = await webDriveId();
    const candidates = [
      { key: 'cookie', stage: '2（同域接口）',
        url: 'https://onedrive.live.com/_api/v2.0' + webPath(path), auth: 'cookie' },
    ];
    if (driveId) {
      candidates.push(
        { key: 'drive-cookie', stage: '3（按驱动器接口）',
          url: 'https://onedrive.live.com/_api/v2.0' + webDrivePath(path, driveId),
          auth: 'cookie' },
        { key: 'drive-badger', stage: '3（按驱动器接口）',
          url: WEB_API + webDrivePath(path, driveId), auth: 'badger' },
      );
    }
    candidates.push(
      { key: 'badger', stage: '4（令牌接口）', url: WEB_API + webPath(path), auth: 'badger' },
    );
    // Winning strategy first on later calls.
    candidates.sort((a, b) =>
      (b.key === webStrategyMemo) - (a.key === webStrategyMemo));
    return webFetch(candidates);
  }

  async function webFetch(candidates) {
    let lastError = null;
    const failures = [];
    for (const candidate of candidates) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const headers = {
          Accept: 'application/json',
          Prefer: 'autoredeem',
          Referer: 'https://onedrive.live.com/',
        };
        if (candidate.auth === 'badger') {
          headers.Authorization = 'Badger ' + await badgerToken(attempt === 1);
        }
        const response = await request({ url: candidate.url, method: 'GET', headers });
        if (response.status >= 200 && response.status < 300) {
          const data = parseJson(response.body);
          if (data === null && response.body.trim() !== 'null') {
            lastError = makeError('PARSE_ERROR',
              'OneDrive 网页接口第 ' + candidate.stage +
              ' 步没有返回有效 JSON，接口形状可能已变化，请截图反馈');
            break;
          }
          if (candidate.key) webStrategyMemo = candidate.key;
          return data;
        }
        // Search endpoint shape varies by backend generation: retry the
        // legacy view.search form once before moving on.
        const searchMatch = candidate.url.match(/^(.*\/root)\/search\(q='(.*)'\)(\?.*)?$/);
        if (searchMatch && [400, 404].includes(response.status) && attempt === 0) {
          candidate.url = candidate.url.replace(/\/search\(q='.*'\)(\?.*)?$/,
            '/view.search?q=' + searchMatch[2]);
          continue;
        }
        if ((response.status === 401 || response.status === 403) &&
            candidate.auth === 'badger' && attempt === 0) continue;
        lastError = webStageError(candidate.stage, response);
        const errData = parseJson(response.body);
        failures.push('第 ' + candidate.stage + ' 步 HTTP ' + response.status +
          ' ' + safeCode(errData?.error?.code));
        break;
      }
      // A definitive client error (bad path/search) will not heal by
      // switching strategy; auth/server failures fall through.
      if (lastError && ['BAD_INPUT', 'NOT_FOUND', 'RATE_LIMITED'].includes(lastError.code)) {
        throw lastError;
      }
    }
    if (failures.length > 1) {
      const summary = '（' + failures.join('；') + '）';
      if (failures.some((f) => /HTTP 40[13] /.test(f))) {
        throw makeError('AUTH_REQUIRED',
          '网页登录未通过' + summary +
          '：请在插件里点登录，在网页里登录微软账号，看到 OneDrive 文件列表后返回再试');
      }
      throw makeError('HTTP_ERROR',
        'OneDrive 网页接口暂不可用' + summary + '，接口形状可能已变化，请截图反馈');
    }
    throw lastError || makeError('AUTH_REQUIRED', '网页登录已失效，请重新登录');
  }

  // path is a Graph-relative path, or an absolute @odata.nextLink which must
  // stay on the declared Graph origin for the configured cloud. Without a
  // Client ID the same paths are served by the web-login backend instead.
  async function graph(input, path) {
    await loadSession();
    const cfg = config(input, { requireClient: false });
    if (cfg.webMode) return webGraph(path);
    const graphRoot = cfg.graphBase + '/v1.0';
    let url;
    if (/^https:\/\//i.test(path)) {
      if (!path.startsWith(graphRoot + '/')) {
        throw makeError('SOURCE_ERROR', 'OneDrive 返回了未声明域名的分页地址，已拒绝跟随');
      }
      url = path;
    } else {
      url = graphRoot + path;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await accessToken(input, attempt === 1);
      const response = await request({
        url,
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: 'Bearer ' + token },
      });
      if (response.status === 401 && attempt === 0) continue;
      if (response.status < 200 || response.status >= 300) throw graphError(response);
      const data = parseJson(response.body);
      if (data === null && response.body.trim() !== 'null') {
        throw makeError('PARSE_ERROR', '微软接口没有返回有效 JSON');
      }
      return data; // may be null (top-level JSON null): callers degrade
    }
    throw makeError('AUTH_REQUIRED', 'OneDrive 授权已失效');
  }

  function encodePath(path) {
    return String(path).split('/').map(encodeURIComponent).join('/');
  }

  // Item references: plain ids address /me/drive; a driveId (shared drive,
  // or enterprise drives) addresses /drives/{driveId}/items/{id} so shared
  // results stay reachable instead of 404ing under /me/drive.
  function refOf(item) {
    return { id: item._targetId || item.id, driveId: item._driveId || '' };
  }

  function itemPath(ref) {
    return ref.driveId
      ? `/drives/${encodeURIComponent(ref.driveId)}/items/${encodeURIComponent(ref.id)}`
      : `/me/drive/items/${encodeURIComponent(ref.id)}`;
  }

  function childrenPath(input, ref) {
    if (ref) return `${itemPath(ref)}/children?$select=${SELECT}&$top=200`;
    const { rootPath } = config(input, { requireClient: false });
    return rootPath
      ? `/me/drive/root:/${encodePath(rootPath)}:/children?$select=${SELECT}&$top=200`
      : `/me/drive/root/children?$select=${SELECT}&$top=200`;
  }

  // Shared/shortcut entries carry the real facets under remoteItem; fold
  // them in so such entries map like ordinary ones instead of disappearing.
  // The shortcut's own parent (its location in my drive) is kept separately
  // for path/boundary checks; the remote target id+driveId is kept for
  // addressing when Graph provides it.
  function normalizeItem(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const remote = item.remoteItem && typeof item.remoteItem === 'object' &&
      !Array.isArray(item.remoteItem) ? item.remoteItem : null;
    const localParent = item.parentReference && typeof item.parentReference === 'object'
      ? item.parentReference : null;
    const remoteParent = remote?.parentReference &&
      typeof remote.parentReference === 'object' ? remote.parentReference : null;
    const merged = remote ? {
      ...item,
      name: item.name || remote.name,
      size: item.size ?? remote.size,
      folder: item.folder || remote.folder,
      file: item.file || remote.file,
      webUrl: item.webUrl || remote.webUrl,
      lastModifiedDateTime: item.lastModifiedDateTime || remote.lastModifiedDateTime,
      parentReference: localParent || remoteParent,
      '@microsoft.graph.downloadUrl':
        item['@microsoft.graph.downloadUrl'] || item['@content.downloadUrl'] ||
        remote['@microsoft.graph.downloadUrl'] || remote['@content.downloadUrl'],
    } : { ...item };
    if (!merged['@microsoft.graph.downloadUrl'] && item['@content.downloadUrl']) {
      merged['@microsoft.graph.downloadUrl'] = item['@content.downloadUrl'];
    }
    merged.id = item.id || remote?.id;
    merged._remote = Boolean(remote);
    merged._localParentPath = typeof localParent?.path === 'string' ? localParent.path : '';
    merged._driveId = (remote?.id && remoteParent?.driveId)
      ? String(remoteParent.driveId)
      : String(localParent?.driveId || remoteParent?.driveId || '');
    merged._targetId = (remote?.id && remoteParent?.driveId) ? remote.id : merged.id;
    return merged;
  }

  // Follow @odata.nextLink up to MAX_GRAPH_PAGES pages / MAX_GRAPH_ITEMS
  // entries per folder; an optional shared page budget bounds recursive
  // walks. truncated stays true when more remained beyond any cap.
  async function collectPages(input, firstPath, budget) {
    const items = [];
    let path = firstPath;
    let truncated = false;
    for (let page = 0; page < MAX_GRAPH_PAGES; page++) {
      if (budget && budget.pagesLeft <= 0) { truncated = true; break; }
      if (budget) budget.pagesLeft -= 1;
      const data = await graph(input, path);
      const rows = (Array.isArray(data?.value) ? data.value : [])
        .map(normalizeItem).filter((row) => row && row.id);
      const room = MAX_GRAPH_ITEMS - items.length;
      items.push(...rows.slice(0, room));
      const next = typeof data?.['@odata.nextLink'] === 'string'
        ? data['@odata.nextLink'] : '';
      if (rows.length > room) truncated = true;
      if (!next) break;
      if (truncated || items.length >= MAX_GRAPH_ITEMS) { truncated = true; break; }
      if (page === MAX_GRAPH_PAGES - 1) { truncated = true; break; }
      if (budget && budget.pagesLeft <= 0) { truncated = true; break; }
      path = next;
    }
    return { items, truncated };
  }

  async function children(input, ref, budget) {
    if (ref) return collectPages(input, childrenPath(input, ref), budget);
    const cfg = config(input, { requireClient: false });
    try {
      return await collectPages(input, childrenPath(input, null), budget);
    } catch (error) {
      if (!cfg.rootPath ||
          !['NOT_FOUND', 'BAD_INPUT', 'HTTP_ERROR'].includes(error?.code)) throw error;
      // Distinguish "starting folder is a file / does not exist" from a
      // generic listing failure so the error points at the real problem.
      let meta = null;
      try {
        meta = normalizeItem(await graph(input,
          `/me/drive/root:/${encodePath(cfg.rootPath)}:?$select=${SELECT}`));
      } catch (metaError) {
        if (metaError?.code === 'NOT_FOUND') {
          throw makeError('NOT_FOUND',
            `起始文件夹不存在：${cfg.rootPath}，请检查插件设置里的起始文件夹`);
        }
        throw error;
      }
      if (meta && !meta.folder) {
        throw makeError('BAD_INPUT',
          `起始文件夹指向的是文件而不是文件夹：${cfg.rootPath}，请改填它所在的文件夹路径`);
      }
      throw error;
    }
  }

  // Bounded breadth-first walk below a starting folder (ref null = the
  // configured rootPath / drive root). Caps depth, folder listings, total
  // Graph pages and collected items; truncated reports any cap hit.
  async function walkUncached(input, startRef, { maxDepth, maxFolders, pageBudget, maxItems }) {
    const budget = { pagesLeft: pageBudget };
    const queue = [{ ref: startRef, depth: 0, relPath: '' }];
    const visited = new Set();
    const seen = new Set();
    const items = [];
    let truncated = false;
    let foldersVisited = 0;
    while (queue.length) {
      if (foldersVisited >= maxFolders || items.length >= maxItems ||
          budget.pagesLeft <= 0) {
        truncated = true;
        break;
      }
      const node = queue.shift();
      const visitKey = node.ref
        ? (node.ref.driveId || '') + '\u0000' + node.ref.id
        : 'root';
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);
      foldersVisited += 1;
      const { items: rows, truncated: pageTruncated } =
        await children(input, node.ref, budget);
      if (pageTruncated) truncated = true;
      for (const row of rows) {
        row._relPath = node.relPath ? node.relPath + '/' + nameOf(row) : nameOf(row);
        const key = dedupeKey(row);
        if (!seen.has(key)) {
          seen.add(key);
          if (items.length < maxItems) items.push(row);
          else truncated = true;
        }
        if (isFolder(row)) {
          if (node.depth < maxDepth) {
            queue.push({ ref: refOf(row), depth: node.depth + 1, relPath: row._relPath });
          } else if ((row.folder?.childCount ?? 1) > 0) {
            truncated = true; // deeper levels exist beyond the depth cap
          }
        }
      }
    }
    return { items, truncated };
  }

  // Cached walk: same account/start/bounds within the TTL reuse the
  // result (paging must not re-walk). Auth is validated first so a
  // cached tree is never served after logout/expiry; the key isolates
  // client/tenant/cloud, settings token, account/refresh identity,
  // rootPath and the start item. Directory changes surface after <=60s.
  async function walk(input, startRef, bounds) {
    const cfg = config(input, { requireClient: false });
    if (cfg.webMode) {
      const storedWeb = await loadSession();
      if (storedWeb?.loggedOut && storedWeb.webMode) {
        throw makeError('AUTH_REQUIRED',
          '已退出登录：请在插件里点登录，在网页里重新登录微软账号');
      }
      // Auth is validated by the walk's own requests (staged errors).
    } else {
      await accessToken(input);
    }
    const stored = await loadSession();
    const identity = accountKey(stored?.account) ||
      fingerprint(stored?.refreshToken || cfg.refreshToken || '');
    const key = [cfg.clientId, cfg.tenant, cfg.cloud,
      await settingsTokenHash(cfg), identity, cfg.rootPath,
      startRef ? (startRef.driveId || '') + '\u0000' + startRef.id : 'root',
      bounds.maxDepth, bounds.maxFolders, bounds.pageBudget, bounds.maxItems,
    ].join('\u0000');
    const now = Date.now();
    for (const [k, entry] of walkCache) {
      if (entry.expiresAt <= now) walkCache.delete(k);
    }
    let entry = walkCache.get(key);
    if (!entry) {
      entry = {
        expiresAt: now + WALK_CACHE_TTL_MS,
        promise: walkUncached(input, startRef, bounds).catch((error) => {
          if (walkCache.get(key) === entry) walkCache.delete(key);
          throw error;
        }),
      };
      walkCache.set(key, entry);
      while (walkCache.size > WALK_CACHE_MAX) {
        walkCache.delete(walkCache.keys().next().value);
      }
    }
    const { items, truncated } = await entry.promise;
    // Copies: callers sort/annotate rows and must not mutate the cache.
    return { items: items.map((item) => ({ ...item })), truncated };
  }

  // --- item mapping ----------------------------------------------------------

  function nameOf(item) {
    return typeof item?.name === 'string' && item.name ? item.name : '未命名';
  }
  function isFolder(item) { return Boolean(item?.folder); }
  function extOf(name) {
    return (String(name || '').match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
  }
  function formatOf(item) {
    const ext = extOf(nameOf(item));
    if (ext === 'txt' || ext === 'epub') return ext;
    const mime = text(item?.file?.mimeType).toLowerCase();
    return MIME_FORMAT[mime] || '';
  }
  function isReadable(item) { return !item?.folder && Boolean(formatOf(item)); }

  function titleOf(item) {
    const name = nameOf(item);
    if (isFolder(item)) return text(name, 200) || '未命名';
    const stripped = name.replace(READABLE_EXT, '');
    // A file literally named ".txt" must not produce an empty title.
    return text(stripped, 200) || text(name, 200) || '未命名文件';
  }

  // parentReference.path shapes: personal "/drive/root:/a/b", enterprise
  // "/drives/{driveId}/root:/a/b". Strip either prefix to a drive-relative
  // parent path ('' at the drive root). Returns null when unknown.
  function parentPathOf(item) {
    const raw = item?._localParentPath ||
      (typeof item?.parentReference?.path === 'string'
        ? item.parentReference.path : '');
    if (!raw) return null;
    let parent = raw;
    try { parent = decodeURIComponent(raw); } catch { /* bare % etc.: keep raw */ }
    parent = parent
      .replace(/^\/drives\/[^/]+\/root(?::|$)/, '')
      .replace(/^\/drive\/root(?::|$)/, '')
      .replace(/\/+$/, '');
    return parent;
  }

  // Drive-relative full path ("/a/b/name"), or null when Graph gave no
  // usable parent path (shared target without a local shortcut location).
  function drivePathOf(item) {
    if (item?._remote && !item._localParentPath) return null;
    const parent = parentPathOf(item);
    if (parent === null) return null;
    return (parent ? parent + '/' : '/') + nameOf(item);
  }

  function insideRoot(path, rootPath) {
    if (!rootPath) return true;
    const root = ('/' + rootPath).toLowerCase();
    const candidate = String(path || '').toLowerCase();
    return candidate === root || candidate.startsWith(root + '/');
  }

  // Description path: relative to the starting folder when set, otherwise
  // just parent/name. Never the full drive path.
  function relativeDisplay(item, rootPath) {
    const path = drivePathOf(item);
    if (!path) return nameOf(item);
    if (rootPath) {
      if (path.toLowerCase() === ('/' + rootPath).toLowerCase()) {
        return '起始文件夹本身';
      }
      if (insideRoot(path, rootPath)) return path.slice(rootPath.length + 2);
      return '起始文件夹外 · ' + nameOf(item);
    }
    const parts = path.split('/').filter(Boolean);
    return parts.slice(-2).join('/') || nameOf(item);
  }

  async function ownDriveId(input, cfg) {
    const stored = await loadSession();
    const key = [cfg.clientId, cfg.tenant, cfg.cloud,
      accountKey(stored?.account) || stored?.settingsTokenHash || ''].join('\u0000');
    if (ownDriveCache.key === key && ownDriveCache.id) return ownDriveCache.id;
    try {
      const drive = await graph(input, '/me/drive?$select=id');
      const id = text(drive?.id, 256);
      if (id) ownDriveCache = { key, id };
      return id || null;
    } catch { return null; }
  }

  // rootPath guard for detail/read/chapters/related: refuse known
  // own-drive items outside the starting folder. Shared-drive items and
  // items with an undeterminable path are allowed (see header note).
  async function assertWithinRoot(input, item, cfg) {
    if (!cfg.rootPath) return;
    const path = drivePathOf(item);
    if (!path) return;
    if (item._driveId) {
      const own = await ownDriveId(input, cfg);
      if (own && own !== item._driveId) return; // shared drive exception
      if (!own && item._remote) return; // cannot prove it is own-drive
    }
    if (insideRoot(path, cfg.rootPath)) return;
    throw makeError('ACCESS_DENIED',
      '该条目不在起始文件夹范围内，已拒绝打开。起始文件夹只是浏览起点、' +
      '不限制授权范围（授权是整个 OneDrive 只读）；如需访问它，请调整或清空设置里的起始文件夹');
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes)) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
    return (bytes / 1024 ** 3).toFixed(2) + ' GB';
  }

  function validDate(value) {
    return typeof value === 'string' && Number.isFinite(Date.parse(value))
      ? value : '';
  }

  function byName(a, b) {
    return nameOf(a).localeCompare(nameOf(b), 'zh-CN',
      { numeric: true, sensitivity: 'base' });
  }

  function byRelPath(a, b) {
    const left = String(a._relPath || nameOf(a)).split('/');
    const right = String(b._relPath || nameOf(b)).split('/');
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      if (left[i] === undefined) return -1;
      if (right[i] === undefined) return 1;
      const compared = left[i].localeCompare(right[i], 'zh-CN',
        { numeric: true, sensitivity: 'base' });
      if (compared) return compared;
    }
    return 0;
  }

  function dedupeKey(item) {
    return (item._driveId || '') + '\u0000' + String(item._targetId || item.id);
  }

  function dedupeItems(rows) {
    const seen = new Set();
    return rows.filter((row) => {
      const key = dedupeKey(row);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function encodeItemId(item) {
    const folder = isFolder(item);
    if (item._driveId && item._targetId) {
      return (folder ? 'D:' : 'F:') +
        encodeURIComponent(item._driveId) + '~' + encodeURIComponent(item._targetId);
    }
    return (folder ? 'd:' : 'f:') + item.id;
  }

  function chapterIdOf(item) {
    if (item._driveId && item._targetId) {
      return 'drive:' + encodeURIComponent(item._driveId) + '~' +
        encodeURIComponent(item._targetId);
    }
    return String(item.id);
  }

  function toItem(item, rootPath) {
    const folder = isFolder(item);
    const format = formatOf(item);
    const updated = validDate(item.lastModifiedDateTime);
    const childCount = Number(item.folder?.childCount);
    const subtitle = [
      folder
        ? (Number.isFinite(childCount) ? `文件夹 · ${childCount} 项` : '文件夹')
        : [format ? format.toUpperCase() : '文件', formatSize(item.size)]
          .filter(Boolean).join(' · '),
      updated ? '更新于 ' + updated.slice(0, 10) : '',
    ].filter(Boolean).join(' · ');
    const tags = [...new Set([
      folder ? '文件夹' : (format ? format.toUpperCase() : '文件'),
      ...(item._remote ? ['共享'] : []),
    ])].slice(0, 8);
    const url = typeof item.webUrl === 'string' &&
      /^https:\/\//i.test(item.webUrl) ? item.webUrl : '';
    return {
      id: encodeItemId(item),
      title: titleOf(item),
      ...(url ? { url } : {}),
      description: text([
        relativeDisplay(item, rootPath),
        subtitle,
        item._remote ? '共享/快捷方式条目' : '',
      ].filter(Boolean).join('\n'), 1000),
      ...(subtitle ? { subtitle: text(subtitle, 200) } : {}),
      tags,
      ...(folder && Number.isFinite(childCount) && childCount > 0
        ? { chapterCount: childCount } : {}),
      ...(updated ? { lastUpdate: updated } : {}),
    };
  }

  function paginate(input, items, truncated = false) {
    const page = pageOf(input);
    const cfg = config(input, { requireClient: false });
    const rows = dedupeItems(items);
    const start = (page - 1) * PAGE_SIZE;
    const result = {
      items: rows.slice(start, start + PAGE_SIZE)
        .map((item) => toItem(item, cfg.rootPath)),
      nextPage: start + PAGE_SIZE < rows.length ? page + 1 : null,
      total: rows.length,
    };
    if (truncated) result.truncated = true;
    return result;
  }

  function parseItemId(itemId) {
    const match = String(itemId || '').match(/^([dfDF]):(.+)$/);
    if (!match) throw makeError('BAD_INPUT', '条目标识无效，请重新搜索');
    const folder = match[1].toLowerCase() === 'd';
    if (match[1] === 'D' || match[1] === 'F') {
      const split = match[2].indexOf('~');
      if (split < 1) throw makeError('BAD_INPUT', '条目标识无效，请重新搜索');
      try {
        return {
          folder,
          ref: {
            driveId: decodeURIComponent(match[2].slice(0, split)),
            id: decodeURIComponent(match[2].slice(split + 1)),
          },
        };
      } catch {
        throw makeError('BAD_INPUT', '条目标识无效，请重新搜索');
      }
    }
    return { folder, ref: { id: match[2], driveId: '' } };
  }

  function parseChapterId(chapterId) {
    const raw = String(chapterId || '').trim();
    if (!raw) throw makeError('BAD_INPUT', '缺少章节标识，请重新打开目录');
    if (/^[dD]:/.test(raw)) {
      throw makeError('BAD_INPUT',
        '这是文件夹，不能直接阅读：请打开该文件夹的章节列表选择文件');
    }
    if (/^[fF]:/.test(raw)) return parseItemId(raw).ref;
    if (raw.startsWith('drive:')) {
      const rest = raw.slice('drive:'.length);
      const split = rest.indexOf('~');
      if (split < 1) throw makeError('BAD_INPUT', '章节标识无效，请重新打开目录');
      try {
        return {
          driveId: decodeURIComponent(rest.slice(0, split)),
          id: decodeURIComponent(rest.slice(split + 1)),
        };
      } catch {
        throw makeError('BAD_INPUT', '章节标识无效，请重新打开目录');
      }
    }
    return { id: raw, driveId: '' };
  }

  async function itemMeta(input, ref, { select = true } = {}) {
    const item = normalizeItem(await graph(input,
      itemPath(ref) + (select ? `?$select=${SELECT}` : '')));
    if (!item?.id) throw makeError('PARSE_ERROR', 'OneDrive 返回的条目缺少标识');
    // Addressing a shared target directly: remember which drive it came
    // from even when the payload omits parentReference.driveId.
    if (ref.driveId && !item._driveId) {
      item._driveId = ref.driveId;
      item._targetId = ref.id;
    }
    return item;
  }

  function typeFilterOf(input) {
    const raw = input?.filter?.type;
    const value = text(Array.isArray(raw) ? raw[0] : raw).toLowerCase();
    if (!value) return '';
    if (!['folder', 'txt', 'epub'].includes(value)) {
      throw makeError('BAD_INPUT', '不支持的类型筛选：' + text(value, 40));
    }
    return value;
  }

  function applyTypeFilter(rows, type) {
    if (!type) return rows;
    if (type === 'folder') return rows.filter(isFolder);
    return rows.filter((row) => !isFolder(row) && formatOf(row) === type);
  }

  async function latestItems(input) {
    await loadSession();
    const type = typeFilterOf(input);
    const { items, truncated } = await walk(input, null, {
      maxDepth: LATEST_MAX_DEPTH,
      maxFolders: LATEST_MAX_FOLDERS,
      pageBudget: LATEST_PAGE_BUDGET,
      maxItems: LATEST_MAX_ITEMS,
    });
    const visible = applyTypeFilter(
      items.filter((item) => isFolder(item) || isReadable(item)), type);
    // Most recently modified first, across the bounded walk (not just the
    // starting folder's direct children).
    visible.sort((a, b) =>
      String(validDate(b.lastModifiedDateTime))
        .localeCompare(String(validDate(a.lastModifiedDateTime))) ||
      Number(isFolder(b)) - Number(isFolder(a)) || byName(a, b));
    return paginate(input, visible, truncated);
  }

  function joinNames(rows, limit = 30) {
    const names = rows.slice(0, limit).map((row) => {
      const name = nameOf(row);
      return name.length > 80 ? name.slice(0, 80) + '…' : name;
    });
    return names.join('、') + (rows.length > limit ? ` …（共 ${rows.length} 个）` : '');
  }

  function chapterEntry(item, title) {
    const updated = validDate(item.lastModifiedDateTime);
    const subtitle = [formatSize(item.size),
      updated ? '更新于 ' + updated.slice(0, 10) : ''].filter(Boolean).join(' · ');
    return {
      id: chapterIdOf(item),
      title: text(title, 200) || '未命名章节',
      ...(subtitle ? { subtitle } : {}),
      ...(updated ? { airDate: updated } : {}),
    };
  }

  // Profile never throws for "not logged in" (missing Client ID, no
  // session, logged out, dead authorization); network/rate-limit errors
  // still surface as themselves.
  async function profileResult(input) {
    await loadSession();
    let cfg;
    try {
      cfg = config(input, { requireClient: false });
    } catch (error) {
      return { loggedIn: false, message: text(error?.message, 200) };
    }
    const stored = await loadSession();
    if (cfg.webMode) {
      if (stored?.loggedOut && stored.webMode) {
        return { loggedIn: false, message: '已退出登录' };
      }
      try {
        const me = await graph(input, '/me?$select=id,displayName,userPrincipalName,mail');
        const account = accountOf(me);
        const label = accountLabel(account) || 'OneDrive 网页账号';
        return { loggedIn: true, nickname: label + '（网页登录）' };
      } catch (error) {
        if (error?.code === 'AUTH_REQUIRED') return { loggedIn: false };
        throw error;
      }
    }
    const { matches: hashMatches } = await resolveSettingsHash(cfg, stored);
    if (stored?.loggedOut && stored.clientId === cfg.clientId &&
        (stored.tenant || 'common') === cfg.tenant &&
        (stored.cloud || 'global') === cfg.cloud && hashMatches) {
      return { loggedIn: false, message: '已退出登录' };
    }
    const hasCredentials = Boolean(cfg.refreshToken) ||
      (sessionMatchesCfg(stored, cfg) &&
        (stored.accessToken || stored.refreshToken));
    if (!hasCredentials) return { loggedIn: false };
    try {
      const me = await graph(input, '/me?$select=id,displayName,userPrincipalName,mail');
      const account = accountOf(me) ||
        (sessionMatchesCfg(stored, cfg) ? stored.account : null);
      if (account && accountKey(account) !== accountKey(stored?.account)) {
        const current = await loadSession();
        if (current && !current.loggedOut) {
          await saveSession({ ...current, account });
        }
      }
      const label = accountLabel(account) || 'OneDrive 账号（标识未返回）';
      const notes = warnings();
      return {
        loggedIn: true,
        nickname: sessionSaveError
          ? label + '（会话保存失败，下次可能需重新登录）' : label,
        ...(notes.length ? { message: notes.join('；') } : {}),
      };
    } catch (error) {
      if (error?.code === 'AUTH_REQUIRED') return { loggedIn: false };
      throw error;
    }
  }

  // KQL safety: queries containing operators/wildcards/parentheses/quotes
  // are sent as one quoted phrase with inner quotes/backslashes escaped,
  // so AND/OR/*/(...) cannot rewrite the search. Plain word queries go
  // through untouched. Result order is the server's relevance order.
  function searchQueryText(query) {
    const needsQuoting = /[()*:?"\\]/.test(query) ||
      /\b(AND|OR|NOT|NEAR)\b/.test(query);
    if (!needsQuoting) return query;
    return '"' + query.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  }

  return {
    async settings() {
      return { items: [
        { key: 'clientId', title: 'Entra 应用 Client ID（可选）', type: 'text',
          description: '留空即可：点插件的「登录」在网页里登录微软账号就能用，无需注册应用。只有想改用设备码登录（官方 Graph 接口）时才填你自己注册的 Entra 应用 ID；填了就走设备码、不再用网页会话。' },
        { key: 'tenant', title: '租户', type: 'text', defaultValue: 'common',
          description: '默认 common（个人与组织账号都可）。企业/学校账号若登录失败，填 organizations、租户 ID 或租户域名；个人账号也可填 consumers。' },
        { key: 'cloud', title: '云环境', type: 'radio', defaultValue: 'global',
          options: { global: '全球版', china: '世纪互联（中国）', usgov: '美国政府版' },
          description: '世纪互联账号选「世纪互联」并按需填租户。切换云环境或租户后需重新登录。' },
        { key: 'refreshToken', title: '刷新令牌（可选）', type: 'secret', secret: true,
          description: '留空即可，改用插件内点「登录」设备码授权。只有想手动粘贴令牌时才填；退出登录后这里的令牌不会自动恢复登录，删掉或更换后才重新生效。' },
        { key: 'clientSecret', title: 'Client Secret（可选）', type: 'secret', secret: true,
          description: '仅当你的应用是机密客户端时填写，设备码轮询与刷新令牌时都会带上；公共客户端留空，填错会导致登录失败。' },
        { key: 'rootPath', title: '起始文件夹', type: 'text',
          description: '例如 Archive/04_阅读；留空从 OneDrive 根目录浏览。它只是浏览起点，不限制授权范围（授权是整个 OneDrive 只读）；填了之后插件会拒绝打开该文件夹外已知路径的条目（共享条目除外）。反斜杠、双斜杠会自动归一。' },
      ] };
    },

    async loginUi(input) {
      await loadSession();
      let cfg = null;
      try { cfg = config(input, { requireClient: false }); } catch { /* web login still offered */ }
      if (cfg && !cfg.webMode) {
        return {
          qrLogin: true,
          tips: '已填写 Client ID，走设备码登录：按提示打开微软页面、输入代码授权。' +
            '授权范围是整个 OneDrive 只读（Files.Read），起始文件夹只是浏览起点、不限制授权范围。' +
            '想改用网页登录：清空设置里的 Client ID 后重新点登录。',
        };
      }
      // Opening the login page is the re-login intent: clear a web logout
      // tombstone so fresh cookies work immediately after signing in.
      const stored = await loadSession();
      if (stored?.loggedOut && stored.webMode) await clearSession(null);
      badgerMemo = { token: '', expiresAt: 0 };
      webDriveMemo = { id: '', expiresAt: 0 };
      webStrategyMemo = '';
      return {
        webLoginUrl: 'https://onedrive.live.com/',
        captureWebCookies: true,
        requiredCookies: ['WLSSC', 'MSPAuth', 'PPAuth', 'FedAuth', 'rtFa', 'ESTSAUTH'],
        requireAnyCookie: true,
        cookieProbeUrls: ['https://onedrive.live.com/'],
        tips: '在网页里登录微软账号，看到 OneDrive 文件列表后返回即可浏览，无需注册 Entra 应用。' +
          '这是完整的微软网页会话，插件只读浏览、不会修改或删除文件；起始文件夹只是浏览起点。' +
          '切换账号：先退出登录，再重新登录并在网页里换账号。',
      };
    },

    async qrLoginStart(input) {
      const cfg = config(input);
      if (cfg.webMode) {
        throw makeError('AUTH_REQUIRED', '未填写 Client ID 时请用网页登录，不要走设备码');
      }
      const response = await request({
        url: `${cfg.loginBase}/${encodeURIComponent(cfg.tenant)}/oauth2/v2.0/devicecode`,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form({ client_id: cfg.clientId, scope: 'Files.Read offline_access User.Read' }),
      });
      const data = parseJson(response.body);
      if (response.status < 200 || response.status >= 300 || !data?.device_code) {
        throw makeError('AUTH_REQUIRED',
          '微软设备码申请失败：检查 Client ID、租户/云环境是否正确、应用是否允许公共客户端流');
      }
      const verificationUri = text(data.verification_uri);
      const userCode = text(data.user_code);
      if (!verificationUri || !userCode) {
        throw makeError('SOURCE_ERROR',
          '微软设备码响应缺少验证地址或代码，请重新点登录重试');
      }
      const launchUrl = text(data.verification_uri_complete) || verificationUri;
      const interval = Math.max(1, Number(data.interval) || 5);
      return {
        qrId: 'onedrive-device',
        qrText: launchUrl,
        launchUrl,
        message: '打开 ' + verificationUri + ' 输入代码 ' + userCode + ' 授权',
        expiresIn: Number(data.expires_in) || 900,
        interval,
        pollIntervalMs: interval * 1000,
        context: {
          deviceCode: data.device_code, interval,
          clientId: cfg.clientId, tenant: cfg.tenant, cloud: cfg.cloud,
        },
      };
    },

    async qrLoginPoll(input) {
      const cfg = config(input);
      if (cfg.webMode) return { status: 'expired', message: '未填写 Client ID，请改用网页登录' };
      const deviceCode = input?.context?.deviceCode;
      const interval = Math.max(1, Number(input?.context?.interval) || 5);
      if (!deviceCode) return { status: 'expired', message: '登录已过期，请重新点登录' };
      const bound = input.context;
      if ((bound.clientId && bound.clientId !== cfg.clientId) ||
          (bound.tenant && bound.tenant !== cfg.tenant) ||
          (bound.cloud && bound.cloud !== cfg.cloud)) {
        return { status: 'expired', message: '登录设置已变更，请重新点登录' };
      }
      let response;
      try {
        response = await request({
          url: `${cfg.loginBase}/${encodeURIComponent(cfg.tenant)}/oauth2/v2.0/token`,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: form({
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret || undefined,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: deviceCode,
          }),
        });
      } catch (error) {
        // A transient network failure must not kill the login flow.
        if (error?.code === 'NETWORK_ERROR') {
          return {
            status: 'pending', interval, pollIntervalMs: interval * 1000,
            message: '网络暂时不可用，正在继续等待授权',
            context: { ...bound, deviceCode, interval },
          };
        }
        throw error;
      }
      const data = parseJson(response.body);
      if (response.status >= 200 && response.status < 300 && data?.access_token) {
        const stored = await loadSession();
        const previousAccount = stored && !stored.loggedOut ? stored.account : null;
        // A token response without refresh_token must not wipe the stored
        // one (same binding only).
        const refreshToken = data.refresh_token ||
          (sessionMatchesCfg(stored, cfg) ? stored.refreshToken : '') || '';
        const account = await fetchAccount(cfg, data.access_token);
        const saved = await saveSession({
          clientId: cfg.clientId,
          tenant: cfg.tenant,
          cloud: cfg.cloud,
          settingsTokenHash: await settingsTokenHash(cfg),
          accessToken: data.access_token,
          refreshToken,
          expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
          ...(account ? { account } : {}),
        });
        const notes = [];
        if (previousAccount && account &&
            accountKey(previousAccount) !== accountKey(account)) {
          notes.push('已切换账号：从 ' + accountLabel(previousAccount) +
            ' 切换到 ' + accountLabel(account));
        } else if (account) {
          notes.push('已登录账号：' + accountLabel(account));
        } else if (!account) {
          notes.push('登录成功，但未能确认账号标识，请在账号页核对当前账号');
        }
        if (!saved) notes.push(sessionSaveError || '会话保存失败，下次打开可能需要重新登录');
        if (!refreshToken) {
          notes.push('微软未返回刷新令牌，令牌过期后需要重新登录');
        }
        if (cryptoFallback) notes.push('宿主未提供 crypto，已用本地指纹检测令牌变化');
        const result = {
          status: 'confirmed', origin: cfg.graphBase, token: data.access_token,
        };
        if (notes.length) result.message = notes.join('；');
        return result;
      }
      const pending = (nextInterval, message) => ({
        status: 'pending', interval: nextInterval,
        pollIntervalMs: nextInterval * 1000,
        ...(nextInterval !== interval ? { retryAfterMs: nextInterval * 1000 } : {}),
        ...(message ? { message } : {}),
        context: { ...bound, deviceCode, interval: nextInterval },
      });
      if (data?.error === 'authorization_pending') return pending(interval);
      if (data?.error === 'slow_down') {
        const next = interval + 5;
        return pending(next, '微软要求放慢轮询，已延长间隔到 ' + next + ' 秒');
      }
      if (response.status === 429) {
        const wait = Math.max(interval,
          Math.ceil((retryAfterMs(response) || 0) / 1000));
        return pending(wait, '微软登录接口限流，正在继续等待授权');
      }
      if (data?.error === 'expired_token') {
        return { status: 'expired', message: '代码已过期，请重新点登录' };
      }
      if (data?.error === 'authorization_declined') {
        return { status: 'error', message: '授权已被拒绝：如需登录请重新点登录并同意授权' };
      }
      if (data?.error === 'bad_verification_code') {
        return { status: 'error', message: '设备代码无效，请重新点登录获取新代码' };
      }
      return {
        status: 'error',
        message: '微软授权失败：' + safeCode(data?.error || ('HTTP ' + response.status)),
      };
    },

    async logout(input) {
      let cfg;
      try {
        cfg = config(input, { requireClient: false });
      } catch {
        cfg = { clientId: '', tenant: 'common', cloud: 'global', refreshToken: '' };
      }
      const hash = await settingsTokenHash(cfg);
      badgerMemo = { token: '', expiresAt: 0 };
      webDriveMemo = { id: '', expiresAt: 0 };
      webStrategyMemo = '';
      const cleared = await clearSession({
        loggedOut: true,
        webMode: !cfg.clientId,
        clientId: cfg.clientId,
        tenant: cfg.tenant,
        cloud: cfg.cloud,
        settingsTokenHash: hash,
      });
      const notes = ['已退出登录，本地保存的会话已清除'];
      if (cfg.refreshToken) {
        notes.push('设置里仍填有刷新令牌，未自动恢复登录；' +
          '如需彻底停用请在设置里删掉它，重新点登录也可再次授权');
      }
      notes.push(cfg.clientId
        ? '微软网页端的登录状态不受影响，切换账号时请在授权页面选择要用的账号'
        : '网页登录的 Cookie 由宿主保存、插件删不掉；已在本插件内停用该会话，重新点登录即可恢复，彻底清除请在宿主里清 Cookie');
      if (!cleared && sessionSaveError) notes.push(sessionSaveError);
      return { ok: true, loggedIn: false, message: notes.join('；') };
    },

    async profile(input) { return profileResult(input); },

    async accountProfile(input) {
      const profile = await profileResult(input);
      const notes = warnings();
      return {
        ...(profile.loggedIn && profile.nickname
          ? { displayName: profile.nickname } : {}),
        signedIn: Boolean(profile.loggedIn),
        ...(notes.length ? { quotaSummary: notes.join('；') } : {}),
        ...(!profile.loggedIn && profile.message
          ? { quotaSummary: profile.message } : {}),
      };
    },

    async filters() {
      return { items: {
        type: {
          title: '类型', default: '', min: 0, max: 1,
          options: { '': '全部', folder: '文件夹', txt: 'TXT', epub: 'EPUB' },
        },
      } };
    },

    async latest(input) { return latestItems(input); },

    async search(input) {
      await loadSession();
      if (typeof input?.query !== 'string') {
        throw makeError('BAD_INPUT', '搜索词必须是文字');
      }
      const query = input.query.trim();
      if (!query) return latestItems(input);
      const cfg = config(input, { requireClient: false });
      const type = typeFilterOf(input);
      const kql = searchQueryText(query);
      const odataLiteral = kql.replace(/'/g, "''");
      const { items, truncated } = await collectPages(input,
        `/me/drive/root/search(q='${encodeURIComponent(odataLiteral)}')?$select=${SELECT}&$top=200`);
      let rows = items.filter((item) => isFolder(item) || isReadable(item));
      if (cfg.rootPath) {
        // Enterprise paths parse to drive-relative form; shared-drive
        // results are excluded unless a local shortcut sits inside the
        // starting folder; undeterminable paths are kept, not filtered out.
        const own = rows.some((row) => row._driveId)
          ? await ownDriveId(input, cfg) : null;
        rows = rows.filter((item) => {
          const path = drivePathOf(item);
          const external = Boolean(item._driveId && own && item._driveId !== own);
          if (external) {
            return Boolean(item._remote && path && insideRoot(path, cfg.rootPath));
          }
          if (!path) return true;
          return insideRoot(path, cfg.rootPath);
        });
      }
      rows = applyTypeFilter(dedupeItems(rows), type);
      // Server relevance order is preserved (no local re-ranking).
      return paginate(input, rows, truncated);
    },

    async detail(input) {
      await loadSession();
      const cfg = config(input, { requireClient: false });
      const { ref } = parseItemId(input?.itemId);
      const item = await itemMeta(input, ref);
      await assertWithinRoot(input, item, cfg);
      const base = toItem(item, cfg.rootPath);
      const scopeLine = '授权范围：整个 OneDrive 只读（Files.Read）；' +
        '起始文件夹只是浏览起点，不限制授权范围' +
        (cfg.rootPath
          ? '；插件会拒绝打开起始文件夹外已知路径的条目（共享条目除外）' : '');
      if (!isFolder(item)) {
        return { ...base, description: text(base.description + '\n' + scopeLine, 2000) };
      }
      const { items, truncated } = await children(input, refOf(item));
      const subfolders = items.filter(isFolder).sort(byName);
      const readable = items.filter(isReadable);
      const others = items.filter((row) => !isFolder(row) && !isReadable(row));
      const lines = [base.description, '',
        `直属可读文件 ${readable.length} 个（txt/epub），子文件夹 ${subfolders.length} 个，其他文件 ${others.length} 个。` +
        `章节列表会递归子文件夹（最多 ${CHAPTER_MAX_DEPTH} 层）。`];
      if (subfolders.length) lines.push('子文件夹：' + joinNames(subfolders));
      if (others.length) {
        lines.push('其他文件（暂不能在 Orbis 里读）：' + joinNames(others));
      }
      if (truncated) {
        lines.push(`（该文件夹项目超过 ${MAX_GRAPH_ITEMS} 个或 ${MAX_GRAPH_PAGES} 页，列表已截断）`);
      }
      lines.push(scopeLine);
      return { ...base, description: text(lines.join('\n'), 4000) };
    },

    async related(input) {
      await loadSession();
      const cfg = config(input, { requireClient: false });
      const { ref } = parseItemId(input?.itemId);
      const item = await itemMeta(input, ref);
      await assertWithinRoot(input, item, cfg);
      if (!isFolder(item)) return { items: [], nextPage: null, total: 0 };
      const type = typeFilterOf(input);
      const { items, truncated } = await children(input, refOf(item));
      const visible = applyTypeFilter(
        items.filter((row) => isFolder(row) || isReadable(row)), type);
      visible.sort((a, b) => Number(isFolder(b)) - Number(isFolder(a)) || byName(a, b));
      return paginate(input, visible, truncated);
    },

    async chapters(input) {
      await loadSession();
      const page = pageOf(input);
      const cfg = config(input, { requireClient: false });
      const { ref } = parseItemId(input?.itemId);
      const item = await itemMeta(input, ref);
      await assertWithinRoot(input, item, cfg);
      if (!isFolder(item)) {
        if (page > 1) return { items: [], nextPage: null, total: 1 };
        const format = formatOf(item);
        return {
          items: [chapterEntry(item,
            '全本 · ' + (format ? format.toUpperCase() : '文件'))],
          nextPage: null,
          total: 1,
        };
      }
      const type = typeFilterOf(input);
      const { items, truncated } = await walk(input, refOf(item), {
        maxDepth: CHAPTER_MAX_DEPTH,
        maxFolders: CHAPTER_MAX_FOLDERS,
        pageBudget: CHAPTER_PAGE_BUDGET,
        maxItems: CHAPTER_MAX_ITEMS,
      });
      const readable = applyTypeFilter(items.filter(isReadable), type)
        .sort(byRelPath);
      const rows = dedupeItems(readable);
      const start = (page - 1) * CHAPTER_PAGE_SIZE;
      const result = {
        items: rows.slice(start, start + CHAPTER_PAGE_SIZE).map((row) => {
          const rel = String(row._relPath || nameOf(row))
            .replace(READABLE_EXT, '');
          const format = formatOf(row);
          return chapterEntry(row,
            (rel || titleOf(row)) + ' · ' + (format ? format.toUpperCase() : '文件'));
        }),
        nextPage: start + CHAPTER_PAGE_SIZE < rows.length ? page + 1 : null,
        total: rows.length,
      };
      if (truncated) result.truncated = true;
      return result;
    },

    async read(input) {
      await loadSession();
      const cfg = config(input, { requireClient: false });
      const ref = parseChapterId(input?.chapterId);
      const data = await itemMeta(input, ref, { select: false });
      await assertWithinRoot(input, data, cfg);
      if (isFolder(data)) {
        throw makeError('BAD_INPUT',
          '这是文件夹，不能直接阅读：请打开该文件夹的章节列表选择文件');
      }
      const name = nameOf(data);
      const format = formatOf(data);
      if (!format) {
        throw makeError('UNSUPPORTED_MEDIA',
          '这个文件不是 txt/epub，暂时不能在 Orbis 里读');
      }
      if (Number.isFinite(data.size) && data.size > MAX_READ_BYTES) {
        throw makeError('UNSUPPORTED_MEDIA',
          `文件过大（${formatSize(data.size)}），超过 ${formatSize(MAX_READ_BYTES)} 上限，暂时不能在 Orbis 里读`);
      }
      const url = data['@microsoft.graph.downloadUrl'];
      if (!url || !/^https:\/\//i.test(String(url))) {
        throw makeError('PARSE_ERROR', 'OneDrive 没有返回可用的下载地址');
      }
      const updated = validDate(data.lastModifiedDateTime);
      const subtitle = [formatSize(data.size),
        updated ? '更新于 ' + updated.slice(0, 10) : ''].filter(Boolean).join(' · ');
      return {
        kind: 'ebook',
        format,
        resource: { url: String(url) },
        filename: data.name ? name : titleOf(data) + '.' + format,
        ...(subtitle ? { subtitle } : {}),
      };
    },
  };
}
