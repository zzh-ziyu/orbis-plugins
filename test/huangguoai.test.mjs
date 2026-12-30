import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import createPlugin from '../plugins/huangguoai/index.js';
import {
  validateManifest, validateMethods, validateResult,
} from '../../orbis-connector-starter/sdk/validate.mjs';

const manifest = JSON.parse(await readFile(
  new URL('../plugins/huangguoai/manifest.json', import.meta.url), 'utf8'));

const LIST_ITEM = {
  id: 2833, title: '测试短剧', duration: '315', episode_count: 19,
  is_finished: false, score: 9.5, tags: ['现代', '都市'],
  cover: 'https://pic.bnghgs.cn/upload_01/a.jpg?auth_key=1-0-0-abc',
  description: '简介文字', author: {id: 156291, name: '黄果官方'},
  created_at: '2026-08-26 15:27:39',
};
const ok = (data) => JSON.stringify({data, status: 1, msg: '', req_time: 1});

function mockHost({loggedIn = false, networkDown = false,
  manualCapture = false, manualDenied = false, jarNoAttach = false,
  jarDead = false, unrestricted = false} = {}) {
  const store = new Map();
  const calls = [];
  const cleared = [];
  let jar = '';
  let jarAuthed = false;
  return {
    calls, store, cleared,
    runtime: {platform: 'test', apiVersion: '0.1', unrestricted,
      userAgent: 'test'},
    setJar(value) { jar = value; jarAuthed = /_LOGIN_=yes/.test(value); },
    error: (code, message, extra) => Object.assign(new Error(message), {code, ...extra}),
    storage: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => { store.set(key, value); },
      remove: async (key) => { store.delete(key); },
    },
    cookies: {
      get: async () => jar,
      set: async (origin, value) => {
        jar = value; jarAuthed = /_LOGIN_=yes/.test(value);
      },
      clear: async (origin) => { cleared.push(origin); jar = ''; jarAuthed = false; },
    },
    request: async ({url, method = 'GET', headers = {}, body, cookieMode}) => {
      calls.push({url, method, headers, body, cookieMode});
      if (networkDown) throw new Error('socket hang up');
      if (cookieMode === 'manual' && manualDenied) {
        // Default sandbox: only isolated cookie mode is allowed.
        throw Object.assign(new Error('默认沙箱模式仅支持 isolated Cookie 模式'),
          {code: 'PERMISSION_DENIED'});
      }
      const json = (payload, status = 200, setCookies) =>
        ({status, headers: {}, body: payload, url, setCookies});
      // Sandbox: manual Cookie header suppresses jar attachment.
      const authed = loggedIn
        || /_LOGIN_=yes|_USER_TOKEN_=tok123/.test(headers.Cookie || '')
        || (!headers.Cookie && jarAuthed);
      if (url.includes('/api/account/me')) {
        return authed
          ? json(ok({id: 42, nickname: '测试用户'}))
          : json(JSON.stringify({data: [], status: 0, msg: 'unauthorized'}), 401);
      }
      if (url.includes('/api/account/loginByPassword')) {
        const creds = JSON.parse(body || '{}');
        if (creds.username === 'tester' && creds.password === 'secret123') {
          if (cookieMode === 'manual' && manualCapture) {
            // Manual mode exposes Set-Cookie; jar is not seeded.
            return json(ok({id: 42, nickname: '测试用户'}), 200, [
              '_USER_TOKEN_=tok123; Path=/; HttpOnly; Max-Age=604800',
              '_LOGIN_=yes; Path=/; Max-Age=604800',
            ]);
          }
          if (jarDead) {
            // 0.1.8 device: login succeeds but no session is reachable
            // — setCookies stripped/empty, jar holds only the visible
            // marker and never confirms. All three routes fail.
            jar = '_LOGIN_=yes'; jarAuthed = false;
            return json(ok({id: 42, nickname: '测试用户'}), 200, []);
          }
          if (jarNoAttach) {
            // Host ingested into the jar but never auto-attaches
            // (0.1.7 device symptom); cookies.get exposes the string.
            jar = '_LOGIN_=yes; _USER_TOKEN_=tok123'; jarAuthed = false;
            return json(ok({id: 42, nickname: '测试用户'}), 200, []);
          }
          // Host ingests Set-Cookie into the jar; plugin sees none
          // of it (setCookies stripped in default sandbox).
          jar = '_LOGIN_=yes'; jarAuthed = true;
          return json(ok({id: 42, nickname: '测试用户'}), 200, []);
        }
        return json(JSON.stringify({data: [], status: 0, msg: '账号或密码错误'}));
      }
      if (url.includes('/api/account/logout')) {
        jar = ''; jarAuthed = false;
        return json(ok({}));
      }
      if (url.includes('/api/users/me/collects')) {
        return authed
          ? json(ok({items: [LIST_ITEM], pagination: {page: 1, pages: 1, size: 20, total: 1}}))
          : json(JSON.stringify({data: [], status: 0, msg: 'unauthorized'}), 401);
      }
      if (url.includes('/api/users/me/history')) {
        return authed
          ? json(ok({items: [], pagination: {page: 1, pages: 1, size: 20, total: 0}}))
          : json(JSON.stringify({data: [], status: 0, msg: 'unauthorized'}), 401);
      }
      if (url.includes('/playback')) {
        const ep = Number(url.match(/episodes\/(\d+)\/playback/)?.[1]);
        return json(ok({
          mode: 1, timestamp: Math.floor(Date.now() / 1000) + 7200,
          manifest_method: 'GET',
          streams: ep <= 19
            ? {main: 'https://yd-lphu-hls.bustvg.cn/v/x.m3u8?auth_key=1', hevc: ''}
            : {main: '', hevc: ''},
          episodes_meta: {playable_ranges: [[1, 19]], total_episodes: 19},
        }));
      }
      if (url.includes('/api/videos/2833')) {
        return json(ok({
          ...LIST_ITEM,
          // Real detail payloads carry absolute covers on the
          // pic.efzstic.cn CDN (verified 2026-12-29), lists relative.
          cover: 'https://pic.efzstic.cn/upload_01/a.jpg?auth_key=1-0-0-abc',
          episodes: [
            {ep_num: 1, duration: 315, status: 1, title: '测试短剧1'},
            {ep_num: 2, duration: 300, status: 1, title: '测试短剧2'},
          ],
        }));
      }
      if (url.includes('/api/search/tags/hot')) {
        return json(ok({items: [{name: '都市', heat: 10}]}));
      }
      if (url.includes('/api/search')) {
        return json(ok({
          items: [LIST_ITEM],
          pagination: {page: 1, pages: 2, size: 20, total: 21},
        }));
      }
      if (url.includes('/api/ranks/hot')) {
        return json(ok({items: [{...LIST_ITEM, id: undefined, video_id: 2833, cate_name: '短剧'}]}));
      }
      if (url.includes('/api/home/latest')) {
        return json(ok({
          items: [
            {...LIST_ITEM, cover: '/upload_01/a.jpg', desc: '简介'},
            // Overlong upstream row: every text field must be clamped
            // inside contract limits, never fail the whole list.
            {...LIST_ITEM, id: 9999, title: '长'.repeat(2000),
              desc: '介'.repeat(2000), cate_name: '类'.repeat(200),
              tags: Array.from({length: 30}, (_, i) => '标签' + i + '签'.repeat(100)),
              author: {id: '9'.repeat(500), name: '作'.repeat(500)}},
          ],
          total: 2547, page: 1, size: 20,
        }));
      }
      if (url.includes('/api/videos/category/') || url.includes('/api/videos/tag/')
        || url.includes('/api/home/recommends') || url.includes('/api/videos/sort/')) {
        return json(ok({
          items: [LIST_ITEM],
          pagination: {page: 1, pages: 3, size: 20, total: 41},
        }));
      }
      return {status: 404, headers: {}, body: '', url};
    },
  };
}

