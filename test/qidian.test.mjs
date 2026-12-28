import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import createPlugin from '../plugins/qidian/index.js';
import {
  validateManifest, validateMethods, validateResult,
} from '../../orbis-connector-starter/sdk/validate.mjs';

const manifest = JSON.parse(await readFile(
  new URL('../plugins/qidian/manifest.json', import.meta.url), 'utf8'));

const RANK_HTML = `<div class="y-list"><div class="y-list__item" data-index="0">
<a href="//m.qidian.com/book/1035420986/" title="玄鉴仙族最新章节在线阅读" class="_bookItem_1i1u2_93">
<img data-src="//bookcover.yuewen.com/qdbimg/349573/1035420986/180" alt="玄鉴仙族在线阅读">
<div><div><div>1</div><h2 class="_title_1i1u2_355" title="月票榜第1位">玄鉴仙族</h2></div>
<p class="_bookDesc_1i1u2_103">陆江仙熬夜猝死，残魂却附在了一面铜镜上。</p>
<p class="_subTitle_1i1u2_406">季越人 <em>·</em> 仙侠 <em>·</em> 672.57万字</p></div></a></div></div>`;

const SEARCH_HTML = `<div class="y-list__item" data-index="0">
<a class="_bookWrapper_e9qzy_9" href="//m.qidian.com/chapter/1035420986/0/" title="玄鉴仙族在线阅读" data-bid="1035420986">
<img data-src="//bookcover.yuewen.com/qdbimg/349573/1035420986/180">
<div><h2 class="_searchBookName_lrbl7_250"><mark>玄鉴仙族</mark></h2>
<p class="_searchBookDesc_lrbl7_337">简介文字</p>
<div class="_bookTips_e9qzy_161"><p class="_searchBookAuthor_lrbl7_429">季越人</p>
<div class="_tags_lrbl7_516"><p>仙侠</p><p>连载</p><p>672.57万字</p></div></div></div></a></div>
<a href="//m.qidian.com/soushu/x.html?pageNum=2">2</a>`;

const DETAIL_HTML = `<html><head>
<meta property="og:novel:book_name" content="玄鉴仙族">
<meta property="og:novel:author" content="季越人">
</head><body><script>window.x={"pageProps":{"pageData":{"bookInfo":{
"bookName":"玄鉴仙族","authorName":"季越人","authorId":430784443,
"chanName":"仙侠","subCateName":"修真文明","bookStatus":"连载",
"desc":"　　第一段简介。<br>　　第二段简介。","wordsCnt":6725732,
"showWordsCnt":"672.57万","updChapterName":"明日休息","updTime":"2026-12-26",
"bookLabels":[{"tagName":"家族"}]},"cTCnt":1754}}}</script></body></html>`;

const CATALOG_HTML = `<div class="y-list__item" data-index="1">
<div class="_chapterBar_1x6xn_498">溪里青玄</div>
<a class="_chapterItem_1x6xn_579 auto-tr" href="//m.qidian.com/chapter/1035420986/730944635/" data-bid="1035420986" data-cid="730944635"><div><h2>第一章 初入</h2></div><span class="_freeText_1x6xn_749"> 免费 </span></a>
<a class="_chapterItem_1x6xn_579 _unPay_1x6xn_710 auto-tr" href="//m.qidian.com/chapter/1035420986/736958572/" data-bid="1035420986" data-cid="736958572"><div><h2>第八十九章 西进</h2></div><span class="_freeText_1x6xn_749"> App免费 </span></a>
</div>`;

const FREE_CHAPTER = `<main><div class="content mt-1.5em text-s-gray-900" data-v-f233f990>
<p> 第一段正文。</p><p> “第二段对白。”</p></div></main>`;
const VIP_CHAPTER = `<main><div class="content mt-1.5em lock-mask" data-v-f233f990>
<p> 预览段落。</p></div></main><p class="_bottomText_1tze5_281">登录订阅本章: 10点</p>`;

