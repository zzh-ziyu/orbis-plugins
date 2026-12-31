import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import createPlugin from '../plugins/novel-library/index.js';

const manifest = JSON.parse(await readFile(
  new URL('../plugins/novel-library/manifest.json', import.meta.url), 'utf8'));

// Real-device-shaped catalog: same title+author in two folders, same
// filename stem in different books, plus malformed rows.
const catalogA = [
  {
    title: '同名书', author: '作者甲', status: '已完结', category: '都市',
    chapters: '第1-24章', last: '第24章 终', chars: 181339,
    archived_on: '2026-12-12', tags: ['时间循环'],
    path: '已完结/《同名书》/《同名书》-作者甲-完本.txt',
    files: ['已完结/《同名书》/《同名书》-作者甲-完本.txt'],
    cover: '已完结/《同名书》/cover.jpg',
  },
  {
    title: '同名书', author: '作者甲', status: '连载中', category: '都市',
    chars: '62,000', archived_on: '2026-12-13', tags: '续作、时间循环',
    files: ['连载中/《同名书》续/《同名书》-作者甲-完本.txt'],
  },
  {
    title: '另一本', author: ['作者乙', '作者丙'], status: '完本',
    category: '仙侠', chars: 'not-a-number', archived_on: '2026-12-14',
    tags: [42, '修仙', null],
    files: '已完结/《另一本》/《另一本》.txt',
    cover: 'https://raw.githubusercontent.com/someone/covers/main/x.jpg',
  },
  {
    title: '未完之书', author: '作者丁', status: '未完结', category: '玄幻',
    note: '简介里有星尘大海与远方',
    archived_on: '2026-12-15', files: ['连载中/《未完之书》/正文.txt'],
    cover: 'https://evil.example.com/cover.jpg',
  },
  // Malformed rows: must be skipped individually, not kill the library.
  null,
  'junk',
  { author: '没书名', files: ['x/y.txt'] },
  { title: '没文件', author: '作者戊' },
  { title: '坏路径', author: '作者己', files: ['../escape.txt', 'a/../../b.txt'] },
  { title: '  空格书  ', author: ' 作者庚 ', status: 'Completed',
    files: ['./已完结/《空格书》/正文.txt'] },
];
const catalogB = [
  { title: '乙身份的书', author: '作者辛', status: '已完结',
    files: ['已完结/《乙身份的书》/正文.txt'] },
];

function mockHost(handler, sharedCache = new Map()) {
  const calls = [];
  const cacheGets = [];
  return {
    calls, cacheGets, sharedCache,
    error: (code, message) => Object.assign(new Error(message), { code }),
    cache: {
      get: async (key) => { cacheGets.push(key); return sharedCache.get(key) ?? null; },
      set: async (key, value) => { sharedCache.set(key, value); },
      delete: async (key) => { sharedCache.delete(key); },
    },
    request: async (req) => {
      calls.push(req);
      return handler(req);
    },
  };
}

const json = (data, status = 200, headers = {}) =>
  ({ status, headers, body: typeof data === 'string' ? data : JSON.stringify(data) });

// Default router: token-1 sees catalogA, token-2 sees catalogB, web session
// logged in as zhang, LFS download_url for file contents.
function defaultHandler(state = {}) {
  return ({ url, headers }) => {
    if (url === 'https://github.com/') {
      if (state.profileStatus) return json('<html>err</html>', state.profileStatus, state.profileHeaders);
      if (state.loggedOut) return json('<html>login</html>', 401);
      if (state.unknownProfile) return json('<html><body>hi</body></html>');
      return json('<html><meta name="user-login" content="zhang"></html>');
    }
    if (url.includes('/contents/catalog.json')) {
      if (state.catalogStatus) return json('{}', state.catalogStatus, state.catalogHeaders);
      if (state.lfsCatalog) {
        return json('version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 123\n');
      }
      if (state.catalog) return json(state.catalog);
      return json(headers.Authorization === 'Bearer mock-token-2' ? catalogB : catalogA);
    }
    if (url.includes('/raw/') && url.endsWith('catalog.json')) {
      if (state.webCatalogStatus) return json('<html>login</html>', state.webCatalogStatus);
      return json(catalogA);
    }
    if (/\/repos\/[^/]+\/[^/]+$/.test(url)) {
      if (headers.Authorization === 'Bearer bad-token') return json('{}', 401);
      return json({ full_name: 'someone/novel-library' });
    }
    if (url.includes('/contents/')) {
      return json({
        type: 'file',
        download_url: 'downloadUrl' in state ? state.downloadUrl : 'https://media.githubusercontent.com/media/someone/novel-library/main/book.txt?token=sig',
      });
    }
    throw new Error('unexpected url ' + url);
  };
}

const tokenSettings = { repo: 'someone/novel-library', branch: 'main', githubToken: 'mock-token-1' };

test('manifest is 0.3.19 and declares the LFS media origin', () => {
  assert.equal(manifest.version, '0.3.19');
  assert.ok(manifest.permissions.network.origins.includes('https://media.githubusercontent.com'));
});

test('settings are short with no token field; token lives on login page', async () => {
  const plugin = createPlugin(mockHost(defaultHandler()));
  const { items } = await plugin.settings();
  assert.deepEqual(items.map((item) => item.key),
    ['repo', 'branch', 'coverRepo']);
  assert.ok(items.every((item) => !item.description
    || item.description.length <= 30));
  const ui = await plugin.loginUi({settings: tokenSettings});
  // Host captures only declared names; declare the full GitHub login set.
  for (const name of ['user_session', '__Host-user_session_same_site',
    '_gh_sess', 'logged_in', 'dotcom_user']) {
    assert.ok(ui.requiredCookies.includes(name), name);
  }
  assert.deepEqual(ui.fields.map((f) => f.key), ['githubToken']);
  assert.match(ui.tips, /未经真机验证/);
});