test('manifest and methods validate', () => {
  validateManifest(manifest);
  validateMethods(createPlugin(mockHost()), manifest);
});

test('settings empty; loginUi is account/password form first, no web entry', async () => {
  const plugin = createPlugin(mockHost());
  assert.deepEqual(await plugin.settings(), {items: []});
  const ui = await plugin.loginUi();
  // 表单登录按官方教程用 fields 替代网页入口, 登录页直接显示账号密码。
  assert.equal(ui.webLoginUrl, undefined);
  assert.equal(ui.captureWebCookies, undefined);
  assert.deepEqual(ui.fields.map((f) => f.key), ['username', 'password', 'cookie']);
  assert.equal(ui.fields[1].secret, true);
  // 0.1.9: tips guide trust mode first when not unrestricted, and
  // say so when the host already reports unrestricted.
  assert.match(ui.tips, /来源管理→黄果短剧→扩展设置里开启信任模式（宽松网络）/);
  const trusted = await createPlugin(mockHost({unrestricted: true})).loginUi();
  assert.match(trusted.tips, /已检测到信任模式/);
});

test('login failures throw concrete reasons (host swallows false+message)', async () => {
  const plugin = createPlugin(mockHost());
  await assert.rejects(plugin.login({}),
    (e) => e.code === 'BAD_INPUT' && /填黄果账号密码/.test(e.message));
  await assert.rejects(plugin.login({cookie: '_USER_TOKEN_=dead'}),
    (e) => e.code === 'AUTH_REQUIRED' && /站点判定未登录（401）/.test(e.message));
  await assert.rejects(plugin.login({username: 'tester'}),
    (e) => e.code === 'BAD_INPUT' && /一起填/.test(e.message));
  await assert.rejects(plugin.login({username: 'tester', password: 'wrong'}),
    (e) => e.code === 'AUTH_REQUIRED' && /账号或密码错误/.test(e.message));
  const down = createPlugin(mockHost({networkDown: true}));
  await assert.rejects(down.login({username: 'tester', password: 'secret123'}),
    (e) => e.code === 'NETWORK_ERROR' && /网络错误/.test(e.message));
});