function mockHost({loggedIn = false, profileBody = null, networkDown = false, jarCookie = ''} = {}) {
  const store = new Map();
  const calls = [];
  const cleared = [];
  return {
    calls, store, cleared,
    error: (code, message, extra) => Object.assign(new Error(message), {code, ...extra}),
    storage: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => { store.set(key, value); },
      remove: async (key) => { store.delete(key); },
    },
    cookies: {
      get: async () => jarCookie,
      clear: async (origin) => { cleared.push(origin); },
    },
    request: async ({url, headers = {}}) => {
      calls.push({url, headers});
      if (networkDown) throw new Error('socket hang up');
      const page = (body, finalUrl = url) => ({status: 200, headers: {}, body, url: finalUrl});
      if (url.includes('/rank/')) return page(RANK_HTML);
      if (url.includes('/soushu/')) return page(SEARCH_HTML);
      if (url.includes('/category/')) return page(RANK_HTML);
      if (url.endsWith('/catalog/')) return page(CATALOG_HTML);
      if (url.includes('/chapter/1035420986/730944635/')) return page(FREE_CHAPTER);
      if (url.includes('/chapter/1035420986/736958572/')) return page(VIP_CHAPTER);
      if (url.includes('/book/1035420986/')) return page(DETAIL_HTML);
      if (url.endsWith('/user/')) {
        if (profileBody !== null) return page(profileBody);
        if (headers.Cookie?.includes('ywkey=good')) {
          return page('<script>{"nickName":"测试书友"}</script>');
        }
        if (headers.Cookie?.includes('ywkey=dead')) {
          return page('<html>登录</html>',
            'https://passport.qidian.com/mobile/login?appid=13');
        }
        return loggedIn
          ? page('<script>{"nickName":"测试书友"}</script>')
          : page('<html>登录</html>', 'https://passport.qidian.com/mobile/login?appid=13');
      }
      if (url.includes('/bookshelf/')) {
        // Shelf cards may use relative links; jar-attached requests
        // arrive with no manual Cookie header.
        const shelfHtml = RANK_HTML.replace('//m.qidian.com/book/', '/book/');
        const authed = loggedIn || headers.Cookie?.includes('ywkey=good');
        return authed ? page(shelfHtml) : page('<p>请登录后查看书架</p>');
      }
      return {status: 404, headers: {}, body: '', url};
    },
  };
}

test('manifest and methods validate', () => {
  validateManifest(manifest);
  validateMethods(createPlugin(mockHost()), manifest);
});

test('settings is empty, cookie only on login page', async () => {
  const plugin = createPlugin(mockHost());
  assert.deepEqual(await plugin.settings(), {items: []});
  const ui = await plugin.loginUi();
  assert.match(ui.webLoginUrl, /^https:\/\/passport\.qidian\.com\/mobile\/login/);
  assert.equal(ui.captureWebCookies, true);
  // Host captures only declared names; ywkey/ywguid carry the login.
  for (const name of ['ywkey', 'ywguid', '_csrfToken', 'e1', 'e2']) {
    assert.ok(ui.requiredCookies.includes(name), name);
  }
  assert.ok(ui.cookieProbeUrls.some((u) => u.includes('passport.qidian.com')));
  assert.equal(ui.fields[0].key, 'cookie');
});

test('latest parses rank list, page 2 empty', async () => {
  const plugin = createPlugin(mockHost());
  const result = await plugin.latest({page: 1});
  validateResult('latest', result, manifest, {page: 1});
  assert.equal(result.items[0].id, '1035420986');
  assert.equal(result.items[0].title, '玄鉴仙族');
  assert.deepEqual(result.items[0].authors, ['季越人']);
  assert.equal(result.nextPage, null);
  assert.deepEqual(await plugin.latest({page: 2}), {items: [], nextPage: null});
});

test('search parses results with pagination', async () => {
  const plugin = createPlugin(mockHost());
  const result = await plugin.search({query: '玄鉴仙族', page: 1});
  validateResult('search', result, manifest, {query: '玄鉴仙族', page: 1});
  assert.equal(result.items[0].title, '玄鉴仙族');
  assert.equal(result.nextPage, 2);
});

test('detail parses bookInfo JSON', async () => {
  const plugin = createPlugin(mockHost());
  const result = await plugin.detail({itemId: '1035420986'});
  validateResult('detail', result, manifest, {itemId: '1035420986'});
  assert.equal(result.title, '玄鉴仙族');
  assert.equal(result.chapterCount, 1754);
  assert.equal(result.isComplete, false);
  assert.match(result.description, /第一段简介/);
});

test('chapters carry volume and vip flag', async () => {
  const plugin = createPlugin(mockHost());
  const result = await plugin.chapters({itemId: '1035420986', page: 1});
  validateResult('chapters', result, manifest, {itemId: '1035420986', page: 1});
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].group, '溪里青玄');
  assert.equal(result.items[0].vip, false);
  assert.equal(result.items[1].vip, true);
});