test('login-page token is stored and works without settings token', async () => {
  const host = mockHost(defaultHandler({loggedOut: true}));
  const plugin = createPlugin(host);
  const login = await plugin.login({
    settings: {repo: 'someone/novel-library'},
    values: {githubToken: 'mock-token-1'},
  });
  assert.equal(login.loggedIn, true);
  // No token in settings anymore: stored login token drives profile.
  const profile = await plugin.profile(
    {settings: {repo: 'someone/novel-library'}});
  assert.equal(profile.loggedIn, true);
  await plugin.logout({settings: {repo: 'someone/novel-library'}});
  const after = await plugin.profile(
    {settings: {repo: 'someone/novel-library'}});
  assert.equal(after.loggedIn, false);
});

test('IDs do not collide for same title/author or same filename stem', async () => {
  const host = mockHost(defaultHandler());
  const plugin = createPlugin(host);
  const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
  // 5 valid books; 5 malformed rows skipped.
  assert.equal(items.length, 5);
  const sameTitle = items.filter((item) => item.title === '同名书');
  assert.equal(sameTitle.length, 2);
  assert.notEqual(sameTitle[0].id, sameTitle[1].id);
  for (const item of items) assert.match(item.id, /^b_[0-9a-f]{16}$/);
  // UI fields: subtitle/wordCount/tagIds populated from catalog data.
  const finished = items.find((item) => item.subtitle?.includes('已完结'));
  assert.ok(finished.subtitle.includes('都市'));
  assert.equal(finished.wordCount, 181339);
  assert.deepEqual(Object.keys(finished.tagIds).sort(),
    [...finished.tags].sort());
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);

  const editionIds = [];
  for (const item of sameTitle) {
    const { items: chapters } = await plugin.chapters(
      { page: 1, itemId: item.id, settings: tokenSettings });
    assert.equal(chapters.length, 1);
    assert.match(chapters[0].id, /^e_[0-9a-f]{16}$/);
    editionIds.push(chapters[0].id);
  }
  // Same filename stem 《同名书》-作者甲-完本 in different folders.
  assert.notEqual(editionIds[0], editionIds[1]);

  // Deterministic: a fresh instance over the same catalog derives same IDs.
  const again = createPlugin(mockHost(defaultHandler()));
  const relisted = await again.latest({ page: 1, settings: tokenSettings });
  assert.deepEqual(
    relisted.items.map((item) => item.id).sort(),
    items.map((item) => item.id).sort());
});

test('bad catalog fields are normalized instead of crashing', async () => {
  const plugin = createPlugin(mockHost(defaultHandler()));
  const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
  const byTitle = Object.fromEntries(items.map((item) => [item.title, item]));

  // Author array joined, authors list preserved, files string -> one edition,
  // non-string tags coerced/dropped, chars junk -> no NaN anywhere.
  assert.deepEqual(byTitle['另一本'].authors, ['作者乙', '作者丙']);
  assert.equal(byTitle['另一本'].isComplete, true); // 完本
  const detail = await plugin.detail(
    { itemId: byTitle['另一本'].id, settings: tokenSettings });
  assert.doesNotMatch(detail.description, /NaN/);

  // String chars + string tags + 未完结/Completed status spellings.
  const sequel = items.find((item) => item.title === '同名书' && !item.isComplete);
  assert.ok(sequel.tags.includes('续作'));
  const sequelDetail = await plugin.detail(
    { itemId: sequel.id, settings: tokenSettings });
  assert.match(sequelDetail.description, /6 万字/);
  assert.equal(byTitle['未完之书'].isComplete, false);
  assert.equal(byTitle['空格书'].isComplete, true);
  assert.deepEqual(byTitle['空格书'].authors, ['作者庚']);
});

test('covers: explicit declared URL wins, no cross-library mirror', async () => {
  const plugin = createPlugin(mockHost(defaultHandler()));
  const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
  const byTitle = Object.fromEntries(items.map((item) => [item.title, item]));
  // Explicit GitHub cover is served via jsDelivr canonical URL.
  assert.equal(byTitle['另一本'].cover.url,
    'https://cdn.jsdelivr.net/gh/someone/covers@main/x.jpg');
  // Undeclared explicit cover + someone else's library + no coverRepo:
  // no cover at all rather than the default owner's mirror or a broken URL.
  assert.equal(byTitle['未完之书'].cover, undefined);
  assert.equal(items.find((item) => item.title === '同名书').cover, undefined);

  // Configured coverRepo is used for the mirror.
  const withMirror = await plugin.latest({ page: 1, settings:
    { ...tokenSettings, coverRepo: 'me/my-covers' } });
  const mirrored = withMirror.items.find((item) => item.title === '同名书');
  assert.equal(mirrored.cover.url,
    `https://cdn.jsdelivr.net/gh/me/my-covers@main/covers/${mirrored.id}.jpg`);

  // coverRepo 'none' disables even the mirror.
  const disabled = await plugin.latest({ page: 1, settings:
    { ...tokenSettings, coverRepo: 'none' } });
  assert.equal(disabled.items.find((item) => item.title === '同名书').cover, undefined);
  // 'none' also suppresses an explicit catalog cover.
  assert.equal(disabled.items.find((item) => item.title === '另一本').cover, undefined);

  // Default owner's library with empty coverRepo uses the default mirror.
  const own = await plugin.latest({ page: 1, settings:
    { ...tokenSettings, repo: 'zzh-ziyu/private-books' } });
  const ownBook = own.items.find((item) => item.title === '同名书');
  assert.equal(ownBook.cover.url,
    `https://cdn.jsdelivr.net/gh/zzh-ziyu/orbis-plugins@main/covers/${ownBook.id}.jpg`);
});

