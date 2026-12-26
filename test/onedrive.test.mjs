import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import createPlugin from '../plugins/onedrive/index.js';

const folder = { id: 'folder1', name: '小说', folder: { childCount: 3 }, size: 999,
  lastModifiedDateTime: '2026-12-20T00:00:00Z', webUrl: 'https://onedrive.live.com/folder1',
  parentReference: { path: '/drive/root:/Archive/04_阅读' } };
const txt = { id: 'file1', name: '测试书.txt', file: {}, size: 2048,
  lastModifiedDateTime: '2026-12-21T00:00:00Z', webUrl: 'https://onedrive.live.com/file1',
  parentReference: { path: '/drive/root:/Archive/04_阅读/小说' } };
const epub = { id: 'file2', name: '另一本.epub', file: {}, size: 4096,
  lastModifiedDateTime: '2026-12-22T00:00:00Z', webUrl: 'https://onedrive.live.com/file2',
  parentReference: { path: '/drive/root:/Archive/04_阅读/小说' } };
const cbz = { id: 'file3', name: '漫画.cbz', file: {}, size: 999999,
  lastModifiedDateTime: '2026-12-22T00:00:00Z', webUrl: 'https://onedrive.live.com/file3',
  parentReference: { path: '/drive/root:/Archive/04_阅读/小说' } };

function mockHost() {
  const storage = new Map();
  const requests = [];
  return {
    requests,
    error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
    crypto: { sha256: async (text) => createHash('sha256').update(text).digest('hex') },
    storage: {
      get: async (key) => storage.get(key) ?? null,
      set: async (key, value) => { storage.set(key, value); },
    },
    request: async ({ url, method, headers, body }) => {
      requests.push({ url, method });
      if (url.includes('login.microsoftonline.com')) {
        assert.match(body, /grant_type=refresh_token/);
        assert.match(body, /refresh_token=refresh-1/);
        return { status: 200, headers: {}, body: JSON.stringify({
          access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 }) };
      }
      assert.equal(headers.Authorization, 'Bearer access-1');
      if (url.includes('/root:/Archive/04_%E9%98%85%E8%AF%BB:/children')) {
        return { status: 200, headers: {}, body: JSON.stringify({ value: [folder, txt] }) };
      }
      if (url.includes('/items/folder1/children')) {
        return { status: 200, headers: {}, body: JSON.stringify({ value: [txt, epub, cbz] }) };
      }
      if (url.includes('/items/folder1?')) {
        return { status: 200, headers: {}, body: JSON.stringify(folder) };
      }
      if (url.includes('/items/file1') && !url.includes('$select')) {
        return { status: 200, headers: {}, body: JSON.stringify({
          ...txt, '@microsoft.graph.downloadUrl': 'https://abc.files.1drv.com/y4mTemporaryDownloadToken' }) };
      }
      if (url.includes('/me?')) {
        return { status: 200, headers: {}, body: JSON.stringify({
          id: 'user-1', displayName: 'Zhang', userPrincipalName: 'zhang@example.com' }) };
      }
      if (url.includes('/search(')) {
        return { status: 200, headers: {}, body: JSON.stringify({ value: [txt, cbz] }) };
      }
      return { status: 404, headers: {}, body: '{}' };
    },
  };
}

const input = { settings: { clientId: 'client-1', refreshToken: 'refresh-1', rootPath: 'Archive/04_阅读' } };

test('onedrive plugin: browse/detail/chapters/read, cbz excluded from chapters', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);

  // latest walks below the starting folder: epub inside 小说 (12-22) first,
  // then the direct txt (12-21), then the folder itself (12-20).
  const latest = await plugin.latest({ ...input, page: 1 });
  assert.deepEqual(latest.items.map((i) => i.id), ['f:file2', 'f:file1', 'd:folder1']);
  assert.equal(latest.total, 3);
  // description shows the path relative to the starting folder, not full
  assert.match(latest.items[0].description, /^小说\/另一本\.epub/);
  assert.ok(!latest.items[0].description.includes('Archive'));

  const detail = await plugin.detail({ ...input, itemId: 'd:folder1' });
  assert.match(detail.description, /直属可读文件 2 个/);
  assert.match(detail.description, /整个 OneDrive 只读/);
  assert.match(detail.description, /不限制授权范围/);
  assert.match(detail.description, /漫画\.cbz/);

  const chapters = await plugin.chapters({ ...input, itemId: 'd:folder1', page: 1 });
  assert.deepEqual(chapters.items.map((c) => c.id), ['file2', 'file1'].sort((a, b) =>
    '另一本'.localeCompare('测试书', 'zh-CN') < 0 ? (a === 'file2' ? -1 : 1) : (a === 'file1' ? -1 : 1)));
  assert.ok(chapters.items.every((c) => !c.title.includes('漫画')));

  const content = await plugin.read({ ...input, itemId: 'd:folder1', chapterId: 'file1' });
  assert.equal(content.kind, 'ebook');
  assert.equal(content.format, 'txt');
  assert.match(content.resource.url, /^https:\/\/abc\.files\.1drv\.com\//);

  const found = await plugin.search({ ...input, query: '测试', page: 1 });
  assert.deepEqual(found.items.map((i) => i.id), ['f:file1']);

  // access token exchanged once, then reused from storage
  const tokenRequests = host.requests.filter((r) => r.url.includes('login.microsoftonline.com'));
  assert.equal(tokenRequests.length, 1);
});

test('onedrive plugin: missing credentials is AUTH_REQUIRED', async () => {
  const plugin = createPlugin(webHost({ authed: false }));
  await assert.rejects(plugin.latest({ settings: {}, page: 1 }),
    (error) => error.code === 'AUTH_REQUIRED');
});