test('read returns free chapter paragraphs', async () => {
  const plugin = createPlugin(mockHost());
  const result = await plugin.read({itemId: '1035420986', chapterId: '730944635'});
  validateResult('read', result, manifest, {itemId: '1035420986', chapterId: '730944635'});
  assert.deepEqual(result.blocks.map((b) => b.text), ['第一段正文。', '“第二段对白。”']);
});

test('read locked VIP chapter throws VIP_REQUIRED with price', async () => {
  const plugin = createPlugin(mockHost());
  await assert.rejects(
    plugin.read({itemId: '1035420986', chapterId: '736958572'}),
    (error) => error.code === 'VIP_REQUIRED' && /10 起点币/.test(error.message));
});

test('profile and library reflect login state', async () => {
  const out = createPlugin(mockHost());
  assert.deepEqual(await out.profile({}), {loggedIn: false});
  await assert.rejects(out.library({page: 1}),
    (error) => error.code === 'AUTH_REQUIRED');

  const host = mockHost({loggedIn: true});
  const plugin = createPlugin(host);
  assert.deepEqual(await plugin.profile({}),
    {loggedIn: true, nickname: '测试书友'});
  const shelf = await plugin.library({page: 1});
  assert.equal(shelf.items[0].id, '1035420986');
  // 我的书架 page is tried before 最近阅读.
  assert.ok(host.calls.some((c) => c.url.includes('/bookshelf/my/')));
  const collections = await plugin.accountCollections(
    {media: 'novel', itemId: '1035420986'});
  assert.equal(collections.collections[0].count, 1);
  assert.equal(collections.collections[0].containsItem, true);
});

test('pasted cookie is stored and sent, logout clears it', async () => {
  const host = mockHost({loggedIn: true});
  const plugin = createPlugin(host);
  const result = await plugin.login({cookie: 'ywkey=test-value'});
  assert.equal(result.loggedIn, true);
  assert.equal(host.store.get('qidian.cookie'), 'ywkey=test-value');
  await plugin.latest({page: 1});
  assert.equal(host.calls.at(-1).headers.Cookie, 'ywkey=test-value');
  await plugin.logout();
  assert.equal(host.store.has('qidian.cookie'), false);
  // Passport sessions are cleared too, not just the mobile site.
  assert.ok(host.cleared.includes('https://m.qidian.com/'));
  assert.ok(host.cleared.includes('https://passport.qidian.com/'));
  assert.ok(host.cleared.includes('https://passport.yuewen.com/'));
});

test('login validates before storing; CRLF cookie rejected', async () => {
  const host = mockHost(); // logged out upstream
  const plugin = createPlugin(host);
  const dead = await plugin.login({cookie: 'ywkey=dead-value'});
  assert.equal(dead.loggedIn, false);
  assert.equal(host.store.has('qidian.cookie'), false);

  const crlf = await plugin.login({cookie: 'ywkey=x\r\nInjected: 1'});
  assert.equal(crlf.loggedIn, false);
  assert.equal(host.store.has('qidian.cookie'), false);
});

test('profile: ambiguous page is not logged in; network error is distinct', async () => {
  const ambiguous = createPlugin(mockHost({profileBody: '<html>hi</html>'}));
  await assert.rejects(ambiguous.profile({}),
    (error) => error.code === 'PARSE_ERROR');

  const loginGuide = createPlugin(
    mockHost({profileBody: '<p>请登录后查看</p>'}));
  assert.deepEqual(await loginGuide.profile({}), {loggedIn: false});

  const down = createPlugin(mockHost({networkDown: true}));
  await assert.rejects(down.profile({}),
    (error) => error.code === 'NETWORK_ERROR');
});

test('stale stored cookie falls back to jar capture; logout tombstones jar', async () => {
  const jar = 'ywkey=good; ywguid=guid-1';
  const host = mockHost({jarCookie: jar});
  host.store.set('qidian.cookie', 'ywkey=dead; ywguid=old');
  const plugin = createPlugin(host);
  assert.deepEqual(await plugin.profile({}),
    {loggedIn: true, nickname: '测试书友'});
  // Winning jar session persisted over the stale stored value.
  assert.equal(host.store.get('qidian.cookie'), jar);

  await plugin.logout();
  // Jar still returns the same cookie in this mock; the tombstone must
  // keep it from reading back as a live session.
  assert.deepEqual(await plugin.profile({}), {loggedIn: false});
});
