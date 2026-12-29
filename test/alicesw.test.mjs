import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import createPlugin from '../plugins/alicesw/index.js';
import {
  validateManifest, validateMethods, validateResult,
} from '../../orbis-connector-starter/sdk/validate.mjs';

const manifest = JSON.parse(await readFile(
  new URL('../plugins/alicesw/manifest.json', import.meta.url), 'utf8'));

const book = {
  id: 51291, book_no: 848932, title: '测试书', synopsis: '简介',
  cover_url: '/api/v1/media/06acddd78b9a1d1f5ee1454e',
  category: {id: 20, name: '都市'}, tags: [{name: '剧情'}],
  status: 'published', original_author: '作者甲', chapter_count: 3,
  word_count: 12054, last_chapter_at: '2026-12-25T22:22:06+08:00',
};

function mockHost() {
  const store = new Map();
  const calls = [];
  return {
    calls,
    store,
    error: (code, message) => Object.assign(new Error(message), {code}),
    storage: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => { store.set(key, value); },
      remove: async (key) => { store.delete(key); },
    },
    request: async ({url, method = 'GET', headers = {}, body}) => {
      calls.push({url, method, headers, body});
      const json = (data) => ({
        status: 200, headers: {}, body: JSON.stringify({code: 200, data}),
      });
      if (url.includes('/reader/ticket')) {
        const payload = JSON.parse(body);
        assert.match(payload.sig, /^[0-9a-f]{16}$/);
        assert.equal(headers['X-Reader-Client'], 'web-reader-1');
        return json({token: 'reader-token', expires_in: 1200});
      }
      if (url.includes('/chapters/45378161')) {
        // RC4-encoded content variant: key nb-rs-v1:{nonce}:{ticket}
        const key = 'nb-rs-v1:nonce123:reader-token';
        const plain = Buffer.from('<p>加密段落</p>', 'utf8');
        const box = Array.from({length: 256}, (_, i) => i);
        let j = 0;
        for (let i = 0; i < 256; i++) {
          j = (j + box[i] + key.charCodeAt(i % key.length)) & 0xff;
          [box[i], box[j]] = [box[j], box[i]];
        }
        let a = 0; j = 0;
        const cipher = plain.map((byte) => {
          a = (a + 1) & 0xff; j = (j + box[a]) & 0xff;
          [box[a], box[j]] = [box[j], box[a]];
          return byte ^ box[(box[a] + box[j]) & 0xff];
        });
        return json({can_read: true, content: '',
          content_encoded: Buffer.from(cipher).toString('base64'),
          content_nonce: 'nonce123'});
      }
      if (url.includes('/chapters/45378162')) {
        const sentence = '他站在窗前看着远处的灯火一点点亮起来心里想着白天发生的事情怎么也睡不着。';
        return json({can_read: true, content: `<p>${sentence.repeat(12)}</p>`});
      }
      if (url.includes('/chapters/45378160')) {
        if (headers['X-Reader-Token'] !== 'reader-token') {
          return {status: 403, headers: {}, body: JSON.stringify({
            code: 'READER_TICKET_REQUIRED', error: '请通过浏览器正常访问阅读页面'})};
        }
        return json({can_read: true, content: '<p>第一段&amp;测试</p><p>第二段</p>'});
      }
      if (url.endsWith('/categories')) return json([{id: 20, name: '都市'}]);
      if (url.endsWith('/tags')) return json([{id: 1, name: '剧情'}]);
      if (url.includes('/books/51291/chapters')) {
        return json([{chapter_no: 45378160, chapter_number: 1,
          display_title: '第1章', is_free: true, published_at: '2026-12-25'}]);
      }
      if (url.includes('/books/51291')) {
        return json({...book, author_name: '作者甲', last_chapter_title: '第1章'});
      }
      if (url.includes('/operations/blocks?placement=ranking')) {
        return json([
          {id: 25, source: 'hot', book_status: 'published', title: '连载榜'},
          {id: 18, source: 'hot', book_status: '', title: '热度榜'},
        ]);
      }
      if (url.includes('/operations/blocks/18/books')) {
        return json({total: 1, page: 1, page_size: 24, total_pages: 1, period: 'week', books: [book]});
      }
      if (url.includes('/books?')) {
        return json({total: 1, page: 1, page_size: 24, total_pages: 1, books: [book]});
      }
      if (url.includes('/users/me')) {
        return headers.Authorization === 'Bearer good-token'
          ? json({username: 'zzh', nickname: '主人'})
          : {status: 401, headers: {}, body: '{}'};
      }
      if (url.includes('/bookshelf?')) {
        return json({items: [{
          id: 9, book_id: book.id, book_no: book.book_no, book_title: book.title,
          book_author: '作者甲', book_cover_url: book.cover_url,
          book_status: book.status, chapter_count: 3, word_count: book.word_count,
          last_chapter_at: book.last_chapter_at, group_id: null,
        }], pagination: {current_page: 1, per_page: 24, total_count: 1, total_pages: 1}});
      }
      return {status: 404, headers: {}, body: '{}'};
    },
  };
}

test('alicesw: browse/search/detail/chapters/read with SDK validation', async () => {
  validateManifest(manifest);
  const host = mockHost();
  const plugin = createPlugin(host);
  validateMethods(plugin, manifest);

  const latest = await plugin.latest({page: 1});
  validateResult('latest', latest, manifest, {page: 1});
  assert.equal(latest.items[0].id, '51291');
  assert.equal(latest.items[0].cover.url,
    'https://img.321cdn.com/api/v1/media/t/256/06acddd78b9a1d1f5ee1454e');
  assert.equal(latest.nextPage, null);

  const filters = await plugin.filters({});
  validateResult('filters', filters, manifest);
  assert.equal(filters.items.category.options['20'], '都市');
  assert.equal(filters.items.status.options.published, '连载中');

  const search = await plugin.search({
    query: '测试', page: 1, filter: {category: ['20'], status: ['published'], sort: ['popular']}});
  validateResult('search', search, manifest, {query: '测试', page: 1});
  assert.ok(host.calls.some((call) => call.url.includes('keyword=%E6%B5%8B%E8%AF%95')
    && call.url.includes('category_id=20') && call.url.includes('status=published')
    && call.url.includes('sort_by=view_count')));

  const detail = await plugin.detail({itemId: '51291'});
  validateResult('detail', detail, manifest, {itemId: '51291'});
  assert.equal(detail.latestChapter, '第1章');

  const chapters = await plugin.chapters({itemId: '51291', page: 1});
  validateResult('chapters', chapters, manifest, {itemId: '51291', page: 1});
  assert.equal(chapters.items[0].id, '45378160');

  const read = await plugin.read({itemId: '51291', chapterId: '45378160'});
  validateResult('read', read, manifest, {itemId: '51291', chapterId: '45378160'});
  assert.deepEqual(read.blocks.map((block) => block.text), ['第一段&测试', '第二段']);
  assert.ok(host.calls.some((call) => call.url.includes('/operations/blocks/18/books')
    && call.url.includes('period=week')));

  const split = await plugin.read({itemId: '51291', chapterId: '45378162'});
  validateResult('read', split, manifest, {itemId: '51291', chapterId: '45378162'});
  assert.ok(split.blocks.length >= 3, `expected split paragraphs, got ${split.blocks.length}`);
  assert.ok(split.blocks.every((block) => block.text.length <= 220));
  const unsplit = await plugin.read({itemId: '51291', chapterId: '45378162',
    settings: {splitParagraphs: 'off'}});
  assert.equal(unsplit.blocks.length, 1);

  const custom = await plugin.latest({page: 1, settings: {customSite: 'https://www.alicesw7.homes/'}});
  validateResult('latest', custom, manifest, {page: 1});
  assert.ok(host.calls.some((call) =>
    call.url.startsWith('https://www.alicesw7.homes/api/v1/operations/blocks/18/books')));

  const encoded = await plugin.read({itemId: '51291', chapterId: '45378161'});
  validateResult('read', encoded, manifest, {itemId: '51291', chapterId: '45378161'});
  assert.deepEqual(encoded.blocks.map((block) => block.text), ['加密段落']);
});

test('alicesw: token login, profile and bookshelf', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  await assert.rejects(() => plugin.library({page: 1}),
    (error) => error.code === 'AUTH_REQUIRED');
  const login = await plugin.login({accessToken: 'good-token'});
  assert.equal(login.loggedIn, true);
  const profile = await plugin.profile({});
  validateResult('profile', profile, manifest);
  assert.equal(profile.nickname, '主人');
  const library = await plugin.library({page: 1});
  validateResult('library', library, manifest, {page: 1});
  assert.equal(library.items[0].title, '测试书');
  assert.equal(library.items[0].id, '51291'); // book_id, not shelf entry id 9
  assert.ok(library.items[0].cover.url.includes('img.321cdn.com'));
  const loginUi = await plugin.loginUi({});
  validateResult('loginUi', loginUi, manifest);
  assert.equal(loginUi.fields[0].key, 'accessToken');
});

// ---- 0.1.7 audit regression tests (mock only, no real tokens) -------------

const jsonResp = (data, status = 200, headers = {}) => ({
  status, headers, body: JSON.stringify({code: status === 200 ? 200 : status, data}),
});
const rawResp = (status, payload, headers = {}) => ({
  status, headers, body: JSON.stringify(payload),
});

function hostWith(handler) {
  const store = new Map();
  const calls = [];
  return {
    calls,
    store,
    error: (code, message, extra) => Object.assign(new Error(message), {code, ...extra}),
    storage: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => { store.set(key, value); },
      remove: async (key) => { store.delete(key); },
    },
    request: async (request) => {
      calls.push(request);
      return handler(request, calls);
    },
  };
}