test('onedrive plugin: in-plugin device-code login stores refresh token', async () => {
  const storage = new Map();
  let polls = 0;
  const host = {
    error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
    crypto: { sha256: async (text) => createHash('sha256').update(text).digest('hex') },
    storage: {
      get: async (key) => storage.get(key) ?? null,
      set: async (key, value) => { storage.set(key, value); },
    },
    request: async ({ url, body }) => {
      if (url.includes('/devicecode')) {
        return { status: 200, headers: {}, body: JSON.stringify({
          device_code: 'device-1', user_code: 'ABCD-1234',
          verification_uri: 'https://microsoft.com/devicelogin',
          verification_uri_complete: 'https://microsoft.com/devicelogin?otc=ABCD-1234',
          expires_in: 900, interval: 5 }) };
      }
      if (url.includes('login.microsoftonline.com')) {
        assert.match(body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code/);
        polls += 1;
        if (polls === 1) {
          return { status: 400, headers: {}, body: JSON.stringify({ error: 'authorization_pending' }) };
        }
        if (polls === 2) {
          return { status: 400, headers: {}, body: JSON.stringify({ error: 'slow_down' }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({
          access_token: 'access-9', refresh_token: 'refresh-9', expires_in: 3600 }) };
      }
      if (url.includes('/children')) {
        return { status: 200, headers: {}, body: JSON.stringify({ value: [folder, txt] }) };
      }
      return { status: 404, headers: {}, body: '{}' };
    },
  };
  const plugin = createPlugin(host);
  const loginInput = { settings: { clientId: 'client-1', rootPath: 'Archive/04_阅读' } };
  const start = await plugin.qrLoginStart(loginInput);
  assert.match(start.message, /ABCD-1234/);
  assert.equal(start.interval, 5);
  assert.equal(start.pollIntervalMs, 5000);
  const pending = await plugin.qrLoginPoll({ ...loginInput, qrId: start.qrId, context: start.context });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.interval, 5);
  const slowed = await plugin.qrLoginPoll({ ...loginInput, qrId: start.qrId, context: pending.context });
  assert.equal(slowed.status, 'pending');
  assert.equal(slowed.interval, 10);
  assert.equal(slowed.retryAfterMs, 10000);
  const confirmed = await plugin.qrLoginPoll({ ...loginInput, qrId: start.qrId, context: slowed.context });
  assert.equal(confirmed.status, 'confirmed');
  // no refresh token in settings: stored session from device login is used
  const latest = await plugin.latest({ ...loginInput, page: 1 });
  assert.equal(latest.items.length, 2);
});

// --- 0.2.1 audit regressions (mock only, no real credentials) ---

function genericHost(handler, storage = new Map()) {
  return {
    storageMap: storage,
    error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
    crypto: { sha256: async (text) => createHash('sha256').update(text).digest('hex') },
    storage: {
      get: async (key) => storage.get(key) ?? null,
      set: async (key, value) => { storage.set(key, value); },
    },
    request: handler,
  };
}

const tokenOk = { status: 200, headers: {}, body: JSON.stringify({
  access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 3600 }) };
const json = (value, status = 200, headers = {}) =>
  ({ status, headers, body: JSON.stringify(value) });

test('manifest declares download/device-login origins and accountProfile, version 0.2.5', () => {
  const manifest = JSON.parse(readFileSync(
    new URL('../plugins/onedrive/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, '0.2.5');
  for (const origin of ['https://*.1drv.com', 'https://*.livefilestore.com',
    'https://1drv.ms', 'https://onedrive.com', 'https://microsoft.com',
    'https://graph.microsoft.com', 'https://login.microsoftonline.com',
    'https://microsoftgraph.chinacloudapi.cn',
    'https://login.partner.microsoftonline.cn',
    'https://graph.microsoft.us', 'https://login.microsoftonline.us']) {
    assert.ok(manifest.permissions.network.origins.includes(origin), origin);
  }
  assert.ok(manifest.features.includes('accountProfile'));
  assert.ok(manifest.features.includes('filters'));
  // search/detail/chapters/read are core methods, not legal feature values.
  for (const illegal of ['search', 'detail', 'chapters', 'read', 'profile']) {
    assert.ok(!manifest.features.includes(illegal), illegal);
  }
});

test('children/search follow nextLink; chapters truly paginate with natural sort', async () => {
  const many = Array.from({ length: 150 }, (_, i) => ({
    id: 'ch' + (i + 1), name: `第${i + 1}章.txt`, file: {}, size: 10,
    parentReference: { path: '/drive/root:/Archive/04_阅读/小说' } }));
  // Deliberately unordered first Graph page to prove numeric sort (2 < 10).
  const page1 = [...many.slice(0, 100)].reverse();
  const host = genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('skiptoken=page2')) return json({ value: many.slice(100) });
    if (url.includes('/items/folder1?')) return json(folder);
    if (url.includes('/items/folder1/children')) {
      return json({ value: page1,
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/drive/items/folder1/children?$skiptoken=page2' });
    }
    if (url.includes('/search(')) {
      return json({ value: [cbz],
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/drive/root/search?$skiptoken=search2' });
    }
    if (url.includes('skiptoken=search2')) return json({ value: [txt] });
    return json({}, 404);
  });
  const plugin = createPlugin(host);
  const first = await plugin.chapters({ ...input, itemId: 'd:folder1', page: 1 });
  assert.equal(first.items.length, 100);
  assert.equal(first.items[0].title, '第1章 · TXT');
  assert.equal(first.items[1].title, '第2章 · TXT');
  assert.equal(first.items[9].title, '第10章 · TXT');
  assert.equal(first.nextPage, 2);
  const second = await plugin.chapters({ ...input, itemId: 'd:folder1', page: 2 });
  assert.equal(second.items.length, 50);
  assert.equal(second.items[0].title, '第101章 · TXT');
  assert.equal(second.nextPage, null);
  // Search filters after collecting all pages (match lives on page 2).
  const found = await plugin.search({ ...input, query: '测试', page: 1 });
  assert.deepEqual(found.items.map((i) => i.id), ['f:file1']);
});

test('search rootPath filter is case-insensitive; truncated flag surfaces', async () => {
  const upper = { ...txt, id: 'file9',
    parentReference: { path: '/drive/root:/ARCHIVE/04_阅读/小说' } };
  let calls = 0;
  const host = genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    calls += 1;
    // Endless nextLink: must stop at the 5-page cap and report truncated.
    return json({ value: calls === 1 ? [upper] : [],
      '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/drive/root/search?$skiptoken=n' + calls });
  });
  const plugin = createPlugin(host);
  const found = await plugin.search({ ...input, query: '测试', page: 1 });
  assert.deepEqual(found.items.map((i) => i.id), ['f:file9']);
  assert.equal(found.truncated, true);
  assert.equal(calls, 5);
});

test('nextLink to an undeclared origin is refused', async () => {
  const host = genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    return json({ value: [txt], '@odata.nextLink': 'https://evil.example.com/steal' });
  });
  const plugin = createPlugin(host);
  await assert.rejects(plugin.latest({ ...input, page: 1 }),
    (error) => error.code === 'SOURCE_ERROR');
});

test('concurrent calls share one token refresh (single-flight)', async () => {
  let tokenCalls = 0;
  const host = genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) {
      tokenCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return tokenOk;
    }
    return json({ value: [folder, txt] });
  });
  const plugin = createPlugin(host);
  const [a, b] = await Promise.all([
    plugin.latest({ ...input, page: 1 }), plugin.latest({ ...input, page: 1 })]);
  assert.equal(a.items.length, 2);
  assert.equal(b.items.length, 2);
  assert.equal(tokenCalls, 1);
});