test('latest maps items, strips cover signature, paginates', async () => {
  const plugin = createPlugin(mockHost());
  const result = await plugin.latest({page: 1});
  validateResult('latest', result, manifest, {page: 1});
  assert.equal(result.items[0].id, '2833');
  assert.equal(result.items[0].cover.url, 'https://pic.bnghgs.cn/upload_01/a.jpg');
  // No identity imageTransform on covers: 0.1.4's grid 1x1 made the
  // real host reject the whole list (文字字段缺失或超过长度限制).
  assert.equal(result.items[0].cover.imageTransform, undefined);
  assert.equal(result.items[0].chapterCount, 19);
  assert.equal(result.nextPage, 2);
});

test('latest clamps overlong text fields inside contract limits', async () => {
  const plugin = createPlugin(mockHost());
  const result = await plugin.latest({page: 1});
  validateResult('latest', result, manifest, {page: 1});
  const row = result.items[1];
  assert.ok(row.title.length <= 512);
  assert.ok(row.description.length <= 500);
  assert.ok(row.subtitle.length <= 160);
  assert.ok(row.authors[0].length <= 128);
  assert.ok(row.authorId.length <= 128);
  assert.ok(row.tags.length <= 16);
  assert.ok(row.tags.every((t) => t.length <= 64));
  assert.ok(Object.keys(row.tagIds).length <= 16);
  assert.equal(row.cover.imageTransform, undefined);
});

test('filters expose feeds, categories, hot tags', async () => {
  const plugin = createPlugin(mockHost());
  const {items} = await plugin.filters({});
  assert.equal(items.feed.options.hot, '热播榜');
  assert.equal(items.category.options['ai-duanju'], '短剧');
  // ai-mogai/ai-huanlian 接口持续 410, 0.1.17 起入口已删。
  assert.deepEqual(Object.keys(items.category.options).sort(),
    ['ai-duanju', 'ai-manju']);
  assert.equal(items.tag.options['都市'], '都市');
});

test('category and search listings paginate', async () => {
  const plugin = createPlugin(mockHost());
  const byCategory = await plugin.latest(
    {page: 1, filter: {category: ['ai-duanju']}});
  assert.equal(byCategory.nextPage, 2);
  const search = await plugin.search({query: '测试', page: 1});
  validateResult('search', search, manifest, {query: '测试', page: 1});
  assert.equal(search.items[0].title, '测试短剧');
  assert.equal(search.nextPage, 2);
});

test('detail and chapters', async () => {
  const plugin = createPlugin(mockHost());
  const detail = await plugin.detail({itemId: '2833'});
  validateResult('detail', detail, manifest, {itemId: '2833'});
  assert.equal(detail.title, '测试短剧');
  // Detail cover on pic.efzstic.cn normalizes onto the declared
  // pic.bnghgs.cn origin (undeclared origin = host source check
  // reported 来源未提供封面 on device, 2026-12-29).
  assert.equal(detail.cover.url, 'https://pic.bnghgs.cn/upload_01/a.jpg');
  const chapters = await plugin.chapters({itemId: '2833', page: 1});
  validateResult('chapters', chapters, manifest, {itemId: '2833', page: 1});
  assert.equal(chapters.items.length, 2);
  assert.match(chapters.items[0].title, /^第1集/);
  assert.equal(chapters.items[0].durationMs, 315000);
});

