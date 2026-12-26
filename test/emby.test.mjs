import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import createPlugin from '../plugins/emby/index.js';
import {
  validateManifest, validateMethods, validateResult,
} from '../../orbis-connector-starter/sdk/validate.mjs';

const manifest = JSON.parse(await readFile(
  new URL('../plugins/emby/manifest.json', import.meta.url), 'utf8'));

const movie = {
  Id: '101', Name: '测试电影', Type: 'Movie', ProductionYear: 2024,
  CommunityRating: 8.25, RunTimeTicks: 72000000000, Overview: '电影简介',
  Genres: ['剧情'], ImageTags: {Primary: 'tag101'},
  DateCreated: '2026-12-25T10:00:00Z',
  People: [{Name: '导演甲', Type: 'Director'}, {Name: '演员乙', Type: 'Actor'}],
};
const series = {
  Id: '202', Name: '测试剧集', Type: 'Series', ProductionYear: 2025,
  RecursiveItemCount: 2, ImageTags: {Primary: 'tag202'},
  DateCreated: '2026-12-24T10:00:00Z',
};

function mockHost() {
  const store = new Map();
  const calls = [];
  return {
    calls,
    runtime: {platform: 'test', apiVersion: '0.1', unrestricted: true, userAgent: 'test'},
    error: (code, message) => Object.assign(new Error(message), {code}),
    storage: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => { store.set(key, value); },
      remove: async (key) => { store.delete(key); },
    },
    request: async ({url, method = 'GET', headers = {}, body}) => {
      calls.push({url, method, headers, body});
      const json = (data, status = 200) => ({
        status, headers: {}, body: JSON.stringify(data),
      });
      if (url.includes('/Users/AuthenticateByName')) {
        const payload = JSON.parse(body);
        assert.equal(payload.Username, 'zhang');
        assert.equal(payload.Pw, 'secret');
        return json({AccessToken: 'token-1', User: {Id: 'user-1', Name: 'Zhang'}});
      }
      assert.equal(headers['X-Emby-Token'], 'token-1');
      if (url.includes('/Views')) {
        return json({Items: [
          {Id: 'lib-movies', Name: '电影', CollectionType: 'movies'},
          {Id: 'lib-tv', Name: '剧集', CollectionType: 'tvshows'},
          {Id: 'lib-music', Name: '音乐', CollectionType: 'music'},
        ]});
      }
      if (url.includes('/Shows/202/Episodes')) {
        return json({Items: [
          {Id: 'ep1', Name: '第一集', ParentIndexNumber: 1, IndexNumber: 1,
            RunTimeTicks: 27000000000, ImageTags: {Primary: 'tagep1'}},
          {Id: 'ep2', Name: '第二集', ParentIndexNumber: 1, IndexNumber: 2},
        ]});
      }
      if (url.includes('/PlaybackInfo')) {
        return json({MediaSources: [{
          Id: 'ms1', Container: 'mkv', SupportsDirectPlay: true,
          SupportsDirectStream: true,
          TranscodingUrl: '/videos/101/master.m3u8?MediaSourceId=ms1',
          MediaStreams: [
            {Type: 'Video', Index: 0},
            {Type: 'Subtitle', Index: 2, Language: 'chi', DisplayTitle: '中文'},
          ],
        }]});
      }
      if (url.includes('/FavoriteItems/')) return json({});
      if (/\/Items\/101$/.test(url.split('?')[0])) return json(movie);
      if (/\/Items\/202$/.test(url.split('?')[0])) return json(series);
      if (url.includes('/Items?')) {
        return json({Items: [movie, series], TotalRecordCount: 2});
      }
      throw new Error('unexpected url ' + url);
    },
  };
}

test('emby plugin manifest and methods validate', () => {
  validateManifest(manifest, {unrestricted: true});
  const plugin = createPlugin(mockHost());
  validateMethods(plugin, manifest);
});

test('emby login, browse, detail, chapters, resolve, favorites', async () => {
  const host = mockHost();
  const plugin = createPlugin(host);
  const settings = {server: '192.168.1.10:8096'};

  const login = await plugin.login({
    settings, values: {username: 'zhang', password: 'secret'},
  });
  assert.equal(login.loggedIn, true);
  assert.ok(host.calls[0].url.startsWith(
    'http://192.168.1.10:8096/emby/Users/AuthenticateByName'));

  const latest = await plugin.latest({page: 1, settings});
  validateResult('latest', latest, manifest, {page: 1}, {unrestricted: true});
  assert.equal(latest.items.length, 2);
  assert.match(latest.items[0].cover.url, /\/Items\/101\/Images\/Primary/);
  assert.equal(latest.nextPage, null);

  const filters = await plugin.filters({settings});
  assert.deepEqual(Object.keys(filters.library.options), ['lib-movies', 'lib-tv']);

  const detail = await plugin.detail({itemId: '101', settings});
  validateResult('detail', detail, manifest, {itemId: '101'}, {unrestricted: true});
  assert.deepEqual(detail.authors, ['导演甲', '演员乙']);

  const chapters = await plugin.chapters({itemId: '202', page: 1, settings});
  validateResult('chapters', chapters, manifest,
    {itemId: '202', page: 1}, {unrestricted: true});
  assert.equal(chapters.items[0].title, 'S01E01 第一集');
  assert.equal(chapters.items[0].group, '第1季');

  const resolved = await plugin.resolve(
    {itemId: '202', chapterId: 'ep1', settings});
  validateResult('resolve', resolved, manifest,
    {itemId: '202', chapterId: 'ep1'}, {unrestricted: true});
  assert.equal(resolved.sources.length, 2);
  assert.match(resolved.sources[0].url, /\/Videos\/ep1\/stream\.mkv\?.*Static=true/);
  assert.equal(resolved.sources[0].mimeType, 'video/x-matroska');
  assert.match(resolved.sources[1].url, /master\.m3u8.*api_key=token-1/);
  assert.equal(resolved.subtitles.length, 1);
  assert.match(resolved.subtitles[0].url, /Subtitles\/2\/Stream\.vtt/);

  await plugin.addToLibrary({itemId: '101', settings});
  await plugin.removeFromLibrary({itemId: '101', settings});
  const favoriteCalls = host.calls.filter((call) => call.url.includes('/FavoriteItems/'));
  assert.deepEqual(favoriteCalls.map((call) => call.method), ['POST', 'DELETE']);
});