test('token errors: invalid_grant is AUTH_REQUIRED, other errors are not', async () => {
  const make = (payload, status = 400, headers = {}) => createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return json(payload, status, headers);
    return json({ value: [] });
  }));
  await assert.rejects(make({ error: 'invalid_grant' }).latest({ ...input, page: 1 }),
    (e) => e.code === 'AUTH_REQUIRED');
  await assert.rejects(
    make({ error: 'temporarily_unavailable', error_description: 'secret-ish detail' })
      .latest({ ...input, page: 1 }),
    (e) => e.code === 'HTTP_ERROR' && !e.message.includes('secret-ish'));
  await assert.rejects(make({ error: 'slow_down' }, 429, { 'retry-after': '7' })
      .latest({ ...input, page: 1 }),
    (e) => e.code === 'RATE_LIMITED' && e.retryAfterMs === 7000);
});

test('graph 403 subdivides by error code; 429 carries retryAfterMs', async () => {
  const make = (payload, status, headers = {}) => createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    return json(payload, status, headers);
  }));
  await assert.rejects(
    make({ error: { code: 'accessDenied' } }, 403).latest({ ...input, page: 1 }),
    (e) => e.code === 'ACCESS_DENIED' && /accessDenied/.test(e.message));
  await assert.rejects(
    make({ error: { code: 'malwareDetected' } }, 403).latest({ ...input, page: 1 }),
    (e) => e.code === 'ACCESS_DENIED' && /malwareDetected/.test(e.message));
  await assert.rejects(
    make({ error: { code: 'unauthenticated' } }, 403).latest({ ...input, page: 1 }),
    (e) => e.code === 'AUTH_REQUIRED');
  await assert.rejects(
    make({ error: { code: 'tooManyRequests' } }, 429, { 'retry-after': '30' })
      .latest({ ...input, page: 1 }),
    (e) => e.code === 'RATE_LIMITED' && e.retryAfterMs === 30000);
});

test('qrLoginPoll without refresh_token keeps the stored one; save failure is visible', async () => {
  const storage = new Map([['onedrive.session', JSON.stringify({
    clientId: 'client-1', accessToken: 'old', refreshToken: 'refresh-old', expiresAt: 0 })]]);
  const host = genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) {
      return json({ access_token: 'access-new', expires_in: 3600 }); // no refresh_token
    }
    return json({}, 404);
  }, storage);
  const plugin = createPlugin(host);
  const done = await plugin.qrLoginPoll({
    settings: { clientId: 'client-1' }, context: { deviceCode: 'device-1', interval: 5 } });
  assert.equal(done.status, 'confirmed');
  assert.equal(JSON.parse(storage.get('onedrive.session')).refreshToken, 'refresh-old');

  const failing = genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/me?')) return json({ displayName: 'Zhang' });
    return json({}, 404);
  });
  failing.storage.set = async () => { throw new Error('quota'); };
  const plugin2 = createPlugin(failing);
  const profile = await plugin2.profile({ ...input });
  assert.equal(profile.loggedIn, true);
  assert.match(profile.nickname, /会话保存失败/);
  const account = await plugin2.accountProfile({ ...input });
  assert.equal(account.signedIn, true);
  assert.match(account.quotaSummary, /会话保存失败/);
});

test('remoteItem shortcuts, missing fields and bare % paths do not vanish or crash', async () => {
  const shared = { id: 'shortcut1', name: '共享书.txt', remoteItem: {
      id: 'remote1', name: '共享书.txt', file: {}, size: 1234,
      webUrl: 'https://1drv.ms/t/s!abc',
      parentReference: { path: '/drive/root:/共享' } },
    parentReference: { path: '/drive/root:/100%好书' } };
  const nameless = { id: 'noname', file: {}, size: 5,
    parentReference: { path: '/drive/root:/100%' } };
  const host = genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    return json({ value: [shared, nameless, txt] });
  });
  const plugin = createPlugin(host);
  const latest = await plugin.latest({ ...input, page: 1 });
  const sharedItem = latest.items.find((i) => i.id === 'f:shortcut1');
  assert.ok(sharedItem, 'shared shortcut must be listed');
  assert.ok(sharedItem.tags.includes('共享'));
  // bare % in the parent path must not crash, and the full path is not shown
  assert.ok(!sharedItem.description.includes('100%好书'));
  assert.match(sharedItem.description, /起始文件夹外/);
});

test('read rejects oversize files with a clear error', async () => {
  const host = genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    return json({ id: 'big', name: '大书.epub', size: 200 * 1024 * 1024,
      '@microsoft.graph.downloadUrl': 'https://abc.files.1drv.com/big' });
  });
  const plugin = createPlugin(host);
  await assert.rejects(plugin.read({ ...input, itemId: 'f:big', chapterId: 'big' }),
    (e) => e.code === 'UNSUPPORTED_MEDIA' && /过大/.test(e.message));
});

test('detail limits subfolder name list length', async () => {
  const subs = Array.from({ length: 45 }, (_, i) => ({
    id: 'sub' + i, name: '子文件夹' + i, folder: { childCount: 0 },
    parentReference: { path: '/drive/root:/Archive/04_阅读/小说' } }));
  const host = genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/children')) return json({ value: subs });
    return json(folder);
  });
  const plugin = createPlugin(host);
  const detail = await plugin.detail({ ...input, itemId: 'd:folder1' });
  assert.match(detail.description, /子文件夹 45 个/);
  assert.match(detail.description, /共 45 个/);
  assert.ok(!detail.description.includes('子文件夹44'));
});

// --- 0.2.1 second-round audit regressions ---