test('resolve returns signed m3u8; locked episode throws VIP_REQUIRED', async () => {
  const plugin = createPlugin(mockHost());
  const result = await plugin.resolve({itemId: '2833', chapterId: '1'});
  validateResult('resolve', result, manifest, {itemId: '2833', chapterId: '1'});
  assert.equal(result.kind, 'video');
  assert.match(result.sources[0].url, /\.m3u8/);
  assert.ok(result.sources[0].expiresAt > Date.now());
  await assert.rejects(
    plugin.resolve({itemId: '2833', chapterId: '99'}),
    (error) => error.code === 'VIP_REQUIRED');
});

test('profile reflects login state; network error is distinct', async () => {
  assert.deepEqual(await createPlugin(mockHost()).profile({}), {loggedIn: false});
  const host = mockHost();
  host.setJar('_LOGIN_=yes; token=abc');
  const plugin = createPlugin(host);
  assert.deepEqual(await plugin.profile({}),
    {loggedIn: true, nickname: '测试用户'});
  assert.deepEqual(await plugin.accountProfile({}),
    {signedIn: true, displayName: '测试用户'});
  const down = mockHost({networkDown: true});
  down.setJar('_LOGIN_=yes; _USER_TOKEN_=x');
  await assert.rejects(createPlugin(down).profile({}),
    (error) => error.code === 'NETWORK_ERROR');
});

test('username/password login verifies via host jar (sandbox regression)', async () => {
  // 0.1.6: setCookies stripped by sandbox, plugin hand-sent the
  // visible _LOGIN_ marker, suppressing jar attachment -> me 401 ->
  // host showed 来源未接受登录资料. Now verify with no manual
  // Cookie header so the jar's HttpOnly token attaches.
  const host = mockHost();
  const plugin = createPlugin(host);
  await assert.rejects(plugin.login({username: 'tester', password: 'wrong'}),
    (e) => e.code === 'AUTH_REQUIRED');
  assert.equal(host.store.has('huangguoai.cookie'), false);

  const good = await plugin.login({username: 'tester', password: 'secret123'});
  assert.equal(good.loggedIn, true);
  assert.equal(good.success, true);
  assert.equal(good.nickname, '测试用户');
  validateResult('login', good, manifest);
  // Verification request carried no manual Cookie header.
  const meCall = host.calls.filter((c) => c.url.includes('/api/account/me')).at(-1);
  assert.equal(meCall.headers.Cookie, undefined);
  // Later account calls ride the jar the same way.
  const library = await plugin.library({page: 1});
  assert.equal(library.items[0].id, '2833');
  assert.equal(host.calls.at(-1).headers.Cookie, undefined);
  assert.deepEqual(await plugin.profile({}),
    {loggedIn: true, nickname: '测试用户'});
});

test('password login captures Set-Cookie via manual mode (0.1.7 jar regression)', async () => {
  // 0.1.7 device: credentials correct but the isolated jar never
  // confirmed the login; body carries no token. Manual cookie mode
  // exposes Set-Cookie so the HttpOnly token is captured directly,
  // stored, and seeded back into the jar.
  const host = mockHost({manualCapture: true});
  const plugin = createPlugin(host);
  const good = await plugin.login({username: 'tester', password: 'secret123'});
  assert.equal(good.loggedIn, true);
  assert.equal(good.nickname, '测试用户');
  validateResult('login', good, manifest);
  assert.equal(host.store.get('huangguoai.cookie'),
    '_USER_TOKEN_=tok123; _LOGIN_=yes');
  const loginCalls = host.calls
    .filter((c) => c.url.includes('/api/account/loginByPassword'));
  assert.equal(loginCalls.length, 1);
  assert.equal(loginCalls[0].cookieMode, 'manual');
  // Later account calls send the stored session and succeed.
  assert.deepEqual(await plugin.profile({}),
    {loggedIn: true, nickname: '测试用户'});
  // Wrong password in manual mode fails once, no isolated retry.
  const host2 = mockHost({manualCapture: true});
  await assert.rejects(
    createPlugin(host2).login({username: 'tester', password: 'wrong'}),
    (e) => e.code === 'AUTH_REQUIRED' && /账号或密码错误/.test(e.message));
  assert.equal(host2.calls
    .filter((c) => c.url.includes('/api/account/loginByPassword')).length, 1);
});

