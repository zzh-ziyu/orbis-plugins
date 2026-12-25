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