test('logout tombstones settings token; poll reports account switch; profile identity', async () => {
  const storage = new Map([['onedrive.session', JSON.stringify({
    clientId: 'client-1', tenant: 'common', cloud: 'global',
    accessToken: 'old', refreshToken: 'refresh-old', expiresAt: Date.now() + 3600_000,
    account: { id: 'a1', displayName: '旧账号', userPrincipalName: 'old@example.com' } })]]);
  const host = genericHost(async ({ url, body }) => {
    if (url.includes('/oauth2/v2.0/token') && body.includes('device_code')) {
      return json({ access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 3600 });
    }
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/me?')) {
      return json({ id: 'b2', displayName: '新账号', userPrincipalName: 'new@example.com' });
    }
    if (url.includes('/children')) return json({ value: [txt] });
    return json({}, 404);
  }, storage);
  const plugin = createPlugin(host);
  const confirmed = await plugin.qrLoginPoll({
    ...input, context: { deviceCode: 'device-1', interval: 5 } });
  assert.equal(confirmed.status, 'confirmed');
  assert.match(confirmed.message, /已切换账号/);
  assert.match(confirmed.message, /旧账号（old@example\.com）/);
  assert.match(confirmed.message, /新账号（new@example\.com）/);

  const profile = await plugin.profile({ ...input });
  assert.equal(profile.loggedIn, true);
  assert.equal(profile.nickname, '新账号（new@example.com）');
  const account = await plugin.accountProfile({ ...input });
  assert.equal(account.displayName, '新账号（new@example.com）');
  assert.equal(account.signedIn, true);

  const out = await plugin.logout({ ...input });
  assert.equal(out.ok, true);
  assert.match(out.message, /设置里仍填有刷新令牌/);
  assert.equal(JSON.parse(storage.get('onedrive.session')).loggedOut, true);
  // unchanged settings token must not silently log back in
  assert.deepEqual(await plugin.profile({ ...input }),
    { loggedIn: false, message: '已退出登录' });
  await assert.rejects(plugin.latest({ ...input, page: 1 }),
    (e) => e.code === 'AUTH_REQUIRED' && /已退出登录/.test(e.message));
  // changing the settings token clears the tombstone
  const changed = { settings: { ...input.settings, refreshToken: 'refresh-other' } };
  const latest = await plugin.latest({ ...changed, page: 1 });
  assert.equal(latest.items.length, 1);
});

test('profile does not throw when not logged in; mail-only identity degrades', async () => {
  const plugin = createPlugin(genericHost(async () => { throw new Error('no network'); }));
  assert.equal((await plugin.profile({ settings: { clientId: 'client-1' } })).loggedIn, false);
  const account = await plugin.accountProfile({ settings: { clientId: 'client-1' } });
  assert.equal(account.signedIn, false);
  assert.ok(!('displayName' in account));

  const mailOnly = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/me?')) return json({ mail: 'only@example.com' });
    return json({}, 404);
  }));
  assert.equal((await mailOnly.profile({ ...input })).nickname, 'only@example.com');
});

test('rootPath normalization, boundary guard, shared/unknown exception, file error', async () => {
  const settings = await createPlugin(mockHost()).settings();
  const rootSetting = settings.items.find((i) => i.key === 'rootPath');
  assert.match(rootSetting.description, /不限制授权范围/);
  assert.ok(settings.items.some((i) => i.key === 'tenant'));
  assert.ok(settings.items.some((i) => i.key === 'cloud'));

  const urls = [];
  const host = genericHost(async ({ url }) => {
    urls.push(url);
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    return json({ value: [txt] });
  });
  const plugin = createPlugin(host);
  await plugin.latest({
    settings: { clientId: 'client-1', refreshToken: 'refresh-1',
      rootPath: 'Archive\\04_阅读\\.\\小说\\..' }, page: 1 });
  assert.ok(urls.some((u) => u.includes('/root:/Archive/04_%E9%98%85%E8%AF%BB:/children')));
  await assert.rejects(plugin.latest({
    settings: { clientId: 'client-1', refreshToken: 'refresh-1', rootPath: '../etc' },
    page: 1 }), (e) => e.code === 'BAD_INPUT' && /根目录之外/.test(e.message));

  const outside = { ...txt, id: 'outside1',
    parentReference: { path: '/drive/root:/Secret' } };
  const unknown = { id: 'unknown1', name: '无路径.txt', file: {}, size: 10 };
  const boundary = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/items/outside1')) {
      return json({ ...outside, '@microsoft.graph.downloadUrl': 'https://abc.files.1drv.com/x' });
    }
    if (url.includes('/items/unknown1')) return json(unknown);
    return json({}, 404);
  }));
  await assert.rejects(boundary.detail({ ...input, itemId: 'f:outside1' }),
    (e) => e.code === 'ACCESS_DENIED' && /不在起始文件夹/.test(e.message));
  await assert.rejects(boundary.read({ ...input, itemId: 'f:outside1', chapterId: 'outside1' }),
    (e) => e.code === 'ACCESS_DENIED');
  const unknownDetail = await boundary.detail({ ...input, itemId: 'f:unknown1' });
  assert.equal(unknownDetail.title, '无路径');

  const fileRoot = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/children')) {
      return json({ error: { code: 'invalidRequest' } }, 400);
    }
    return json(txt); // rootPath itself resolves to a file
  }));
  await assert.rejects(fileRoot.latest({ ...input, page: 1 }),
    (e) => e.code === 'BAD_INPUT' && /指向的是文件/.test(e.message));
});