test('password login falls back to jar when sandbox rejects manual mode', async () => {
  const host = mockHost({manualDenied: true});
  const plugin = createPlugin(host);
  const good = await plugin.login({username: 'tester', password: 'secret123'});
  assert.equal(good.loggedIn, true);
  const modes = host.calls
    .filter((c) => c.url.includes('/api/account/loginByPassword'))
    .map((c) => c.cookieMode);
  assert.deepEqual(modes, ['manual', undefined]);
});

test('password login uses full jar string when jar never auto-attaches', async () => {
  const host = mockHost({manualDenied: true, jarNoAttach: true});
  const plugin = createPlugin(host);
  const good = await plugin.login({username: 'tester', password: 'secret123'});
  assert.equal(good.loggedIn, true);
  assert.equal(host.store.get('huangguoai.cookie'),
    '_LOGIN_=yes; _USER_TOKEN_=tok123');
});

test('login failure wording splits trust mode and manual outcome', async () => {
  // 0.1.8 device: all three routes failed with one lumped message.
  // 0.1.9 separates manual-denied vs empty setCookies, and whether
  // trust mode (runtime.unrestricted) was on.
  const creds = {username: 'tester', password: 'secret123'};
  await assert.rejects(
    createPlugin(mockHost({manualDenied: true, jarDead: true})).login(creds),
    (e) => e.code === 'AUTH_REQUIRED'
      && /当前未开信任模式/.test(e.message)
      && /手动抓取被宿主拒绝（PERMISSION_DENIED）/.test(e.message)
      && /开启信任模式（宽松网络）/.test(e.message));
  await assert.rejects(
    createPlugin(mockHost({jarDead: true})).login(creds),
    (e) => /当前未开信任模式/.test(e.message)
      && /setCookies 为空/.test(e.message));
  await assert.rejects(
    createPlugin(mockHost({manualDenied: true, jarDead: true,
      unrestricted: true})).login(creds),
    (e) => /已开信任模式/.test(e.message)
      && /手动抓取被宿主拒绝（PERMISSION_DENIED）/.test(e.message)
      && /已向 Orbis 提 issue/.test(e.message));
  await assert.rejects(
    createPlugin(mockHost({jarDead: true, unrestricted: true})).login(creds),
    (e) => /已开信任模式/.test(e.message)
      && /setCookies 为空/.test(e.message));
});

test('login accepts host nested form shapes (vault form regression)', async () => {
  // 0.1.5 read only flat values.username; the real host credential
  // form nests fields, so a filled form looked empty and the host
  // reported 来源未接受登录资料.
  for (const shape of [
    {values: {username: 'tester', password: 'secret123'}},
    {fields: {username: 'tester', password: 'secret123'}},
    {data: {account: 'tester', password: 'secret123'}},
    {credentials: {username: 'tester', password: 'secret123'}},
    {'https://huangguoai.com': {username: 'tester', password: 'secret123'}},
    {settings: {username: 'tester', password: 'secret123'}},
  ]) {
    const plugin = createPlugin(mockHost());
    const result = await plugin.login(shape);
    assert.equal(result.loggedIn, true, JSON.stringify(shape));
    assert.equal(result.success, true);
  }
  // Cookie as name→value record.
  const plugin = createPlugin(mockHost());
  const byRecord = await plugin.login(
    {values: {cookie: {_LOGIN_: 'yes', _USER_TOKEN_: 'abc'}}});
  assert.equal(byRecord.loggedIn, true);
  // Failure throws with a locatable reason.
  await assert.rejects(createPlugin(mockHost()).login(
    {values: {username: 'tester', password: 'wrong'}}),
    (e) => e.code === 'AUTH_REQUIRED' && /账号或密码错误/.test(e.message));
});

test('pasted cookie validated before storing; CRLF rejected', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  await assert.rejects(plugin.login({cookie: 'token=dead'}),
    (e) => e.code === 'AUTH_REQUIRED');
  assert.equal(host.store.has('huangguoai.cookie'), false);

  await assert.rejects(plugin.login({cookie: '_LOGIN_=yes\r\nInjected: 1'}),
    (e) => e.code === 'BAD_INPUT');

  const good = await plugin.login({cookie: '_LOGIN_=yes; token=abc'});
  assert.equal(good.loggedIn, true);
  assert.equal(host.store.get('huangguoai.cookie'), '_LOGIN_=yes; token=abc');
});