test('covers: Chinese/emoji encoded, slash branch not misplaced, nested media unwrapped', async () => {
  const catalog = [
    {title: '中文封面', author: '甲', files: ['a.txt'],
      cover: 'https://raw.githubusercontent.com/someone/covers/main/封面😀.jpg'},
    {title: '斜杠分支', author: '乙', files: ['b.txt'],
      cover: 'https://raw.githubusercontent.com/someone/covers/feature/x/cover.jpg'},
    {title: '嵌套媒体', author: '丙', files: ['c.txt'],
      cover: 'https://gh-proxy.org/https://media.githubusercontent.com/media/someone/covers/main/图.jpg'},
    {title: '特殊字符', author: '丁', files: ['d.txt'],
      cover: 'https://cdn.jsdelivr.net/gh/someone/covers@main/a#b.jpg'},
  ];
  const plugin = createPlugin(mockHost(defaultHandler({catalog})));
  const {items} = await plugin.latest({page: 1, settings: tokenSettings});
  const byTitle = Object.fromEntries(items.map((i) => [i.title, i]));
  assert.equal(byTitle['中文封面'].cover.url,
    'https://cdn.jsdelivr.net/gh/someone/covers@main/'
    + '%E5%B0%81%E9%9D%A2%F0%9F%98%80.jpg');
  // Branch boundary unknown (feature/x): plain direct URL, no wrong CDN form.
  assert.equal(byTitle['斜杠分支'].cover.url,
    'https://raw.githubusercontent.com/someone/covers/feature/x/cover.jpg');
  assert.equal(byTitle['嵌套媒体'].cover.url,
    'https://cdn.jsdelivr.net/gh/someone/covers@main/%E5%9B%BE.jpg');
  assert.equal(byTitle['特殊字符'].cover.url,
    'https://cdn.jsdelivr.net/gh/someone/covers@main/a%23b.jpg');
});

test('switching tokens does not serve the previous identity cache', async () => {
  const host = mockHost(defaultHandler());
  const plugin = createPlugin(host);
  const first = await plugin.latest({ page: 1, settings: tokenSettings });
  assert.ok(first.items.some((item) => item.title === '同名书'));

  const second = await plugin.latest({ page: 1, settings:
    { ...tokenSettings, githubToken: 'mock-token-2' } });
  assert.deepEqual(second.items.map((item) => item.title), ['乙身份的书']);

  // Two distinct identity-bound cache keys, neither containing a token.
  const keys = [...host.sharedCache.keys()];
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
  for (const key of keys) {
    assert.match(key, /:v0.3.19:/);
    assert.doesNotMatch(key, /mock-token/);
  }
  const catalogCalls = host.calls.filter((call) => call.url.includes('/contents/catalog.json'));
  assert.equal(catalogCalls.length, 2);
});

test('memo expires after 10 minutes', async () => {
  const host = mockHost(defaultHandler());
  const plugin = createPlugin(host);
  await plugin.latest({ page: 1, settings: tokenSettings });
  const getsAfterFirst = host.cacheGets.length;
  await plugin.latest({ page: 1, settings: tokenSettings });
  assert.equal(host.cacheGets.length, getsAfterFirst); // memo hit, no cache read

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 11 * 60_000;
    await plugin.latest({ page: 1, settings: tokenSettings });
    assert.ok(host.cacheGets.length > getsAfterFirst); // memo expired, re-read
  } finally {
    Date.now = realNow;
  }
});

test('web mode does not serve cached catalog when logged out', async () => {
  const sharedCache = new Map();
  const webSettings = { repo: 'someone/novel-library', branch: 'main' };
  const loggedIn = createPlugin(mockHost(defaultHandler(), sharedCache));
  const items = await loggedIn.latest({ page: 1, settings: webSettings });
  assert.ok(items.items.length > 0);
  assert.equal(sharedCache.size, 1);

  // Fresh instance (empty memo), same host cache, session now gone:
  // cached catalog must not be returned.
  const state = { loggedOut: true, webCatalogStatus: 404 };
  const loggedOut = createPlugin(mockHost(defaultHandler(state), sharedCache));
  await assert.rejects(
    loggedOut.latest({ page: 1, settings: webSettings }),
    (error) => error.code === 'AUTH_REQUIRED');

  // Probe itself failing (500) must not block a fresh catalog fetch.
  const probeBroken = createPlugin(
    mockHost(defaultHandler({ profileStatus: 500 }), sharedCache));
  const refetched = await probeBroken.latest({ page: 1, settings: webSettings });
  assert.ok(refetched.items.length > 0);
});

test('403 with rate-limit headers is RATE_LIMITED, plain 403 is not', async () => {
  const limited = createPlugin(mockHost(defaultHandler({
    catalogStatus: 403, catalogHeaders: { 'x-ratelimit-remaining': '0' },
  })));
  await assert.rejects(
    limited.latest({ page: 1, settings: tokenSettings }),
    (error) => error.code === 'RATE_LIMITED');

  const retryAfter = createPlugin(mockHost(defaultHandler({
    catalogStatus: 403, catalogHeaders: { 'Retry-After': '60' },
  })));
  await assert.rejects(
    retryAfter.latest({ page: 1, settings: tokenSettings }),
    (error) => error.code === 'RATE_LIMITED');

  const denied = createPlugin(mockHost(defaultHandler({ catalogStatus: 403 })));
  await assert.rejects(
    denied.latest({ page: 1, settings: tokenSettings }),
    (error) => error.code === 'ACCESS_DENIED');
});