test('enterprise paths parse; shared-drive results excluded and addressable by driveId', async () => {
  const enterprise = { ...txt, id: 'ent1',
    parentReference: { driveId: 'drive-own', path: '/drives/drive-own/root:/Archive/04_阅读/小说' } };
  const sharedDirect = { ...txt, id: 'shared1',
    parentReference: { driveId: 'drive-other', path: '/drives/drive-other/root:/Archive/04_阅读/小说' } };
  const outside = { ...txt, id: 'ent2',
    parentReference: { driveId: 'drive-own', path: '/drives/drive-own/root:/Secret' } };
  const searchPlugin = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/me/drive?')) return json({ id: 'drive-own' });
    if (url.includes('/search(')) return json({ value: [enterprise, sharedDirect, outside] });
    return json({}, 404);
  }));
  const found = await searchPlugin.search({ ...input, query: '测试', page: 1 });
  assert.deepEqual(found.items.map((i) => i.id), ['F:drive-own~ent1']);
  assert.match(found.items[0].description, /^小说\/测试书\.txt/);

  const urls = [];
  const sharedFolder = { id: 'shortcutFolder', name: '共享书库',
    parentReference: { path: '/drive/root:/Archive/04_阅读' },
    remoteItem: { id: 'remoteFolder', name: '共享书库', folder: { childCount: 1 },
      parentReference: { driveId: 'drive-other', path: '/drives/drive-other/root:' } } };
  const sharedTxt = { id: 'st1', name: '共享章.txt', file: {}, size: 100,
    lastModifiedDateTime: '2026-12-22T00:00:00Z',
    parentReference: { driveId: 'drive-other', path: '/drives/drive-other/root:/共享书库' } };
  const plugin = createPlugin(genericHost(async ({ url }) => {
    urls.push(url);
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/me/drive?')) return json({ id: 'drive-own' });
    if (url.includes('/items/shortcutFolder')) return json(sharedFolder);
    if (url.includes('/drives/drive-other/items/remoteFolder/children')) {
      return json({ value: [sharedTxt] });
    }
    if (url.includes('/drives/drive-other/items/remoteFolder?')) {
      return json({ ...sharedFolder.remoteItem, name: '共享书库' });
    }
    if (url.includes('/drives/drive-other/items/st1')) {
      return json({ ...sharedTxt,
        '@microsoft.graph.downloadUrl': 'https://contoso.sharepoint.com/st1' });
    }
    return json({}, 404);
  }));
  const detail = await plugin.detail({ ...input, itemId: 'd:shortcutFolder' });
  assert.equal(detail.id, 'D:drive-other~remoteFolder');
  const chapters = await plugin.chapters({ ...input, itemId: detail.id, page: 1 });
  assert.deepEqual(chapters.items.map((c) => c.id), ['drive:drive-other~st1']);
  const content = await plugin.read(
    { ...input, itemId: detail.id, chapterId: chapters.items[0].id });
  assert.equal(content.format, 'txt');
  assert.ok(urls.some((u) => u.includes('/drives/drive-other/items/remoteFolder/children')));
});

test('client_secret rides poll/refresh; tenant, china cloud and pasted Client ID cleanup', async () => {
  const calls = [];
  const plugin = createPlugin(genericHost(async ({ url, body }) => {
    calls.push({ url, body });
    if (url.includes('/devicecode')) {
      return json({ device_code: 'device-1', user_code: 'ABCD-1234',
        verification_uri: 'https://microsoft.com/devicelogin', expires_in: 900, interval: 5 });
    }
    if (url.includes('/oauth2/v2.0/token')) return tokenOk;
    if (url.includes('/me?')) return json({});
    if (url.includes('/children')) return json({ value: [txt] });
    return json({}, 404);
  }));
  const settings = { clientId: ' {client-1} ', clientSecret: 'secret-1',
    tenant: 'contoso.com', cloud: 'china', refreshToken: 'refresh-1' };
  const start = await plugin.qrLoginStart({ settings });
  assert.ok(calls[0].url.startsWith(
    'https://login.partner.microsoftonline.cn/contoso.com/oauth2/v2.0/devicecode'));
  await plugin.qrLoginPoll({ settings, context: start.context });
  const poll = calls.find((c) => c.body?.includes('device_code'));
  assert.match(poll.body, /client_id=client-1/);
  assert.match(poll.body, /client_secret=secret-1/);
  await plugin.logout({ settings });
  const changed = { settings: { ...settings, refreshToken: 'refresh-2' } };
  await plugin.latest({ ...changed, page: 1 });
  const refresh = calls.find((c) => c.body?.includes('grant_type=refresh_token'));
  assert.match(refresh.body, /client_secret=secret-1/);
  assert.ok(calls.some((c) => c.url.startsWith(
    'https://microsoftgraph.chinacloudapi.cn/v1.0/me/drive/root/children')));
  await assert.rejects(plugin.latest({
    settings: { clientId: 'client-1', tenant: 'bad tenant!' }, page: 1 }),
    (e) => e.code === 'BAD_INPUT');
});

test('latest depth cap and chapters recursion with path titles and metadata', async () => {
  const mkFolder = (id, name) => ({ id, name, folder: { childCount: 2 },
    lastModifiedDateTime: '2026-12-10T00:00:00Z',
    parentReference: { path: '/drive/root:/Archive/04_阅读' } });
  const mkTxt = (id, name, date) => ({ id, name, file: {}, size: 2048,
    lastModifiedDateTime: date,
    parentReference: { path: '/drive/root:/Archive/04_阅读' } });
  const tree = {
    root: [mkFolder('sub1', '一层'), mkTxt('old', '旧书.txt', '2026-12-11T00:00:00Z')],
    sub1: [mkFolder('sub2', '二层'), mkTxt('mid', '中书.txt', '2026-12-12T00:00:00Z')],
    sub2: [mkFolder('sub3', '三层')],
    sub3: [mkFolder('sub4', '四层'), mkTxt('deep', '深书.txt', '2026-12-25T00:00:00Z')],
    sub4: [mkTxt('toodeep', '太深.txt', '2026-12-26T00:00:00Z')],
  };
  const plugin = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/root:/')) return json({ value: tree.root });
    for (const [id, rows] of Object.entries(tree)) {
      if (url.includes(`/items/${id}/children`)) return json({ value: rows });
    }
    return json({}, 404);
  }));
  const latest = await plugin.latest({ ...input, page: 1 });
  const ids = latest.items.map((i) => i.id);
  assert.ok(ids.includes('f:deep'), 'depth-3 file surfaces in latest');
  assert.ok(!ids.includes('f:toodeep'), 'beyond depth cap stays out');
  assert.equal(latest.truncated, true);
  assert.equal(latest.items[0].id, 'f:deep');

  const bookTree = {
    book: [mkFolder('vol1', 'A卷'), mkTxt('ch1', '第1章.txt', '2026-12-20T00:00:00Z')],
    vol1: [mkFolder('vol2', 'B卷'), mkTxt('ch2', '第2章.txt', '2026-12-21T00:00:00Z')],
    vol2: [mkTxt('ch3', '第3章.epub', '2026-12-22T00:00:00Z')],
  };
  const bookPlugin = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/items/book?')) return json(mkFolder('book', '整本书'));
    for (const [id, rows] of Object.entries(bookTree)) {
      if (url.includes(`/items/${id}/children`)) return json({ value: rows });
    }
    return json({}, 404);
  }));
  const chapters = await bookPlugin.chapters({ ...input, itemId: 'd:book', page: 1 });
  assert.equal(chapters.total, 3);
  const titles = chapters.items.map((c) => c.title);
  assert.ok(titles.includes('第1章 · TXT'));
  assert.ok(titles.includes('A卷/第2章 · TXT'));
  assert.ok(titles.includes('A卷/B卷/第3章 · EPUB'));
  assert.ok(chapters.items.every((c) => c.subtitle && c.airDate));
});