test('logout clears storage and jar, tombstones old cookie', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  await plugin.login({cookie: '_LOGIN_=yes; token=abc'});
  host.setJar('_LOGIN_=yes; token=abc');
  const result = await plugin.logout();
  assert.equal(result.ok, true);
  assert.equal(host.store.has('huangguoai.cookie'), false);
  assert.ok(host.cleared.includes('https://huangguoai.com/'));
  // Even if the host jar still returns the old cookie, it is ignored.
  host.setJar('_LOGIN_=yes; token=abc');
  assert.deepEqual(await plugin.profile({}), {loggedIn: false});
  // Explicit re-login lifts the tombstone.
  const again = await plugin.login({cookie: '_LOGIN_=yes; token=abc'});
  assert.equal(again.loggedIn, true);
});

test('decodeImage decrypts AES-CBC cover bytes', async () => {
  const {createCipheriv} = await import('node:crypto');
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7),
    Buffer.from([0xff, 0xd9]),
  ]);
  const cipher = createCipheriv('aes-128-cbc',
    Buffer.from('f5d965df75336270'), Buffer.from('97b60394abc2fbe1'));
  const encrypted = Buffer.concat([cipher.update(jpeg), cipher.final()]);
  const host = mockHost();
  host.crypto = {
    aesDecrypt: async ({key, iv, data}) => {
      const {createDecipheriv} = await import('node:crypto');
      const decipher = createDecipheriv('aes-128-cbc',
        Buffer.from(key), Buffer.from(iv));
      return Buffer.concat([
        decipher.update(Buffer.from(data, 'base64')), decipher.final(),
      ]).toString('base64');
    },
  };
  const plugin = createPlugin(host);
  const result = await plugin.decodeImage(
    {url: 'https://pic.bnghgs.cn/a.jpg', dataBase64: encrypted.toString('base64')});
  assert.equal(result.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(result.dataBase64, 'base64').equals(jpeg), true);
});

test('library and collections require login, then report counts', async () => {
  const out = createPlugin(mockHost());
  await assert.rejects(out.library({page: 1}),
    (error) => error.code === 'AUTH_REQUIRED');

  const host = mockHost();
  host.setJar('_LOGIN_=yes; token=abc');
  const plugin = createPlugin(host);
  const library = await plugin.library({page: 1});
  assert.equal(library.items[0].id, '2833');
  const collections = await plugin.accountCollections(
    {media: 'video', itemId: '2833'});
  assert.equal(collections.collections[0].title, '我的收藏');
  assert.equal(collections.collections[0].count, 1);
  assert.equal(collections.collections[0].containsItem, true);
  assert.equal(collections.collections[1].title, '观看历史');
});

test('profile falls back to fresh jar when stored cookie is stale', async () => {
  const host = mockHost();
  host.store.set('huangguoai.cookie', '_LOGIN_=stale; _USER_TOKEN_=dead');
  host.setJar('_LOGIN_=yes; _USER_TOKEN_=fresh');
  const plugin = createPlugin(host);
  assert.deepEqual(await plugin.profile({}),
    {loggedIn: true, nickname: '测试用户'});
  // Account calls ride the fresh jar despite the stale stored cookie
  // (stored attempt 401s, jar retry succeeds).
  const library = await plugin.library({page: 1});
  assert.equal(library.items[0].id, '2833');
});

test('decodeImage fetches by url when host passes no bytes', async () => {
  const {createCipheriv, createDecipheriv} = await import('node:crypto');
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 9),
    Buffer.from([0xff, 0xd9]),
  ]);
  const cipher = createCipheriv('aes-128-cbc',
    Buffer.from('f5d965df75336270'), Buffer.from('97b60394abc2fbe1'));
  const encrypted = Buffer.concat([cipher.update(jpeg), cipher.final()]);
  const host = mockHost();
  const baseRequest = host.request;
  host.request = async (req) => req.url.includes('pic.bnghgs.cn')
    ? {status: 200, headers: {}, body: encrypted.toString('base64'), url: req.url}
    : baseRequest(req);
  host.crypto = {
    aesDecrypt: async ({key, iv, data}) => {
      const decipher = createDecipheriv('aes-128-cbc',
        Buffer.from(key), Buffer.from(iv));
      return Buffer.concat([
        decipher.update(Buffer.from(data, 'base64')), decipher.final(),
      ]).toString('base64');
    },
  };
  const plugin = createPlugin(host);
  const result = await plugin.decodeImage(
    {url: 'https://pic.bnghgs.cn/upload_01/a.jpg'});
  assert.equal(result.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(result.dataBase64, 'base64').equals(jpeg), true);
  validateResult('decodeImage', result, manifest);
});

