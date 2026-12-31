// 爱丽丝书屋 (alicesw) Orbis plugin. Version 0.1.20.
//
// Domestic-first (主人规矩 2026-12-29: 默认先使用国内，无法连接再使用
// 国外): the default site is a domestic mirror (www.alicesw5.homes,
// alicesw4/8.homes verified reachable), connection failures fall back
// through the other domestic mirrors and only then to the permanent
// www.alicesw.com. A custom domain is user-forced and never falls back.
// Tokens live in one site's browser localStorage and do not carry over
// between sites, so a pasted session records the site it was copied
// from (session.site); auth requests that fail on a mirror retry the
// bound site before concluding the token is invalid, and the shelf
// itself is account-side, so switching sites never loses it — at most
// the user re-copies a token from the new site.
//
// Site API (verified 2026-12-25 against www.alicesw.homes):
//   GET  /api/v1/books?page&page_size&sort&keyword&category_id&tag&status
//   GET  /api/v1/books/{internalId}            detail (URL book_no != id)
//   GET  /api/v1/books/{internalId}/chapters   all chapters at once
//   GET  /api/v1/categories, GET /api/v1/tags
//   POST /api/v1/reader/ticket {ts,nonce,sig}  -> reader token (20 min)
//   GET  /api/v1/chapters/{chapter_no}         needs X-Reader-Token header
//   POST /api/v1/auth/refresh {refresh_token}  -> rotated tokens
//   GET  /api/v1/users/me, GET /api/v1/bookshelf, POST /api/v1/bookshelf/books/{id}
//
// Login note: the site logs in with email+password+image captcha and keeps
// tokens in browser localStorage (access_token / refresh_token), so Orbis
// cookie capture cannot see them and the captcha image is only returned as
// a data URI from a POST, which login fields cannot display. A pure web
// login would therefore be fake (the only cookie is a login flag, the API
// answers 401 to it), so loginUi is guided paste instead: a site login-page
// entry (webLoginUrl, captureWebCookies off, no requiredCookies) plus token
// fields and step-by-step tips, including a bookmarklet that copies both
// tokens at once. Tokens are entered on the login page only (0.1.13
// removed the settings token fields; legacy settings tokens are still
// read as a fallback and migrated into the session store on sight).
//
// Account detection surface (0.1.12): profile/accountProfile report the
// real login state (loggedIn + nickname, expired tokens report logged
// out with re-paste guidance), library returns the shelf Page with its
// total, and accountCollections exposes the shelf as one kind:'shelf'
// collection with its book count and containsItem. mutateCollection and
// syncAccountState(bookshelf) only add: removal needs DELETE, which the
// sandbox blocks, so remove/create fail with a plain explanation.
//
// Security note (0.1.7 audit): a custom domain is only accepted when it
// matches a host pattern declared in manifest.json (alicesw.com and its
// subdomains, alicesw.homes and its subdomains, alicesw1~20.homes, each
// with optional www). Anything else is rejected with BAD_INPUT before any
// request is made, so tokens are never sent to an undeclared domain. The
// manifest keeps *.alicesw.com / *.alicesw.homes because mirror subdomains
// are not enumerable in advance; the numbered homes mirrors are listed
// explicitly since the wildcard does not cover them.
/** @param {import('../../../orbis-connector-starter/sdk/fanfan.d.ts').Host} host */
export default function createPlugin(host) {
  // Preset mirrors, domestic first; any other declared mirror still
  // works via the custom-domain field or a previously saved site value,
  // base() does not restrict to this list. The permanent address stays
  // selectable, but as the foreign fallback: choosing it (or carrying
  // the pre-0.1.15 saved default) still starts on a domestic mirror and
  // only falls back to it when the mirrors cannot connect. Forcing the
  // permanent address exactly is what the custom-domain field is for.
  const DOMESTIC_SITES = [
    'https://www.alicesw5.homes',
    'https://www.alicesw4.homes',
    'https://www.alicesw8.homes',
  ];
  const PERMANENT_SITE = 'https://www.alicesw.com';
  const DEFAULT_SITE = DOMESTIC_SITES[0];
  const SITES = {
    'https://www.alicesw5.homes': '国内镜像（默认）',
    'https://www.alicesw4.homes': '国内镜像 4',
    'https://www.alicesw8.homes': '国内镜像 8',
    'https://www.alicesw.com': '永久地址（回退）',
  };
  const PAGE_SIZE = 24;
  const CHAPTER_PAGE = 200;
  const SESSION_KEY = 'alicesw.session';
  const TICKET_KEY = 'alicesw.readerTicket';
  const CHAPTERS_TTL_MS = 90_000;
  const FILTERS_TTL_MS = 10 * 60_000;
  const BLOCK_TTL_MS = 5 * 60_000;
  const SHELF_TTL_MS = 60_000;
  const PLUGIN_VERSION = '0.1.20';

  function text(value, max) {
    // Objects/arrays are never display text: String({}) would leak
    // "[object Object]" into queries, ids and error messages.
    if (value !== null && typeof value === 'object') return '';
    const s = String(value ?? '').trim();
    if (!max || s.length <= max) return s;
    let cut = s.slice(0, max);
    // Never leave a lone high surrogate at the cut point.
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return cut;
  }

  function page(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 1 ? n : 1;
  }

  // FNV-1a, also used for the reader-ticket signature below.
  function fnv1a(value) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i) & 0xff;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
  }
  const hex8 = (n) => (n >>> 0).toString(16).padStart(8, '0');

  // Non-reversible fingerprint for comparing tokens / binding caches to an
  // account without storing token fragments.
  function fingerprint(value) {
    const s = String(value ?? '');
    if (!s) return '';
    let djb = 5381;
    for (let i = 0; i < s.length; i++) djb = ((djb << 5) + djb + s.charCodeAt(i)) >>> 0;
    return `${hex8(fnv1a(s))}${hex8(djb)}.${s.length}`;
  }

  function makeError(code, message, extra = {}) {
    const error = host.error(code, message,
      extra.retryAfterMs ? {retryAfterMs: extra.retryAfterMs} : undefined);
    if (extra.status !== undefined) error.status = extra.status;
    if (extra.serverCode !== undefined) error.serverCode = extra.serverCode;
    if (extra.serverMessage !== undefined) error.serverMessage = extra.serverMessage;
    if (extra.retryAfterMs !== undefined) error.retryAfterMs = extra.retryAfterMs;
    return error;
  }

  // ---- declared-host whitelist ---------------------------------------------
  // Mirrors manifest.json permissions.network.origins (API hosts only; the
  // image CDN img.321cdn.com is declared for resources, never for tokens).
  function isDeclaredHost(hostname) {
    const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
    if (!h || h.length > 253) return false;
    if (h === 'alicesw.com' || h.endsWith('.alicesw.com')) return true;
    if (h === 'alicesw.homes' || h.endsWith('.alicesw.homes')) return true;
    return /^(www\.)?alicesw([1-9]|1[0-9]|20)\.homes$/.test(h);
  }

  function isDeclaredImageHost(hostname) {
    return isDeclaredHost(hostname)
      || String(hostname || '').toLowerCase() === 'img.321cdn.com';
  }

  // Parse "alicesw7.homes", "www.alicesw7.homes" or a full http(s) URL down
  // to a bare hostname. Returns null for anything malformed (userinfo,
  // spaces, non-http schemes, bad labels, bad port).
  function parseHostname(value) {
    let raw = text(value);
    if (!raw || /\s/.test(raw)) return null;
    const scheme = raw.match(/^([a-z][a-z0-9+.-]*):\/\//i);
    if (scheme) {
      if (!/^https?$/i.test(scheme[1])) return null;
      raw = raw.slice(scheme[0].length);
    } else if (raw.includes('://')) {
      return null;
    }
    const authority = raw.split(/[/?#]/)[0];
    if (!authority || authority.includes('@')) return null;
    const hostPort = authority.match(/^([a-z0-9.-]+)(?::(\d{1,5}))?$/i);
    if (!hostPort) return null;
    if (hostPort[2] && Number(hostPort[2]) > 65535) return null;
    const hostname = hostPort[1].toLowerCase().replace(/\.$/, '');
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(hostname)) {
      return null;
    }
    return hostname;
  }

  function customSiteOf(input) {
    const custom = text(input?.settings?.customSite ?? input?.customSite);
    if (!custom) return '';
    const hostname = parseHostname(custom);
    if (!hostname || !isDeclaredHost(hostname)) {
      // Do not echo the rejected value: a token pasted into this
      // field by mistake must not be reflected into the error UI.
      throw makeError('BAD_INPUT',
        '自定义域名未声明/不支持：只支持已声明的 alicesw.com、*.alicesw.com、alicesw.homes、*.alicesw.homes、alicesw1~20.homes（含 www），令牌不会发往未声明域名');
    }
    return 'https://' + hostname;
  }

  function base(input) {
    // Custom domain wins over the preset radio, but only when it matches a
    // declared pattern. An undeclared custom domain is a hard BAD_INPUT:
    // silently falling back (or worse, using it) would either confuse the
    // user or leak tokens to an undeclared host.
    const custom = customSiteOf(input);
    if (custom) return custom;
    const declared = (candidate) => {
      const hostname = parseHostname(candidate);
      return hostname && isDeclaredHost(hostname) ? hostname : null;
    };
    const isPermanent = (hostname) => hostname === 'www.alicesw.com'
      || hostname === 'alicesw.com';
    // An explicitly chosen domestic mirror wins. The permanent address
    // (including the pre-0.1.15 saved default and a host activeOrigin
    // pointing at it) is the foreign fallback, never the starting point:
    // domestic first, permanent only when mirrors cannot connect.
    for (const candidate of [input?.settings?.site, input?.site,
      input?.activeOrigin, input?.origin]) {
      const hostname = declared(candidate);
      if (hostname && !isPermanent(hostname)) return 'https://' + hostname;
    }
    return DEFAULT_SITE;
  }

  // The site a session's token was copied from, normalized and checked
  // against the declared-host whitelist; '' when absent/undeclared, so
  // a tampered stored session can never steer tokens off-manifest.
  function boundSiteOf(session) {
    const hostname = session?.site ? parseHostname(session.site) : null;
    return hostname && isDeclaredHost(hostname)
      ? 'https://' + hostname : '';
  }

  // Ordered sites to try for one request: the chosen/default domestic
  // mirror, the other domestic mirrors, then the permanent address.
  // A custom domain is user-forced: single site, no fallback. For auth
  // requests the session's bound site (where its token was copied from)
  // is inserted right after the primary, so a token that only works on
  // its home site still reaches the shelf instead of being judged dead.
  function siteCandidates(input, session, auth) {
    if (customSiteOf(input)) return [base(input)];
    const ordered = [base(input), ...DOMESTIC_SITES, PERMANENT_SITE];
    const boundSite = auth ? boundSiteOf(session) : '';
    if (boundSite) ordered.splice(1, 0, boundSite);
    return [...new Set(ordered)];
  }

  // Failures that say "this site could not serve the request" rather
  // than "the request itself was refused": transport errors, timeouts,
  // 5xx (HTTP status or envelope code alike), a status-0 response, and
  // an unparseable body (a mirror answering with an HTML wall page).
  // Only idempotent requests fall back on these (GETs, the reader
  // ticket, the bookshelf add); auth refusals are handled separately.
  function isConnectionFailure(error) {
    if (!error) return false;
    if (error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT'
      || error.code === 'PARSE_ERROR') {
      return true;
    }
    if (error.code !== 'HTTP_ERROR') return false;
    const status = Number(error.status);
    const serverCode = Number(error.serverCode);
    return status === 0
      || (status >= 500 && status < 600)
      || (serverCode >= 500 && serverCode < 600);
  }

  // A 403 that is neither a reader-ticket rejection nor a paywall:
  // on a mirror this is typically a WAF block or a token that only
  // works on its bound site, so another site may still serve it.
  function isSiteDenied(error) {
    if (error?.code !== 'ACCESS_DENIED') return false;
    if (Number(error.status) !== 403 && Number(error.serverCode) !== 403) {
      return false;
    }
    const detail = `${error.serverCode ?? ''} ${error.serverMessage || ''}`;
    return !/ticket|READER_TICKET|阅读票据|浏览器正常访问/i.test(detail)
      && !/VIP|PAYMENT|PAID|UNLOCK|SUBSCRIPTION|PREMIUM/i
        .test(String(error.serverCode ?? ''))
      && !/付费章节|需要解锁|解锁后|会员专享|VIP章节/
        .test(error.serverMessage || '');
  }

  // ---- session (access/refresh tokens) --------------------------------------
  // A session is {access, refresh, origin, settingsHash, baseSettingsHash}.
  // settingsHash fingerprints BOTH settings tokens (access + refresh), so
  // changing only the refresh token also invalidates the memo. A login
  // session records the settings hash present at login time; if the user
  // later edits the settings tokens, the new settings win.
  let sessionMemo = null;
  let sessionMemoSettingsHash = null; // settings hash the memo was built under
  let sessionMemoSettingsPassed = null; // whether settings were passed then
  // {settingsHash, unknown, sessionHash, observedHash} tombstone, in-memory.
  // It suppresses only the session/tokens present at logout: a different
  // token filled in afterwards clears it (see loadSession).
  let loggedOutState = null;
  // Bumped synchronously by logout/clear so a refresh (or login) that was
  // already in flight cannot resurrect the session when it completes.
  let sessionGeneration = 0;

  // Guided paste: the bookmarklet in the login tips copies BOTH tokens in
  // one go ("<access> <refresh>"), so accept a combined paste in the
  // access field (whitespace/comma separated, or a JSON object with
  // access_token/refresh_token keys) and split it here. Tokens themselves
  // never contain whitespace. An explicitly filled refresh field wins.
  function normalizeTokens(accessRaw, refreshRaw) {
    let access = text(accessRaw);
    let refresh = text(refreshRaw);
    const fromJson = (raw) => {
      if (!raw.startsWith('{')) return null;
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        return {
          access: text(parsed.access_token || parsed.accessToken),
          refresh: text(parsed.refresh_token || parsed.refreshToken),
        };
      } catch { return null; }
    };
    const json = fromJson(access) || fromJson(refresh);
    if (json && (json.access || json.refresh)) {
      // A JSON paste with only refresh_token must not leave the raw
      // JSON text in access (it would be sent as a Bearer token).
      access = json.access;
      refresh = refresh && !refresh.startsWith('{') ? refresh : json.refresh;
    }
    const parts = access.split(/[\s,;]+/).filter(Boolean)
      .map((part) => part.replace(/^["']|["']$/g, ''));
    if (parts.length > 1) {
      access = parts[0];
      if (!refresh) refresh = parts[1];
    } else if (parts.length === 1) {
      access = parts[0];
    }
    const refreshParts = refresh.split(/[\s,;]+/).filter(Boolean);
    if (refreshParts.length > 1) refresh = refreshParts[0];
    return {access, refresh};
  }

  function settingsTokens(input) {
    return normalizeTokens(
      input?.settings?.accessToken, input?.settings?.refreshToken);
  }

  function settingsHashOf(input) {
    const {access, refresh} = settingsTokens(input);
    if (!access && !refresh) return '';
    return `${fingerprint(access)}:${fingerprint(refresh)}`;
  }

  // The host may call methods without passing settings at all. That is
  // "unknown", not "user cleared the tokens": a stored login session
  // must survive it. Only a settings object that is present (even with
  // empty token fields) counts as the user having cleared/changed them.
  function settingsPassed(input) {
    return Boolean(input && typeof input === 'object'
      && input.settings && typeof input.settings === 'object');
  }

  // host.storage.get may hand back the raw string we stored, an already
  // parsed object, or null/undefined depending on the host version.
  function parseStoredValue(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return Array.isArray(raw) ? null : raw;
    if (typeof raw !== 'string') return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed : null;
    } catch { return null; }
  }

  // Fingerprint pair in the same format as settingsHashOf, so a session's
  // own tokens can be compared against tokens later filled into settings.
  function sessionHashOf(session) {
    if (!session?.access && !session?.refresh) return '';
    return `${fingerprint(session.access)}:${fingerprint(session.refresh)}`;
  }

  async function readStoredSession() {
    try {
      return parseStoredValue(await host.storage?.get(SESSION_KEY));
    } catch { return null; }
  }

  async function loadSession(input) {
    const currentHash = settingsHashOf(input);
    if (loggedOutState) {
      // No settings tokens right now: nothing to log in with, and merely
      // clearing the settings must not lift the tombstone for the old
      // tokens if they are pasted back unchanged.
      if (!currentHash) return null;
      const suppressed = [loggedOutState.settingsHash,
        loggedOutState.sessionHash, loggedOutState.observedHash]
        .filter(Boolean);
      if (suppressed.includes(currentHash)) {
        return null; // the old tokens themselves: still logged out
      }
      if (loggedOutState.unknown && !suppressed.length) {
        // Logout saw neither settings nor a session, so the first tokens
        // seen afterwards are taken to be the old ones and suppressed;
        // replacing them with different tokens then logs in again. This
        // bounds the unknown tombstone instead of suppressing forever.
        loggedOutState.observedHash = currentHash;
        try {
          await host.storage?.set(SESSION_KEY, JSON.stringify({
            loggedOut: true, settingsHash: currentHash,
          }));
        } catch { /* in-memory tombstone still applies */ }
        return null;
      }
      loggedOutState = null; // different (new) tokens since logout: allow
    }
    // Compare the settings hash on every call: any change (access or
    // refresh only) invalidates the memo.
    if (sessionMemo && sessionMemoSettingsHash === currentHash
      && sessionMemoSettingsPassed === settingsPassed(input)) return sessionMemo;
    sessionMemo = null;
    sessionMemoSettingsHash = currentHash;
    sessionMemoSettingsPassed = settingsPassed(input);
    const stored = await readStoredSession();
    if (stored?.loggedOut) {
      const suppressed = [stored.settingsHash, stored.sessionHash]
        .filter(Boolean);
      if (!currentHash || suppressed.includes(currentHash)) return null;
      if (!suppressed.length) {
        // Pre-0.1.8 unknown tombstone with nothing recorded: treat the
        // first tokens seen as the old ones (and record them), so a
        // later change to different tokens logs in instead of the
        // tombstone suppressing every future token.
        loggedOutState = {
          settingsHash: '', unknown: true, sessionHash: '',
          observedHash: currentHash,
        };
        try {
          await host.storage?.set(SESSION_KEY, JSON.stringify({
            loggedOut: true, settingsHash: currentHash,
          }));
        } catch { /* in-memory tombstone still applies */ }
        return null;
      }
      // Different tokens since the persisted logout: tombstone is stale.
    } else if (stored?.access || stored?.refresh) {
      // Since 0.1.13 tokens live on the login page, not in settings, so
      // settings arriving without tokens is the normal case and must
      // keep the stored session. Only legacy settings tokens that are
      // actually present (and different) supersede it.
      const usable = !currentHash
        ? true
        : stored.origin === 'login'
          ? (stored.baseSettingsHash || '') === currentHash
            || sessionHashOf(stored) === currentHash
          : stored.settingsHash === currentHash;
      if (usable) {
        sessionMemo = stored;
        return sessionMemo;
      }
    }
    const {access, refresh} = settingsTokens(input);
    if (access || refresh) {
      sessionMemo = {
        access, refresh, origin: 'settings',
        settingsHash: currentHash, baseSettingsHash: currentHash,
      };
      // Migrate legacy settings tokens into the session store so the
      // login survives the host dropping the removed settings fields,
      // but never overwrite an existing stored session with
      // unvalidated settings tokens.
      if (!stored?.access && !stored?.refresh) {
        try {
          await host.storage?.set(SESSION_KEY, JSON.stringify(sessionMemo));
        } catch { /* non-fatal: settings tokens still work this run */ }
      }
      return sessionMemo;
    }
    return null;
  }

  async function saveSession(session, contextSettingsHash, generation) {
    if (generation !== undefined && generation !== sessionGeneration) return;
    sessionMemo = session;
    sessionMemoSettingsHash = contextSettingsHash
      ?? session.baseSettingsHash ?? session.settingsHash ?? '';
    try {
      await host.storage?.set(SESSION_KEY, JSON.stringify(session));
    } catch { /* non-fatal: settings tokens still work */ }
  }


  // ---- HTTP ------------------------------------------------------------------
  const KNOWN_CODES = new Set([
    'BAD_INPUT', 'AUTH_REQUIRED', 'ACCESS_DENIED', 'CAPTCHA_REQUIRED',
    'NETWORK_ERROR', 'UNSUPPORTED_METHOD', 'RATE_LIMITED', 'NOT_FOUND',
    'HTTP_ERROR', 'PARSE_ERROR', 'PERMISSION_DENIED', 'OUTPUT_INVALID',
    'CANCELLED', 'TIMEOUT', 'SOURCE_ERROR', 'UNSUPPORTED_MEDIA',
    'PAYMENT_REQUIRED', 'VIP_REQUIRED',
  ]);

  function parseRetryAfterMs(response, parsed) {
    const headers = response?.headers || {};
    // Contract says header names arrive lower-cased; tolerate any case.
    const headerKey = Object.keys(headers)
      .find((key) => key.toLowerCase() === 'retry-after');
    const headerValue = headerKey ? headers[headerKey] : undefined;
    let ms = 0;
    if (headerValue !== undefined) {
      const seconds = Number(headerValue);
      if (Number.isFinite(seconds) && seconds > 0) ms = seconds * 1000;
      else {
        const when = Date.parse(String(headerValue));
        if (Number.isFinite(when)) ms = when - Date.now();
      }
    }
    if (!ms && parsed && typeof parsed === 'object') {
      const bodyMs = Number(parsed.retry_after_ms ?? parsed.retryAfterMs);
      const bodySec = Number(parsed.retry_after ?? parsed.retryAfter);
      if (Number.isFinite(bodyMs) && bodyMs > 0) ms = bodyMs;
      else if (Number.isFinite(bodySec) && bodySec > 0) ms = bodySec * 1000;
    }
    if (!ms || !Number.isFinite(ms)) ms = 30_000;
    return Math.min(300_000, Math.max(1000, Math.round(ms)));
  }

  // One raw request, parsed into {status, headers, parsed, data,
  // serverCode, serverMessage, envelopeCode}. Transport failures become
  // NETWORK_ERROR so callers can tell them apart from auth failures.
  async function requestJson(url, {method = 'GET', headers = {}, body} = {}) {
    // Idempotent GETs get one polite retry (host.sleep backoff) on a
    // transport failure or transient 502/503/504. POSTs (refresh,
    // ticket, bookshelf add) are never auto-retried: a rotation or an
    // add must not be replayed blindly. 429s surface with retryAfterMs.
    let response;
    const politeSleep = async () => {
      try { await host.sleep(600); } catch (error) {
        if (error?.code === 'CANCELLED') throw error;
        // A broken sleep must not mask the failure being retried.
      }
    };
    for (let attempt = 0; ; attempt++) {
      try {
        response = await host.request({
          url, method, headers,
          ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
        });
      } catch (error) {
        if (error && KNOWN_CODES.has(error.code)) throw error;
        if (method === 'GET' && attempt === 0
            && typeof host.sleep === 'function') {
          await politeSleep();
          continue;
        }
        throw makeError('NETWORK_ERROR',
          `网络请求失败，请检查网络后重试${error?.message ? `（${text(error.message, 120)}）` : ''}`);
      }
      if (method === 'GET' && attempt === 0
          && [502, 503, 504].includes(Number(response?.status))
          && typeof host.sleep === 'function') {
        await politeSleep();
        continue;
      }
      break;
    }
    let parsed = null;
    // Some hosts hand back an already-parsed body object instead of a
    // string; treat it as the JSON it is instead of an empty success.
    const rawBody = typeof response?.body === 'string' ? response.body
      : (response?.body && typeof response.body === 'object'
        ? JSON.stringify(response.body)
        : (typeof response?.body === 'number'
            || typeof response?.body === 'boolean'
          ? String(response.body) : ''));
    if (rawBody.trim()) {
      try { parsed = JSON.parse(rawBody); } catch { parsed = null; }
    }
    const isEnvelope = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && ('code' in parsed || 'data' in parsed || 'error' in parsed || 'message' in parsed);
    let serverMessage = isEnvelope
      ? text(parsed.message || parsed.msg
        || (typeof parsed.error === 'string' ? parsed.error : parsed.error?.message), 300)
      : '';
    // A server/WAF error page must not reflect our own credential
    // back into the error UI: scrub the exact secrets we sent.
    const sentSecrets = [
      String(headers?.Authorization || '').replace(/^Bearer\s+/i, ''),
      body && typeof body === 'object' ? text(body.refresh_token) : '',
    ].filter((secret) => secret.length >= 8);
    for (const secret of sentSecrets) {
      if (serverMessage.includes(secret)) {
        serverMessage = serverMessage.split(secret).join('***');
      }
    }
    const serverCode = isEnvelope
      ? (parsed.code ?? parsed.error_code ?? parsed.errorCode
        ?? (parsed.error && typeof parsed.error === 'object' ? parsed.error.code : undefined))
      : undefined;
    return {
      status: Number(response?.status) || 0,
      headers: response?.headers || {},
      parsed,
      rawBody,
      data: isEnvelope ? ('data' in parsed ? parsed.data : null) : parsed,
      serverCode,
      serverMessage,
      envelopeCode: isEnvelope ? parsed.code : undefined,
    };
  }

  function isSuccessResult(result) {
    if (result.status < 200 || result.status >= 300) return false;
    // 204/205 (and any 2xx with an empty body) is a success, e.g. adding
    // to the bookshelf; never report it as HTTP_ERROR/PARSE_ERROR.
    if (result.status === 204 || result.status === 205
      || !result.rawBody.trim()) {
      return true;
    }
    const code = result.envelopeCode;
    if (code === undefined || code === null) {
      return result.parsed !== null;
    }
    const numeric = Number(code);
    return numeric === 0 || (numeric >= 200 && numeric < 300)
      || /^(success|ok)$/i.test(String(code));
  }

  function isTicketResult(result) {
    const status = result.status;
    const envelope = Number(result.envelopeCode);
    if (!(status === 401 || status === 403 || envelope === 401 || envelope === 403)) {
      return false;
    }
    return /ticket/i.test(String(result.serverCode ?? ''))
      || /READER_TICKET|阅读票据|浏览器正常访问/.test(result.serverMessage || '');
  }

  // A paywall refusal, however it is status-coded (401 or 403):
  // never a stale-token signal, so it must not trigger a refresh
  // rotation or a mirror hop to retry the paid chapter elsewhere.
  function isLockedResult(result) {
    return /VIP|PAYMENT|PAID|UNLOCK|SUBSCRIPTION|PREMIUM/i
        .test(String(result?.serverCode ?? ''))
      || /付费章节|需要解锁|解锁后|会员专享|VIP章节/
        .test(result?.serverMessage || '');
  }

  function isLockedError(error) {
    return /VIP|PAYMENT|PAID|UNLOCK|SUBSCRIPTION|PREMIUM/i
        .test(String(error?.serverCode ?? ''))
      || /付费章节|需要解锁|解锁后|会员专享|VIP章节/
        .test(error?.serverMessage || '');
  }

  function isAuthFailure(result) {
    if (isTicketResult(result) || isLockedResult(result)) return false;
    if (result.status === 401 || Number(result.envelopeCode) === 401) return true;
    return /^(UNAUTHORIZED|AUTH_REQUIRED|TOKEN_EXPIRED|ACCESS_TOKEN_EXPIRED|INVALID_TOKEN)$/i
      .test(String(result.serverCode ?? ''));
  }

  // Map a failed result to a plugin error, preserving the server code and
  // message on the error object (serverCode / serverMessage / status).
  function throwForResult(result, authMessage) {
    const extra = {
      status: result.status,
      serverCode: result.serverCode,
      serverMessage: result.serverMessage || undefined,
    };
    const message = result.serverMessage;
    if (result.status === 429 || Number(result.envelopeCode) === 429) {
      const retryAfterMs = parseRetryAfterMs(result, result.parsed);
      throw makeError('RATE_LIMITED',
        message || `站点请求太频繁，约 ${Math.ceil(retryAfterMs / 1000)} 秒后再试`,
        {...extra, retryAfterMs});
    }
    if (isTicketResult(result)) {
      // A reader-ticket rejection (401 or 403) is not an account-login
      // failure; keep it distinct so callers can refetch the ticket.
      throw makeError('ACCESS_DENIED',
        message || '阅读票据失效，请稍后再试（与账号登录无关）', extra);
    }
    if (result.status === 401 || Number(result.envelopeCode) === 401
      || isAuthFailure(result)) {
      throw makeError('AUTH_REQUIRED',
        message || authMessage
          || '请先点「登录」粘贴爱丽丝书屋的 access_token（登录后章节和书架需要）',
        extra);
    }
    if (result.status === 404 || Number(result.envelopeCode) === 404) {
      throw makeError('NOT_FOUND', message || '站点上没有这本书或章节', extra);
    }
    if (result.status === 403 || Number(result.envelopeCode) === 403) {
      throw makeError('ACCESS_DENIED', message || '站点拒绝了这次访问', extra);
    }
    if (result.status >= 200 && result.status < 300 && result.parsed === null
      && result.rawBody.trim()) {
      throw makeError('PARSE_ERROR', '站点返回了无法解析的数据，稍后再试', extra);
    }
    if ([400, 422].includes(result.status)
      || [400, 422].includes(Number(result.envelopeCode))) {
      throw makeError('BAD_INPUT', message || '请求参数有误，请刷新后重试', extra);
    }
    if ([408, 504].includes(result.status)
      || [408, 504].includes(Number(result.envelopeCode))) {
      throw makeError('TIMEOUT', message || '站点响应超时，请稍后再试', extra);
    }
    throw makeError('HTTP_ERROR',
      message || `站点暂时不可用（HTTP ${result.status || '未知'}）`, extra);
  }

  // Refresh with single-flight: concurrent 401s share one refresh request.
  // Returns the renewed session, or null when the refresh token itself is
  // invalid. Network / rate-limit / server failures throw distinctly so
  // they are never mistaken for an invalid token.
  const refreshFlights = new Map();
  async function refreshSession(input, session,
    {persist = true, allowLoggedOut = false, generation} = {}) {
    if (!session?.refresh) return null;
    const generationAtStart = sessionGeneration;
    // Refresh on the bound site first, then the domestic chain, then
    // the permanent address: an invalid-token answer rotates nothing,
    // so trying the next site is safe; a connection failure may have
    // rotated server-side, but not trying leaves the user logged out
    // anyway, and the renewed session records the site that answered.
    const sites = siteCandidates(input, session, true);
    const key = `${sites.join(',')}|${fingerprint(session.refresh)}`;
    // A settled flight is reused for a few seconds: one api() call
    // walking its candidate chain would otherwise re-run the whole
    // multi-site refresh at every candidate (and replay a rotated
    // refresh token). Logout clears the map, so this never revives
    // a session past a logout.
    let entry = refreshFlights.get(key);
    if (entry && entry.expiresAt && Date.now() >= entry.expiresAt) {
      refreshFlights.delete(key);
      entry = null;
    }
    let flight = entry?.flight;
    if (!flight) {
      flight = (async () => {
        const boundSite = boundSiteOf(session);
        const invalidSites = new Set();
        let lastConnectionError = null;
        let lastSiteError = null;
        for (let index = 0; index < sites.length; index++) {
          const site = sites[index];
          let result;
          try {
            result = await requestJson(site + '/api/v1/auth/refresh', {
              method: 'POST',
              headers: {'Content-Type': 'application/json', Accept: 'application/json'},
              body: {refresh_token: session.refresh},
            });
          } catch (error) {
            if (isConnectionFailure(error)) {
              lastConnectionError = error;
              continue;
            }
            throw error;
          }
          const data = (result.data && typeof result.data === 'object')
            ? result.data : result.parsed;
          const access = text(data?.access_token || data?.accessToken || data?.token);
          if (isSuccessResult(result) && access && access.length <= 16384) {
            return {
              ...session,
              site,
              access,
              refresh: text(data.refresh_token || data.refreshToken) || session.refresh,
            };
          }
          const code = Number(result.envelopeCode);
          if ([400, 401, 403].includes(result.status) || [400, 401, 403].includes(code)) {
            invalidSites.add(site);
            // Invalid on a mirror proves little (the token may only
            // work on its bound site or the permanent address), but
            // invalid on every mirror is just hammering: jump to the
            // bound site first, then the permanent address. (Jumping
            // straight to permanent skipped the bound site entirely
            // and could declare a bound token dead untried.)
            const jump = [boundSite, PERMANENT_SITE]
              .map((target) => sites.indexOf(target))
              .find((at) => at > index);
            if (jump !== undefined) index = jump - 1;
            continue;
          }
          if ((result.status >= 500 && result.status < 600)
            || (code >= 500 && code < 600)) {
            try {
              throwForResult(result, 'refresh_token 无效或已过期，请重新从浏览器复制');
            } catch (error) {
              lastConnectionError = error;
            }
            continue;
          }
          if (result.status === 404 || code === 404
            || (result.status >= 200 && result.status < 300)) {
            // The refresh endpoint is missing on this mirror, or it
            // answered a malformed "success" with no access token:
            // a site problem, not proof the token is dead. Try the
            // next site; surface it only if no site renews.
            try {
              throwForResult(result, 'refresh_token 无效或已过期，请重新从浏览器复制');
            } catch (error) {
              if (error.code === 'NOT_FOUND') {
                error.message = '令牌续期失败：站点续期接口返回 404，稍后再试或重新复制令牌';
              } else if (error.code === 'HTTP_ERROR'
                || error.code === 'PARSE_ERROR') {
                error.message = `令牌续期失败：${error.message}`;
              }
              lastSiteError = error;
            }
            continue;
          }
          // 429 and the rest: distinct from an invalid token, and a
          // rate limit must not be dodged by hopping mirrors.
          try {
            throwForResult(result, 'refresh_token 无效或已过期，请重新从浏览器复制');
          } catch (error) {
            if (error.code === 'HTTP_ERROR' || error.code === 'PARSE_ERROR') {
              error.message = `令牌续期失败：${error.message}`;
            }
            throw error;
          }
        }
        // Dead only when the authorities that could vouch for the
        // token (its bound site and the permanent address, whichever
        // are in the chain) all said invalid and nothing was left
        // unanswered. A site that never answered, or whose refresh
        // endpoint is broken, proves nothing: surface that failure
        // instead of logging the user out.
        const authorities = [boundSite, PERMANENT_SITE]
          .filter((target) => target && sites.includes(target));
        if (invalidSites.size && !lastConnectionError
          && (!lastSiteError
            || authorities.every((target) => invalidSites.has(target)))) {
          return null;
        }
        if (lastConnectionError) throw lastConnectionError;
        if (lastSiteError) throw lastSiteError;
        return null;
      })();
      entry = {flight, expiresAt: 0};
      refreshFlights.set(key, entry);
      const settle = () => { entry.expiresAt = Date.now() + 5_000; };
      flight.then(settle, settle);
    }
    const next = await flight;
    // A logout/clear during the flight wins: return the renewed session
    // to the already-running caller but never persist it back.
    // allowLoggedOut is for an explicit login() after a logout: the
    // tombstone predates it, while a logout during the flight still wins
    // via the generation check.
    if (next && persist && generationAtStart === sessionGeneration
      && (generation === undefined || generation === sessionGeneration)
      && (!loggedOutState || allowLoggedOut)) {
      await saveSession(next,
        settingsHashOf(input) || session.baseSettingsHash || '',
        generationAtStart);
    }
    return next;
  }

  // auth: false = anonymous; true = send session if any (401 -> AUTH_REQUIRED);
  // 'optional' = send session if any, fall back to anonymous on auth failure
  // (public detail/chapters stay readable with a stale token).
  async function api(input, path, options = {}) {
    const {method = 'GET', auth = false} = options;
    base(input); // validates custom domain before any token is sent
    let session = options.session
      ?? (auth ? await loadSession(input) : null);
    const candidates = siteCandidates(input, session, auth);
    // A caller holding a site-bound artifact (the reader ticket)
    // starts on the site that issued it, keeping the rest of the
    // chain as fallback. Only reorders the existing chain, so a
    // user-forced custom domain (single candidate) is never bypassed.
    const preferredAt = options.preferredSite
      ? candidates.indexOf(options.preferredSite) : -1;
    if (preferredAt > 0) {
      candidates.splice(preferredAt, 1);
      candidates.unshift(options.preferredSite);
    }
    // At most one successful token renewal per api() call: if the
    // renewed access token is still rejected on the bound/permanent
    // site, rotating again at every candidate only churns tokens.
    const refreshState = {renewed: false};
    let lastError = null;
    for (let index = 0; index < candidates.length; index++) {
      try {
        const data = await apiAtSite(input, candidates[index], path, {
          ...options, session, refreshState,
          onSessionRenewed: (renewed) => {
            session = renewed;
            options.onSessionRenewed?.(renewed);
          },
        });
        options.onSiteUsed?.(candidates[index]);
        return data;
      } catch (error) {
        lastError = error;
        const hasNext = index < candidates.length - 1;
        if (!hasNext) throw error;
        // Domestic first, foreign last: a connection failure moves to
        // the next site (GETs, plus POSTs the caller marks idempotent
        // — a POST whose outcome is unknown must not otherwise
        // replay). An auth refusal was rejected before executing, so
        // retrying it on the session's bound site (or the permanent
        // address) cannot double-apply anything.
        if ((method === 'GET' || options.replayOnConnectionFailure)
          && isConnectionFailure(error)) continue;
        if (auth && !isLockedError(error)
          && (error?.code === 'AUTH_REQUIRED'
          || isSiteDenied(error))) {
          // A token rejected on a mirror may still be valid on its
          // bound site or the permanent address; other mirrors would
          // only repeat the rejection, so jump to those directly.
          const boundSite = boundSiteOf(session);
          const jump = candidates.findIndex((candidate, at) => at > index
            && (candidate === boundSite || candidate === PERMANENT_SITE));
          if (jump > index) {
            index = jump - 1;
            continue;
          }
        }
        // Anonymous (or already past the bound/permanent jump) 403:
        // a WAF-blocked mirror should not sink a public GET when the
        // next domestic mirror may serve it. Ticket/paywall 403s are
        // excluded by isSiteDenied; 429s never hop mirrors.
        if (method === 'GET' && isSiteDenied(error)) continue;
        throw error;
      }
    }
    throw lastError;
  }

  async function apiAtSite(input, site, path, {
    method = 'GET', body, auth = false, headers = {},
    session: sessionOverride, persistRefresh = true, onSessionRenewed,
    refreshAllowLoggedOut = false, refreshGeneration, refreshState,
  } = {}) {
    let session = sessionOverride;
    const attempt = (access) => requestJson(site + '/api/v1' + path, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
        ...headers,
        // Authorization last: caller headers can never override it.
        ...(access ? {Authorization: 'Bearer ' + access} : {}),
      },
      ...(body !== undefined ? {body} : {}),
    });
    let access = session?.access || '';
    const tryRefresh = async () => {
      if (refreshState?.renewed) return null;
      const renewed = await refreshSession(input, session,
        {persist: persistRefresh, allowLoggedOut: refreshAllowLoggedOut,
          generation: refreshGeneration});
      if (renewed && refreshState) refreshState.renewed = true;
      return renewed;
    };
    if (auth && session && !access && session.refresh) {
      const renewed = await tryRefresh();
      if (renewed) {
        session = renewed;
        access = renewed.access;
        onSessionRenewed?.(renewed);
      } else if (auth !== 'optional') {
        throw makeError('AUTH_REQUIRED', 'refresh_token 无效或已过期，请重新从浏览器复制');
      } else {
        session = null;
      }
    }
    let result = await attempt(access);
    if (!isSuccessResult(result) && auth && session?.refresh
      && isAuthFailure(result)) {
      // Covers HTTP 401 and envelope code:401 alike. Ticket errors are
      // excluded by isAuthFailure so the reader can refetch its ticket.
      const renewed = await tryRefresh();
      if (renewed) {
        session = renewed;
        access = renewed.access;
        onSessionRenewed?.(renewed);
        result = await attempt(access);
      } else if (auth === 'optional') {
        access = '';
        result = await attempt('');
      }
    }
    if (!isSuccessResult(result) && auth === 'optional' && access
      && isAuthFailure(result)) {
      result = await attempt('');
    }
    if (isSuccessResult(result)) return result.data;
    throwForResult(result);
    return null; // unreachable
  }

  // ---- reader ticket ---------------------------------------------------------
  // The chapter endpoint rejects direct calls with READER_TICKET_REQUIRED.
  // The web reader first POSTs a signed ticket request: FNV-1a based sig
  // over client/ts/nonce, no secret involved. The cached ticket is bound
  // to site + account fingerprint, so switching accounts refetches it.
  let ticketMemo = null;
  let ticketGeneration = 0;
  const ticketFlights = new Map();

  // With expectedToken, only clear when the memo is still that (failed)
  // ticket: a concurrent reader may already have fetched a fresh one.
  async function clearTicket(expectedToken) {
    if (expectedToken && ticketMemo?.token
      && ticketMemo.token !== expectedToken) {
      return;
    }
    ticketGeneration += 1;
    ticketMemo = null;
    try { await host.storage?.remove(TICKET_KEY); } catch { /* ignore */ }
  }

  function ticketExpiryMs(data) {
    const now = Date.now();
    const absolute = Number(data?.expires_at ?? data?.expiresAt);
    if (Number.isFinite(absolute) && absolute > 0) {
      const ms = absolute > 1e12 ? absolute : absolute * 1000;
      if (ms > now) return Math.min(ms, now + 2 * 3600_000);
    }
    let ttlSec = Number(data?.expires_in ?? data?.expiresIn ?? data?.ttl);
    if (!Number.isFinite(ttlSec) || ttlSec <= 0) ttlSec = 1200;
    if (ttlSec > 86_400) ttlSec /= 1000; // milliseconds mistaken for seconds
    ttlSec = Math.min(7200, Math.max(30, ttlSec));
    return now + ttlSec * 1000;
  }

  function ticketUsable(ticket, site, accountFp) {
    if (!ticket?.token || ticket.site !== site || ticket.accountFp !== accountFp) {
      return false;
    }
    const issuedAt = Number(ticket.issuedAt) || 0;
    const buffer = Math.min(60_000, Math.max(0, (ticket.expiresAt - issuedAt) / 4));
    return Date.now() < ticket.expiresAt - buffer;
  }

  function serverTimeMs(result) {
    const headers = result?.headers || {};
    const dateHeader = headers.date ?? headers.Date ?? headers.DATE;
    if (dateHeader) {
      const parsed = Date.parse(String(dateHeader));
      if (Number.isFinite(parsed)) return parsed;
    }
    const bodies = [result?.parsed, result?.data];
    for (const body of bodies) {
      if (!body || typeof body !== 'object') continue;
      for (const key of ['server_time', 'serverTime', 'server_timestamp',
        'timestamp', 'now', 'time', 'ts']) {
        const value = body[key];
        if (value === undefined || value === null || value === '') continue;
        const numeric = Number(value);
        if (Number.isFinite(numeric) && numeric > 0) {
          return numeric > 1e12 ? numeric : numeric * 1000;
        }
        const parsed = Date.parse(String(value));
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    return null;
  }

  async function readerTicket(input) {
    // Ticket POST is idempotent (it only mints a short-lived reader
    // token), so a connection failure falls through the domestic
    // mirrors to the permanent address like a GET would.
    const candidates = siteCandidates(input, null, false);
    let lastError = null;
    for (const site of candidates) {
      try {
        return await readerTicketAtSite(input, site);
      } catch (error) {
        lastError = error;
        // Ticket minting is idempotent: a WAF 403 or a missing
        // endpoint (404) on one mirror may still mint on the next.
        // 429 never hops (not a connection/site-denied failure).
        if (!isConnectionFailure(error) && !isSiteDenied(error)
          && error?.code !== 'NOT_FOUND') throw error;
      }
    }
    throw lastError;
  }

  async function readerTicketAtSite(input, site) {
    const session = await loadSession(input);
    const accountFp = session
      ? fingerprint(session.access || session.refresh) : 'anon';
    if (ticketUsable(ticketMemo, site, accountFp)) {
      return {token: ticketMemo.token, site};
    }
    const generation = ticketGeneration;
    const key = `${site}|${accountFp}|${generation}`;
    let flight = ticketFlights.get(key);
    if (!flight) {
      flight = (async () => {
        try {
          const stored = parseStoredValue(
            await host.storage?.get(TICKET_KEY));
          if (ticketUsable(stored, site, accountFp)
            && generation === ticketGeneration) {
            ticketMemo = stored;
            return {token: stored.token, site};
          }
        } catch { /* fall through to a fresh ticket */ }
        const client = 'web-reader-1';
        const attempt = async (ts) => {
          let nonce = '';
          // Prefer the host's secure random (SDK host.random); the
          // nonce is not a secret, so Math.random remains a fallback
          // for older hosts without it.
          try {
            const bytes = new Uint8Array(host.random(8));
            for (const byte of bytes) {
              nonce += byte.toString(16).padStart(2, '0');
            }
          } catch { nonce = ''; }
          if (nonce.length !== 16) {
            nonce = '';
            for (let i = 0; i < 16; i++) {
              nonce += '0123456789abcdef'[Math.floor(Math.random() * 16)];
            }
          }
          const a = fnv1a(`nb-rtk-v1:${client}:${ts}:${nonce}`);
          const o = fnv1a(`nb-rtk-v1#:${nonce}:${ts}:${client}:${a.toString(16)}`);
          return requestJson(site + '/api/v1/reader/ticket', {
            method: 'POST',
            headers: {
              Accept: 'application/json', 'Content-Type': 'application/json',
              'X-Reader-Client': client,
            },
            body: {ts, nonce, sig: hex8(a) + hex8(o)},
          });
        };
        let result = await attempt(Math.floor(Date.now() / 1000));
        if (!isSuccessResult(result)) {
          // Clock skew: the signed ts is rejected (401/403/400). Retry
          // exactly once with the server's own time (Date header or a
          // timestamp in the body) instead of misreporting it as a
          // login failure.
          const serverMs = serverTimeMs(result);
          const looksLikeSkew = [400, 401, 403, 408, 409, 422]
            .includes(result.status)
            || [400, 401, 403].includes(Number(result.envelopeCode))
            || /time|clock|timestamp|ts\b|签名|时间|过期/i
              .test(`${result.serverCode ?? ''} ${result.serverMessage || ''}`);
          if (serverMs && looksLikeSkew
            && Math.abs(serverMs - Date.now()) > 1000) {
            result = await attempt(Math.floor(serverMs / 1000));
          }
        }
        if (!isSuccessResult(result)) {
          // A ticket failure is not an account-login failure.
          if (result.status === 401 || result.status === 403
            || [401, 403].includes(Number(result.envelopeCode))) {
            throw makeError('ACCESS_DENIED',
              result.serverMessage
                || '阅读票据获取失败，请稍后再试（与账号登录无关）',
              {status: result.status, serverCode: result.serverCode,
                serverMessage: result.serverMessage || undefined});
          }
          throwForResult(result);
        }
        const data = result.data;
        const token = text(data?.token || data?.reader_token || data?.ticket);
        if (!token || token.length > 16384) {
          throw makeError('HTTP_ERROR', '站点没有发阅读票据，稍后再试');
        }
        const memo = {
          site, accountFp, token,
          issuedAt: Date.now(), expiresAt: ticketExpiryMs(data),
        };
        if (generation === ticketGeneration) {
          ticketMemo = memo;
          try {
            await host.storage?.set(TICKET_KEY, JSON.stringify(memo));
          } catch { /* ignore */ }
        }
        return {token, site};
      })();
      ticketFlights.set(key, flight);
      const cleanup = () => {
        if (ticketFlights.get(key) === flight) ticketFlights.delete(key);
      };
      flight.then(cleanup, cleanup);
    }
    return flight;
  }

  // ---- shape normalization ---------------------------------------------------
  function validId(value) {
    if (value === null || value === undefined) return '';
    const s = String(value).trim();
    if (!s || s.length > 512 || s === '0'
      || /^(undefined|null|nan)$/i.test(s)) return '';
    return s;
  }

  function firstText(...values) {
    for (const value of values) {
      if (typeof value === 'string' || typeof value === 'number') {
        const s = text(value);
        if (s) return s;
      } else if (value && typeof value === 'object') {
        const s = text(value.name || value.title || value.label
          || value.pen_name || value.nickname || value.username);
        if (s) return s;
      }
    }
    return '';
  }

  function toBool(value) {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
      if (/^(true|1|yes|y|on)$/i.test(value.trim())) return true;
      if (/^(false|0|no|n|off)$/i.test(value.trim())) return false;
    }
    return undefined;
  }

  // Counts arrive as numbers or numeric strings ("12", "1,234", "12.5万").
  // Anything else (objects, NaN, negatives, absurd magnitudes) becomes 0
  // instead of leaking into chapterCount/wordCount/pagination.
  function toCount(value) {
    let n;
    if (typeof value === 'number') {
      n = value;
    } else if (typeof value === 'string') {
      const cleaned = value.trim().replace(/,/g, '');
      const match = cleaned.match(/^(\d+(?:\.\d+)?)\s*(万|亿)?$/);
      if (!match) return 0;
      n = Number(match[1])
        * (match[2] === '亿' ? 1e8 : match[2] === '万' ? 1e4 : 1);
    } else {
      return 0;
    }
    if (!Number.isFinite(n) || n <= 0 || n > 1e12) return 0;
    return Math.floor(n);
  }

  // Tags keep their server id when present so tagIds stays consistent
  // with the filters endpoint ids; bare names map to themselves.
  function normalizeTagEntries(raw) {
    const entries = [];
    const seen = new Set();
    const push = (value) => {
      const name = firstText(value);
      if (!name || seen.has(name)) return;
      seen.add(name);
      let id = name;
      if (value && typeof value === 'object') {
        const rawId = value.id ?? value.tag_id ?? value.tagId;
        if (rawId === 0 || rawId === '0') id = '0';
        else id = validId(rawId) || name;
      }
      entries.push({name, id});
    };
    for (const source of [raw?.tags, raw?.matched_tags, raw?.tag_names, raw?.book_tags]) {
      if (entries.length >= 64) break;
      if (Array.isArray(source)) source.slice(0, 64).forEach(push);
      else if (typeof source === 'string') {
        source.split(/[,，、|]/).slice(0, 64).forEach(push);
      }
    }
    // Already-normalized books (pageResult -> toItem) carry tagIds.
    if (raw?.tagIds && typeof raw.tagIds === 'object') {
      for (const entry of entries) {
        const kept = raw.tagIds[entry.name];
        if (kept !== undefined && kept !== null && String(kept) !== '') {
          entry.id = String(kept);
        }
      }
    }
    return entries;
  }

  function normalizeTags(raw) {
    return normalizeTagEntries(raw).map((entry) => entry.name);
  }

  function isCompleteBook(raw) {
    const flags = [raw?.is_finished, raw?.is_completed, raw?.finished, raw?.completed];
    for (const flag of flags) {
      const value = toBool(flag);
      if (value !== undefined) return value;
    }
    if (typeof raw?.isComplete === 'boolean') return raw.isComplete;
    const status = firstText(raw?.status, raw?.book_status, raw?.state).toLowerCase();
    // 未完结 contains 完结: check the negative forms first.
    if (/未完|连载|更新中|ongoing|serial/.test(status)) return false;
    return /^(completed|complete|finished|finish|ended|end)$/.test(status)
      || status.includes('完结') || status.includes('完本');
  }

  // Canonical book from any observed shape: plain book, {book: {...}}
  // nesting, or flat shelf rows (book_id/book_title/book_author/...).
  // Returns null when there is no usable id (never the string "undefined").
  function normalizeBook(raw, {shelfRow = false} = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const nested = (raw.book && typeof raw.book === 'object' && !Array.isArray(raw.book))
      ? raw.book : null;
    const merged = {...(nested || {})};
    for (const [key, value] of Object.entries(raw)) {
      if (key === 'book') continue;
      if (merged[key] === undefined || merged[key] === null || merged[key] === '') {
        merged[key] = value;
      }
    }
    // In a shelf row, row.id is the shelf entry id, not the book id: a
    // flat book_* row without book_id (and without a nested book) has no
    // usable book id and must be filtered, not mapped onto the entry id.
    if (shelfRow && !nested && !validId(merged.book_id)
      && ['book_title', 'book_author', 'book_cover_url', 'book_status',
        'book_synopsis', 'book_category_name']
        .some((key) => merged[key] !== undefined)) {
      return null;
    }
    const id = validId(nested ? (nested.id ?? merged.book_id ?? merged.id)
      : (merged.book_id ?? merged.id ?? merged.bookId));
    if (!id) return null;
    const title = firstText(merged.title, merged.book_title, merged.name, merged.book_name);
    const author = firstText(
      merged.original_author, merged.author, merged.author_name,
      merged.book_author, merged.book_author_name,
      Array.isArray(merged.authors) ? merged.authors[0] : undefined,
      merged.importer_name);
    // Keep the whole authors array (deduped, capped), not just [0]:
    // Detail.authors is string[] and multi-author books lost names.
    const authors = [...new Set([
      author,
      ...(Array.isArray(merged.authors)
        ? merged.authors.slice(0, 64).map((entry) => firstText(entry)) : []),
    ].filter(Boolean))].slice(0, 16);
    const category = firstText(
      merged.category, merged.category_name, merged.book_category_name,
      merged.book_category, merged.categoryName, merged.group_name);
    const categoryIdRaw = (merged.category && typeof merged.category === 'object')
      ? (merged.category.id ?? merged.category.category_id)
      : (merged.category_id ?? merged.book_category_id ?? merged.categoryId);
    const categoryId = (categoryIdRaw === 0 || categoryIdRaw === '0')
      ? '0' : validId(categoryIdRaw);
    const tagEntries = normalizeTagEntries(merged);
    const firstCount = (...values) => {
      for (const value of values) {
        const count = toCount(value);
        if (count) return count;
      }
      return 0;
    };
    const coverRaw = firstText(
      merged.cover_url, merged.book_cover_url, merged.coverRaw,
      typeof merged.cover === 'string' ? merged.cover : merged.cover?.url,
      merged.book_cover, merged.image_url, merged.thumbnail_url, merged.coverUrl);
    return {
      id,
      bookNo: validId(merged.book_no ?? merged.bookNo),
      title,
      missingTitle: !title,
      author,
      authors,
      category: text(category, 128),
      categoryId,
      tags: tagEntries.map((entry) => entry.name),
      tagIds: Object.fromEntries(
        tagEntries.map((entry) => [entry.name, entry.id])),
      coverRaw: coverRaw.length <= 2048 ? coverRaw : '',
      synopsis: text(firstText(merged.synopsis, merged.book_synopsis,
        merged.description, merged.intro, merged.book_description), 8000),
      isComplete: isCompleteBook(merged),
      chapterCount: firstCount(merged.chapter_count, merged.book_chapter_count,
        merged.chapters_count, merged.total_chapters, merged.chapterCount),
      wordCount: firstCount(merged.word_count, merged.book_word_count,
        merged.words, merged.wordCount),
      lastChapterAt: firstText(merged.last_chapter_at, merged.book_last_chapter_at,
        merged.lastChapterAt, merged.updated_at, merged.last_update),
      lastChapterTitle: firstText(merged.last_chapter_title,
        merged.latest_chapter_title, merged.book_last_chapter_title,
        merged.lastChapterTitle),
    };
  }

  // List payloads arrive as a bare array or under books/items/list/rows/
  // results/chapters/categories/tags/data/records, sometimes nested twice.
  function unwrapList(data, depth = 0) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object' || depth > 3) return [];
    for (const key of ['books', 'items', 'list', 'rows', 'results', 'chapters',
      'categories', 'tags', 'records', 'data']) {
      const value = data[key];
      if (Array.isArray(value)) return value;
      if (value && typeof value === 'object') {
        const inner = unwrapList(value, depth + 1);
        if (inner.length) return inner;
      }
    }
    if (data.book && typeof data.book === 'object') return [data];
    return [];
  }

  function unwrapPage(data) {
    const rows = unwrapList(data);
    // Pagination fields may sit on the outer object, in a pagination
    // sub-object, or beside the rows in a nested container.
    const containers = [];
    const collect = (value, depth) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || depth > 3) {
        return;
      }
      containers.push(value);
      for (const key of ['pagination', 'page_info', 'meta', 'data']) {
        collect(value[key], depth + 1);
      }
    };
    collect(data, 0);
    const pick = (...keys) => {
      for (const container of containers) {
        for (const key of keys) {
          const value = container[key];
          if (value !== undefined && value !== null && value !== '') {
            return value;
          }
        }
      }
      return undefined;
    };
    const totalRaw = pick('total', 'total_count', 'count');
    const totalPagesRaw = pick('total_pages', 'totalPages', 'pages');
    const total = toCount(totalRaw);
    const totalPages = toCount(totalPagesRaw);
    // An explicitly reported total of 0 is still authoritative.
    const totalKnown = totalRaw !== undefined
      && (typeof totalRaw === 'number' || typeof totalRaw === 'string')
      && Number.isFinite(Number(totalRaw)) && Number(totalRaw) >= 0;
    const pageSize = toCount(pick('page_size', 'per_page', 'pageSize'))
      || PAGE_SIZE;
    return {rows, total, totalPages, pageSize, totalKnown};
  }

  // ---- cover / image URLs ------------------------------------------------------
  // Only declared hosts (site patterns + img.321cdn.com) are ever returned;
  // undeclared CDN URLs are dropped instead of producing a broken chain.
  function normalizeImageUrl(input, rawValue, {thumbnail = false} = {}) {
    let raw = text(rawValue);
    if (!raw || raw.length > 2048 || /^data:/i.test(raw)
      || /[\s\u0000-\u001f\u007f\\]/.test(raw)) return undefined;
    if (raw.startsWith('//')) raw = 'https:' + raw;
    let hostname = null;
    let pathPart = raw;
    const absolute = raw.match(/^https?:\/\/([^/?#]+)([^?#]*)/i);
    if (absolute) {
      hostname = parseHostname(absolute[1]);
      pathPart = absolute[2] || '/';
      if (!hostname || !isDeclaredImageHost(hostname)) return undefined;
    } else if (!raw.startsWith('/')) {
      pathPart = '/' + raw.replace(/^\.?\//, '');
    }
    if (thumbnail) {
      const media = pathPart.match(/\/api\/v1\/media\/(?:t\/\d+\/)?([0-9A-Za-z_-]{8,})/);
      if (media) return `https://img.321cdn.com/api/v1/media/t/256/${media[1]}`;
    }
    if (absolute) {
      // Upgrade http on declared hosts; keep https as-is (query preserved).
      return 'https://' + hostname + raw.slice(raw.indexOf(absolute[1]) + absolute[1].length);
    }
    return base(input) + (raw.startsWith('/') ? raw : pathPart);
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

  function coverResource(input, book) {
    const rawUrl = normalizeImageUrl(input, book.coverRaw, {thumbnail: true});
    const url = rawUrl ? encodeCoverUrl(rawUrl) : rawUrl;
    if (!url) return undefined;
    // Resource.headers contract allows Referer on a declared origin.
    return {url, headers: {Referer: base(input) + '/'}};
  }

  function wordLabel(count) {
    const n = Number(count) || 0;
    if (!n) return '';
    return n >= 10000
      ? `${(n / 10000).toFixed(1).replace(/\.0$/, '')}万字` : `${n}字`;
  }

  function toItem(input, raw, {placeholderTitle} = {}) {
    const book = normalizeBook(raw);
    if (!book) return null;
    const subtitle = [
      book.category,
      wordLabel(book.wordCount),
      book.isComplete ? '已完结' : '连载中',
      book.missingTitle ? '书名信息缺失' : '',
    ].filter(Boolean).join(' · ');
    const cover = coverResource(input, book);
    // tags and tagIds must describe exactly the same set: build the
    // final (deduped, truncated) list first, then map every entry.
    // SDK tagIds: at most 16 pairs, key <= 64 chars, id <= 512. Cap
    // here (text() is surrogate-safe) so one over-long server tag name
    // cannot make the host reject the whole item; tags/tagIds still
    // describe exactly the same final set.
    const rawTagNames = [...new Set(
      [book.category, ...book.tags].filter(Boolean))].slice(0, 16);
    const tagNames = [...new Set(rawTagNames.map((name) => text(name, 64)))];
    const tagIds = Object.fromEntries(rawTagNames.map((name) => [
      text(name, 64),
      text(name === book.category && book.categoryId
        ? book.categoryId
        : (book.tagIds?.[name] ?? name), 512),
    ]));
    const authors = [...new Set(
      (Array.isArray(book.authors) && book.authors.length
        ? book.authors : [book.author])
        .map((name) => text(name, 128)).filter(Boolean))].slice(0, 16);
    return {
      id: book.id,
      title: text(book.title, 200) || placeholderTitle || '未命名',
      url: `${base(input)}/books/${encodeURIComponent(book.bookNo || book.id)}`,
      ...(cover ? {cover} : {}),
      ...(authors.length ? {authors, authorId: authors[0]} : {}),
      ...(book.synopsis ? {description: text(book.synopsis, 600)} : {}),
      ...(subtitle ? {subtitle} : {}),
      tags: tagNames,
      tagIds,
      isComplete: book.isComplete,
      ...(book.chapterCount ? {chapterCount: book.chapterCount} : {}),
      ...(book.lastChapterTitle
        ? {latestChapter: text(book.lastChapterTitle, 200)} : {}),
      ...(book.wordCount ? {wordCount: book.wordCount} : {}),
      ...(book.lastChapterAt ? {lastUpdate: text(book.lastChapterAt, 64)} : {}),
      ...(book.missingTitle ? {metadata: {missingTitle: true}} : {}),
    };
  }

  function pageResult(input, data, pageNumber, {countMissingTitles = false, shelfRows = false} = {}) {
    const {rows, total, totalPages, pageSize, totalKnown} = unwrapPage(data);
    const seen = new Set();
    const books = [];
    for (const row of rows.slice(0, 1000)) {
      const book = normalizeBook(row, {shelfRow: shelfRows});
      if (!book || seen.has(book.id)) continue;
      seen.add(book.id);
      books.push(book);
    }
    const missingTotal = books.filter((book) => book.missingTitle).length;
    let missingIndex = 0;
    const items = books.map((book) => {
      let placeholderTitle;
      if (book.missingTitle) {
        missingIndex += 1;
        placeholderTitle = countMissingTitles && missingTotal > 0
          ? `未命名书籍（书名缺失 ${missingIndex}/${missingTotal}）`
          : '未命名';
      }
      return toItem(input, book, {placeholderTitle});
    }).filter(Boolean);
    // Next page from total/total_pages when known: a last page that is
    // exactly full (e.g. total=48, page 2 of 24) must not invent another
    // page. Only fall back to the "full page" heuristic with no totals.
    let nextPage = null;
    if (totalPages) {
      nextPage = pageNumber < totalPages ? pageNumber + 1 : null;
    } else if (totalKnown) {
      nextPage = pageNumber * pageSize < total ? pageNumber + 1 : null;
    } else if (rows.length >= PAGE_SIZE && rows.length > 0) {
      nextPage = pageNumber + 1;
    }
    return {items, nextPage, ...(totalKnown ? {total} : {})};
  }

  function queryString(params) {
    const parts = [];
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        parts.push(`${key}=${encodeURIComponent(value)}`);
      }
    }
    return parts.length ? '?' + parts.join('&') : '';
  }

  const firstFilter = (input, key) => {
    const value = input?.filter?.[key];
    return Array.isArray(value) ? text(value[0]) : text(value);
  };

  const SORT_BY = {
    latest: 'last_chapter_at', hot: 'hot', popular: 'view_count',
    favorites: 'favorite_count', words: 'word_count', newest: 'created_at',
  };
  const sortParams = (input) => ({
    sort_by: SORT_BY[firstFilter(input, 'sort')] || 'last_chapter_at',
    sort_order: 'desc',
  });

  // Short-TTL in-process memo with single-flight, keyed by caller.
  function memoCache() {
    const entries = new Map();
    return {
      async get(key, ttlMs, loader) {
        const hit = entries.get(key);
        if (hit && Date.now() < hit.expiresAt) return hit.promise;
        const promise = Promise.resolve().then(loader);
        entries.set(key, {promise, expiresAt: Date.now() + ttlMs});
        // Bound growth: expired entries are otherwise only evicted
        // when the same key is revisited.
        while (entries.size > 200) {
          entries.delete(entries.keys().next().value);
        }
        promise.catch(() => {
          if (entries.get(key)?.promise === promise) entries.delete(key);
        });
        return promise;
      },
      clear() { entries.clear(); },
      delete(key) { entries.delete(key); },
    };
  }
  const chaptersCache = memoCache();
  const filtersCache = memoCache();
  const blockCache = memoCache();

  // host.cache (16 MiB volatile LRU, Orbis v0.1.2+) survives plugin
  // re-instantiation, unlike the in-process memos above: filters,
  // chapter lists and the shelf id set are worth persisting there for
  // their short TTLs. Everything is best-effort and shape-validated on
  // read; an absent/corrupt entry just falls through to the network.
  // Keys bind plugin version + site (+ account fingerprint where the
  // payload is account-bound), never a token itself.
  async function hostCacheGetJson(key) {
    try {
      if (typeof host.cache?.get !== 'function') return null;
      const raw = await host.cache.get(key, {encoding: 'utf8'});
      if (raw && typeof raw === 'object') return raw;
      if (typeof raw !== 'string' || !raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch { return null; }
  }
  async function hostCacheSetJson(key, value, ttlMs) {
    try {
      if (typeof host.cache?.set !== 'function') return;
      await host.cache.set(key, JSON.stringify(value), {ttlMs});
    } catch { /* cache is optional */ }
  }
  async function hostCacheRemove(key) {
    try {
      if (typeof host.cache?.remove === 'function') {
        await host.cache.remove(key);
      }
    } catch { /* cache is optional */ }
  }
  const hostCacheKey = (kind, site, extra = '') =>
    `alicesw:v${PLUGIN_VERSION}:${kind}:${site}${extra ? ':' + extra : ''}`;

  function optionMap(data) {
    const options = {};
    const rows = unwrapList(data);
    if (!rows.length && data && typeof data === 'object' && !Array.isArray(data)) {
      // Map shape {id: name}.
      for (const [key, value] of Object.entries(data).slice(0, 1000)) {
        const name = text(firstText(value), 128);
        // id 0 is a real option (e.g. 全部), not a missing id.
        if (name && (key === '0' || validId(key))) options[key] = name;
      }
      return options;
    }
    for (const row of rows.slice(0, 1000)) {
      if (typeof row === 'string') {
        if (text(row)) options[text(row, 512)] = text(row, 128);
        continue;
      }
      if (!row || typeof row !== 'object') continue;
      const name = text(firstText(row.name, row.title, row.label, row.tag_name,
        row.category_name), 128);
      if (!name) continue;
      const rawId = row.id ?? row.category_id ?? row.tag_id;
      const id = (rawId === 0 || rawId === '0')
        ? '0' : validId(rawId) || name;
      options[id] = name;
    }
    return options;
  }

  const NAMED_ENTITIES = {
    nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&',
    mdash: '—', ndash: '–', hellip: '…', lsquo: '‘', rsquo: '’',
    ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™',
    middot: '·', bull: '•', laquo: '«', raquo: '»', deg: '°',
    times: '×', divide: '÷', plusmn: '±', micro: 'µ', para: '¶',
    sect: '§', dagger: '†', Dagger: '‡', permil: '‰', prime: '′',
    Prime: '″', larr: '←', uarr: '↑', rarr: '→', darr: '↓',
    harr: '↔', minus: '−', infin: '∞', ne: '≠', le: '≤', ge: '≥',
    alpha: 'α', beta: 'β', gamma: 'γ', pi: 'π', omega: 'ω',
    Alpha: 'Α', Beta: 'Β', Gamma: 'Γ', Pi: 'Π', Omega: 'Ω',
  };

  // /users/me identity: an empty object (or one with only blank fields)
  // is not a logged-in account. Returns null without an identifier.
  function meIdentity(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const candidates = [raw.user, raw.profile, raw.data, raw];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== 'object'
        || Array.isArray(candidate)) {
        continue;
      }
      const id = validId(candidate.id ?? candidate.user_id
        ?? candidate.userId ?? candidate.uid);
      const username = text(candidate.username || candidate.user_name
        || candidate.account || candidate.handle);
      const nickname = text(candidate.nickname || candidate.display_name
        || candidate.displayName || candidate.name);
      const email = text(candidate.email);
      if (id || username || nickname || email) {
        return {id, username, nickname, email};
      }
    }
    return null;
  }


  // ---- account / bookshelf detection surface ------------------------------
  // Shared by profile/accountProfile/library/accountCollections so the
  // host source check and the shelf page all read the same truth.
  const SHELF_COLLECTION_ID = 'alicesw-bookshelf';
  const LOGIN_GUIDE = '点插件「登录」，按引导在手机浏览器登录站点后复制'
    + ' access_token（建议连 refresh_token 一起）整段粘贴登录';

  async function requireShelfSession(input) {
    const session = await loadSession(input);
    if (!session?.access && !session?.refresh) {
      throw makeError('AUTH_REQUIRED', `还没登录爱丽丝书屋：${LOGIN_GUIDE}`);
    }
    return session;
  }

  async function fetchShelfPage(input, pageNumber, pageSize = PAGE_SIZE) {
    const data = await api(input, '/bookshelf' + queryString({
      page: pageNumber, page_size: pageSize,
    }), {auth: true});
    return {data, ...unwrapPage(data)};
  }

  // Shelf book count (+ whether itemId is on it). The count comes from
  // the pagination total; containsItem scans pages until found or the
  // shelf ends (bounded, shelf pages are small).
  // Shelf id set + count, cached 60s in host.cache keyed by site +
  // account fingerprint. Without it, accountCollections({itemId}) for
  // a book NOT on the shelf scanned every shelf page (up to 50
  // requests) on every call. Invalidated on add (below); a website-side
  // change can lag by at most the TTL.
  async function shelfSnapshot(input) {
    const session = await loadSession(input);
    const accountFp = session
      ? fingerprint(session.access || session.refresh) : 'anon';
    const key = hostCacheKey('shelf', base(input), accountFp);
    const cached = await hostCacheGetJson(key);
    if (cached && Array.isArray(cached.ids)
        && cached.ids.length <= 5000
        && cached.ids.every((id) => typeof id === 'string' && id)
        && (cached.count === null
          || (Number.isSafeInteger(cached.count) && cached.count >= 0))) {
      return {count: cached.count, ids: cached.ids, key};
    }
    let count = null;
    let complete = false;
    const ids = [];
    const seen = new Set();
    for (let pageNumber = 1; pageNumber <= 50; pageNumber += 1) {
      const {rows, total, totalPages, totalKnown} =
        await fetchShelfPage(input, pageNumber, 100);
      if (count === null && totalKnown) count = total;
      for (const row of rows) {
        const book = normalizeBook(row, {shelfRow: true});
        if (book && !seen.has(book.id)) {
          seen.add(book.id);
          ids.push(book.id);
        }
      }
      const more = totalPages ? pageNumber < totalPages
        : totalKnown ? pageNumber * 100 < total
        : rows.length >= 100;
      if (!more) { complete = true; break; }
    }
    // Only cache a complete scan: a scan stopped at the 50-page bound
    // with more pages unread would otherwise serve a partial id set
    // as authoritative containsItem for the whole TTL.
    if (complete && ids.length <= 5000) {
      await hostCacheSetJson(key, {count, ids}, SHELF_TTL_MS);
    }
    return {count, ids, key};
  }

  async function shelfState(input, itemId) {
    const wanted = validId(itemId);
    if (!wanted) {
      // Count-only: one page for the total, no full-shelf scan.
      const {total, totalKnown} = await fetchShelfPage(input, 1, 100);
      return {count: totalKnown ? total : null, containsItem: undefined};
    }
    const {count, ids} = await shelfSnapshot(input);
    return {
      count,
      containsItem: wanted ? ids.includes(wanted) : undefined,
    };
  }

  async function invalidateShelfCache(input) {
    const session = await loadSession(input).catch(() => null);
    const accountFp = session
      ? fingerprint(session.access || session.refresh) : 'anon';
    await hostCacheRemove(hostCacheKey('shelf', base(input), accountFp));
  }

  async function addBookToShelf(input, itemId) {
    try {
      await api(input, `/bookshelf/books/${encodeURIComponent(itemId)}`, {
        // Adding is idempotent (already-on-shelf counts as success
        // below), so an ambiguous connection failure may replay on
        // the next mirror instead of failing the add outright.
        method: 'POST', body: {}, auth: true,
        replayOnConnectionFailure: true,
      });
    } catch (error) {
      // Idempotent: already on the shelf counts as success.
      const status = error?.status;
      const serverCode = Number(error?.serverCode);
      const already = /已在书架|已经在书架|已加入书架|已收藏|重复|already/i
        .test(`${error?.serverMessage || ''} ${error?.message || ''} ${error?.serverCode ?? ''}`);
      if ((status === 400 || status === 409 || serverCode === 400
        || serverCode === 409) && already) {
        await invalidateShelfCache(input);
        return {ok: true, message: '这本书已经在爱丽丝书屋书架里了'};
      }
      throw error;
    }
    await invalidateShelfCache(input);
    return {ok: true, message: '已加入爱丽丝书屋书架'};
  }

  // Real login state for profile/accountProfile: a stored token is only
  // "logged in" once /users/me confirms it; expired/invalid tokens
  // report logged out with re-paste guidance instead of throwing.
  async function meState(input) {
    const session = await loadSession(input);
    if (!session?.access && !session?.refresh) {
      return {loggedIn: false, message: `还没登录爱丽丝书屋：${LOGIN_GUIDE}`};
    }
    let raw;
    try {
      raw = await api(input, '/users/me', {auth: true});
    } catch (error) {
      if (error?.code === 'AUTH_REQUIRED') {
        return {loggedIn: false,
          message: `爱丽丝书屋登录已失效（令牌过期或无效）：重新${LOGIN_GUIDE}`};
      }
      throw error;
    }
    const me = meIdentity(raw);
    if (!me) {
      return {loggedIn: false,
        message: `爱丽丝书屋登录已失效（站点没返回账号信息）：重新${LOGIN_GUIDE}`};
    }
    // Email is identity evidence, not a display name: never surface
    // it as the nickname when an id fallback exists.
    const nickname = text(me.nickname || me.username || me.id, 512);
    const name = text(me.username || me.nickname || me.id, 512);
    return {loggedIn: true, nickname, name, me};
  }

  return {
    async settings() {
      // Short titles, near-zero descriptions; tokens live on the login
      // page only (legacy settings tokens are still read as fallback).
      return {
        items: [
          {
            key: 'site', title: '站点', type: 'radio', role: 'mirror',
            options: {...SITES}, defaultValue: DEFAULT_SITE,
            description: '国内优先，连不上自动回退永久地址',
          },
          {
            key: 'customSite', title: '自定义域名', type: 'text',
            description: '可选，填了优先且不回退。如 alicesw7.homes',
            placeholder: 'alicesw7.homes',
          },
          {
            key: 'discover', title: '发现', type: 'radio',
            options: {weekly: '热度周榜', latest: '最近更新'},
            defaultValue: 'weekly',
          },
          {
            key: 'splitParagraphs', title: '段落拆分', type: 'radio',
            options: {moderate: '适中', fine: '拆细', off: '不拆'},
            defaultValue: 'moderate',
          },
        ],
      };
    },

    async loginUi(input) {
      // Guided paste, not web login: the site keeps its tokens in browser
      // localStorage and the API only accepts Bearer tokens, so capturing
      // cookies after an in-app web login would fake a login that then
      // 401s everywhere. webLoginUrl is only an entry to the site login
      // page (follows the chosen mirror/custom domain); cookie capture
      // stays off and no cookie is required. The bookmarklet below runs
      // in the user's own phone browser on the logged-in site page and
      // shows both tokens in one prompt to copy; login() splits the
      // combined paste. (Chrome Android strips "javascript:" pasted
      // into the address bar, hence the bookmark route; the in-app
      // webview's localStorage cannot be read back, so the copy step
      // must happen in the phone browser, same domain.)
      const site = base(input);
      return {
        webLoginUrl: site + '/login',
        captureWebCookies: false,
        fields: [
          {key: 'accessToken', label: 'access_token', type: 'password', secret: true},
          {key: 'refreshToken', label: 'refresh_token（可选）', type: 'password', secret: true},
        ],
        tips: [
          '书架和登录后章节需要账号令牌。站点令牌只存在浏览器里，插件没法替你登录，要复制一次；只浏览和读免费章节不用填。',
          `1. 用手机浏览器打开 ${site} 并登录账号（上方网页入口也能打开登录页，但复制令牌要在手机浏览器里做，应用内网页的令牌复制不出来）。`,
          '2. 把下面整行存成浏览器书签的网址（随便收藏一页，编辑它：名字改成 alice，网址换成这行）：',
          "javascript:prompt('全选复制，粘贴到插件 access_token 框',(localStorage.getItem('access_token')||'')+' '+(localStorage.getItem('refresh_token')||''))",
          '3. 回到已登录的站点页面，点浏览器地址栏，输入 alice，点带星号的那条书签，弹窗里全选复制。',
          '4. 回到这里，把复制内容整段粘贴到 access_token 框（两个令牌一起粘，插件会自动拆分），点登录。',
          '电脑更简单：浏览器登录后按 F12，应用/存储 → localStorage，复制 access_token 和 refresh_token 分别填。令牌等同账号凭证，不要发给任何人。',
          `令牌只存在复制它的那个站点（当前 ${site}）的浏览器里、站点之间不互通；插件会记住绑定站点，连不上镜像时自动回退到它。以后换站点书架不会丢，最多从新站点重新复制一次令牌。`,
        ].join('\n'),
      };
    },

    async login(values) {
      // Host form shapes: fields at the top level, or nested under
      // values / fields / data (each possibly carrying its own settings
      // or site passthrough). Top level wins over nested layers.
      const root = (values && typeof values === 'object') ? values : {};
      const layers = [root, root.values, root.fields, root.data, root.input]
        .filter((layer) => layer && typeof layer === 'object'
          && !Array.isArray(layer));
      const pick = (...keys) => {
        for (const layer of layers) {
          for (const key of keys) {
            if (text(layer[key])) return text(layer[key]);
            if (text(layer.settings?.[key])) return text(layer.settings[key]);
          }
        }
        return '';
      };
      const settings = {};
      for (const layer of [...layers].reverse()) {
        if (layer.settings && typeof layer.settings === 'object') {
          Object.assign(settings, layer.settings);
        }
      }
      const input = {
        ...root,
        settings,
        site: pick('site') || root.site,
        customSite: pick('customSite') || root.customSite,
        activeOrigin: pick('activeOrigin') || root.activeOrigin,
        origin: pick('origin') || root.origin,
      };
      base(input); // reject undeclared custom domains before sending tokens
      const {access, refresh} = normalizeTokens(
        pick('accessToken', 'access_token'),
        pick('refreshToken', 'refresh_token'));
      const generationAtStart = sessionGeneration;
      if (!access && !refresh) {
        throw makeError('BAD_INPUT', '请填入 access_token');
      }
      if (access.length > 16384 || refresh.length > 16384) {
        throw makeError('BAD_INPUT', '令牌过长，请确认只粘贴了令牌本身');
      }
      const baseSettingsHash = settingsHashOf(input);
      let session = {
        access, refresh, origin: 'login', site: base(input),
        settingsHash: `${fingerprint(access)}:${fingerprint(refresh)}`,
        baseSettingsHash,
      };
      // Validate before replacing any prior session: pasting a wrong new
      // token must not destroy a working login. The one exception is a
      // refresh rotation: the server may revoke the old refresh token the
      // moment it issues new ones, so a rotated session is persisted
      // immediately, before the next network call can fail and lose it.
      // If validation then fails on auth grounds, the prior session is
      // restored; on a network failure the rotated session stays.
      const priorMemo = sessionMemo;
      const priorMemoHash = sessionMemoSettingsHash;
      const priorLoggedOut = loggedOutState;
      let priorStored = null;
      let persistedRenewed = false;
      const notePersistedRenewed = () => {
        if (generationAtStart !== sessionGeneration) return;
        persistedRenewed = true;
        loggedOutState = null; // explicit login supersedes the tombstone
      };
      try {
        priorStored = await readStoredSession();
        if (!access && refresh) {
          const renewed = await refreshSession(input, session, {
            persist: true, allowLoggedOut: true,
            generation: generationAtStart,
          });
          if (!renewed) {
            throw makeError('AUTH_REQUIRED', 'refresh_token 无效或已过期，请重新从浏览器复制');
          }
          session = renewed;
          notePersistedRenewed();
        }
        let renewedDuringValidate = null;
        let validatedSite = '';
        const raw = await api(input, '/users/me', {
          auth: true,
          session,
          onSiteUsed: (site) => { validatedSite = site; },
          persistRefresh: true,
          refreshAllowLoggedOut: true,
          refreshGeneration: generationAtStart,
          onSessionRenewed: (renewed) => {
            renewedDuringValidate = renewed;
            notePersistedRenewed();
          },
        });
        const me = meIdentity(raw);
        if (!me) {
          throw makeError('AUTH_REQUIRED', '令牌无效或已过期，请重新从浏览器复制');
        }
        if (generationAtStart !== sessionGeneration) {
          // A logout landed while validating; it wins over this login,
          // and its tombstone must not be cleared by the catch below.
          const error = makeError('AUTH_REQUIRED', '已退出登录，请重新登录');
          error.supersededByLogout = true;
          throw error;
        }
        if (renewedDuringValidate) session = renewedDuringValidate;
        // Bind the session to the site that actually validated the
        // token (it may be the bound/permanent fallback, not the
        // domestic mirror the paste was aimed at).
        if (validatedSite) session = {...session, site: validatedSite};
        loggedOutState = null;
        await saveSession(session, baseSettingsHash, generationAtStart);
        await clearTicket(); // ticket is account-bound
        chaptersCache.clear();
        // Never hand the token back to the host; the contract makes
        // session optional and the plugin keeps it in its own storage.
        const nickname = text(me.nickname || me.username || me.id, 512);
        return {
          loggedIn: true,
          ...(nickname ? {nickname} : {}),
        };
      } catch (error) {
        if (error?.code === 'AUTH_REQUIRED' && !error.supersededByLogout
          && persistedRenewed
          && generationAtStart === sessionGeneration) {
          // Auth failure after a rotation had already replaced the prior
          // session on disk: put the prior session back. Without a
          // rotation nothing was touched, so the prior session simply
          // stays as it was.
          sessionMemo = priorMemo;
          sessionMemoSettingsHash = priorMemoHash;
          loggedOutState = priorLoggedOut;
          try {
            if (priorStored) {
              await host.storage?.set(SESSION_KEY,
                JSON.stringify(priorStored));
            } else {
              await host.storage?.remove(SESSION_KEY);
            }
          } catch { /* memo restored; storage best-effort */ }
        }
        throw error;
      }
    },

    async logout(input) {
      // Capture the outgoing session BEFORE clearing the memo (reading
      // sessionMemo after nulling it always yielded null, so a logout
      // without settings in the input recorded nothing and the resulting
      // unknown tombstone suppressed every later token).
      const memoBefore = sessionMemo;
      const currentHash = settingsHashOf(input || {});
      // Synchronously invalidate in-flight refresh/login persistence and
      // raise the tombstone before any await, so nothing completing
      // during logout can resurrect the session.
      sessionGeneration += 1;
      refreshFlights.clear();
      loggedOutState = {
        settingsHash: currentHash
          || memoBefore?.baseSettingsHash || memoBefore?.settingsHash || '',
        unknown: !(currentHash || memoBefore?.baseSettingsHash
          || memoBefore?.settingsHash),
        sessionHash: sessionHashOf(memoBefore),
        observedHash: '',
      };
      sessionMemo = null;
      sessionMemoSettingsHash = null;
      const stored = await readStoredSession();
      const knownHash = currentHash
        || memoBefore?.baseSettingsHash || memoBefore?.settingsHash
        || stored?.baseSettingsHash || stored?.settingsHash || '';
      const sessionHash = sessionHashOf(memoBefore)
        || sessionHashOf(stored) || stored?.sessionHash || '';
      // Tombstone: the old tokens must not immediately log the user back
      // in, but filling in different (new) tokens clears it — including
      // when the host passed no settings to logout, since the outgoing
      // session's own fingerprint is recorded for comparison.
      loggedOutState = {
        settingsHash: knownHash, unknown: !knownHash,
        sessionHash, observedHash: '',
      };
      sessionMemo = null;
      sessionMemoSettingsHash = null;
      try {
        await host.storage?.set(SESSION_KEY, JSON.stringify({
          loggedOut: true, settingsHash: knownHash,
          ...(sessionHash ? {sessionHash} : {}),
        }));
      } catch { /* ignore */ }
      await clearTicket();
      chaptersCache.clear();
      sessionMemo = null;
      sessionMemoSettingsHash = null;
      return {
        ok: true,
        loggedIn: false,
        message: '已退出登录，本地保存的令牌已清除',
      };
    },

    async profile(input) {
      const state = await meState(input);
      if (!state.loggedIn) {
        return {loggedIn: false, message: state.message};
      }
      return {
        loggedIn: true,
        nickname: state.nickname,
        name: state.name,
        message: `已登录爱丽丝书屋（${state.nickname}）`,
      };
    },

    async accountProfile(input) {
      const state = await meState(input);
      if (!state.loggedIn) return {signedIn: false};
      return {
        signedIn: true,
        displayName: text(state.nickname, 512),
        ...(state.me.username ? {handle: text(state.me.username, 512)} : {}),
      };
    },

    async filters(input) {
      const site = base(input);
      const cacheKey = hostCacheKey('filters', site);
      const cachedFilters = await hostCacheGetJson(cacheKey);
      const validGroup = (group) => group
        && typeof group === 'object' && !Array.isArray(group)
        && group.options && typeof group.options === 'object'
        && !Array.isArray(group.options)
        && Object.keys(group.options).length <= 1000
        && Object.entries(group.options).every(([key, value]) =>
          key.length <= 512 && typeof value === 'string'
          && value.length <= 128);
      if (cachedFilters?.items
          && typeof cachedFilters.items === 'object'
          && !Array.isArray(cachedFilters.items)
          && ['category', 'tag', 'status', 'sort']
            .every((key) => validGroup(cachedFilters.items[key]))) {
        return JSON.parse(JSON.stringify(cachedFilters));
      }
      let partialFilters = false;
      const result = await filtersCache.get(site, FILTERS_TTL_MS, async () => {
        const [categories, tags] = await Promise.allSettled([
          api(input, '/categories'),
          api(input, '/tags'),
        ]);
        for (const settled of [categories, tags]) {
          if (settled.status === 'rejected'
            && ['NETWORK_ERROR', 'RATE_LIMITED', 'BAD_INPUT']
              .includes(settled.reason?.code)) {
            throw settled.reason; // never swallow these into empty options
          }
        }
        if (categories.status === 'rejected' && tags.status === 'rejected') {
          throw categories.reason;
        }
        // One side failed: the empty options are a degradation, not
        // truth; do not persist them into host.cache for 10 minutes.
        partialFilters = categories.status === 'rejected'
          || tags.status === 'rejected';
        return {
          items: {
            category: {
              title: '分类',
              options: categories.status === 'fulfilled'
                ? optionMap(categories.value) : {},
            },
            tag: {
              title: '标签',
              options: tags.status === 'fulfilled' ? optionMap(tags.value) : {},
            },
            status: {
              title: '状态',
              options: {published: '连载中', completed: '已完结'},
            },
            sort: {
              title: '排序', default: 'latest',
              options: {
                latest: '最近更新', hot: '综合热门', popular: '最多阅读',
                favorites: '最多收藏', words: '字数最多', newest: '最新上架',
              },
            },
          },
        };
      });
      if (!partialFilters) {
        await hostCacheSetJson(cacheKey, result, FILTERS_TTL_MS);
      }
      return JSON.parse(JSON.stringify(result));
    },

    async latest(input) {
      const pageNumber = page(input?.page);
      const recentBooks = async () => pageResult(input, await api(input,
        '/books' + queryString({
          page: pageNumber, page_size: PAGE_SIZE,
          sort_by: 'last_chapter_at', sort_order: 'desc',
        })), pageNumber);
      // An explicit filter (category/tag/status/non-default sort, with
      // category id 0 included) is honoured via the books endpoint
      // instead of silently showing the weekly ranking.
      const filterCategory = firstFilter(input, 'category');
      const filterTag = firstFilter(input, 'tag');
      const filterStatus = firstFilter(input, 'status');
      const filterSort = firstFilter(input, 'sort');
      if (filterCategory || filterTag || filterStatus
        || (filterSort && filterSort !== 'latest')) {
        return pageResult(input, await api(input, '/books' + queryString({
          page: pageNumber, page_size: PAGE_SIZE,
          ...sortParams(input),
          keyword: text(input?.query, 200),
          category_id: filterCategory,
          tag: filterTag,
          status: filterStatus,
        })), pageNumber);
      }
      if (text(input?.settings?.discover) === 'latest') return recentBooks();
      // Discover = weekly hot ranking (热度榜, period=week). Resolve the
      // operation block id (cached per site) instead of hardcoding it. If
      // the block list shape is unrecognizable or no confident hot block
      // exists, fall back to 最近更新 rather than showing a wrong ranking
      // from a stale hardcoded id.
      const site = base(input);
      let blockId = null;
      const blockKey = hostCacheKey('hotBlock', site);
      const cachedBlock = await hostCacheGetJson(blockKey);
      if (cachedBlock && validId(cachedBlock.id)) {
        blockId = validId(cachedBlock.id);
      }
      try {
        if (!blockId) blockId = await blockCache.get(site, BLOCK_TTL_MS, async () => {
          const blocks = unwrapList(
            await api(input, '/operations/blocks?placement=ranking'));
          const candidates = blocks.filter((block) => {
            if (!block || typeof block !== 'object' || !validId(block.id)) {
              return false;
            }
            const filtered = [block.book_status, block.status, block.category_id]
              .some((value) => text(value) && text(value).toLowerCase() !== 'all');
            if (filtered) return false;
            const kind = text(block.source || block.type || block.kind).toLowerCase();
            return kind === 'hot' || text(block.title || block.name).includes('热度');
          });
          candidates.sort((a, b) => {
            const score = (block) =>
              (text(block.source).toLowerCase() === 'hot' ? 2 : 0)
              + (text(block.title || block.name).includes('热度榜') ? 1 : 0);
            return score(b) - score(a);
          });
          return candidates.length ? validId(candidates[0].id) : null;
        });
        // Cache only a confident id, never the null fallback.
        if (blockId) {
          await hostCacheSetJson(blockKey, {id: blockId}, BLOCK_TTL_MS);
        }
      } catch (error) {
        if (['RATE_LIMITED', 'BAD_INPUT'].includes(error?.code)) throw error;
        blockId = null; // block list unreadable: recent-books fallback below
      }
      if (!blockId) return recentBooks();
      try {
        const data = await api(input,
          `/operations/blocks/${encodeURIComponent(blockId)}/books` + queryString({
            page: pageNumber, page_size: PAGE_SIZE, period: 'week',
          }));
        return pageResult(input, data, pageNumber);
      } catch (error) {
        if (['RATE_LIMITED', 'BAD_INPUT', 'AUTH_REQUIRED'].includes(error?.code)) {
          throw error;
        }
        // Stale block id: drop it so the next discover re-resolves
        // instead of paying a doomed block request every time.
        blockCache.delete(site);
        await hostCacheRemove(blockKey);
        return recentBooks();
      }
    },

    async search(input) {
      const pageNumber = page(input?.page);
      const query = text(input?.query, 200);
      const tag = firstFilter(input, 'tag')
        || text(input?.tagId, 512)
        || (input?.field === 'tag' ? query : '');
      // Scoped author lookup (SDK field/authorId): the site keyword
      // search covers author names, and authorId here IS the author
      // name toItem emitted, so search by it instead of ignoring it.
      const author = text(input?.authorId, 512)
        || (input?.field === 'author' ? query : '');
      // A scoped lookup with no identity is an empty result, not
      // the whole catalogue sorted by recency.
      if ((input?.field === 'tag' && !tag)
        || (input?.field === 'author' && !author)) {
        return {items: [], nextPage: null};
      }
      const keyword = author || (tag && query === tag ? '' : query);
      const data = await api(input, '/books' + queryString({
        page: pageNumber,
        page_size: PAGE_SIZE,
        ...sortParams(input),
        keyword,
        category_id: firstFilter(input, 'category'),
        tag,
        status: firstFilter(input, 'status'),
      }));
      return pageResult(input, data, pageNumber);
    },

    async detail(input) {
      const itemId = validId(input?.itemId);
      if (!itemId) throw makeError('BAD_INPUT', '缺少书籍 id');
      // Optional auth: signed-in users get shelf/unlock state, a stale
      // token never blocks reading the public detail.
      const data = await api(input, `/books/${encodeURIComponent(itemId)}`,
        {auth: 'optional'});
      const book = normalizeBook(data);
      if (!book) throw makeError('NOT_FOUND', '站点没有返回这本书的信息');
      const item = toItem(input, book);
      return {
        ...item,
        description: text(book.synopsis, 4000) || item.description || '',
        authors: item.authors || [],
        ...(book.lastChapterTitle
          ? {latestChapter: text(book.lastChapterTitle, 200)} : {}),
      };
    },

    async chapters(input) {
      const itemId = validId(input?.itemId);
      if (!itemId) throw makeError('BAD_INPUT', '缺少书籍 id');
      const pageNumber = page(input?.page);
      const session = await loadSession(input);
      const accountFp = session
        ? fingerprint(session.access || session.refresh) : 'anon';
      const key = `${base(input)}|${itemId}|${accountFp}`;
      // Host-cache copy (same 90s TTL, account-bound key) so paging
      // through chapters does not refetch the whole list whenever the
      // host re-instantiates the plugin between page calls.
      const cacheKey = hostCacheKey('chapters', base(input),
        `${itemId}|${accountFp}`);
      const cachedChapters = await hostCacheGetJson(cacheKey);
      if (cachedChapters && Array.isArray(cachedChapters.items)
          && cachedChapters.items.length <= 30000
          && cachedChapters.items.every((chapter) => chapter
            && typeof chapter.id === 'string' && chapter.id
            && chapter.id.length <= 512
            && typeof chapter.title === 'string' && chapter.title
            && chapter.title.length <= 200
            && (chapter.vip === undefined
              || typeof chapter.vip === 'boolean')
            && (chapter.airDate === undefined
              || (typeof chapter.airDate === 'string'
                && chapter.airDate.length <= 64)))
          && new Set(cachedChapters.items.map((c) => c.id)).size
            === cachedChapters.items.length) {
        const start = (pageNumber - 1) * CHAPTER_PAGE;
        return {
          items: cachedChapters.items.slice(start, start + CHAPTER_PAGE),
          nextPage: start + CHAPTER_PAGE < cachedChapters.items.length
            ? pageNumber + 1 : null,
        };
      }
      const all = await chaptersCache.get(key, CHAPTERS_TTL_MS, async () => {
        const rows = unwrapList(await api(input,
          `/books/${encodeURIComponent(itemId)}/chapters`, {auth: 'optional'}));
        const seen = new Set();
        const mapped = [];
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue;
          const id = validId(row.chapter_no ?? row.chapter_id ?? row.id ?? row.no);
          if (!id || seen.has(id)) continue;
          seen.add(id);
          const number = row.chapter_number ?? row.number ?? row.index;
          const unlocked = toBool(row.is_unlocked ?? row.unlocked
            ?? row.is_free ?? row.free);
          const paid = toBool(row.is_vip ?? row.vip ?? row.is_paid ?? row.paid)
            || toCount(row.unlock_price ?? row.price) > 0;
          if (mapped.length >= 30000) break;
          const airDate = text(
            firstText(row.published_at, row.created_at, row.date), 64);
          mapped.push({
            id,
            title: text(row.display_title || row.title || row.chapter_title
              || row.name, 200)
              || (number !== undefined && number !== null && text(number)
                ? `第${text(number, 32)}章` : '未命名章节'),
            vip: Boolean(paid) && unlocked !== true,
            ...(airDate ? {airDate} : {}),
          });
        }
        return mapped;
      });
      await hostCacheSetJson(cacheKey, {items: all}, CHAPTERS_TTL_MS);
      const start = (pageNumber - 1) * CHAPTER_PAGE;
      return {
        items: all.slice(start, start + CHAPTER_PAGE),
        nextPage: start + CHAPTER_PAGE < all.length ? pageNumber + 1 : null,
      };
    },

    async read(input) {
      if (!validId(input?.itemId)) {
        throw makeError('BAD_INPUT', '缺少书籍 id');
      }
      const chapterId = validId(input?.chapterId);
      if (!chapterId) throw makeError('BAD_INPUT', '缺少章节 id');
      const chapterPath = `/chapters/${encodeURIComponent(chapterId)}`;
      const session = await loadSession(input);
      // Classify a chapter failure instead of treating every 401 as a
      // stale reader ticket (which blocked the anonymous fallback):
      //  - ticket: server code/message names the reader ticket -> clear
      //    it, refetch once, retry the same way;
      //  - locked: VIP/paid/unlock chapter -> AUTH_REQUIRED, anonymous
      //    reading cannot help;
      //  - auth: access_token rejected (token code, or a bare 401) ->
      //    retry anonymously so free chapters stay readable; only if
      //    anonymous is also refused is it AUTH_REQUIRED (login chapter).
      function classifyChapterError(error) {
        if (!error) return null;
        const code = String(error.serverCode ?? '');
        const message = error.serverMessage || '';
        if (/ticket/i.test(code)
          || /READER_TICKET|阅读票据|浏览器正常访问/.test(`${code} ${message}`)) {
          return 'ticket';
        }
        if (/VIP|PAYMENT|PAID|UNLOCK|SUBSCRIPTION|PREMIUM/i.test(code)
          || /付费章节|需要解锁|解锁后|会员专享|VIP章节/.test(message)) {
          return 'locked';
        }
        if (error.code === 'AUTH_REQUIRED') return 'auth';
        return null;
      }
      // An auth refusal that explicitly names login/the token, as opposed
      // to a bare 401 with no code or message (which, anonymously, could
      // still be a stale ticket the server did not label).
      function explicitAuthError(error) {
        const code = String(error?.serverCode ?? '');
        const message = error?.serverMessage || '';
        return /UNAUTHORIZED|AUTH|TOKEN|LOGIN/i.test(code)
          || /登录|登陆|令牌|token|unauthorized/i.test(message);
      }
      let {token: ticket, site: ticketSite} = await readerTicket(input);
      let useAuth = Boolean(session?.access || session?.refresh);
      let ticketRetried = false;
      let data;
      for (;;) {
        try {
          data = await api(input, chapterPath, {
            ...(useAuth ? {auth: true} : {}),
            // The ticket may be bound to its issuing site: start the
            // chapter request there instead of on a mirror that
            // would reject the ticket (or never minted it).
            preferredSite: ticketSite,
            headers: {
              'X-Reader-Client': 'web-reader-1',
              'X-Reader-Token': ticket,
            },
          });
          break;
        } catch (error) {
          const kind = classifyChapterError(error);
          if (kind === 'ticket' && !ticketRetried) {
            // Stale ticket: clear (only if still the failed one) and
            // refetch exactly once, then judge the retry on its merits.
            ticketRetried = true;
            await clearTicket(ticket);
            ({token: ticket, site: ticketSite} = await readerTicket(input));
            continue;
          }
          if (kind === 'locked') {
            // SDK distinguishes paywall from login: a signed-in user
            // hitting a VIP/paid chapter is VIP_REQUIRED /
            // PAYMENT_REQUIRED, not AUTH_REQUIRED (which would send
            // them to re-login pointlessly). Signed out, login first.
            const vip = /VIP|SUBSCRIPTION|PREMIUM/i
              .test(String(error.serverCode ?? ''))
              || /会员专享|VIP章节/.test(error.serverMessage || '');
            throw makeError(
              useAuth ? (vip ? 'VIP_REQUIRED' : 'PAYMENT_REQUIRED')
                : 'AUTH_REQUIRED',
              '这一章需要登录或解锁：点「登录」粘贴 access_token，付费章还要在站点上解锁',
              {status: error.status, serverCode: error.serverCode,
                serverMessage: error.serverMessage});
          }
          if (kind === 'auth' && useAuth) {
            useAuth = false; // stale access_token: anonymous fallback
            continue;
          }
          if (kind === 'auth' && !ticketRetried
            && !explicitAuthError(error)) {
            // Bare anonymous 401: one ticket refetch before concluding
            // the chapter needs login.
            ticketRetried = true;
            await clearTicket(ticket);
            ({token: ticket, site: ticketSite} = await readerTicket(input));
            continue;
          }
          throw error;
        }
      }
      const chapter = (data && typeof data === 'object')
        ? (data.chapter && typeof data.chapter === 'object'
          ? {...data, ...data.chapter} : data)
        : null;
      if (!chapter) throw makeError('NOT_FOUND', '站点没有返回这一章');
      // can_read may arrive as boolean, 1/0 or "true"/"false".
      const canRead = toBool(chapter.can_read ?? chapter.canRead
        ?? chapter.readable ?? chapter.can_read_chapter);
      if (canRead === false) {
        throw makeError(session?.access || session?.refresh
            ? 'PAYMENT_REQUIRED' : 'AUTH_REQUIRED',
          '这一章需要登录或解锁：点「登录」粘贴 access_token，付费章还要在站点上解锁');
      }
      let content = firstText(chapter.content, chapter.body, chapter.html,
        chapter.text);
      const encoded = chapter.content_encoded ?? chapter.contentEncoded;
      const nonce = chapter.content_nonce ?? chapter.contentNonce;
      if (encoded && nonce) {
        // Prefer the complete body: a plain preview must not silently
        // truncate the chapter when the encoded copy is whole. Decode
        // and compare visible lengths / preview markers.
        let decoded = '';
        try {
          decoded = decodeShieldContent(String(encoded), String(nonce), ticket);
        } catch { decoded = ''; }
        const visibleLength = (html) => decodeEntities(
          String(html).replace(/<[^>]+>/g, '')).replace(/\s+/g, '').length;
        const plainLength = visibleLength(content);
        const decodedLength = visibleLength(decoded);
        const replacements = (decoded.match(/\uFFFD/g) || []).length;
        const decodedUsable = decodedLength > 0
          && (!content
            || replacements <= Math.max(2, decodedLength * 0.02));
        const previewFlag = [chapter.is_preview, chapter.preview,
          chapter.is_truncated, chapter.truncated,
          chapter.content_truncated, chapter.preview_only]
          .some((flag) => toBool(flag) === true);
        const previewMarker = /预览|试读|未完待续|登录后查看|登陆后查看|解锁后查看|付费章节/
          .test(content.slice(-200))
          || /(?:…|\.\.\.)\s*(?:<\/p>\s*)?$/.test(content.trim());
        if (decodedUsable && (!content
          || decodedLength > plainLength * 1.15 + 20
          || ((previewFlag || previewMarker)
            && decodedLength >= plainLength))) {
          content = decoded;
        }
      }
      if (!text(content)) {
        // Empty body with a session present is a locked chapter, not
        // proof the login died; anonymous still points at login.
        throw makeError(session?.access || session?.refresh
            ? 'PAYMENT_REQUIRED' : 'AUTH_REQUIRED',
          '这一章需要登录或解锁：点「登录」粘贴 access_token，付费章还要在站点上解锁');
      }
      return {kind: 'novel', blocks: htmlBlocks(input, String(content))};
    },

    async library(input) {
      const pageNumber = page(input?.page);
      await requireShelfSession(input);
      const {data} = await fetchShelfPage(input, pageNumber);
      // Flat shelf rows (book_id/book_title/...) and nested {book:{...}}
      // rows share normalizeBook via pageResult. Rows missing a title are
      // kept with a counted placeholder; rows missing an id are filtered.
      // pageResult carries the shelf total when the site reports it.
      return pageResult(input, data, pageNumber, {countMissingTitles: true, shelfRows: true});
    },

    async addToLibrary(input) {
      const itemId = validId(input?.itemId);
      if (!itemId) throw makeError('BAD_INPUT', '缺少书籍 id');
      await requireShelfSession(input);
      return addBookToShelf(input, itemId);
    },

    async removeFromLibrary(input) {
      if (!validId(input?.itemId)) {
        throw makeError('BAD_INPUT', '缺少书籍 id');
      }
      // The sandbox only allows GET/POST; the site removes via DELETE.
      // manifest.features deliberately does not declare removeFromLibrary,
      // so the host does not offer the control; this stays as a clear
      // explanation if it is ever called anyway.
      throw makeError('UNSUPPORTED_METHOD', '插件里暂时移不出书架，请在爱丽丝书屋网站上移除');
    },

    // The site shelf as one host-visible collection, so source checks
    // and the favorites page can see the account shelf and its count.
    async accountCollections(input) {
      await requireShelfSession(input);
      const {count, containsItem} = await shelfState(input, input?.itemId);
      return {
        canCreate: false,
        collections: [{
          id: SHELF_COLLECTION_ID,
          title: '我的书架',
          subtitle: '爱丽丝书屋账号书架（插件内只能加入，移除请在网站上操作）',
          ...(count !== null ? {count} : {}),
          kind: 'shelf',
          writable: true,
          ...(containsItem !== undefined ? {containsItem} : {}),
          canCreate: false,
        }],
      };
    },

    async mutateCollection(input) {
      const action = text(input?.action);
      if (action === 'remove' || action === 'create') {
        throw makeError('UNSUPPORTED_METHOD', action === 'remove'
          ? '插件里暂时移不出书架（站点移除走 DELETE，沙箱不允许），请在爱丽丝书屋网站上移除'
          : '爱丽丝书屋书架不能新建分组');
      }
      if (action !== 'add') {
        throw makeError('BAD_INPUT', `不支持的书架操作：${text(action, 40)}`);
      }
      if (text(input?.collectionId) !== SHELF_COLLECTION_ID) {
        throw makeError('NOT_FOUND', '这个书架集合不存在，请刷新后重试');
      }
      const ids = [...new Set([
        ...(Array.isArray(input?.itemIds) ? input.itemIds : []),
        ...(input?.itemId ? [input.itemId] : []),
      ].map(validId).filter(Boolean))];
      if (!ids.length) throw makeError('BAD_INPUT', '缺少书籍 id');
      // Sequential adds: bound the batch so one call cannot loop
      // unboundedly against the site / host timeout.
      if (ids.length > 200) {
        throw makeError('BAD_INPUT', '一次最多加入 200 本，请分批操作');
      }
      await requireShelfSession(input);
      let message = '';
      for (const id of ids) {
        message = (await addBookToShelf(input, id)).message;
      }
      return {ok: true, collectionId: SHELF_COLLECTION_ID,
        message: ids.length > 1 ? `已加入爱丽丝书屋书架（${ids.length} 本）` : message};
    },

    // Host bookshelf sync: adding in Orbis adds to the site shelf;
    // removing cannot (DELETE blocked), reported honestly as unsynced.
    async syncAccountState(input) {
      if (text(input?.event) !== 'bookshelf') {
        return {ok: true, synced: false,
          message: '爱丽丝书屋只同步书架加入，其他状态不同步'};
      }
      const itemId = validId(input?.itemId);
      if (!itemId) throw makeError('BAD_INPUT', '缺少书籍 id');
      if (input?.active === false) {
        return {ok: false, synced: false,
          message: '插件里暂时移不出爱丽丝书屋书架，请在网站上移除'};
      }
      await requireShelfSession(input);
      const result = await addBookToShelf(input, itemId);
      return {ok: true, synced: true, message: result.message};
    },
  };

  // Some responses ship RC4-encoded content instead of plain HTML:
  // base64 ciphertext, key "nb-rs-v1:{nonce}:{readerTicket}".
  function decodeShieldContent(encoded, nonce, ticket) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    // Accept standard base64 and base64url (- and _), padded or not.
    const clean = String(encoded).replace(/\s+/g, '')
      .replace(/-/g, '+').replace(/_/g, '/');
    const bytes = [];
    let buffer = 0;
    let bits = 0;
    for (const char of clean) {
      if (char === '=') break;
      const value = alphabet.indexOf(char);
      if (value < 0) continue;
      buffer = (buffer << 6) | value;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((buffer >> bits) & 0xff);
      }
    }
    const key = `nb-rs-v1:${nonce}:${ticket}`;
    const box = Array.from({length: 256}, (_, i) => i);
    let j = 0;
    for (let i = 0; i < 256; i++) {
      j = (j + box[i] + key.charCodeAt(i % key.length)) & 0xff;
      [box[i], box[j]] = [box[j], box[i]];
    }
    let a = 0;
    j = 0;
    const plain = bytes.map((byte) => {
      a = (a + 1) & 0xff;
      j = (j + box[a]) & 0xff;
      [box[a], box[j]] = [box[j], box[a]];
      return byte ^ box[(box[a] + box[j]) & 0xff];
    });
    // Strict UTF-8 with replacement: invalid lead/continuation bytes,
    // overlong forms, surrogates and out-of-range code points become
    // U+FFFD instead of crashing the whole chapter.
    let result = '';
    for (let i = 0; i < plain.length;) {
      const lead = plain[i];
      if (lead < 0x80) {
        result += String.fromCharCode(lead);
        i += 1;
        continue;
      }
      const length = (lead & 0xe0) === 0xc0 ? 2
        : (lead & 0xf0) === 0xe0 ? 3
          : (lead & 0xf8) === 0xf0 ? 4 : 0;
      if (!length || i + length > plain.length
        || plain.slice(i + 1, i + length)
          .some((byte) => (byte & 0xc0) !== 0x80)) {
        result += '\uFFFD';
        i += 1;
        continue;
      }
      let code = lead & (length === 2 ? 0x1f : length === 3 ? 0x0f : 0x07);
      for (let k = 1; k < length; k++) {
        code = (code << 6) | (plain[i + k] & 0x3f);
      }
      const minimum = length === 2 ? 0x80 : length === 3 ? 0x800 : 0x10000;
      if (code < minimum || code > 0x10ffff
        || (code >= 0xd800 && code <= 0xdfff)) {
        result += '\uFFFD';
      } else {
        result += String.fromCodePoint(code);
      }
      i += length;
    }
    return result;
  }

  // Single-pass entity decoding: hex, decimal and named entities, with
  // out-of-range / surrogate / NUL code points replaced, never crashing.
  function decodeEntities(value) {
    return String(value).replace(
      /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g,
      (whole, body) => {
        if (body[0] === '#') {
          const code = body[1] === 'x' || body[1] === 'X'
            ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
          if (!Number.isFinite(code) || code <= 0 || code > 0x10FFFF
            || (code >= 0xD800 && code <= 0xDFFF)) {
            return '\uFFFD';
          }
          try { return String.fromCodePoint(code); } catch { return '\uFFFD'; }
        }
        return Object.hasOwn(NAMED_ENTITIES, body)
          ? NAMED_ENTITIES[body] : whole;
      });
  }

  function htmlBlocks(input, html) {
    const blocks = [];
    // Script/style/head content is never body text.
    const cleaned = String(html)
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
      .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, '')
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, '');
    const splitMode = text(input?.settings?.splitParagraphs) || 'moderate';
    const splitTarget = splitMode === 'fine' ? 90 : splitMode === 'off' ? 0 : 150;
    function splitParagraph(value) {
      if (!splitTarget || value.length <= splitTarget * 1.5) return [value];
      // Cut at sentence/clause/space boundaries near the target, else
      // hard-cut. Nothing is dropped: leading punctuation stays with
      // its chunk and English spaces inside a chunk are preserved.
      const chunks = [];
      let rest = value;
      while (rest.length > splitTarget * 1.5) {
        const window = rest.slice(0, Math.floor(splitTarget * 1.4));
        const minCut = Math.floor(splitTarget * 0.5);
        let cut = -1;
        const sentence = /[。！？…]+[」』】）)]*|[.!?]+["'”’)]*(?=\s|$)/g;
        let match;
        while ((match = sentence.exec(window)) !== null) {
          const end = match.index + match[0].length;
          if (end >= minCut) cut = end;
        }
        if (cut < 0) {
          const clause = /[；，、;,:：]/g;
          while ((match = clause.exec(window)) !== null) {
            const end = match.index + match[0].length;
            if (end >= minCut) cut = end;
          }
        }
        if (cut < 0) {
          const space = window.lastIndexOf(' ');
          if (space >= minCut) cut = space;
        }
        if (cut <= 0) cut = splitTarget;
        // Do not split a surrogate pair.
        const before = rest.charCodeAt(cut - 1);
        if (before >= 0xd800 && before <= 0xdbff) cut -= 1;
        const chunk = rest.slice(0, cut).trim();
        if (chunk) chunks.push(chunk);
        rest = rest.slice(cut).replace(/^\s+/, '');
        if (!rest) break;
      }
      if (rest) {
        if (chunks.length && rest.length < splitTarget * 0.4
          && chunks[chunks.length - 1].length + rest.length
            <= splitTarget * 1.5) {
          const joiner = /[A-Za-z0-9]$/.test(chunks[chunks.length - 1])
            && /^[A-Za-z0-9]/.test(rest) ? ' ' : '';
          chunks[chunks.length - 1] += joiner + rest;
        } else {
          chunks.push(rest);
        }
      }
      return chunks.length ? chunks : [value];
    }
    const pushText = (raw) => {
      const value = decodeEntities(String(raw).replace(/<[^>]+>/g, ''))
        .replace(/\s+/g, ' ').trim();
      if (!value) return;
      for (const part of splitParagraph(value)) {
        blocks.push({type: 'paragraph', text: part});
      }
    };
    const pushImagePlaceholder = () => {
      const placeholder = '（图片无法显示）';
      const last = blocks[blocks.length - 1];
      if (last?.type === 'paragraph' && last.text === placeholder) return;
      blocks.push({type: 'paragraph', text: placeholder});
    };
    const imageFromTag = (tag) => {
      const attrs = {};
      const attrPattern = /([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
      let attrMatch;
      while ((attrMatch = attrPattern.exec(tag)) !== null) {
        attrs[attrMatch[1].toLowerCase()] =
          attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
      }
      const srcsetUrl = (srcset) => {
        if (!srcset) return '';
        const candidates = srcset.split(',').map((part) => {
          const bits = part.trim().split(/\s+/);
          const width = Number((bits[1] || '').replace(/w$/i, '')) || 0;
          return {url: bits[0] || '', width};
        }).filter((candidate) => candidate.url);
        if (!candidates.length) return '';
        candidates.sort((a, b) => b.width - a.width);
        return candidates[0].url;
      };
      const usable = (value) => {
        const decoded = decodeEntities(text(value));
        return decoded && !/^data:/i.test(decoded)
          && !/placeholder|blank\.|spacer/i.test(decoded) ? decoded : '';
      };
      // Lazy-load attributes win over a placeholder src.
      const raw = usable(attrs['data-src']) || usable(attrs['data-original'])
        || usable(attrs['data-lazy-src']) || usable(srcsetUrl(attrs.srcset))
        || usable(attrs.src);
      if (!raw) return null;
      return normalizeImageUrl(input, raw);
    };
    // Images and block-level tags are tokens in document order, so an
    // image nested in <p>/<div>/<figure> keeps its place between the
    // surrounding text, and div/li/h1/blockquote/etc. each separate
    // paragraphs instead of being concatenated.
    const tokenPattern = /<img\b[^>]*>|<br\s*\/?>|<\/?(?:p|div|li|h[1-6]|blockquote|section|article|header|footer|main|ul|ol|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|pre|figure|figcaption|hr|address|aside|nav)\b[^>]*>/gi;
    let match;
    let lastIndex = 0;
    let sawMarkup = false;
    while ((match = tokenPattern.exec(cleaned)) !== null) {
      sawMarkup = true;
      if (match.index > lastIndex) pushText(cleaned.slice(lastIndex, match.index));
      if (/^<img/i.test(match[0])) {
        const url = imageFromTag(match[0]);
        if (url) {
          blocks.push({
            type: 'image',
            resource: {url, headers: {Referer: base(input) + '/'}},
          });
        } else {
          // Dropped (undeclared host / data URI) but leave a placeholder
          // so the reader knows an image was there.
          pushImagePlaceholder();
        }
      }
      // Block tags and <br> act purely as separators: the text before
      // them was already flushed as its own paragraph above.
      lastIndex = tokenPattern.lastIndex;
    }
    if (lastIndex < cleaned.length) pushText(cleaned.slice(lastIndex));
    if (!sawMarkup) {
      // Plain text: one paragraph per line (already pushed as a whole
      // above only when it contained no newline structure to honour).
      if (cleaned.includes('\n')) {
        blocks.length = 0;
        for (const line of cleaned.split(/\n+/)) pushText(line);
      }
    }
    return blocks.length ? blocks : [{type: 'paragraph', text: '（本章没有可显示的正文）'}];
  }
}