test('filters by type in latest/search; invalid filter is BAD_INPUT', async () => {
  const plugin = createPlugin(mockHost());
  const filters = await plugin.filters({ ...input });
  assert.deepEqual(Object.keys(filters.items.type.options), ['', 'folder', 'txt', 'epub']);
  const epubs = await plugin.latest({ ...input, page: 1, filter: { type: ['epub'] } });
  assert.deepEqual(epubs.items.map((i) => i.id), ['f:file2']);
  await assert.rejects(plugin.latest({ ...input, page: 1, filter: { type: 'cbz' } }),
    (e) => e.code === 'BAD_INPUT');
});

test('missing storage/crypto degrade; network errors translate; poll stays pending', async () => {
  const host = {
    error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
    // no storage, no crypto
    request: async ({ url }) => {
      if (url.includes('login.microsoftonline.com')) return tokenOk;
      if (url.includes('/me?')) return json({ displayName: 'Zhang' });
      return json({ value: [txt] });
    },
  };
  const plugin = createPlugin(host);
  const latest = await plugin.latest({ ...input, page: 1 });
  assert.equal(latest.items.length, 1);
  const profile = await plugin.profile({ ...input });
  assert.equal(profile.loggedIn, true);
  assert.match(profile.message, /storage/);
  assert.match(profile.message, /crypto/);

  const offlinePoll = createPlugin(genericHost(async () => {
    throw new Error('socket hangup');
  }));
  const pending = await offlinePoll.qrLoginPoll({
    settings: { clientId: 'client-1' },
    context: { deviceCode: 'device-1', interval: 5 } });
  assert.equal(pending.status, 'pending');
  assert.match(pending.message, /网络/);
  await assert.rejects(offlinePoll.latest({ ...input, page: 1 }),
    (e) => e.code === 'NETWORK_ERROR');

  const graphOffline = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    throw new Error('connection reset');
  }));
  await assert.rejects(graphOffline.latest({ ...input, page: 1 }),
    (e) => e.code === 'NETWORK_ERROR' && /网络请求失败/.test(e.message));
});

test('device-code missing fields, declined vs expired are distinct', async () => {
  const missing = createPlugin(genericHost(async () =>
    json({ device_code: 'device-1' })));
  await assert.rejects(missing.qrLoginStart({ settings: { clientId: 'client-1' } }),
    (e) => e.code === 'SOURCE_ERROR' && !e.message.includes('undefined'));
  const pollWith = (error) => createPlugin(genericHost(async () =>
    json({ error }, 400))).qrLoginPoll({
      settings: { clientId: 'client-1' },
      context: { deviceCode: 'device-1', interval: 5 } });
  assert.match((await pollWith('authorization_declined')).message, /拒绝/);
  assert.equal((await pollWith('expired_token')).status, 'expired');
});

test('search KQL quoting, plain queries untouched, server order preserved', async () => {
  const urls = [];
  const first = { ...txt, id: 's1', name: 'zzz 测试.txt' };
  const second = { ...txt, id: 's2', name: '测试.txt' };
  const plugin = createPlugin(genericHost(async ({ url }) => {
    urls.push(url);
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    return json({ value: [first, second] });
  }));
  const found = await plugin.search(
    { ...input, query: 'a (b) AND c* "d"', page: 1 });
  assert.deepEqual(found.items.map((i) => i.id), ['f:s1', 'f:s2'],
    'server relevance order is not re-ranked locally');
  const searchUrl = decodeURIComponent(urls.find((u) => u.includes('/search(')));
  assert.ok(searchUrl.includes(`search(q='"a (b) AND c* \\"d\\""')`), searchUrl);
  await plugin.search({ ...input, query: '测试 书', page: 1 });
  const plainUrl = decodeURIComponent(urls.filter((u) => u.includes('/search('))[1]);
  assert.ok(plainUrl.includes(`search(q='测试 书')`), plainUrl);
});

test('JSON null, .txt title, mimeType format, folder as chapterId', async () => {
  const nullPlugin = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    return { status: 200, headers: {}, body: 'null' };
  }));
  const empty = await nullPlugin.latest({ ...input, page: 1 });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.total, 0);
  const nullProfile = await nullPlugin.profile({ ...input });
  assert.equal(nullProfile.loggedIn, true);
  assert.match(nullProfile.nickname, /标识未返回/);

  const dot = { id: 'dot', name: '.txt', file: { mimeType: 'text/plain' }, size: 10,
    '@microsoft.graph.downloadUrl': 'https://abc.files.1drv.com/dot' };
  const noExt = { id: 'noext', name: '无扩展名',
    file: { mimeType: 'application/epub+zip' }, size: 10,
    '@microsoft.graph.downloadUrl': 'https://abc.files.1drv.com/noext' };
  const plugin = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/children')) return json({ value: [dot, noExt] });
    if (url.includes('/items/dot')) return json(dot);
    if (url.includes('/items/noext')) return json(noExt);
    if (url.includes('/items/folder1')) return json(folder);
    return json({}, 404);
  }));
  const noRoot = { settings: { clientId: 'client-1', refreshToken: 'refresh-1' } };
  const latest = await plugin.latest({ ...noRoot, page: 1 });
  assert.equal(latest.items.find((i) => i.id === 'f:dot').title, '.txt');
  assert.ok(latest.items.some((i) => i.id === 'f:noext'), 'mimeType epub is readable');
  assert.equal((await plugin.read(
    { ...noRoot, itemId: 'f:noext', chapterId: 'noext' })).format, 'epub');
  await assert.rejects(plugin.read(
    { ...noRoot, itemId: 'd:folder1', chapterId: 'd:folder1' }),
    (e) => e.code === 'BAD_INPUT' && /文件夹/.test(e.message));
  await assert.rejects(plugin.read(
    { ...noRoot, itemId: 'd:folder1', chapterId: 'folder1' }),
    (e) => e.code === 'BAD_INPUT' && /文件夹/.test(e.message));
});