const emptyBooksPage = () => jsonResp(
  {total: 0, page: 1, page_size: 24, total_pages: 0, books: []});

test('alicesw 0.1.7: custom domain whitelist, tokens never leave declared hosts', async () => {
  assert.equal(manifest.version, '0.1.16');
  const host = hostWith(() => emptyBooksPage());
  const plugin = createPlugin(host);
  for (const bad of [
    'alicesw.com.evil.com', 'alicesw21.homes', 'alicesw0.homes',
    'evil-alicesw.com', 'https://user@alicesw7.homes', 'alicesw7.homes.evil.com',
    'example.com', 'alicesw.homes:bad',
  ]) {
    await assert.rejects(
      () => plugin.latest({page: 1, settings: {discover: 'latest', customSite: bad}}),
      (error) => error.code === 'BAD_INPUT' && /未声明|不支持/.test(error.message),
      bad);
  }
  assert.equal(host.calls.length, 0);
  // Token-bearing call with an undeclared domain must not even attempt HTTP.
  await assert.rejects(
    () => plugin.library({page: 1, settings: {
      customSite: 'alicesw.com.evil.com', accessToken: 'good-token'}}),
    (error) => error.code === 'BAD_INPUT');
  assert.equal(host.calls.length, 0);

  for (const [customSite, expectedHost] of [
    ['alicesw20.homes', 'alicesw20.homes'],
    ['www.alicesw1.homes', 'www.alicesw1.homes'],
    ['m.alicesw.com', 'm.alicesw.com'],
    ['foo.alicesw.homes', 'foo.alicesw.homes'],
    ['https://www.alicesw.com/', 'www.alicesw.com'],
  ]) {
    await plugin.latest({page: 1, settings: {discover: 'latest', customSite}});
    assert.ok(host.calls.at(-1).url.startsWith(`https://${expectedHost}/api/v1/books`),
      customSite);
  }
  // activeOrigin inside the declared patterns is adopted directly.
  await plugin.latest({page: 1, activeOrigin: 'https://www.alicesw9.homes',
    settings: {discover: 'latest'}});
  assert.ok(host.calls.at(-1).url.startsWith('https://www.alicesw9.homes/api/v1/books'));
  // Undeclared activeOrigin is never adopted.
  await plugin.latest({page: 1, activeOrigin: 'https://evil.example.com',
    settings: {discover: 'latest'}});
  assert.ok(host.calls.at(-1).url.startsWith('https://www.alicesw5.homes/api/v1/books'),
    'undeclared activeOrigin falls back to the domestic default');
});

test('alicesw 0.1.7: reader ticket refetched once on chapter 401 and 403 ticket code', async () => {
  for (const [status, code] of [[401, 'READER_TICKET_EXPIRED'], [403, 'READER_TICKET_REQUIRED']]) {
    let ticketCount = 0;
    const host = hostWith(({url, headers}) => {
      if (url.includes('/reader/ticket')) {
        ticketCount += 1;
        // expires_in in milliseconds must be defended against.
        return jsonResp({token: `ticket-${ticketCount}`, expires_in: 1_200_000});
      }
      if (url.includes('/chapters/1')) {
        if (headers['X-Reader-Token'] !== 'ticket-2') {
          return rawResp(status, {code, error: '阅读票据失效'});
        }
        return jsonResp({can_read: true, content: '<p>正文</p>'});
      }
      return rawResp(404, {});
    });
    const plugin = createPlugin(host);
    const read = await plugin.read({itemId: '1', chapterId: '1'});
    assert.equal(read.blocks[0].text, '正文');
    assert.equal(ticketCount, 2, `status ${status}`);
    const storedTicket = JSON.parse(host.store.get('alicesw.readerTicket'));
    assert.ok(storedTicket.expiresAt - storedTicket.issuedAt <= 2 * 3600_000);
    assert.ok(storedTicket.accountFp, 'ticket bound to account fingerprint');
  }

  // Second failure keeps the server code/message and does not loop.
  let ticketCount = 0;
  const host = hostWith(({url}) => {
    if (url.includes('/reader/ticket')) {
      ticketCount += 1;
      return jsonResp({token: `ticket-${ticketCount}`, expires_in: 1200});
    }
    return rawResp(403, {code: 'READER_TICKET_REQUIRED', error: '请通过浏览器正常访问阅读页面'});
  });
  const plugin = createPlugin(host);
  await assert.rejects(() => plugin.read({itemId: '1', chapterId: '1'}),
    (error) => error.code === 'ACCESS_DENIED' && error.status === 403
      && error.serverCode === 'READER_TICKET_REQUIRED'
      && /浏览器正常访问/.test(error.serverMessage));
  assert.equal(ticketCount, 2);
});