test('audit: tips truthful that non-trust login still sends credentials', async () => {
  const ui = await createPlugin(mockHost()).loginUi();
  assert.match(ui.tips, /不开信任模式也会把账号密码发往 huangguoai\.com 尝试登录/);
  assert.match(ui.tips, /插件不保存密码/);
});

test('audit: decodeImage url fetch only allows https *.bnghgs.cn', async () => {
  const host = mockHost();
  let fetched = [];
  const baseRequest = host.request;
  host.request = async (req) => { fetched.push(req.url); return baseRequest(req); };
  host.crypto = {aesDecrypt: async () => { throw new Error('should not decrypt'); }};
  const plugin = createPlugin(host);
  for (const url of [
    'https://evil.example/a.jpg',
    'http://pic.bnghgs.cn/a.jpg',
    'https://pic.bnghgs.cn@evil.example/a.jpg',
    'https://bnghgs.cn.evil.example/a.jpg',
    'https://bnghgs.cn/a.jpg',
  ]) {
    assert.equal(await plugin.decodeImage({url}), null, url);
  }
  assert.deepEqual(fetched, []);
});

test('audit: resolve rejects off-allowlist stream domains', async () => {
  const host = mockHost();
  const baseRequest = host.request;
  host.request = async (req) => req.url.includes('/playback')
    ? {status: 200, headers: {}, url: req.url, body: ok({
        timestamp: Math.floor(Date.now() / 1000) + 7200,
        streams: {main: 'https://evil.example/x.m3u8', hevc: ''},
        episodes_meta: {playable_ranges: [[1, 19]]},
      })}
    : baseRequest(req);
  await assert.rejects(
    createPlugin(host).resolve({itemId: '2833', chapterId: '1'}),
    (e) => e.code === 'SOURCE_ERROR' && /域名不在插件声明范围内/.test(e.message));
});

test('男同-tagged rows never surface in listings or tag filter', async () => {
  const host = mockHost();
  const baseRequest = host.request;
  host.request = async (req) => {
    if (req.url.includes('/api/search/tags/hot')) {
      return {status: 200, headers: {}, url: req.url, body: ok({
        items: [{name: '都市', heat: 10}, {name: '男同', heat: 9}],
      })};
    }
    if (req.url.includes('/api/home/latest') || req.url.includes('/api/search?')) {
      return {status: 200, headers: {}, url: req.url, body: ok({
        items: [
          LIST_ITEM,
          {...LIST_ITEM, id: 4001, title: '男同专区', tags: ['现代']},
          {...LIST_ITEM, id: 4002, title: '普通剧', tags: ['男同', '都市']},
          {...LIST_ITEM, id: 4003, title: '另一部', description: '男同出品'},
          {...LIST_ITEM, id: 4004, title: '蓝果剧', tags: ['蓝果', '都市']},
          {...LIST_ITEM, id: 4005, title: '耽美剧', tags: ['现代']},
          {...LIST_ITEM, id: 4006, title: 'BL 剧场', tags: ['现代']},
          {...LIST_ITEM, id: 4007, title: '双男主逆袭', tags: ['大男主']},
          {...LIST_ITEM, id: 4008, title: 'Black 剧', tags: ['现代']},
        ],
        pagination: {page: 1, pages: 2, size: 20, total: 21},
      })};
    }
    return baseRequest(req);
  };
  const plugin = createPlugin(host);
  const latest = await plugin.latest({page: 1});
  assert.deepEqual(latest.items.map((i) => i.id),
    ['2833', '4004', '4007', '4008']);
  assert.equal(latest.nextPage, 2);
  const search = await plugin.search({query: '剧', page: 1});
  assert.deepEqual(search.items.map((i) => i.id),
    ['2833', '4004', '4007', '4008']);
  const byTag = await plugin.latest({page: 1, filter: {tag: ['男同']}});
  assert.deepEqual(byTag, {items: [], nextPage: null});
  const filters = await plugin.filters();
  assert.deepEqual(Object.keys(filters.items.tag.options), ['都市']);
});