test('shape discipline: dedupe, total, omitted optionals, truncated title', async () => {
  const longName = '长'.repeat(250) + '.txt';
  const bare = { id: 'bare', name: longName, file: {}, size: 10,
    lastModifiedDateTime: 'not-a-date',
    parentReference: { path: '/drive/root:/Archive/04_阅读' } };
  const plugin = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    return json({ value: [bare, bare, txt] });
  }));
  const latest = await plugin.latest({ ...input, page: 1 });
  assert.equal(latest.total, 2, 'duplicate ids are deduped');
  const item = latest.items.find((i) => i.id === 'f:bare');
  assert.equal(item.title.length, 200);
  assert.ok(!('authors' in item));
  assert.ok(!('url' in item), 'missing webUrl is omitted, not faked');
  assert.ok(!('lastUpdate' in item), 'invalid date is omitted');
  assert.equal(new Set(item.tags).size, item.tags.length);
});


// --- 0.2.2 regressions ---

const sha16 = (material) =>
  createHash('sha256').update(material).digest('hex').slice(0, 16);

test('legacy settings-token hash migrates; rotated token wins over settings', async () => {
  const legacyHash = sha16(['client-1', 'refresh-1'].join('\u0000'));
  const newHash = sha16(['client-1', 'common', 'global', 'refresh-1'].join('\u0000'));
  assert.notEqual(legacyHash, newHash);

  // Access token still valid: no refresh, stored hash migrated in place.
  const storage = new Map([['onedrive.session', JSON.stringify({
    clientId: 'client-1', settingsTokenHash: legacyHash,
    accessToken: 'access-1', refreshToken: 'refresh-rotated',
    expiresAt: Date.now() + 3600_000 })]]);
  let tokenCalls = 0;
  const plugin = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) { tokenCalls += 1; return tokenOk; }
    return json({ value: [txt] });
  }, storage));
  assert.equal((await plugin.latest({ ...input, page: 1 })).items.length, 1);
  assert.equal(tokenCalls, 0);
  assert.equal(JSON.parse(storage.get('onedrive.session')).settingsTokenHash, newHash);

  // Access token expired: refresh must use the rotated token, not the
  // stale settings token the legacy hash was computed from.
  const bodies = [];
  const storage2 = new Map([['onedrive.session', JSON.stringify({
    clientId: 'client-1', tenant: 'common', cloud: 'global',
    settingsTokenHash: legacyHash, accessToken: 'access-old',
    refreshToken: 'refresh-rotated', expiresAt: 0 })]]);
  const plugin2 = createPlugin(genericHost(async ({ url, body }) => {
    if (url.includes('login.microsoftonline.com')) { bodies.push(body); return tokenOk; }
    return json({ value: [txt] });
  }, storage2));
  assert.equal((await plugin2.latest({ ...input, page: 1 })).items.length, 1);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /refresh_token=refresh-rotated/);
  assert.equal(JSON.parse(storage2.get('onedrive.session')).settingsTokenHash, newHash);

  // Legacy logout tombstone still blocks the unchanged settings token.
  const storage3 = new Map([['onedrive.session', JSON.stringify({
    loggedOut: true, clientId: 'client-1', settingsTokenHash: legacyHash })]]);
  const plugin3 = createPlugin(genericHost(async () => json({ value: [txt] }), storage3));
  assert.deepEqual(await plugin3.profile({ ...input }),
    { loggedIn: false, message: '已退出登录' });
  await assert.rejects(plugin3.latest({ ...input, page: 1 }),
    (e) => e.code === 'AUTH_REQUIRED' && /已退出登录/.test(e.message));
  assert.equal(JSON.parse(storage3.get('onedrive.session')).settingsTokenHash, newHash);
});

test('walk cache: paging latest/chapters does not re-walk; key isolates settings', async () => {
  let childrenCalls = 0;
  const plugin = createPlugin(genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) return tokenOk;
    if (url.includes('/children')) {
      childrenCalls += 1;
      return json({ value: url.includes('/items/folder1/') ? [txt, epub] : [folder, txt] });
    }
    if (url.includes('/items/folder1?')) return json(folder);
    return json({}, 404);
  }));
  await plugin.latest({ ...input, page: 1 });
  const afterFirstLatest = childrenCalls;
  assert.ok(afterFirstLatest >= 2, 'first latest walks root + subfolder');
  await plugin.latest({ ...input, page: 2 });
  assert.equal(childrenCalls, afterFirstLatest, 'second latest page reuses walk');

  await plugin.chapters({ ...input, itemId: 'd:folder1', page: 1 });
  const afterFirstChapters = childrenCalls;
  assert.ok(afterFirstChapters > afterFirstLatest);
  await plugin.chapters({ ...input, itemId: 'd:folder1', page: 2 });
  assert.equal(childrenCalls, afterFirstChapters,
    'second chapters page reuses walk (only item meta is re-fetched)');

  // Different settings token (another account) must not reuse the tree.
  await plugin.latest({
    settings: { ...input.settings, refreshToken: 'refresh-other' }, page: 1 });
  assert.ok(childrenCalls > afterFirstChapters, 'changed settings token re-walks');
});

test('storage.get returning a parsed object (or null) still loads the session', async () => {
  const session = {
    clientId: 'client-1', tenant: 'common', cloud: 'global',
    settingsTokenHash: sha16(['client-1', 'common', 'global', ''].join('\u0000')),
    accessToken: 'access-1', refreshToken: 'refresh-9',
    expiresAt: Date.now() + 3600_000,
    account: { id: 'a1', displayName: '对象账号' } };
  let tokenCalls = 0;
  const host = genericHost(async ({ url }) => {
    if (url.includes('login.microsoftonline.com')) { tokenCalls += 1; return tokenOk; }
    if (url.includes('/me?')) return json({ id: 'a1', displayName: '对象账号' });
    return json({ value: [txt] });
  });
  host.storage.get = async () => session; // already-parsed object, not a string
  const plugin = createPlugin(host);
  const noToken = { settings: { clientId: 'client-1', rootPath: 'Archive/04_阅读' } };
  assert.equal((await plugin.latest({ ...noToken, page: 1 })).items.length, 1);
  assert.equal(tokenCalls, 0, 'stored access token from object session is used');
  assert.equal((await plugin.profile({ ...noToken })).nickname, '对象账号');

  const nullHost = genericHost(async () => json({ value: [] }));
  nullHost.storage.get = async () => null;
  const plugin2 = createPlugin(nullHost);
  assert.equal((await plugin2.profile({ settings: { clientId: 'client-1' } })).loggedIn, false);
});