test('alicesw 0.1.7: login validates before persisting, distinguishes network errors', async () => {
  const host = hostWith(({url, headers}) => {
    if (url.includes('/users/me')) {
      return headers.Authorization === 'Bearer good-token'
        ? jsonResp({username: 'zzh', nickname: '主人'})
        : rawResp(401, {code: 'INVALID_TOKEN', message: '令牌坏了'});
    }
    if (url.includes('/auth/refresh')) {
      return rawResp(401, {code: 'INVALID_REFRESH', message: 'refresh 坏了'});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  await assert.rejects(() => plugin.login({accessToken: 'bad-token'}),
    (error) => error.code === 'AUTH_REQUIRED' && error.serverCode === 'INVALID_TOKEN'
      && error.serverMessage === '令牌坏了');
  assert.equal(host.store.has('alicesw.session'), false, 'invalid token not persisted');
  assert.equal((await plugin.profile({})).loggedIn, false);

  await assert.rejects(() => plugin.login({refreshToken: 'bad-refresh'}),
    (error) => error.code === 'AUTH_REQUIRED');
  assert.equal(host.store.has('alicesw.session'), false);

  // Site passthrough from login values; token is not handed back to the host.
  const login = await plugin.login({
    accessToken: 'good-token', site: 'https://www.alicesw7.homes'});
  assert.equal(login.loggedIn, true);
  assert.equal(login.session, undefined);
  assert.ok(!JSON.stringify(login).includes('good-token'));
  assert.ok(host.calls.at(-1).url.startsWith('https://www.alicesw7.homes/api/v1/users/me'));
  assert.equal(JSON.parse(host.store.get('alicesw.session')).access, 'good-token');

  await assert.rejects(
    () => plugin.login({accessToken: 'good-token', customSite: 'evil.example.com'}),
    (error) => error.code === 'BAD_INPUT');

  // Network failure: distinct error, nothing new persisted, prior session kept.
  const netHost = hostWith(() => { throw new Error('socket hangup'); });
  const netPlugin = createPlugin(netHost);
  await assert.rejects(() => netPlugin.login({accessToken: 'good-token'}),
    (error) => error.code === 'NETWORK_ERROR');
  assert.equal(netHost.store.has('alicesw.session'), false);
});

test('alicesw 0.1.7: refresh-only settings change, envelope 401, single-flight, 429', async () => {
  // Changing only refreshToken must invalidate the memo.
  const host = hostWith(({url, headers, body}) => {
    if (url.includes('/auth/refresh')) {
      const refresh = JSON.parse(body).refresh_token;
      return refresh === 'refresh-1'
        ? jsonResp({access_token: 'good-token', refresh_token: 'refresh-1b'})
        : rawResp(401, {code: 'INVALID_REFRESH', message: 'bad refresh'});
    }
    if (url.includes('/users/me')) {
      return headers.Authorization === 'Bearer good-token'
        ? jsonResp({username: 'zzh'}) : rawResp(401, {});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const settings1 = {accessToken: 'expired', refreshToken: 'refresh-1'};
  assert.equal((await plugin.profile({settings: settings1})).loggedIn, true);
  const settings2 = {accessToken: 'expired', refreshToken: 'refresh-2'};
  assert.equal((await plugin.profile({settings: settings2})).loggedIn, false);
  assert.ok(host.calls.some((call) => call.url.includes('/auth/refresh')
    && JSON.parse(call.body).refresh_token === 'refresh-2'));

  // Envelope code:401 on HTTP 200 also triggers refresh.
  const envHost = hostWith(({url, headers}) => {
    if (url.includes('/auth/refresh')) {
      return jsonResp({access_token: 'new-token', refresh_token: 'r2'});
    }
    if (url.includes('/users/me')) {
      return headers.Authorization === 'Bearer new-token'
        ? jsonResp({username: 'zzh'})
        : rawResp(200, {code: 401, message: 'token expired', data: null});
    }
    return rawResp(404, {});
  });
  const envPlugin = createPlugin(envHost);
  assert.equal((await envPlugin.profile({
    settings: {accessToken: 'old-token', refreshToken: 'r1'}})).loggedIn, true);

  // Concurrent 401s share one refresh (single-flight).
  let refreshCount = 0;
  const flightHost = hostWith(async ({url, headers}) => {
    if (url.includes('/auth/refresh')) {
      refreshCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return jsonResp({access_token: 'new-token', refresh_token: 'r2'});
    }
    if (headers.Authorization !== 'Bearer new-token') return rawResp(401, {});
    if (url.includes('/users/me')) return jsonResp({username: 'zzh'});
    if (url.includes('/bookshelf')) {
      return jsonResp({items: [], pagination: {total_count: 0, total_pages: 0}});
    }
    return rawResp(404, {});
  });
  const flightPlugin = createPlugin(flightHost);
  const flightSettings = {accessToken: 'old-token', refreshToken: 'r1'};
  const [profile, library] = await Promise.all([
    flightPlugin.profile({settings: flightSettings}),
    flightPlugin.library({page: 1, settings: flightSettings}),
  ]);
  assert.equal(profile.loggedIn, true);
  assert.deepEqual(library.items, []);
  assert.equal(refreshCount, 1);

  // 429 surfaces retryAfterMs from Retry-After.
  const limitedHost = hostWith(() => rawResp(429,
    {code: 429, message: 'slow down'}, {'retry-after': '7'}));
  const limitedPlugin = createPlugin(limitedHost);
  await assert.rejects(() => limitedPlugin.search({query: 'x', page: 1}),
    (error) => error.code === 'RATE_LIMITED' && error.retryAfterMs === 7000
      && error.serverCode === 429);

  // Refresh network error is not mistaken for an invalid token / logged out.
  const netHost = hostWith(({url}) => {
    if (url.includes('/auth/refresh')) throw new Error('dns failed');
    return rawResp(401, {});
  });
  const netPlugin = createPlugin(netHost);
  await assert.rejects(
    () => netPlugin.profile({settings: {accessToken: 'old', refreshToken: 'r1'}}),
    (error) => error.code === 'NETWORK_ERROR');
});

test('alicesw 0.1.7: shape-tolerant mapping, flat shelf rows, pagination by total', async () => {
  const host = hostWith(({url, headers}) => {
    if (url.includes('/books?')) {
      if (url.includes('keyword=full')) {
        return jsonResp({total: 24, page_size: 24, books: [book]});
      }
      if (url.includes('keyword=more')) {
        return jsonResp({total: 25, page_size: 24, books: [book]});
      }
      return jsonResp({total: 25, page_size: 24, list: [
        {book_id: 101, book_title: '扁平书', book_author: '作者乙',
          book_cover_url: '/api/v1/media/abc-def_12345678',
          book_category_name: '都市', book_status: 'completed',
          is_finished: 'true', chapter_count: '12', word_count: 30000},
        {title: '没有 id'},
        {id: 'undefined', title: '假 id'},
        {book: {id: 102, title: '嵌套书', cover_url: '//img.321cdn.com/covers/x.jpg',
          status: 'published'}, category_name: '玄幻'},
        {id: 103, title: '未声明封面',
          cover_url: 'https://evil.example.com/api/v1/media/abcdef123456'},
        {id: 104, title: 'http 封面', cover_url: 'http://www.alicesw.com/covers/y.jpg'},
      ]});
    }
    if (url.includes('/books/777/chapters') || url.includes('/books/777')) {
      assert.equal(headers.Authorization, 'Bearer good-token',
        'detail/chapters carry auth when a session exists');
      if (url.endsWith('/chapters')) {
        return jsonResp({chapters: [
          {chapter_id: 9001, name: '第一章', is_vip: '1', is_unlocked: 'false'},
          {chapter_no: 9002, display_title: '第二章', unlock_price: 10, is_free: true},
          {title: '没有 id 的章节'},
        ]});
      }
      return jsonResp({book: {id: 777, title: '详情嵌套书', status: 'completed',
        synopsis: '简介', last_chapter_title: '第二章'}});
    }
    if (url.includes('/books/778')) return jsonResp(null);
    if (url.includes('/bookshelf')) {
      return jsonResp({items: [
        {id: 91, book_id: 201, book_category_name: '都市'},
        {id: 92, book_id: 202},
        {id: 93, book_title: '没有 book_id'},
        {id: 99, book_id: 203, book_title: '有题书', category_name: '玄幻'},
      ], pagination: {total_count: 4, total_pages: 1, per_page: 24}});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const settings = {accessToken: 'good-token'};

  const search = await plugin.search({query: 'x', page: 1});
  validateResult('search', search, manifest, {query: 'x', page: 1});
  assert.deepEqual(search.items.map((item) => item.id), ['101', '102', '103', '104']);
  assert.ok(search.items.every((item) => item.id !== 'undefined'));
  assert.equal(search.items[0].cover.url,
    'https://img.321cdn.com/api/v1/media/t/256/abc-def_12345678');
  assert.equal(search.items[0].isComplete, true);
  assert.ok(search.items[0].tags.includes('都市'));
  assert.equal(search.items[1].cover.url, 'https://img.321cdn.com/covers/x.jpg');
  assert.ok(search.items[1].tags.includes('玄幻'));
  assert.equal(search.items[2].cover, undefined, 'undeclared CDN cover dropped');
  assert.equal(search.items[3].cover.url, 'https://www.alicesw.com/covers/y.jpg');
  assert.ok(search.items[0].cover.headers.Referer.startsWith('https://www.alicesw5.homes'));
  assert.equal(search.nextPage, 2);
  assert.equal((await plugin.search({query: 'full', page: 1})).nextPage, null,
    'total=24 means no next page even though heuristic might guess');
  assert.equal((await plugin.search({query: 'more', page: 1})).nextPage, 2,
    'total=25 means next page even with a short page');

  const detail = await plugin.detail({itemId: '777', settings});
  validateResult('detail', detail, manifest, {itemId: '777'});
  assert.equal(detail.title, '详情嵌套书');
  assert.equal(detail.isComplete, true);
  await assert.rejects(() => plugin.detail({itemId: '778', settings}),
    (error) => error.code === 'NOT_FOUND');

  const chapters1 = await plugin.chapters({itemId: '777', page: 1, settings});
  const chapters2 = await plugin.chapters({itemId: '777', page: 1, settings});
  validateResult('chapters', chapters1, manifest, {itemId: '777', page: 1});
  assert.deepEqual(chapters1.items.map((item) => item.id), ['9001', '9002']);
  assert.equal(chapters1.items[0].vip, true);
  assert.equal(chapters1.items[1].vip, false);
  assert.deepEqual(chapters2, chapters1);
  assert.equal(host.calls.filter((call) => call.url.endsWith('/chapters')).length, 1,
    'chapters served from short-TTL cache');

  const library = await plugin.library({page: 1, settings});
  validateResult('library', library, manifest, {page: 1});
  assert.deepEqual(library.items.map((item) => item.id), ['201', '202', '203']);
  assert.match(library.items[0].title, /书名缺失 1\/2/);
  assert.match(library.items[1].title, /书名缺失 2\/2/);
  assert.equal(library.items[2].title, '有题书');
  assert.ok(library.items[0].tags.includes('都市'));
  assert.ok(library.items[2].tags.includes('玄幻'));
  assert.equal(library.nextPage, null);
});

test('alicesw 0.1.7: latest fallback instead of hardcoded block, filters cache/errors', async () => {
  const host = hostWith(({url}) => {
    if (url.includes('/operations/blocks?')) return jsonResp({unexpected: true});
    if (url.includes('/books?')) {
      return jsonResp({total: 1, total_pages: 1, books: [book]});
    }
    if (url.endsWith('/categories')) return jsonResp({'20': '都市'});
    if (url.endsWith('/tags')) return jsonResp(['剧情']);
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const latest = await plugin.latest({page: 1});
  assert.equal(latest.items[0].id, '51291');
  assert.ok(!host.calls.some((call) => call.url.includes('/operations/blocks/18')),
    'no hardcoded block id when the block list shape is unrecognizable');
  assert.ok(host.calls.some((call) => call.url.includes('/books?')
    && call.url.includes('sort_by=last_chapter_at')));

  const filters1 = await plugin.filters({});
  const filters2 = await plugin.filters({});
  assert.equal(filters1.items.category.options['20'], '都市');
  assert.equal(filters1.items.tag.options['剧情'], '剧情');
  assert.deepEqual(filters2, filters1);
  assert.equal(host.calls.filter((call) => call.url.endsWith('/categories')).length, 1,
    'filters cached per site');

  const netHost = hostWith(() => { throw new Error('offline'); });
  const netPlugin = createPlugin(netHost);
  await assert.rejects(() => netPlugin.filters({}),
    (error) => error.code === 'NETWORK_ERROR');
  await assert.rejects(
    () => netPlugin.profile({settings: {accessToken: 'good-token'}}),
    (error) => error.code === 'NETWORK_ERROR',
    'profile network error is not swallowed into logged-out');
});

test('alicesw 0.1.7: body HTML entities, script/style, image attrs and placeholders', async () => {
  const content = [
    '<script>脚本不该出现</script><style>.x{color:red}</style>',
    '<p>&#x4E2D;&#25991;&mdash;测试&hellip;&#99999999;&#xD800;</p>',
    '<img src="data:image/gif;base64,AAAA" data-src="/img/a.jpg">',
    '<img srcset="/img/b.jpg 400w, https://img.321cdn.com/c.jpg 800w">',
    '<img src="https://evil.example.com/x.jpg">',
    '<img src="http://www.alicesw.com/img/d.jpg">',
    '<p>尾段</p>',
  ].join('');
  const host = hostWith(({url}) => {
    if (url.includes('/reader/ticket')) {
      return jsonResp({token: 'reader-token', expires_in: 1200});
    }
    if (url.includes('/chapters/2')) {
      return jsonResp({can_read: 'false', content: '<p>锁定</p>'});
    }
    if (url.includes('/chapters/1')) return jsonResp({can_read: true, content});
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const read = await plugin.read({itemId: '1', chapterId: '1'});
  validateResult('read', read, manifest, {itemId: '1', chapterId: '1'});
  const texts = read.blocks.filter((b) => b.type === 'paragraph').map((b) => b.text);
  assert.ok(texts[0].startsWith('中文—测试…'), texts[0]);
  assert.ok(texts[0].includes('\uFFFD'), 'out-of-range entities replaced, not crashing');
  assert.ok(!texts.join('').includes('脚本不该出现'));
  assert.ok(!texts.join('').includes('color'));
  const images = read.blocks.filter((b) => b.type === 'image');
  assert.deepEqual(images.map((b) => b.resource.url), [
    'https://www.alicesw5.homes/img/a.jpg',
    'https://img.321cdn.com/c.jpg',
    'https://www.alicesw.com/img/d.jpg',
  ]);
  assert.ok(images[0].resource.headers.Referer.startsWith('https://www.alicesw5.homes'));
  assert.equal(texts.filter((t) => t === '（图片无法显示）').length, 1,
    'undeclared image dropped with a placeholder');
  await assert.rejects(() => plugin.read({itemId: '1', chapterId: '2'}),
    (error) => error.code === 'AUTH_REQUIRED');
});

test('alicesw 0.1.7: addToLibrary idempotent, logout tombstone, remove not declared', async () => {
  assert.ok(!manifest.features.includes('removeFromLibrary'));
  const host = hostWith(({url, headers}) => {
    if (url.includes('/users/me')) {
      return ['Bearer good-token', 'Bearer good-token-2'].includes(headers.Authorization)
        ? jsonResp({username: 'zzh'}) : rawResp(401, {});
    }
    if (url.includes('/bookshelf/books/555')) {
      return rawResp(409, {code: 409, message: '已在书架中'});
    }
    if (url.includes('/bookshelf/books/556')) {
      return rawResp(400, {code: 400, message: '参数错误'});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const settings = {accessToken: 'good-token'};
  assert.equal((await plugin.addToLibrary({itemId: '555', settings})).ok, true);
  await assert.rejects(() => plugin.addToLibrary({itemId: '556', settings}),
    (error) => error.code === 'BAD_INPUT' && error.status === 400);
  await assert.rejects(() => plugin.removeFromLibrary({itemId: '555', settings}),
    (error) => error.code === 'UNSUPPORTED_METHOD');

  assert.equal((await plugin.profile({settings})).loggedIn, true);
  const logout = await plugin.logout({settings});
  assert.match(logout.message, /已退出登录/);
  const meCalls = host.calls.filter((call) => call.url.includes('/users/me')).length;
  assert.equal((await plugin.profile({settings})).loggedIn, false,
    'unchanged settings tokens do not immediately restore login after logout');
  assert.equal(host.calls.filter((call) => call.url.includes('/users/me')).length, meCalls);
  assert.equal(
    (await plugin.profile({settings: {accessToken: 'good-token-2'}})).loggedIn, true,
    'changed settings tokens may log in again');
});

// ---- second-round rescan regression tests (mock only) ---------------------

function rc4Encode(plainBytes, nonce, ticket = 'reader-token') {
  const key = `nb-rs-v1:${nonce}:${ticket}`;
  const box = Array.from({length: 256}, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + box[i] + key.charCodeAt(i % key.length)) & 0xff;
    [box[i], box[j]] = [box[j], box[i]];
  }
  let a = 0; j = 0;
  const cipher = [...plainBytes].map((byte) => {
    a = (a + 1) & 0xff; j = (j + box[a]) & 0xff;
    [box[a], box[j]] = [box[j], box[a]];
    return byte ^ box[(box[a] + box[j]) & 0xff];
  });
  return Buffer.from(cipher).toString('base64');
}

const ticketOk = () => jsonResp({token: 'reader-token', expires_in: 1200});

test('alicesw rescan: image nested in p keeps order, block tags separate', async () => {
  const content = '<div>甲</div><p>乙<img src="/img/a.jpg">丙</p>'
    + '<ul><li>丁</li><li>戊</li></ul><h1>标题</h1>'
    + '<blockquote>引文</blockquote><section><p>己</p><p>庚</p></section>';
  const host = hostWith(({url}) => {
    if (url.includes('/reader/ticket')) return ticketOk();
    if (url.includes('/chapters/1')) return jsonResp({can_read: true, content});
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const read = await plugin.read({itemId: '1', chapterId: '1'});
  validateResult('read', read, manifest, {itemId: '1', chapterId: '1'});
  assert.deepEqual(read.blocks.map((b) => b.type === 'image' ? '[img]' : b.text),
    ['甲', '乙', '[img]', '丙', '丁', '戊', '标题', '引文', '己', '庚']);
  assert.equal(read.blocks[2].resource.url, 'https://www.alicesw5.homes/img/a.jpg');
});

test('alicesw rescan: preview plain text does not truncate encoded full text', async () => {
  const full = '<p>完整第一段，他推开门走了进去，屋里灯火通明。</p>'
    + '<p>完整第二段，故事才刚刚开始，后面还有很长很长的内容。</p>';
  const host = hostWith(({url}) => {
    if (url.includes('/reader/ticket')) return ticketOk();
    if (url.includes('/chapters/1')) {
      return jsonResp({
        can_read: 'true',
        content: '<p>完整第一段，他推开门……（预览）</p>',
        is_preview: true,
        content_encoded: rc4Encode(Buffer.from(full, 'utf8'), 'nonce123'),
        content_nonce: 'nonce123',
      });
    }
    if (url.includes('/chapters/2')) {
      // Plain obviously shorter than encoded, no explicit preview flag.
      return jsonResp({
        can_read: true,
        content: '<p>短</p>',
        content_encoded: rc4Encode(Buffer.from(full, 'utf8'), 'nonce123'),
        content_nonce: 'nonce123',
      });
    }
    if (url.includes('/chapters/3')) {
      return jsonResp({can_read: 'false', content: '<p>锁定</p>'});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  for (const chapterId of ['1', '2']) {
    const read = await plugin.read({itemId: '1', chapterId});
    assert.deepEqual(read.blocks.map((b) => b.text), [
      '完整第一段，他推开门走了进去，屋里灯火通明。',
      '完整第二段，故事才刚刚开始，后面还有很长很长的内容。',
    ], chapterId);
  }
  await assert.rejects(() => plugin.read({itemId: '1', chapterId: '3'}),
    (error) => error.code === 'AUTH_REQUIRED');
});

test('alicesw rescan: 204/201/empty 2xx addToLibrary is success', async () => {
  const host = hostWith(({url}) => {
    if (url.includes('/bookshelf/books/1')) {
      return {status: 204, headers: {}, body: ''};
    }
    if (url.includes('/bookshelf/books/2')) {
      return rawResp(201, {code: 201, data: null});
    }
    if (url.includes('/bookshelf/books/3')) {
      return {status: 200, headers: {}, body: ''};
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const settings = {accessToken: 'good-token'};
  for (const itemId of ['1', '2', '3']) {
    assert.equal((await plugin.addToLibrary({itemId, settings})).ok, true, itemId);
  }
});

test('alicesw rescan: exactly-full last page does not invent a next page', async () => {
  const rows = Array.from({length: 24}, (_, i) => (
    {id: i + 1, title: `书${i + 1}`, status: 'published'}));
  const host = hostWith(({url}) => {
    if (url.includes('keyword=full')) {
      return jsonResp({total: 48, page_size: 24, books: rows});
    }
    if (url.includes('keyword=more')) {
      return jsonResp({total: 49, page_size: 24, books: rows});
    }
    if (url.includes('keyword=nested')) {
      return jsonResp({data: {total: 24, page_size: 24, books: rows}});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const full = await plugin.search({query: 'full', page: 2});
  assert.equal(full.items.length, 24);
  assert.equal(full.nextPage, null);
  assert.equal((await plugin.search({query: 'more', page: 2})).nextPage, 3);
  assert.equal((await plugin.search({query: 'nested', page: 1})).nextPage, null);
});

test('alicesw rescan: activeOrigin beats settings default, explicit preset wins', async () => {
  const host = hostWith(() => emptyBooksPage());
  const plugin = createPlugin(host);
  await plugin.latest({page: 1, activeOrigin: 'https://www.alicesw9.homes',
    settings: {discover: 'latest', site: 'https://www.alicesw.com'}});
  assert.ok(host.calls.at(-1).url.startsWith('https://www.alicesw9.homes/'));
  await plugin.latest({page: 1, activeOrigin: 'https://www.alicesw9.homes',
    settings: {discover: 'latest', site: 'https://www.alicesw8.homes'}});
  assert.ok(host.calls.at(-1).url.startsWith('https://www.alicesw8.homes/'));
});

test('alicesw rescan: empty /users/me is not logged in, id-only carries identifier', async () => {
  const host = hostWith(({url, headers}) => {
    if (url.includes('/users/me')) {
      if (headers.Authorization === 'Bearer id-token') return jsonResp({id: 42});
      if (headers.Authorization === 'Bearer blank-token') {
        return jsonResp({username: '  ', nickname: '', id: 0});
      }
      return jsonResp({});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  for (const accessToken of ['empty-token', 'blank-token']) {
    const state = await plugin.profile({settings: {accessToken}});
    assert.equal(state.loggedIn, false);
    assert.match(state.message, /登录已失效/);
  }
  const profile = await plugin.profile({settings: {accessToken: 'id-token'}});
  validateResult('profile', profile, manifest);
  assert.equal(profile.loggedIn, true);
  assert.equal(profile.nickname, '42');
  assert.equal(profile.name, '42');
  assert.ok(!Object.values(profile).includes(undefined));
  await assert.rejects(() => plugin.login({accessToken: 'empty-token'}),
    (error) => error.code === 'AUTH_REQUIRED');
  // Failed login persisted no login session (only the migrated
  // legacy settings session from the first profile call is stored).
  assert.doesNotMatch(String(host.store.get('alicesw.session')),
    /"origin":"login"/);
});

test('alicesw rescan: ticket single-flight and clock-skew retry', async () => {
  let ticketCount = 0;
  const host = hostWith(async ({url}) => {
    if (url.includes('/reader/ticket')) {
      ticketCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return ticketOk();
    }
    if (url.includes('/chapters/')) {
      return jsonResp({can_read: true, content: '<p>正文</p>'});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const reads = await Promise.all([1, 2, 3].map((n) => (
    plugin.read({itemId: '1', chapterId: String(n)}))));
  assert.ok(reads.every((read) => read.blocks[0].text === '正文'));
  assert.equal(ticketCount, 1, 'concurrent reads share one ticket request');

  // Local clock an hour behind the server: first signed ts is rejected
  // with the server Date header, retry uses server time.
  const serverNow = Date.now() + 3600_000;
  let attempts = 0;
  const skewHost = hostWith(({url, body}) => {
    if (url.includes('/reader/ticket')) {
      attempts += 1;
      const {ts} = JSON.parse(body);
      if (Math.abs(ts * 1000 - serverNow) > 120_000) {
        return rawResp(401, {code: 'INVALID_TS', message: '时间戳过期'},
          {date: new Date(serverNow).toUTCString()});
      }
      return ticketOk();
    }
    if (url.includes('/chapters/1')) {
      return jsonResp({can_read: true, content: '<p>正文</p>'});
    }
    return rawResp(404, {});
  });
  const skewPlugin = createPlugin(skewHost);
  const read = await skewPlugin.read({itemId: '1', chapterId: '1'});
  assert.equal(read.blocks[0].text, '正文');
  assert.equal(attempts, 2);

  // A ticket 401 with no usable server time is not a login failure.
  const deniedHost = hostWith(({url}) => {
    if (url.includes('/reader/ticket')) {
      return rawResp(401, {code: 'TICKET_DENIED', message: '票据被拒'});
    }
    return rawResp(404, {});
  });
  await assert.rejects(
    () => createPlugin(deniedHost).read({itemId: '1', chapterId: '1'}),
    (error) => error.code === 'ACCESS_DENIED' && error.status === 401);
});

test('alicesw rescan: dedupe by id in list, chapters and shelf', async () => {
  const host = hostWith(({url}) => {
    if (url.includes('/books/7/chapters')) {
      return jsonResp([
        {chapter_no: 11, display_title: '一'},
        {chapter_no: '11', display_title: '一重复'},
        {chapter_no: 12, display_title: '二'},
      ]);
    }
    if (url.includes('/books?')) {
      return jsonResp({total: 3, total_pages: 1, books: [
        {id: 1, title: '甲'}, {id: '1', title: '甲重复'}, {id: 2, title: '乙'},
      ]});
    }
    if (url.includes('/bookshelf')) {
      return jsonResp({items: [
        {id: 91, book_id: 1, book_title: '甲'},
        {id: 92, book_id: '1', book_title: '甲重复'},
        {id: 93, book_id: 2, book_title: '乙'},
      ], pagination: {total_count: 3, total_pages: 1, per_page: 24}});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  assert.deepEqual(
    (await plugin.search({query: 'x', page: 1})).items.map((i) => i.id),
    ['1', '2']);
  assert.deepEqual(
    (await plugin.chapters({itemId: '7', page: 1})).items.map((i) => i.id),
    ['11', '12']);
  assert.deepEqual(
    (await plugin.library({page: 1, settings: {accessToken: 't'}}))
      .items.map((i) => i.id),
    ['1', '2']);
});

test('alicesw rescan: splitting keeps punctuation, English spaces, long sentences', async () => {
  const chinese = '他站在窗前看着远处的灯火一点点亮起来心里想着白天发生的事情怎么也睡不着。';
  const english = 'The quick brown fox jumps over the lazy dog near the river bank. ';
  const host = hostWith(({url}) => {
    if (url.includes('/reader/ticket')) return ticketOk();
    if (url.includes('/chapters/1')) {
      return jsonResp({can_read: true, content: `<p>。${chinese.repeat(12)}</p>`});
    }
    if (url.includes('/chapters/2')) {
      return jsonResp({can_read: true, content: `<p>${english.repeat(12).trim()}</p>`});
    }
    if (url.includes('/chapters/3')) {
      return jsonResp({can_read: true, content: `<p>${'长'.repeat(600)}</p>`});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const punct = await plugin.read({itemId: '1', chapterId: '1'});
  assert.ok(punct.blocks.map((b) => b.text).join('').startsWith('。'),
    'leading punctuation not dropped');
  const eng = await plugin.read({itemId: '1', chapterId: '2'});
  assert.equal(eng.blocks.map((b) => b.text).join(' '),
    english.repeat(12).trim());
  const long = await plugin.read({itemId: '1', chapterId: '3'});
  assert.ok(long.blocks.length >= 3);
  assert.ok(long.blocks.every((b) => b.text.length <= 225));
  assert.equal(long.blocks.map((b) => b.text).join(''), '长'.repeat(600));
});

test('alicesw rescan: RC4 base64url and invalid UTF-8 do not crash', async () => {
  let nonce = '';
  let encoded = '';
  for (let i = 0; i < 200; i++) {
    nonce = `nonce${i}`;
    encoded = rc4Encode(Buffer.from('<p>链接安全编码正文，内容足够长足够长。</p>', 'utf8'), nonce);
    if (/[+/]/.test(encoded)) break;
  }
  assert.match(encoded, /[+/]/);
  const urlSafe = encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const invalid = rc4Encode(Buffer.concat([
    Buffer.from('<p>前', 'utf8'),
    Buffer.from([0xff, 0xf4, 0x90, 0x80, 0x80, 0xc0, 0x80]),
    Buffer.from('后</p>', 'utf8'),
  ]), 'nonce123');
  const host = hostWith(({url}) => {
    if (url.includes('/reader/ticket')) return ticketOk();
    if (url.includes('/chapters/1')) {
      return jsonResp({can_read: true, content: '',
        content_encoded: urlSafe, content_nonce: nonce});
    }
    if (url.includes('/chapters/2')) {
      return jsonResp({can_read: true, content: '',
        content_encoded: invalid, content_nonce: 'nonce123'});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const read = await plugin.read({itemId: '1', chapterId: '1'});
  assert.equal(read.blocks[0].text, '链接安全编码正文，内容足够长足够长。');
  const broken = await plugin.read({itemId: '1', chapterId: '2'});
  assert.ok(broken.blocks[0].text.includes('前'));
  assert.ok(broken.blocks[0].text.includes('\uFFFD'));
  assert.ok(broken.blocks[0].text.includes('后'));
});

test('alicesw rescan: truncation, counts, tags/tagIds consistency', async () => {
  const manyTags = Array.from({length: 20}, (_, i) => (
    {id: 100 + i, name: `标签${i}`}));
  const host = hostWith(({url}) => {
    if (url.includes('/books?')) {
      return jsonResp({total: 2, total_pages: 1, books: [
        {id: 1, title: `${'a'.repeat(199)}\u{1F600}${'b'.repeat(10)}`,
          category: {id: 20, name: '都市'},
          tags: [{id: 5, name: '剧情'}, ...manyTags],
          chapter_count: -5, chapters_count: 7, word_count: '12.5万'},
        {id: 2, title: '异常计数', chapter_count: {}, word_count: 1e20},
      ]});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const [first, second] = (await plugin.search({query: 'x', page: 1})).items;
  assert.ok(!/[\uD800-\uDBFF]$/.test(first.title), 'no lone surrogate');
  assert.equal(first.chapterCount, 7);
  assert.equal(first.wordCount, 125000);
  assert.equal(first.tags.length, 16);
  assert.deepEqual(Object.keys(first.tagIds).sort(), [...first.tags].sort());
  assert.equal(first.tagIds['都市'], '20');
  assert.equal(first.tagIds['剧情'], '5');
  assert.equal(second.chapterCount, undefined);
  assert.equal(second.wordCount, undefined);
});

test('alicesw rescan: filters id 0 kept, latest honours filter, empty id no request', async () => {
  const host = hostWith(({url}) => {
    if (url.endsWith('/categories')) {
      return jsonResp([{id: 0, name: '全部'}, {id: 20, name: '都市'}]);
    }
    if (url.endsWith('/tags')) return jsonResp([{id: 0, name: '全部标签'}]);
    if (url.includes('/books?')) {
      return jsonResp({total: 1, total_pages: 1, books: [book]});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const filters = await plugin.filters({});
  assert.equal(filters.items.category.options['0'], '全部');
  assert.equal(filters.items.tag.options['0'], '全部标签');
  await plugin.latest({page: 1, filter: {category: ['0']}});
  assert.ok(host.calls.at(-1).url.includes('/books?')
    && host.calls.at(-1).url.includes('category_id=0'));
  await plugin.latest({page: 1, filter: {sort: ['words']}});
  assert.ok(host.calls.at(-1).url.includes('sort_by=word_count'));

  const before = host.calls.length;
  for (const bad of ['', '0', undefined, null]) {
    await assert.rejects(() => plugin.detail({itemId: bad}),
      (error) => error.code === 'BAD_INPUT');
    await assert.rejects(() => plugin.chapters({itemId: bad, page: 1}),
      (error) => error.code === 'BAD_INPUT');
    await assert.rejects(() => plugin.read({itemId: bad, chapterId: '1'}),
      (error) => error.code === 'BAD_INPUT');
    await assert.rejects(() => plugin.addToLibrary({itemId: bad}),
      (error) => error.code === 'BAD_INPUT');
    await assert.rejects(() => plugin.removeFromLibrary({itemId: bad}),
      (error) => error.code === 'BAD_INPUT');
  }
  assert.equal(host.calls.length, before, 'empty itemId sends no request');
});

test('alicesw rescan: logout during in-flight refresh does not resurrect', async () => {
  const host = hostWith(async ({url, headers}) => {
    if (url.includes('/auth/refresh')) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return jsonResp({access_token: 'new-token', refresh_token: 'r2'});
    }
    if (url.includes('/users/me')) {
      return headers.Authorization === 'Bearer new-token'
        ? jsonResp({username: 'zzh'}) : rawResp(401, {});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const settings = {accessToken: 'old-token', refreshToken: 'r1'};
  const profilePromise = plugin.profile({settings});
  await new Promise((resolve) => setTimeout(resolve, 10));
  const logout = await plugin.logout({settings});
  assert.equal(logout.loggedIn, false);
  assert.match(logout.message, /已退出登录/);
  await profilePromise; // in-flight caller may finish either way
  const stored = JSON.parse(host.store.get('alicesw.session'));
  assert.equal(stored.loggedOut, true, 'refresh did not overwrite tombstone');
  const loggedOut = await plugin.profile({settings});
  assert.equal(loggedOut.loggedIn, false);
  assert.match(loggedOut.message, /还没登录|登录已失效/);
});

test('alicesw rescan: login values/fields/data shapes, detail has no undefined', async () => {
  for (const shape of [
    {values: {accessToken: 'good-token'}},
    {fields: {access_token: 'good-token'}},
    {data: {accessToken: 'good-token'}},
    {values: {accessToken: 'good-token'},
      settings: {site: 'https://www.alicesw.com'}},
  ]) {
    const host = hostWith(({url, headers}) => {
      if (url.includes('/users/me')) {
        return headers.Authorization === 'Bearer good-token'
          ? jsonResp({username: 'zzh', nickname: '主人'}) : rawResp(401, {});
      }
      return rawResp(404, {});
    });
    const plugin = createPlugin(host);
    const login = await plugin.login(shape);
    assert.equal(login.loggedIn, true, JSON.stringify(shape));
    assert.equal(login.nickname, '主人');
  }

  const host = hostWith(({url}) => {
    if (url.includes('/books/51291')) return jsonResp({...book});
    return rawResp(404, {});
  });
  const detail = await createPlugin(host).detail({itemId: '51291'});
  validateResult('detail', detail, manifest, {itemId: '51291'});
  const scan = (value) => {
    assert.notEqual(value, undefined);
    if (value && typeof value === 'object') Object.values(value).forEach(scan);
  };
  scan(detail);
});

// ---- 0.1.8 fixes (mock only, no real tokens) ------------------------------

test('alicesw 0.1.8: unknown logout tombstone only suppresses old tokens', async () => {
  const host = hostWith(({url, headers}) => {
    if (url.includes('/users/me')) {
      return ['Bearer good-token', 'Bearer good-token-2']
        .includes(headers.Authorization)
        ? jsonResp({username: 'zzh'}) : rawResp(401, {});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  const settings = {accessToken: 'good-token'};
  assert.equal((await plugin.profile({settings})).loggedIn, true);
  // Host passes no settings to logout: the outgoing (settings-derived,
  // never persisted) session must still be recorded via the memo.
  await plugin.logout({});
  const tombstone = JSON.parse(host.store.get('alicesw.session'));
  assert.equal(tombstone.loggedOut, true);
  assert.ok(tombstone.settingsHash, 'memo hash captured before clearing');
  assert.ok(tombstone.sessionHash, 'outgoing session fingerprint recorded');
  const meCalls = host.calls.filter((c) => c.url.includes('/users/me')).length;
  assert.equal((await plugin.profile({settings})).loggedIn, false,
    'old tokens stay logged out');
  assert.equal(host.calls.filter((c) => c.url.includes('/users/me')).length,
    meCalls);
  // Clearing settings does not lift the tombstone for the old tokens.
  assert.equal((await plugin.profile({})).loggedIn, false);
  assert.equal((await plugin.profile({settings})).loggedIn, false);
  // A different token filled in afterwards logs in again.
  assert.equal(
    (await plugin.profile({settings: {accessToken: 'good-token-2'}}))
      .loggedIn, true, 'new token after unknown-tombstone logout works');

  // Logout with nothing known at all: first tokens seen are suppressed as
  // the presumed old ones, different tokens after that are allowed.
  const host2 = hostWith(({url, headers}) => {
    if (url.includes('/users/me')) {
      return ['Bearer good-token', 'Bearer good-token-2']
        .includes(headers.Authorization)
        ? jsonResp({username: 'zzh'}) : rawResp(401, {});
    }
    return rawResp(404, {});
  });
  const plugin2 = createPlugin(host2);
  await plugin2.logout({});
  assert.equal((await plugin2.profile({settings})).loggedIn, false);
  assert.equal(
    (await plugin2.profile({settings: {accessToken: 'good-token-2'}}))
      .loggedIn, true, 'unknown tombstone does not suppress forever');
});

test('alicesw 0.1.8: failed login keeps prior session, rotation persists before network failure', async () => {
  let meNetworkFails = false;
  const host = hostWith(({url, headers, body}) => {
    if (url.includes('/auth/refresh')) {
      const refresh = JSON.parse(body).refresh_token;
      if (refresh === 'r-new') {
        return jsonResp({access_token: 'rotated-token', refresh_token: 'r-rotated'});
      }
      if (refresh === 'r-bad-rot') {
        return jsonResp({access_token: 'bad-rotated', refresh_token: 'r-bad-rotated'});
      }
      return rawResp(401, {code: 'INVALID_REFRESH', message: 'bad refresh'});
    }
    if (url.includes('/users/me')) {
      if (meNetworkFails
        && headers.Authorization === 'Bearer rotated-token') {
        throw new Error('socket hangup');
      }
      return ['Bearer good-token', 'Bearer rotated-token']
        .includes(headers.Authorization)
        ? jsonResp({username: 'zzh'})
        : rawResp(401, {code: 'INVALID_TOKEN', message: '令牌坏了'});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  await plugin.login({accessToken: 'good-token'});

  // Pasting a wrong new token must not destroy the working session.
  await assert.rejects(() => plugin.login({accessToken: 'bad-token'}),
    (error) => error.code === 'AUTH_REQUIRED');
  assert.equal(JSON.parse(host.store.get('alicesw.session')).access,
    'good-token', 'prior session kept after auth-failed login');
  assert.equal((await plugin.profile({})).loggedIn, true);

  // Auth failure after a rotation also restores the prior session.
  await assert.rejects(
    () => plugin.login({accessToken: 'expired', refreshToken: 'r-bad-rot'}),
    (error) => error.code === 'AUTH_REQUIRED');
  assert.equal(JSON.parse(host.store.get('alicesw.session')).access,
    'good-token', 'prior session restored after rotated auth failure');
  assert.equal((await plugin.profile({})).loggedIn, true);

  // Rotation succeeds, then /users/me hits a network failure: the rotated
  // session must already be persisted, not lost with the old refresh.
  meNetworkFails = true;
  await assert.rejects(
    () => plugin.login({accessToken: 'expired', refreshToken: 'r-new'}),
    (error) => error.code === 'NETWORK_ERROR');
  const stored = JSON.parse(host.store.get('alicesw.session'));
  assert.equal(stored.access, 'rotated-token');
  assert.equal(stored.refresh, 'r-rotated');
  meNetworkFails = false;
  assert.equal((await plugin.profile({})).loggedIn, true,
    'rotated session usable after network failure during login');

  // Refresh-only login: same persist-before-validate guarantee.
  const host2 = hostWith(({url, headers}) => {
    if (url.includes('/auth/refresh')) {
      return jsonResp({access_token: 'rotated-token', refresh_token: 'r-rotated'});
    }
    if (url.includes('/users/me')) throw new Error('dns failed');
    return rawResp(404, {});
  });
  const plugin2 = createPlugin(host2);
  await assert.rejects(() => plugin2.login({refreshToken: 'r-new'}),
    (error) => error.code === 'NETWORK_ERROR');
  assert.equal(JSON.parse(host2.store.get('alicesw.session')).refresh,
    'r-rotated', 'refresh-only rotation persisted before network failure');
});

test('alicesw 0.1.8: read distinguishes ticket, token and locked-chapter 401s', async () => {
  // Stale access_token (labelled and bare 401 alike): anonymous fallback
  // reads the free chapter, ticket is not refetched.
  for (const payload of [
    {code: 'INVALID_TOKEN', message: '令牌已过期'}, {},
  ]) {
    let ticketCount = 0;
    let chapterCalls = 0;
    const host = hostWith(({url, headers}) => {
      if (url.includes('/reader/ticket')) {
        ticketCount += 1;
        return ticketOk();
      }
      if (url.includes('/chapters/1')) {
        chapterCalls += 1;
        return headers.Authorization
          ? rawResp(401, payload)
          : jsonResp({can_read: true, content: '<p>免费正文</p>'});
      }
      return rawResp(404, {});
    });
    const plugin = createPlugin(host);
    const read = await plugin.read({
      itemId: '1', chapterId: '1', settings: {accessToken: 'stale-token'}});
    assert.equal(read.blocks[0].text, '免费正文', JSON.stringify(payload));
    assert.equal(chapterCalls, 3,
      'domestic auth, permanent-address auth retry, then anonymous');
    assert.equal(ticketCount, 1, 'token 401 does not refetch the ticket');
  }

  // Ticket-labelled 401 with a session: refetch ticket, keep auth.
  let ticketCount = 0;
  const authSeen = [];
  const ticketHost = hostWith(({url, headers}) => {
    if (url.includes('/reader/ticket')) {
      ticketCount += 1;
      return jsonResp({token: `ticket-${ticketCount}`, expires_in: 1200});
    }
    if (url.includes('/chapters/1')) {
      authSeen.push(headers.Authorization || '');
      return headers['X-Reader-Token'] === 'ticket-2'
        ? jsonResp({can_read: true, content: '<p>正文</p>'})
        : rawResp(401, {code: 'READER_TICKET_EXPIRED', error: '阅读票据失效'});
    }
    return rawResp(404, {});
  });
  const ticketRead = await createPlugin(ticketHost).read({
    itemId: '1', chapterId: '1', settings: {accessToken: 'good-token'}});
  assert.equal(ticketRead.blocks[0].text, '正文');
  assert.equal(ticketCount, 2);
  assert.deepEqual(authSeen, ['Bearer good-token', 'Bearer good-token'],
    'ticket retry keeps the account token');

  // Locked chapter: AUTH_REQUIRED straight away, no anonymous retry.
  let lockedChapterCalls = 0;
  const lockedHost = hostWith(({url}) => {
    if (url.includes('/reader/ticket')) return ticketOk();
    if (url.includes('/chapters/1')) {
      lockedChapterCalls += 1;
      return rawResp(403, {code: 'VIP_REQUIRED', message: '付费章节需要解锁'});
    }
    return rawResp(404, {});
  });
  await assert.rejects(
    () => createPlugin(lockedHost).read({
      itemId: '1', chapterId: '1', settings: {accessToken: 'good-token'}}),
    (error) => error.code === 'VIP_REQUIRED'
      && error.serverCode === 'VIP_REQUIRED');
  assert.equal(lockedChapterCalls, 1, 'locked chapter skips anonymous retry');

  // Login-required chapter: stale token falls back to anonymous, which is
  // refused explicitly -> AUTH_REQUIRED, no ticket refetch.
  let loginTicketCount = 0;
  const loginHost = hostWith(({url, headers}) => {
    if (url.includes('/reader/ticket')) {
      loginTicketCount += 1;
      return ticketOk();
    }
    if (url.includes('/chapters/1')) {
      return headers.Authorization
        ? rawResp(401, {code: 'INVALID_TOKEN', message: '令牌已过期'})
        : rawResp(401, {code: 'LOGIN_REQUIRED', message: '请先登录'});
    }
    return rawResp(404, {});
  });
  await assert.rejects(
    () => createPlugin(loginHost).read({
      itemId: '1', chapterId: '1', settings: {accessToken: 'stale-token'}}),
    (error) => error.code === 'AUTH_REQUIRED'
      && error.serverCode === 'LOGIN_REQUIRED');
  assert.equal(loginTicketCount, 1);

  // Bare anonymous 401 may be an unlabelled stale ticket: refetch once.
  let bareTicketCount = 0;
  const bareHost = hostWith(({url, headers}) => {
    if (url.includes('/reader/ticket')) {
      bareTicketCount += 1;
      return jsonResp({token: `ticket-${bareTicketCount}`, expires_in: 1200});
    }
    if (url.includes('/chapters/1')) {
      return headers['X-Reader-Token'] === 'ticket-2'
        ? jsonResp({can_read: true, content: '<p>正文</p>'})
        : rawResp(401, {});
    }
    return rawResp(404, {});
  });
  const bareRead = await createPlugin(bareHost)
    .read({itemId: '1', chapterId: '1'});
  assert.equal(bareRead.blocks[0].text, '正文');
  assert.equal(bareTicketCount, 2);
});

test('alicesw 0.1.8: host.storage.get may return parsed objects', async () => {
  let ticketCount = 0;
  const host = hostWith(({url, headers}) => {
    if (url.includes('/reader/ticket')) {
      ticketCount += 1;
      return ticketOk();
    }
    if (url.includes('/chapters/1')) {
      return jsonResp({can_read: true, content: '<p>正文</p>'});
    }
    if (url.includes('/users/me')) {
      return headers.Authorization === 'Bearer good-token'
        ? jsonResp({username: 'zzh'}) : rawResp(401, {});
    }
    return rawResp(404, {});
  });
  // Host variant that returns already-parsed objects from storage.get.
  const rawGet = host.storage.get;
  host.storage.get = async (key) => {
    const value = await rawGet(key);
    return typeof value === 'string' ? JSON.parse(value) : value;
  };
  const plugin = createPlugin(host);
  await plugin.login({accessToken: 'good-token'});
  await plugin.read({itemId: '1', chapterId: '1'});
  assert.equal(ticketCount, 1);

  // Fresh instance: session and ticket both come back as objects.
  const plugin2 = createPlugin(host);
  assert.equal((await plugin2.profile({})).loggedIn, true,
    'object session from storage.get is honoured');
  const read = await plugin2.read({itemId: '1', chapterId: '1'});
  assert.equal(read.blocks[0].text, '正文');
  assert.equal(ticketCount, 1, 'object ticket from storage.get is reused');

  // Object seeded directly (never a string), plus null stays logged out.
  const host2 = hostWith(({url, headers}) => {
    if (url.includes('/users/me')) {
      return headers.Authorization === 'Bearer good-token'
        ? jsonResp({username: 'zzh'}) : rawResp(401, {});
    }
    return rawResp(404, {});
  });
  host2.store.set('alicesw.session', {
    access: 'good-token', refresh: '', origin: 'login',
    settingsHash: 'seeded', baseSettingsHash: '',
  });
  const rawGet2 = host2.storage.get;
  host2.storage.get = async (key) => (await rawGet2(key)) ?? null;
  assert.equal(
    (await createPlugin(host2).profile({})).loggedIn, true);
});

// --- 0.1.9: settings not passed must not kill a stored login session ---
test('alicesw 0.1.13: settings are short, no token fields, session survives tokenless settings', async () => {
  const plugin = createPlugin(mockHost());
  const {items} = await plugin.settings();
  assert.deepEqual(items.map((i) => i.key),
    ['site', 'customSite', 'discover', 'splitParagraphs']);
  assert.deepEqual(Object.values(items[0].options),
    ['国内镜像（默认）', '国内镜像 4', '国内镜像 8', '永久地址（回退）']);
  assert.equal(items[0].defaultValue, 'https://www.alicesw5.homes');
  assert.ok(items.every((i) => !i.description || i.description.length <= 30));
  assert.deepEqual(Object.values(items[3].options), ['适中', '拆细', '不拆']);
});

test('alicesw 0.1.9: profile/library survive missing settings, cleared settings log out', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  const settings = {accessToken: 'good-token', refreshToken: ''};
  const login = await plugin.login({settings, values: settings});
  assert.equal(login.loggedIn, true);
  // Host calls without settings at all: session still usable.
  const profile = await plugin.profile({});
  assert.equal(profile.loggedIn, true);
  const library = await plugin.library({page: 1});
  assert.equal(library.items.length, 1);
  // 0.1.13: tokens moved to the login page, so settings arriving
  // without token fields is normal and keeps the stored session;
  // logout is the way out.
  const cleared = await plugin.profile({settings: {site: 'https://www.alicesw.com'}});
  assert.equal(cleared.loggedIn, true);
  await plugin.logout({});
  assert.equal((await plugin.profile({})).loggedIn, false);
});
// --- 0.1.11: guided paste login (web entry + bookmarklet tips, no fake
// cookie login; combined two-token paste is split) ---
test('alicesw 0.1.11: loginUi guided paste shape follows the chosen domain', async () => {
  const plugin = createPlugin(mockHost());
  const ui = await plugin.loginUi({});
  validateResult('loginUi', ui, manifest);
  assert.equal(ui.webLoginUrl, 'https://www.alicesw5.homes/login');
  // No fake web login: cookie capture off, no required cookies/probes.
  assert.equal(ui.captureWebCookies, false);
  assert.equal(ui.requiredCookies, undefined);
  assert.equal(ui.cookieProbeUrls, undefined);
  assert.deepEqual(ui.fields.map((f) => f.key), ['accessToken', 'refreshToken']);
  assert.ok(ui.fields.every((f) => f.secret === true));
  // Tips: phone-browser steps + bookmarklet copying both tokens.
  assert.match(ui.tips, /手机浏览器/);
  assert.match(ui.tips, /javascript:prompt\(/);
  assert.match(ui.tips, /localStorage\.getItem\('access_token'\)/);
  assert.match(ui.tips, /localStorage\.getItem\('refresh_token'\)/);
  assert.match(ui.tips, /整段粘贴到 access_token 框/);
  // Entry follows mirror preset and declared custom domain.
  const mirror = await plugin.loginUi(
    {settings: {site: 'https://www.alicesw5.homes'}});
  assert.equal(mirror.webLoginUrl, 'https://www.alicesw5.homes/login');
  assert.match(mirror.tips, /https:\/\/www\.alicesw5\.homes/);
  const custom = await plugin.loginUi(
    {settings: {customSite: 'alicesw7.homes'}});
  assert.equal(custom.webLoginUrl, 'https://alicesw7.homes/login');
  // Undeclared domain is rejected before any entry is offered.
  await assert.rejects(
    () => plugin.loginUi({settings: {customSite: 'evil.example.com'}}),
    (error) => error.code === 'BAD_INPUT');
});

test('alicesw 0.1.11: combined paste splits, login validates and profiles', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  // Bookmarklet output: "<access> <refresh>" in the access field alone.
  const login = await plugin.login({accessToken: 'good-token refresh-xyz'});
  validateResult('login', login, manifest);
  assert.equal(login.loggedIn, true);
  assert.equal(login.nickname, '主人');
  assert.ok(host.calls.some((call) => call.url.includes('/users/me')
    && call.headers.Authorization === 'Bearer good-token'));
  const profile = await plugin.profile({});
  assert.equal(profile.loggedIn, true);
  assert.equal(profile.nickname, '主人');
  const library = await plugin.library({page: 1});
  assert.equal(library.items[0].title, '测试书');
  // Stored session carries the split refresh token for auto-renewal.
  const stored = JSON.parse(host.store.get('alicesw.session'));
  assert.equal(stored.access, 'good-token');
  assert.equal(stored.refresh, 'refresh-xyz');
});

test('alicesw 0.1.11: JSON paste and settings combined paste; bad token located', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  const login = await plugin.login({
    accessToken: '{"access_token":"good-token","refresh_token":"r-1"}'});
  assert.equal(login.loggedIn, true);
  assert.equal(JSON.parse(host.store.get('alicesw.session')).refresh, 'r-1');

  // Settings paste of both tokens in the access field works the same.
  const host2 = mockHost();
  const plugin2 = createPlugin(host2);
  const profile = await plugin2.profile(
    {settings: {accessToken: 'good-token r-2', refreshToken: ''}});
  assert.equal(profile.loggedIn, true);
  assert.ok(host2.calls.some((call) => call.url.includes('/users/me')
    && call.headers.Authorization === 'Bearer good-token'));

  // Invalid pasted token: login rejects with a locatable auth error and
  // does not claim success.
  const plugin3 = createPlugin(mockHost());
  await assert.rejects(() => plugin3.login({accessToken: 'wrong-token'}),
    (error) => error.code === 'AUTH_REQUIRED');
  assert.equal((await plugin3.profile({})).loggedIn, false);
  // Bad pair: refresh attempt fails distinctly, never as a missing book.
  await assert.rejects(() => plugin3.login({accessToken: 'wrong-token r-3'}),
    (error) => /令牌续期失败/.test(error.message));
});

test('alicesw 0.1.12: login state + shelf detection surface', async () => {
  validateManifest(manifest);
  assert.ok(manifest.features.includes('accountProfile'));
  assert.ok(manifest.features.includes('accountCollections'));
  assert.ok(manifest.features.includes('accountSync:bookshelf'));

  // Logged out: profile/accountProfile say so with guidance, shelf
  // surfaces throw AUTH_REQUIRED instead of faking an empty shelf.
  const fresh = createPlugin(mockHost());
  validateMethods(fresh, manifest);
  const outProfile = await fresh.profile({});
  validateResult('profile', outProfile, manifest);
  assert.equal(outProfile.loggedIn, false);
  assert.match(outProfile.message, /还没登录.*粘贴/);
  assert.deepEqual(await fresh.accountProfile({}), {signedIn: false});
  await assert.rejects(() => fresh.accountCollections({media: 'novel'}),
    (error) => error.code === 'AUTH_REQUIRED' && /粘贴/.test(error.message));
  await assert.rejects(() => fresh.library({page: 1}),
    (error) => error.code === 'AUTH_REQUIRED' && /粘贴/.test(error.message));

  // Expired/invalid token: logged-out with re-paste guidance, no throw.
  const stale = createPlugin(mockHost());
  const staleProfile = await stale.profile(
    {settings: {accessToken: 'wrong-token'}});
  assert.equal(staleProfile.loggedIn, false);
  assert.match(staleProfile.message, /登录已失效.*重新/);
  assert.deepEqual(await stale.accountProfile(
    {settings: {accessToken: 'wrong-token'}}), {signedIn: false});

  // Logged in: profile/accountProfile carry the nickname, library
  // carries the shelf total, accountCollections exposes the shelf
  // with its count and containsItem.
  const host = mockHost();
  const plugin = createPlugin(host);
  await plugin.login({accessToken: 'good-token'});
  const profile = await plugin.profile({});
  validateResult('profile', profile, manifest);
  assert.equal(profile.loggedIn, true);
  assert.equal(profile.nickname, '主人');
  assert.match(profile.message, /已登录爱丽丝书屋/);
  const account = await plugin.accountProfile({});
  validateResult('accountProfile', account, manifest);
  assert.equal(account.signedIn, true);
  assert.equal(account.displayName, '主人');
  assert.equal(account.handle, 'zzh');

  const library = await plugin.library({page: 1});
  validateResult('library', library, manifest, {page: 1});
  assert.equal(library.total, 1);

  const collections = await plugin.accountCollections(
    {media: 'novel', itemId: '51291'});
  validateResult('accountCollections', collections, manifest);
  assert.equal(collections.canCreate, false);
  assert.equal(collections.collections.length, 1);
  const shelf = collections.collections[0];
  assert.equal(shelf.kind, 'shelf');
  assert.equal(shelf.title, '我的书架');
  assert.equal(shelf.count, 1);
  assert.equal(shelf.containsItem, true);
  const notOnShelf = await plugin.accountCollections(
    {media: 'novel', itemId: '99999'});
  assert.equal(notOnShelf.collections[0].containsItem, false);
  assert.equal(notOnShelf.collections[0].count, 1);

  // mutateCollection/syncAccountState: add works, remove/create are
  // honest failures (DELETE is sandbox-blocked), never fake success.
  const added = await plugin.mutateCollection({
    action: 'add', collectionId: shelf.id, media: 'novel', itemId: '51291'});
  validateResult('mutateCollection', added, manifest);
  assert.equal(added.ok, true);
  assert.equal(added.collectionId, shelf.id);
  await assert.rejects(() => plugin.mutateCollection({
    action: 'remove', collectionId: shelf.id, media: 'novel', itemId: '51291'}),
    (error) => error.code === 'UNSUPPORTED_METHOD' && /网站上移除/.test(error.message));
  await assert.rejects(() => plugin.mutateCollection({
    action: 'create', collectionId: '', media: 'novel', title: '分组'}),
    (error) => error.code === 'UNSUPPORTED_METHOD');

  const synced = await plugin.syncAccountState(
    {event: 'bookshelf', media: 'novel', itemId: '51291', active: true});
  validateResult('syncAccountState', synced, manifest);
  assert.deepEqual([synced.ok, synced.synced], [true, true]);
  const unsynced = await plugin.syncAccountState(
    {event: 'bookshelf', media: 'novel', itemId: '51291', active: false});
  assert.deepEqual([unsynced.ok, unsynced.synced], [false, false]);
  assert.match(unsynced.message, /网站上移除/);
});

// --- 0.1.15: domestic-first mirrors, permanent address as fallback ---
test('alicesw 0.1.15: connection failure walks domestic mirrors before permanent', async () => {
  const hosts = [];
  const host = hostWith(({url}) => {
    hosts.push(new URL(url).hostname);
    if (url.includes('alicesw5.homes')) throw new Error('dns failed');
    if (url.includes('alicesw4.homes')) return rawResp(503, {});
    return emptyBooksPage();
  });
  const plugin = createPlugin(host);
  const page = await plugin.latest({page: 1, settings: {discover: 'latest'}});
  assert.deepEqual(page.items, []);
  assert.deepEqual(hosts,
    ['www.alicesw5.homes', 'www.alicesw4.homes', 'www.alicesw8.homes'],
    'domestic mirrors in order, permanent address not reached');

  // All domestic mirrors down -> permanent address answers.
  const hosts2 = [];
  const host2 = hostWith(({url}) => {
    hosts2.push(new URL(url).hostname);
    if (url.includes('.homes')) throw new Error('dns failed');
    return emptyBooksPage();
  });
  await createPlugin(host2).latest({page: 1, settings: {discover: 'latest'}});
  assert.equal(hosts2.at(-1), 'www.alicesw.com');

  // Custom domain is user-forced: no fallback at all.
  const host3 = hostWith(() => { throw new Error('dns failed'); });
  await assert.rejects(
    () => createPlugin(host3).latest(
      {page: 1, settings: {discover: 'latest', customSite: 'alicesw7.homes'}}),
    (error) => error.code === 'NETWORK_ERROR');
  assert.equal(host3.calls.length, 1);
  assert.ok(host3.calls[0].url.startsWith('https://alicesw7.homes/'));
});

test('alicesw 0.1.15: token bound to permanent address still reaches shelf via fallback', async () => {
  const host = hostWith(({url}) => {
    if (url.includes('/users/me')) {
      return url.includes('www.alicesw.com')
        ? jsonResp({id: 1, nickname: '主人', username: 'zhang'})
        : rawResp(401, {code: 'INVALID_TOKEN', message: '令牌已过期'});
    }
    return rawResp(404, {});
  });
  const plugin = createPlugin(host);
  // Token copied from the permanent address (forced via custom domain
  // at login time so the binding records that site).
  const login = await plugin.login({
    accessToken: 'bound-token',
    settings: {customSite: 'www.alicesw.com'},
  });
  assert.equal(login.loggedIn, true);
  assert.equal(JSON.parse(host.store.get('alicesw.session')).site,
    'https://www.alicesw.com', 'session records its bound site');
  // Default domestic mirror rejects the bound token; profile retries
  // the bound permanent address instead of declaring the token dead.
  const profile = await plugin.profile({});
  assert.equal(profile.loggedIn, true);
  assert.equal(profile.nickname, '主人');
});