test('LFS catalog pointer and LFS download_url handling', async () => {
  const lfsCatalog = createPlugin(mockHost(defaultHandler({ lfsCatalog: true })));
  await assert.rejects(
    lfsCatalog.latest({ page: 1, settings: tokenSettings }),
    (error) => error.code === 'PARSE_ERROR' && /LFS/.test(error.message));

  const plugin = createPlugin(mockHost(defaultHandler()));
  const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
  const book = items[0];
  const { items: chapters } = await plugin.chapters(
    { page: 1, itemId: book.id, settings: tokenSettings });
  const read = await plugin.read(
    { itemId: book.id, chapterId: chapters[0].id, settings: tokenSettings });
  assert.match(read.resource.url, /^https:\/\/media\.githubusercontent\.com\//);

  // A download_url on an undeclared host is never handed to the host;
  // read() falls back to the contents API raw endpoint with the token
  // header, and the signed URL itself never appears anywhere.
  const evil = createPlugin(mockHost(defaultHandler({
    downloadUrl: 'https://evil.example.com/book.txt?token=secret-sig',
  })));
  const evilItems = await evil.latest({ page: 1, settings: tokenSettings });
  const evilChapters = await evil.chapters(
    { page: 1, itemId: evilItems.items[0].id, settings: tokenSettings });
  const evilRead = await evil.read({ itemId: evilItems.items[0].id,
    chapterId: evilChapters.items[0].id, settings: tokenSettings });
  assert.match(evilRead.resource.url,
    /^https:\/\/api\.github\.com\/repos\/someone\/novel-library\/contents\//);
  assert.equal(evilRead.resource.headers.Accept,
    'application/vnd.github.raw+json');
  assert.ok(!JSON.stringify(evilRead).includes('secret-sig'));
  assert.ok(!JSON.stringify(evilRead).includes('evil.example.com'));
});

test('profile: token validation and status-code handling', async () => {
  const plugin = createPlugin(mockHost(defaultHandler()));
  const tokenProfile = await plugin.profile({ settings: tokenSettings });
  assert.equal(tokenProfile.loggedIn, true);
  assert.equal(tokenProfile.nickname, '只读令牌 · someone/novel-library');
  assert.match(tokenProfile.message, /已用只读令牌登录 GitHub/);
  // Invalid token reports logged-out with guidance (source check can
  // show the login state) instead of throwing.
  const badProfile = await plugin.profile(
    { settings: { ...tokenSettings, githubToken: 'bad-token' } });
  assert.equal(badProfile.loggedIn, false);
  assert.match(badProfile.message, /令牌无效或已过期/);
  const account = await plugin.accountProfile({ settings: tokenSettings });
  assert.equal(account.signedIn, true);
  assert.match(account.displayName, /只读令牌/);
  assert.deepEqual(await plugin.accountProfile(
    { settings: { ...tokenSettings, githubToken: 'bad-token' } }),
    { signedIn: false });

  const webSettings = { repo: 'someone/novel-library' };
  // The legacy settings token migrated to storage, so tokenless
  // settings still report the token login (0.3.10).
  const migrated = await plugin.profile({ settings: webSettings });
  assert.equal(migrated.nickname, '只读令牌 · someone/novel-library');
  const webPlugin = createPlugin(mockHost(defaultHandler()));
  const webProfile = await webPlugin.profile({ settings: webSettings });
  assert.equal(webProfile.loggedIn, true);
  assert.equal(webProfile.nickname, 'zhang · someone/novel-library');
  assert.match(webProfile.message, /已网页登录 GitHub/);

  // 429 / 500 must not be misreported as logged-out.
  const limited = createPlugin(mockHost(defaultHandler({ profileStatus: 429 })));
  await assert.rejects(limited.profile({ settings: webSettings }),
    (error) => error.code === 'RATE_LIMITED');
  const broken = createPlugin(mockHost(defaultHandler({ profileStatus: 500 })));
  await assert.rejects(broken.profile({ settings: webSettings }),
    (error) => error.code === 'HTTP_ERROR');
  // Unrecognised page shape degrades to logged-out, no crash.
  const unknown = createPlugin(mockHost(defaultHandler({ unknownProfile: true })));
  const unknownProfile = await unknown.profile({ settings: webSettings });
  assert.equal(unknownProfile.loggedIn, false);
  assert.match(unknownProfile.message, /还没登录 GitHub/);
});

test('web read blocks only on positive logout, with token hint', async () => {
  const webSettings = { repo: 'someone/novel-library', branch: 'main' };
  const state = {};
  const host = mockHost(defaultHandler(state));
  const plugin = createPlugin(host);
  const { items } = await plugin.latest({ page: 1, settings: webSettings });
  const { items: chapters } = await plugin.chapters(
    { page: 1, itemId: items[0].id, settings: webSettings });
  const read = await plugin.read(
    { itemId: items[0].id, chapterId: chapters[0].id, settings: webSettings });
  assert.match(read.resource.url, /^https:\/\/github\.com\/someone\/novel-library\/raw\//);
  // No Authorization header is sent in web mode.
  for (const call of host.calls) assert.equal(call.headers.Authorization, undefined);

  state.loggedOut = true;
  await assert.rejects(
    plugin.read({ itemId: items[0].id, chapterId: chapters[0].id, settings: webSettings }),
    (error) => error.code === 'AUTH_REQUIRED' &&
      /Cookie/.test(error.message) && /只读令牌/.test(error.message));
});

test('pure-dot segments in repo/branch/coverRepo are rejected', async () => {
  const plugin = createPlugin(mockHost(defaultHandler()));
  for (const settings of [
    { repo: '../novel-library', githubToken: 'mock-token-1' },
    { repo: 'someone/..', githubToken: 'mock-token-1' },
    { ...tokenSettings, branch: '..' },
    { ...tokenSettings, branch: 'a/../b' },
    { ...tokenSettings, coverRepo: '../covers' },
  ]) {
    await assert.rejects(plugin.latest({ page: 1, settings }),
      (error) => error.code === 'BAD_INPUT');
  }
});

test('web raw: status judged before HTML (429/5xx are not logged-out)', async () => {
  const webSettings = { repo: 'someone/novel-library', branch: 'main' };
  for (const [status, code] of [
    [429, 'RATE_LIMITED'], [500, 'HTTP_ERROR'], [502, 'HTTP_ERROR'],
    [401, 'AUTH_REQUIRED'], [403, 'AUTH_REQUIRED'], [404, 'AUTH_REQUIRED'],
  ]) {
    const plugin = createPlugin(mockHost(defaultHandler({ webCatalogStatus: status })));
    await assert.rejects(plugin.latest({ page: 1, settings: webSettings }),
      (error) => error.code === code, `status ${status}`);
  }
  // 200 with an HTML login page is the session-gone signal.
  const htmlPlugin = createPlugin(mockHost(({ url }) => {
    if (url.includes('/raw/')) return json('<html>login</html>');
    throw new Error('unexpected url ' + url);
  }));
  await assert.rejects(htmlPlugin.latest({ page: 1, settings: webSettings }),
    (error) => error.code === 'AUTH_REQUIRED');
});

test('unfilled repo: profile logged-out with hint, loginUi prompts first', async () => {
  const plugin = createPlugin(mockHost(defaultHandler()));
  const profile = await plugin.profile({ settings: {} });
  assert.equal(profile.loggedIn, false);
  assert.match(profile.message, /填写私有书库仓库/);
  assert.equal((await plugin.profile(null)).loggedIn, false);
  assert.equal((await plugin.profile({ settings: { repo: 'not-a-slug' } })).loggedIn, false);

  const ui = await plugin.loginUi({ settings: {} });
  assert.match(ui.tips, /^请先在设置里填书库仓库/);
  const ready = await plugin.loginUi({ settings: { repo: 'someone/novel-library' } });
  assert.doesNotMatch(ready.tips, /请先/);
  // values / fields / data wrappings are accepted for settings.
  for (const key of ['values', 'fields', 'data']) {
    const wrapped = await plugin.loginUi({ [key]: { repo: 'someone/novel-library' } });
    assert.doesNotMatch(wrapped.tips, /请先/, key);
    const wrappedProfile = await plugin.profile({ [key]: tokenSettings });
    assert.equal(wrappedProfile.loggedIn, true, key);
  }
});

test('branch with slash keeps slashes in web mode (0.3.15); blank branch is main', async () => {
  const host = mockHost(defaultHandler());
  const plugin = createPlugin(host);
  const slashSettings = { repo: 'someone/novel-library', branch: 'feature/foo' };
  const { items } = await plugin.latest({ page: 1, settings: slashSettings });
  const catalogCall = host.calls.find((call) => call.url.includes('/raw/'));
  assert.ok(catalogCall.url.includes('/raw/feature/foo/catalog.json'), catalogCall.url);
  assert.ok(items[0].url.includes('/blob/feature/foo/'), items[0].url);
  const { items: chapters } = await plugin.chapters(
    { page: 1, itemId: items[0].id, settings: slashSettings });
  const read = await plugin.read(
    { itemId: items[0].id, chapterId: chapters[0].id, settings: slashSettings });
  assert.ok(read.resource.url.includes('/raw/feature/foo/'), read.resource.url);

  const blankHost = mockHost(defaultHandler());
  const blank = createPlugin(blankHost);
  await blank.latest({ page: 1, settings:
    { repo: 'someone/novel-library', branch: '   ', githubToken: 'mock-token-1' } });
  assert.ok(blankHost.calls[0].url.includes('ref=main'), blankHost.calls[0].url);
});

test('token whitespace/newlines from pasting are stripped', async () => {
  const host = mockHost(defaultHandler());
  const plugin = createPlugin(host);
  const profile = await plugin.profile({ settings:
    { ...tokenSettings, githubToken: '  mock-\ntoken-1 \r\n' } });
  assert.equal(profile.loggedIn, true);
  assert.equal(host.calls[0].headers.Authorization, 'Bearer mock-token-1');
});

test('filters: default is an option; string/junk filter values are safe', async () => {
  const plugin = createPlugin(mockHost(defaultHandler()));
  const { items: filterItems } = await plugin.filters({ settings: tokenSettings });
  for (const field of ['category', 'status']) {
    assert.ok(filterItems[field].default in filterItems[field].options, field);
    assert.equal(filterItems[field].options[''], '全部');
  }
  // Bare string filter value is the whole value, not its first character.
  const byString = await plugin.latest({ page: 1, settings: tokenSettings,
    filter: { category: '都市' } });
  assert.equal(byString.items.length, 2);
  assert.ok(byString.items.every((item) => item.tags.includes('都市')));
  // Non-string junk is ignored rather than crashing or filtering to empty.
  const junk = await plugin.latest({ page: 1, settings: tokenSettings,
    filter: { category: { nested: true }, status: [null, 42] } });
  assert.equal(junk.items.length, 5);
  const arrayForm = await plugin.latest({ page: 1, settings: tokenSettings,
    filter: { status: ['已完结'] } });
  assert.ok(arrayForm.items.length >= 1);
  assert.ok(arrayForm.items.every((item) => item.isComplete));
});

test('search: multi-term, book-title marks, spacing, note haystack', async () => {
  const plugin = createPlugin(mockHost(defaultHandler()));
  const search = (query) => plugin.search({ page: 1, query, settings: tokenSettings });
  assert.equal((await search('《同名书》 作者甲')).items.length, 2);
  assert.equal((await search('同名书   作者甲')).items.length, 2);
  assert.equal((await search('同名书 不存在的词')).items.length, 0);
  // Terms found only in the 简介 (note).
  const byNote = await search('星尘 大海');
  assert.deepEqual(byNote.items.map((item) => item.title), ['未完之书']);
  // Exact title ranks first.
  const exact = await search('另一本');
  assert.equal(exact.items[0].title, '另一本');
});

test('poisoned host cache is discarded and refetched, never served', async () => {
  const sharedCache = new Map();
  const first = createPlugin(mockHost(defaultHandler(), sharedCache));
  await first.latest({ page: 1, settings: tokenSettings });
  const [key] = [...sharedCache.keys()];
  const poisons = [
    '[]',
    'not json',
    JSON.stringify([{ id: 'b_0123456789abcdef', title: '毒书', editions: [{}] }]),
    JSON.stringify([{ id: 'b_0123456789abcdef', title: '毒书', cover: '', author: 'x',
      authors: 'x', category: '', status: '', tags: '修仙', note: 42,
      chapters: '', last: '', archived_on: '',
      editions: [{ id: 'e_0123456789abcdef', title: '全本', filename: 'a.txt', path: 'a.txt' }] }]),
    JSON.stringify({ books: [] }),
  ];
  for (const poison of poisons) {
    sharedCache.set(key, poison);
    const plugin = createPlugin(mockHost(defaultHandler(), sharedCache));
    const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
    assert.equal(items.length, 5, poison.slice(0, 40));
    assert.ok(!items.some((item) => item.title === '毒书'));
  }
});

test('toItem: no explicit undefined, truncation, tag dedupe/cap', async () => {
  const catalog = [{
    title: '长'.repeat(2000), author: '作者', status: '已完结', category: '都市',
    note: '介'.repeat(9000), last: '章'.repeat(900), chapters: '第3章',
    tags: ['都市', '已完结', ...Array.from({ length: 30 }, (_, i) => '标签' + i)],
    files: ['已完结/长书/正文.txt'],
  }, {
    title: '无可选字段', author: '', files: ['连载中/无可选字段/正文.txt'],
  }];
  const plugin = createPlugin(mockHost(defaultHandler({ catalog })));
  const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
  const long = items.find((item) => item.title.startsWith('长'));
  assert.equal(long.title.length, 1024);
  assert.equal(long.description.length, 500); // list-lean; detail carries full note
  const detail = await plugin.detail({ itemId: long.id, settings: tokenSettings });
  assert.ok(detail.description.length > 4000);
  assert.equal(long.latestChapter.length, 512);
  assert.equal(long.tags.length, 16);
  assert.equal(new Set(long.tags).size, long.tags.length);
  const bare = items.find((item) => item.title === '无可选字段');
  for (const field of ['latestChapter', 'chapterCount', 'lastUpdate', 'cover']) {
    assert.ok(!(field in bare), field);
  }
  for (const item of items) {
    for (const [field, value] of Object.entries(item)) {
      assert.notEqual(value, undefined, `${item.title}.${field}`);
    }
  }
});

test('editions: extension format, natural sort, dedupe, honest single naming', async () => {
  const catalog = [
    { title: '多册书', author: '作者甲', files: [
      '已完结/《多册书》/《多册书》-作者甲-第10册.epub',
      '已完结/《多册书》/《多册书》-作者甲-第2册.epub',
      './已完结/《多册书》/《多册书》-作者甲-第2册.epub',
      '已完结/《多册书》/《多册书》-作者甲-第1册.txt',
    ] },
    { title: '半部书', author: '作者乙',
      files: ['连载中/《半部书》/《半部书》-作者乙-上册.epub'] },
  ];
  const plugin = createPlugin(mockHost(defaultHandler({ catalog })));
  const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
  const multi = items.find((item) => item.title === '多册书');
  const { items: chapters } = await plugin.chapters(
    { page: 1, itemId: multi.id, settings: tokenSettings });
  assert.deepEqual(chapters.map((chapter) => chapter.title),
    ['第1册 · TXT', '第2册 · EPUB', '第10册 · EPUB']);
  const epub = chapters[1];
  const read = await plugin.read(
    { itemId: multi.id, chapterId: epub.id, settings: tokenSettings });
  assert.equal(read.format, 'epub');
  // Filename is prefixed with the book id: unique across books.
  assert.ok(read.filename.startsWith(multi.id + '_'), read.filename);
  assert.ok(read.filename.endsWith('.epub'), read.filename);

  const half = items.find((item) => item.title === '半部书');
  const halfChapters = await plugin.chapters(
    { page: 1, itemId: half.id, settings: tokenSettings });
  assert.equal(halfChapters.items[0].title, '上册 · EPUB');
});

test('archived_on: non-ISO dates sort last and are not lastUpdate', async () => {
  const book = (title, archived_on) => ({
    title, author: '作者', archived_on, files: [`已完结/《${title}》/正文.txt`],
  });
  const catalog = [
    book('无日期', '未知'),
    book('旧书', '2025-01-01'),
    book('坏日期', '2026-02-30'),
    book('新书', '2026-01-01'),
    book('斜杠日期', '2027/01/01'),
  ];
  const plugin = createPlugin(mockHost(defaultHandler({ catalog })));
  const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
  assert.deepEqual(items.slice(0, 2).map((item) => item.title), ['新书', '旧书']);
  const byTitle = Object.fromEntries(items.map((item) => [item.title, item]));
  assert.equal(byTitle['新书'].lastUpdate, '2026-01-01');
  for (const title of ['无日期', '坏日期', '斜杠日期']) {
    assert.ok(!('lastUpdate' in byTitle[title]), title);
  }
});

test('catalog paths: encoded spelling not double-encoded, slashes normalized', async () => {
  const catalog = [{
    title: '编码书', author: '作者甲',
    files: [
      '\\已完结\\《编码书》\\%E6%AD%A3%E6%96%87.txt',
      '/已完结/《编码书》/正文.txt',
    ],
  }];
  const host = mockHost(defaultHandler({ catalog }));
  const plugin = createPlugin(host);
  const webSettings = { repo: 'someone/novel-library', branch: 'main' };
  const { items } = await plugin.latest({ page: 1, settings: webSettings });
  const { items: chapters } = await plugin.chapters(
    { page: 1, itemId: items[0].id, settings: webSettings });
  assert.equal(chapters.length, 1); // encoded + decoded spellings dedupe
  const read = await plugin.read(
    { itemId: items[0].id, chapterId: chapters[0].id, settings: webSettings });
  assert.ok(read.resource.url.includes('%E6%AD%A3%E6%96%87.txt'), read.resource.url);
  assert.ok(!read.resource.url.includes('%25E6'), read.resource.url);
});

test('chapters page 2 still validates itemId; null input never TypeErrors', async () => {
  const plugin = createPlugin(mockHost(defaultHandler()));
  await assert.rejects(
    plugin.chapters({ page: 2, itemId: 'b_0000000000000000', settings: tokenSettings }),
    (error) => error.code === 'NOT_FOUND');
  const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
  assert.deepEqual(
    await plugin.chapters({ page: 2, itemId: items[0].id, settings: tokenSettings }),
    { items: [], nextPage: null });

  for (const call of [
    () => plugin.latest(null),
    () => plugin.search(null),
    () => plugin.detail(null),
    () => plugin.chapters(null),
    () => plugin.read(null),
    () => plugin.filters(null),
  ]) {
    await assert.rejects(call(),
      (error) => !(error instanceof TypeError) && typeof error.code === 'string');
  }
  assert.equal((await plugin.logout(null)).ok, true);
});

test('memo does not leak across repos', async () => {
  const host = mockHost(({ url }) => {
    if (url.includes('/repos/someone/novel-library/contents/catalog.json')) {
      return json(catalogA);
    }
    if (url.includes('/repos/other/other-library/contents/catalog.json')) {
      return json(catalogB);
    }
    throw new Error('unexpected url ' + url);
  });
  const plugin = createPlugin(host);
  const first = await plugin.latest({ page: 1, settings: tokenSettings });
  assert.ok(first.items.some((item) => item.title === '同名书'));
  const second = await plugin.latest({ page: 1, settings:
    { ...tokenSettings, repo: 'other/other-library' } });
  assert.deepEqual(second.items.map((item) => item.title), ['乙身份的书']);
  const again = await plugin.latest({ page: 1, settings: tokenSettings });
  assert.ok(again.items.some((item) => item.title === '同名书'));
});

test('logout clears memo/cache and suppresses the legacy settings token', async () => {
  const host = mockHost(defaultHandler());
  const plugin = createPlugin(host);
  await plugin.latest({ page: 1, settings: tokenSettings });
  assert.equal(host.sharedCache.size, 1);
  const catalogCalls = () =>
    host.calls.filter((call) => call.url.includes('/contents/catalog.json')).length;
  assert.equal(catalogCalls(), 1);

  const result = await plugin.logout({ settings: tokenSettings });
  assert.equal(result.ok, true);
  assert.equal(result.loggedIn, false);
  assert.match(result.message, /已被屏蔽/);
  // host.cache has no delete in the contract; token-keyed entry stays
  // but is unreachable once the token is tombstoned.
  assert.equal(host.sharedCache.size, 1);

  const callsBefore = host.calls.length;
  await plugin.latest({ page: 1, settings: tokenSettings });
  // Memo + cache really cleared: the catalog is refetched, now in
  // web mode (raw URL) because the settings token is suppressed.
  assert.ok(host.calls.length > callsBefore);
  assert.equal(catalogCalls(), 1);
  const refetch = host.calls.slice(callsBefore)
    .find((call) => call.url.includes('catalog.json'));
  assert.ok(refetch, 'catalog refetched after logout');
  assert.notEqual(refetch.headers.Authorization, 'Bearer mock-token-1');
  const profile = await plugin.profile({settings: tokenSettings});
  assert.doesNotMatch(profile.nickname || '', /只读令牌/);
  // Explicitly re-entering the token on the login page lifts the
  // tombstone.
  const relogin = await plugin.login(
    {settings: tokenSettings, values: {githubToken: 'mock-token-1'}});
  assert.equal(relogin.loggedIn, true);
  const after = await plugin.profile({settings: tokenSettings});
  assert.match(after.nickname, /只读令牌/);

  // account feature covers logout; no separate (illegal) feature entry.
  assert.ok(manifest.features.includes('account'));
  assert.ok(!manifest.features.includes('logout'));
});

test('network failures surface as NETWORK_ERROR', async () => {
  const plugin = createPlugin(mockHost(() => { throw new Error('socket hangup'); }));
  await assert.rejects(plugin.latest({ page: 1, settings: tokenSettings }),
    (error) => error.code === 'NETWORK_ERROR');
  await assert.rejects(plugin.profile({ settings: { repo: 'someone/novel-library' } }),
    (error) => error.code === 'NETWORK_ERROR');
  const malformed = createPlugin(mockHost(() => null));
  await assert.rejects(malformed.latest({ page: 1, settings: tokenSettings }),
    (error) => error.code === 'NETWORK_ERROR');
});

test('book id hashes sorted-first path: files order does not change id', async () => {
  const files = ['已完结/《多册书》/第2册.txt', '已完结/《多册书》/第10册.txt',
    '已完结/《多册书》/第1册.txt'];
  const mk = (fs) => createPlugin(mockHost(defaultHandler({ catalog: [
    { title: '多册书', author: '作者甲', files: fs }] })));
  const a = await mk(files).latest({ page: 1, settings: tokenSettings });
  const b = await mk([...files].reverse()).latest({ page: 1, settings: tokenSettings });
  assert.equal(a.items[0].id, b.items[0].id);
});

test('duplicate catalog entries dedupe by id or shared path, first wins', async () => {
  const catalog = [
    { title: '甲书', author: '作者甲', files: ['已完结/《甲书》/a.txt', '已完结/《甲书》/b.txt'] },
    // Exact duplicate.
    { title: '甲书', author: '作者甲', files: ['已完结/《甲书》/a.txt', '已完结/《甲书》/b.txt'] },
    // Same id (same title/author/sorted-first path), extra edition: dropped.
    { title: '甲书', author: '作者甲', files: ['已完结/《甲书》/a.txt', '已完结/《甲书》/c.txt'] },
    // Different book sharing a file path: dropped.
    { title: '乙书', author: '作者乙', files: ['已完结/《甲书》/b.txt'] },
    { title: '丙书', author: '作者丙', files: ['已完结/《丙书》/a.txt'] },
  ];
  const plugin = createPlugin(mockHost(defaultHandler({ catalog })));
  const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
  assert.deepEqual(items.map((item) => item.title).sort(), ['丙书', '甲书']);
  const kept = items.find((item) => item.title === '甲书');
  const { items: chapters } = await plugin.chapters(
    { page: 1, itemId: kept.id, settings: tokenSettings });
  assert.equal(chapters.length, 2); // first occurrence's editions, no c.txt
});

test('cache with duplicate book ids serves deduped, no cold refetch', async () => {
  const sharedCache = new Map();
  const first = createPlugin(mockHost(defaultHandler(), sharedCache));
  await first.latest({ page: 1, settings: tokenSettings });
  const [key] = [...sharedCache.keys()];
  const stored = JSON.parse(sharedCache.get(key));
  stored.push(stored[0], stored[0]); // duplicate ids in cache
  sharedCache.set(key, JSON.stringify(stored));

  const host = mockHost(defaultHandler(), sharedCache);
  const plugin = createPlugin(host);
  const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
  assert.equal(items.length, 5);
  assert.equal(new Set(items.map((item) => item.id)).size, 5);
  assert.equal(host.calls.filter((c) => c.url.includes('/contents/catalog.json')).length, 0);
});

test('cache.get returning parsed object (not string) is accepted', async () => {
  const sharedCache = new Map();
  const first = createPlugin(mockHost(defaultHandler(), sharedCache));
  await first.latest({ page: 1, settings: tokenSettings });
  const [key] = [...sharedCache.keys()];
  sharedCache.set(key, JSON.parse(sharedCache.get(key))); // already-parsed array

  const host = mockHost(defaultHandler(), sharedCache);
  const plugin = createPlugin(host);
  const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
  assert.equal(items.length, 5);
  assert.equal(host.calls.filter((c) => c.url.includes('/contents/catalog.json')).length, 0);

  // null / junk object returns fall through to a fresh fetch, never crash.
  for (const junk of [null, undefined, { books: [] }, 42]) {
    sharedCache.set(key, junk);
    const fresh = createPlugin(mockHost(defaultHandler(), sharedCache));
    const refetched = await fresh.latest({ page: 1, settings: tokenSettings });
    assert.equal(refetched.items.length, 5, String(junk));
  }
});

// --- 0.3.6 device regression: sandbox has no URL global ---
test('read works with no URL global; download_url null/host variants fall back', async () => {
  const savedUrl = globalThis.URL;
  const savedParams = globalThis.URLSearchParams;
  delete globalThis.URL;
  delete globalThis.URLSearchParams;
  try {
    for (const downloadUrl of [
      'https://raw.githubusercontent.com/someone/novel-library/main/book.txt?token=sig',
      null,
      'https://objects.githubusercontent.com/book.txt?token=sig',
      'not a url',
    ]) {
      const plugin = createPlugin(mockHost(defaultHandler({ downloadUrl })));
      const { items } = await plugin.latest({ page: 1, settings: tokenSettings });
      const { items: chapters } = await plugin.chapters(
        { page: 1, itemId: items[0].id, settings: tokenSettings });
      const read = await plugin.read(
        { itemId: items[0].id, chapterId: chapters[0].id, settings: tokenSettings });
      assert.equal(read.kind, 'ebook');
      if (downloadUrl && downloadUrl.includes('raw.githubusercontent')) {
        assert.equal(read.resource.url, downloadUrl);
      } else {
        assert.match(read.resource.url, /^https:\/\/api\.github\.com\//);
        assert.match(read.resource.headers.Authorization, /^Bearer /);
      }
    }
  } finally {
    globalThis.URL = savedUrl;
    globalThis.URLSearchParams = savedParams;
  }
});

test('latest returns whole catalog in one page (host discover does not paginate)', async () => {
  const big = Array.from({ length: 354 }, (_, i) => ({
    title: '书' + i, author: '作者', status: i % 2 ? '连载中' : '已完结',
    category: i % 3 ? '都市' : '仙侠', note: '简介'.repeat(400),
    archived_on: '2026-12-01', files: [`已完结/《书${i}》/正文.txt`],
  }));
  const plugin = createPlugin(mockHost(defaultHandler({ catalog: big })));
  const page1 = await plugin.latest({ page: 1, settings: tokenSettings });
  assert.equal(page1.items.length, 354);
  assert.equal(page1.nextPage, null);
  // List descriptions stay lean so a full-catalog page stays small.
  assert.ok(page1.items.every((item) => item.description.length <= 500));
  assert.ok(JSON.stringify(page1).length < 1024 * 1024);
  const filtered = await plugin.latest(
    { page: 1, settings: tokenSettings, filter: { category: ['仙侠'] } });
  assert.equal(filtered.items.length, 118);
  assert.equal(filtered.nextPage, null);
  const searched = await plugin.search(
    { page: 1, query: '书', settings: tokenSettings });
  assert.equal(searched.items.length, 354);
  assert.equal(searched.nextPage, null);
});

test('catalog over one page still paginates with nextPage', async () => {
  const big = Array.from({ length: 1001 }, (_, i) => ({
    title: '书' + i, author: '作者', status: '已完结', category: '都市',
    archived_on: '2026-12-01', files: [`已完结/《书${i}》/正文.txt`],
  }));
  const plugin = createPlugin(mockHost(defaultHandler({ catalog: big })));
  const page1 = await plugin.latest({ page: 1, settings: tokenSettings });
  assert.equal(page1.items.length, 1000);
  assert.equal(page1.nextPage, 2);
  const page2 = await plugin.latest({ page: 2, settings: tokenSettings });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.nextPage, null);
});

test('catalog: api.github.com unreachable falls back to web session', async () => {
  const fallback = createPlugin(mockHost(({ url }) => {
    if (url.includes('api.github.com')) throw new Error('dns failed');
    if (url.includes('/raw/') && url.endsWith('catalog.json')) {
      return json(catalogA);
    }
    throw new Error('unexpected url ' + url);
  }));
  const page = await fallback.latest({ page: 1, settings: tokenSettings });
  assert.ok(page.items.some((item) => item.title === '同名书'));

  // No web session either: the original connection error surfaces,
  // not a misleading "not logged in".
  const noSession = createPlugin(mockHost(({ url }) => {
    if (url.includes('api.github.com')) throw new Error('dns failed');
    if (url.includes('/raw/')) return json('<html>login</html>', 401);
    throw new Error('unexpected url ' + url);
  }));
  await assert.rejects(
    () => noSession.latest({ page: 1, settings: tokenSettings }),
    (error) => error.code === 'NETWORK_ERROR');
});