// --- 0.2.3: settings not passed reuses the stored session binding ---
test('onedrive 0.2.3: latest/profile work with no settings after login', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  const first = await plugin.latest({ ...input, page: 1 });
  assert.equal(first.items.length, 3);
  // Cold instance, same storage: no settings at all.
  const cold = createPlugin(host);
  // No clientId anywhere in settings: binding comes from stored session.
  const latest = await cold.latest(
    { page: 1, settings: { rootPath: 'Archive/04_阅读' } });
  assert.equal(latest.items.length, 3);
  const profile = await cold.profile({});
  assert.equal(profile.loggedIn, true);
});
// --- 0.2.4: web login is the default, Client ID device-code is fallback ---
function webHost({ authed = true, cookieApi = true } = {}) {
  const storage = new Map();
  const requests = [];
  return {
    requests,
    error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
    crypto: { sha256: async (text) => createHash('sha256').update(text).digest('hex') },
    storage: {
      get: async (key) => storage.get(key) ?? null,
      set: async (key, value) => { storage.set(key, value); },
    },
    request: async ({ url, method, headers }) => {
      requests.push({ url, method, auth: headers?.Authorization || '' });
      if (url === 'https://onedrive.live.com/') {
        return { status: 200, headers: {}, body: authed
          ? '<html><script>var userhexcid = "ABCDEF0123456789";</script></html>'
          : '<html>Sign in to your Microsoft account</html>' };
      }
      if (url.includes('api-badgerp.svc.ms')) {
        return json({ authScheme: 'badger', token: 'badger-1' });
      }
      const sameDomain = url.startsWith('https://onedrive.live.com/_api/v2.0/');
      const personal = url.startsWith('https://my.microsoftpersonalcontent.com/_api/v2.0/');
      assert.ok(sameDomain || personal, url);
      if (!authed) {
        // Anonymous reproduction of the 0.2.4 on-device failure.
        return personal
          ? json({ error: { code: 'generalException' } }, 500)
          : json({ error: { code: 'accessDenied' } }, 403);
      }
      if (sameDomain && !cookieApi) {
        return json({ error: { code: 'accessDenied' } }, 403);
      }
      if (personal) assert.equal(headers.Authorization, 'Badger badger-1');
      if (url.includes('/drive?select=id,owner') || url.includes('/drives/ABCDEF0123456789?')) {
        return json({ id: 'ABCDEF0123456789', owner: { user: {
          id: 'u1', displayName: 'Zhang', email: 'zhang@example.com' } } });
      }
      if (url.includes('/root/children')) return json({ value: [folder, txt] });
      if (url.includes('/items/folder1/children')) return json({ value: [txt, epub, cbz] });
      if (url.includes('/items/folder1?')) return json(folder);
      if (url.includes('/items/file1')) {
        return json({ ...txt,
          '@content.downloadUrl': 'https://my.microsoftpersonalcontent.com/personal/x/_api/v2.0/drives/d/items/file1/content?tempauth=tmp' });
      }
      if (url.includes('/search(')) return json({ value: [txt, cbz] });
      return json({}, 404);
    },
  };
}

test('onedrive 0.2.4: web login browse/search/read/profile without Client ID', async () => {
  const host = webHost();
  const plugin = createPlugin(host);
  const ui = await plugin.loginUi({ settings: {} });
  assert.equal(ui.webLoginUrl, 'https://onedrive.live.com/');
  assert.equal(ui.captureWebCookies, true);
  assert.ok(ui.requiredCookies.includes('WLSSC'));
  const web = { settings: {} };
  const latest = await plugin.latest({ ...web, page: 1 });
  assert.deepEqual(latest.items.map((i) => i.id), ['f:file2', 'f:file1', 'd:folder1']);
  const found = await plugin.search({ ...web, query: '测试', page: 1 });
  assert.deepEqual(found.items.map((i) => i.id), ['f:file1']);
  const content = await plugin.read({ ...web, chapterId: 'file1' });
  assert.equal(content.format, 'txt');
  assert.match(content.resource.url, /microsoftpersonalcontent\.com/);
  const profile = await plugin.profile(web);
  assert.equal(profile.loggedIn, true);
  assert.match(profile.nickname, /网页登录/);
  // same-domain cookie API wins: no Badger token needed at all
  assert.equal(host.requests.filter((r) => r.url.includes('api-badgerp')).length, 0);
  assert.ok(host.requests.some((r) => r.url.includes('onedrive.live.com/_api/v2.0/drive/root/children')));
  // logout tombstones web mode until loginUi is opened again
  await plugin.logout(web);
  await assert.rejects(plugin.latest({ ...web, page: 1 }),
    (error) => error.code === 'AUTH_REQUIRED');
  assert.equal((await plugin.profile(web)).loggedIn, false);
  await plugin.loginUi(web);
  assert.equal((await plugin.latest({ ...web, page: 1 })).items.length, 3);
});

test('onedrive 0.2.4: no web session is AUTH_REQUIRED with re-login guidance', async () => {
  const plugin = createPlugin(webHost({ authed: false }));
  await assert.rejects(plugin.latest({ settings: {}, page: 1 }),
    (error) => error.code === 'AUTH_REQUIRED' && /网页里登录/.test(error.message)
      && /第 2（同域接口） 步 HTTP 403 accessDenied/.test(error.message)
      && /第 4（令牌接口） 步 HTTP 500 generalException/.test(error.message));
  assert.equal((await plugin.profile({ settings: {} })).loggedIn, false);
});

test('onedrive 0.2.4: filled Client ID still uses device-code loginUi', async () => {
  const plugin = createPlugin(webHost());
  const ui = await plugin.loginUi({ settings: { clientId: 'client-1' } });
  assert.equal(ui.qrLogin, true);
  assert.equal(ui.webLoginUrl, undefined);
});

test('onedrive 0.2.5: cookie API denied falls through to drive-addressed Badger', async () => {
  const host = webHost({ cookieApi: false });
  const plugin = createPlugin(host);
  const latest = await plugin.latest({ settings: {}, page: 1 });
  assert.equal(latest.items.length, 3);
  assert.ok(host.requests.some((r) => r.url.includes(
    'my.microsoftpersonalcontent.com/_api/v2.0/drives/ABCDEF0123456789/items/root/children')));
});
