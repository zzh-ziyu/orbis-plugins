// Orbis 0.1 manga connector for 紳士漫畫 (wnacg.com / wnacg.ru).
// Self-contained: standard ECMAScript only, all I/O goes through the injected host.* APIs.
// No Node / browser globals (no fetch, DOM, Buffer, atob, TextDecoder, setTimeout, ...).
/** @param {import('../../sdk/fanfan.d.ts').Host} host */
export default function createPlugin(host) {
  const MAIN_BASE = 'https://www.wnacg.com';
  const MIRROR_BASE = 'https://www.wnacg.ru';
  const SITE_NAME = '紳士漫畫';
  const FALLBACK_UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';

  // Upstream reader obfuscation constants (mirrors the public reader script's behaviour).
  const SALT_A = 'rM9#kL2$vP7!qX4';
  const SALT_B = 'wN5@cG8^tB3&zH6';
  const MAX_TAGS = 16;

  const SORTS = {
    create_time_DESC: '最新',
    heat_day_DESC: '今日热门',
    heat_week_DESC: '本周热门',
    heat_month_DESC: '本月热门',
    heat_year_DESC: '今年热门',
  };

  // Flat option maps (no optionGroups): Orbis's Discover channel selector reads
  // a filter dimension's flat `options` and forwards the selected keys to
  // latest({ filter }) / search({ filter }).
  const CATEGORY_OPTIONS = {
    all: '全部分类',
    '5': '同人志 · 全部',
    '1': '同人志 · 汉化',
    '12': '同人志 · 日语',
    '16': '同人志 · English',
    '6': '单行本 · 全部',
    '9': '单行本 · 汉化',
    '13': '单行本 · 日语',
    '17': '单行本 · English',
    '7': '杂志 & 短篇 · 全部',
    '10': '杂志 & 短篇 · 汉化',
    '14': '杂志 & 短篇 · 日语',
    '18': '杂志 & 短篇 · English',
    '2': 'CG 画集',
    '37': 'AI 图集',
    '22': '3D 漫画',
    '3': 'Cosplay',
  };

  // Upstream favourite-ranking periods: day / week / month / year.
  // "本周收藏排行" is the plugin's default Discover feed.
  const RANK_OPTIONS = {
    week: '本周收藏排行',
    month: '本月收藏排行',
    year: '今年收藏排行',
    day: '今日收藏排行',
    latest: '最新更新',
  };
  const RANK_TYPES = { day: 'day', week: 'week', month: 'month', year: 'year' };

  // ---------- generic helpers ----------

  function clean(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  async function safeSelect(html, selector) {
    try {
      const nodes = await host.html.select(html, selector);
      return Array.isArray(nodes) ? nodes : [];
    } catch {
      return [];
    }
  }

  async function safeFirst(html, selector) {
    try {
      return (await host.html.first(html, selector)) || null;
    } catch {
      return null;
    }
  }

  function assertPage(value) {
    const page = value === undefined || value === null ? 1 : value;
    if (!Number.isSafeInteger(page) || page < 1) {
      throw host.error('BAD_INPUT', '页码必须从 1 开始');
    }
    return page;
  }

  function assertAid(value) {
    const raw = String(value == null ? '' : value).trim();
    const m = /^(\d{1,12})(?:$|[:#-])/.exec(raw);
    if (!m) throw host.error('BAD_INPUT', '缺少有效的作品标识');
    return m[1];
  }

  function resolveBase(input) {
    const settings = (input && input.settings) || {};
    const line = String(settings.line || '').trim();
    if (line === 'mirror' || line === MIRROR_BASE) return MIRROR_BASE;
    if (line === 'main' || line === MAIN_BASE) return MAIN_BASE;
    const given = String((input && input.baseUrl) || settings.baseUrl || '').trim();
    if (given === MIRROR_BASE) return MIRROR_BASE;
    return MAIN_BASE;
  }

  function firstFilterValue(value) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (entry !== undefined && entry !== null && String(entry) !== '') return String(entry);
      }
      return '';
    }
    return value === undefined || value === null ? '' : String(value);
  }

  // Normalise protocol-relative / legacy http URLs to https and resolve site-relative paths.
  function fixUrl(raw, baseUrl) {
    let url = String(raw == null ? '' : raw).trim();
    if (!url) return '';
    if (/^\/\//.test(url)) return 'https://' + url.replace(/^\/+/, '');
    if (/^http:\/\//i.test(url)) url = 'https://' + url.slice(7);
    else if (/^https:\/\//i.test(url)) url = 'https://' + url.slice(8);
    else if (url.charAt(0) === '/') return String(baseUrl || MAIN_BASE).replace(/\/+$/, '') + '/' + url.replace(/^\/+/, '');
    else return '';
    return url;
  }

  // ---------- network ----------

  async function fetchText(url, baseUrl) {
    let res;
    try {
      res = await host.request({
        url,
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,zh-TW;q=0.8',
        },
      });
    } catch (err) {
      if (err && typeof err.code === 'string') throw err;
      throw host.error('NETWORK_ERROR', '无法连接来源站点，请检查网络后重试');
    }
    const status = res && typeof res.status === 'number' ? res.status : 0;
    const headers = (res && res.headers) || {};
    const body = res && typeof res.body === 'string' ? res.body : '';

    if (status === 404 || status === 410) throw host.error('NOT_FOUND', '作品或页面不存在');
    if (status === 401) throw host.error('AUTH_REQUIRED', '该页面需要登录后访问');
    if (status === 403) {
      throw host.error('ACCESS_DENIED', '来源站点拒绝访问，请稍后重试或完成站点验证', { verifyUrl: baseUrl + '/' });
    }
    if (status === 429) {
      const raw = headers['retry-after'];
      const seconds = raw && /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
      const retryAfterMs = Number.isSafeInteger(seconds * 1000) && seconds > 0 ? Math.min(seconds * 1000, 3600000) : 5000;
      throw host.error('RATE_LIMITED', '请求过于频繁，请稍后重试', { retryAfterMs });
    }
    if (status === 503 && /challenge|Just a moment|cf-browser-verification|人機驗證|人机验证/i.test(body)) {
      throw host.error('CAPTCHA_REQUIRED', '站点要求完成人机验证', { verifyUrl: baseUrl + '/' });
    }
    if (status < 200 || status >= 300) throw host.error('HTTP_ERROR', '来源响应异常（HTTP ' + status + '）');
    if (!body.trim()) throw host.error('PARSE_ERROR', '来源返回了空页面');
    return body;
  }

  // ---------- listing / pagination ----------

  async function parseListing(html, baseUrl) {
    const items = [];
    const seen = new Set();
    const desktopNodes = await safeSelect(html, '.gallary_item');
    // The upstream site serves three list templates:
    //   desktop:      li.gallary_item > .pic_box img + .title a + .info_col
    //   mobile:       #classify_container li.cate-N > a.ImgA(img, span) / a.txtA + span.info
    //   mobile rank:  .itemBox > .itemImg a(img) + .itemTxt a.title + .pd/.date
    let mode = 'desktop';
    let nodes = desktopNodes;
    if (!nodes.length) {
      const mobileNodes = await safeSelect(html, '#classify_container li');
      if (mobileNodes.length) {
        mode = 'mobile';
        nodes = mobileNodes;
      } else {
        const rankNodes = await safeSelect(html, '.itemBox');
        if (rankNodes.length) {
          mode = 'mobileRank';
          nodes = rankNodes;
        }
      }
    }
    for (const node of nodes) {
      const inner = node.html || node.outerHtml || '';
      let link;
      let title = '';
      let img;
      let infoNode;
      if (mode === 'mobile') {
        link = (await safeFirst(inner, '.ImgA')) || (await safeFirst(inner, 'a'));
        img = (await safeFirst(inner, '.ImgA img')) || (await safeFirst(inner, 'img'));
        const txtA = await safeFirst(inner, '.txtA');
        const caption = await safeFirst(inner, '.ImgA span');
        title = clean(txtA && txtA.text) || clean(caption && caption.text);
        infoNode = await safeFirst(inner, '.info');
      } else if (mode === 'mobileRank') {
        const titleLink = (await safeFirst(inner, '.itemTxt a.title')) || (await safeFirst(inner, '.title'));
        link = titleLink || (await safeFirst(inner, '.itemImg a')) || (await safeFirst(inner, 'a'));
        img = (await safeFirst(inner, '.itemImg img')) || (await safeFirst(inner, 'img'));
        title = clean(titleLink && titleLink.text);
        infoNode = (await safeFirst(inner, '.itemTxt')) || (await safeFirst(inner, '.info'));
      } else {
        link = (await safeFirst(inner, '.title a')) || (await safeFirst(inner, '.pic_box a')) || (await safeFirst(inner, 'a'));
        img = (await safeFirst(inner, '.pic_box img')) || (await safeFirst(inner, 'img'));
        title = link ? clean(link.text) || clean(link.attrs && link.attrs.title) : '';
        infoNode = await safeFirst(inner, '.info_col');
      }
      if (!link) continue;
      const href = String((link.attrs && link.attrs.href) || '');
      const m = /-aid-(\d+)/.exec(href);
      if (!m) continue;
      const aid = m[1];
      if (seen.has(aid)) continue;
      if (!title) title = clean(link.attrs && link.attrs.title);
      if (!title && img) title = clean(img.attrs && img.attrs.alt);
      if (!title) continue;
      seen.add(aid);

      const item = {
        id: aid,
        title,
        url: baseUrl + '/photos-index-aid-' + aid + '.html',
        sourceName: SITE_NAME,
        chapterCount: 1,
      };
      const src = img && img.attrs ? (img.attrs['data-original'] || img.attrs['data-src'] || img.attrs.src || '') : '';
      const cover = fixUrl(src, baseUrl);
      if (cover) item.cover = { url: cover };

      const info = clean(infoNode && infoNode.text);
      const meta = {};
      const pm = /(\d[\d,]*)\s*[張张]\s*[圖图]\s*片/.exec(info)
        || /共\s*(\d[\d,]*)\s*[張张]/.exec(info)
        || /(\d[\d,]*)\s*P(?:\s|,|$)/i.exec(info);
      if (pm) {
        const count = parseInt(pm[1].replace(/,/g, ''), 10);
        if (Number.isSafeInteger(count) && count > 0) meta.pageCount = count;
      }
      if (mode === 'mobileRank') {
        const fav = /(\d[\d,]*)\s*收藏/.exec(info);
        if (fav) {
          const n = parseInt(fav[1].replace(/,/g, ''), 10);
          if (Number.isSafeInteger(n)) meta.favorites = n;
        }
        for (const pd of await safeSelect(inner, '.pd')) {
          const t = clean(pd.text);
          if (!t || t.length > 64) continue;
          if (t.indexOf('收藏') !== -1 || /[張张]/.test(t) || t.indexOf('共') === 0) continue;
          meta.category = t;
          break;
        }
      }
      const dm = /(\d{4}-\d{2}-\d{2})/.exec(info);
      if (dm) item.lastUpdate = dm[1];
      if (Object.keys(meta).length) item.metadata = meta;
      items.push(item);
    }
    return items;
  }

  async function nextPageFromHtml(html, page) {
    const next = page + 1;
    let pager = await safeFirst(html, '.paginator');
    if (!pager) pager = await safeFirst(html, '.block-pagination .page');
    if (!pager) pager = await safeFirst(html, '.page');
    if (!pager) return null;
    const raw = String(pager.html || pager.outerHtml || '');
    if (!raw) return null;
    const normalized = raw.replace(/&amp;/g, '&');
    if (normalized.indexOf('index-page-' + next) !== -1) return next;
    if (normalized.indexOf('ranking-page-' + next) !== -1) return next;
    const numbered = new RegExp('[?&]p=' + next + '(?:[&#"\']|$)');
    if (numbered.test(normalized)) return next;
    return null;
  }

  function listingUrl(baseUrl, kind, page, value) {
    if (kind === 'albums') {
      return page === 1 ? baseUrl + '/albums.html' : baseUrl + '/albums-index-page-' + page + '.html';
    }
    const enc = encodeURIComponent(value);
    if (kind === 'cate') {
      return page === 1
        ? baseUrl + '/albums-index-cate-' + value + '.html'
        : baseUrl + '/albums-index-page-' + page + '-cate-' + value + '.html';
    }
    if (kind === 'tag') {
      return page === 1
        ? baseUrl + '/albums-index-tag-' + enc + '.html'
        : baseUrl + '/albums-index-page-' + page + '-tag-' + enc + '.html';
    }
    return baseUrl + '/albums.html';
  }

  function rankingUrl(baseUrl, rankKey, page) {
    const type = RANK_TYPES[rankKey] || 'week';
    if (page === 1) return baseUrl + '/albums-favorite_ranking-type-' + type + '-cate.html';
    return baseUrl + '/albums-favorite_ranking-page-' + page + '-type-' + type + '.html';
  }

  // Resolve the Discover feed / category channel into an upstream list URL.
  //   - category channel (category / legacy cate, not "all") -> category list
  //   - rank channel (rank) -> favourite ranking for day/week/month/year,
  //     or the latest-updates list for "latest"
  //   - nothing selected -> weekly favourite ranking (the requested default)
  function discoverListUrl(baseUrl, filter, settings, page) {
    const values = filter && typeof filter === 'object' ? filter : {};
    const category = firstFilterValue(values.category !== undefined ? values.category : values.cate);
    if (category && category !== 'all') {
      if (!/^\d{1,6}$/.test(category)) throw host.error('BAD_INPUT', '无效的分类选项');
      return listingUrl(baseUrl, 'cate', page, category);
    }
    let rank = firstFilterValue(values.rank);
    if (!Object.prototype.hasOwnProperty.call(RANK_OPTIONS, rank)) {
      const fallback = String((settings && settings.discover) || '').trim();
      rank = Object.prototype.hasOwnProperty.call(RANK_OPTIONS, fallback) ? fallback : 'week';
    }
    if (rank === 'latest') return listingUrl(baseUrl, 'albums', page);
    return rankingUrl(baseUrl, rank, page);
  }

  // ---------- detail ----------

  function extractAuthors(title, uploader) {
    const authors = [];
    const lead = /^\s*((?:\[[^\]]*\]\s*)+)/.exec(title);
    if (lead) {
      const re = /\[([^\]]+)\]/g;
      let m;
      while ((m = re.exec(lead[1]))) {
        const name = clean(m[1]);
        if (!name) continue;
        if (/^(DL版|DL|中国翻訳|中国翻译|漢化|汉化|無修正|无修正|全彩|中文|繁體|繁体|English|AI|AI生成|AI翻譯|AI翻译|同人誌|同人志)$/i.test(name)) continue;
        if (!authors.includes(name)) authors.push(name);
      }
    }
    if (!authors.length && uploader) authors.push(uploader);
    return authors.slice(0, 4);
  }

  function collectTags(anchors) {
    const tags = [];
    for (const anchor of anchors) {
      const text = clean((anchor.attrs && (anchor.attrs['data-tag'] || anchor.attrs.title)) || anchor.text);
      if (!text || text.length > 64 || tags.includes(text)) continue;
      tags.push(text);
      if (tags.length >= MAX_TAGS) break;
    }
    return tags;
  }

  function buildDetail(aid, baseUrl, fields) {
    const detail = {
      id: aid,
      title: fields.title,
      url: baseUrl + '/photos-index-aid-' + aid + '.html',
      description: fields.description || '',
      authors: extractAuthors(fields.title, fields.uploader || ''),
      sourceName: SITE_NAME,
      chapterCount: 1,
    };
    if (fields.cover) detail.cover = { url: fields.cover };
    if (fields.tags && fields.tags.length) {
      detail.tags = fields.tags;
      const tagIds = {};
      for (const tag of fields.tags) tagIds[tag] = tag;
      detail.tagIds = tagIds;
    }
    const metadata = {};
    if (fields.category) metadata.category = fields.category;
    if (fields.pageCount > 0) metadata.pageCount = fields.pageCount;
    if (fields.uploader) metadata.uploader = fields.uploader;
    if (fields.uploaderId) metadata.uploaderId = fields.uploaderId;
    if (fields.libraryId) metadata.libraryId = fields.libraryId;
    if (fields.favorites > 0) metadata.favorites = fields.favorites;
    if (Object.keys(metadata).length) detail.metadata = metadata;
    return detail;
  }

  // Desktop template: .asTB / .uwconn labels, .tagshow, .uwthumb img, .uwuinfo.
  async function parseDesktopDetail(html, aid, baseUrl) {
    const heading = (await safeFirst(html, '#bodywrap h2')) || (await safeFirst(html, '.userwrap h2')) || (await safeFirst(html, 'h2'));
    const title = clean(heading && heading.text);
    if (!title) throw host.error('PARSE_ERROR', '无法解析作品标题，站点页面结构可能已变化');

    let category = '';
    let pageCount = 0;
    let favorites = 0;
    let libraryId = '';
    for (const label of await safeSelect(html, '.uwconn label')) {
      const text = clean(label.text);
      if (!text) continue;
      if (/^(分類|分类)\s*[:：]/.test(text)) category = text.replace(/^(分類|分类)\s*[:：]\s*/, '').trim();
      else if (/^(頁數|页数)\s*[:：]/.test(text)) pageCount = parseInt(text.replace(/[^\d]/g, ''), 10) || 0;
      else if (/^(收藏)\s*[:：]/.test(text)) favorites = parseInt(text.replace(/[^\d]/g, ''), 10) || 0;
      else if (/^(編號|编号)\s*[:：]/.test(text)) libraryId = text.replace(/^(編號|编号)\s*[:：]\s*/, '').trim();
    }
    if (!libraryId) libraryId = 'wnacg' + aid;

    let uploader = '';
    let uploaderId = '';
    for (const anchor of await safeSelect(html, '.uwuinfo a')) {
      const href = String((anchor.attrs && anchor.attrs.href) || '');
      const m = /albums-user-uid-(\d+)/.exec(href);
      if (!m) continue;
      uploaderId = m[1];
      const p = await safeFirst(anchor.html || anchor.outerHtml || '', 'p');
      uploader = clean(p && p.text) || clean(anchor.text);
      break;
    }
    if (!uploader) {
      const p = await safeFirst(html, '.uwuinfo p');
      uploader = clean(p && p.text);
    }

    const tags = collectTags(await safeSelect(html, '.tagshow'));

    let description = '';
    for (const p of await safeSelect(html, '.uwconn p')) {
      const text = clean(p.text);
      if (/^(簡介|简介)\s*[:：]/.test(text)) {
        description = text.replace(/^(簡介|简介)\s*[:：]\s*/, '').trim();
        break;
      }
    }

    const img = (await safeFirst(html, '.uwthumb img')) || (await safeFirst(html, '.asTB img'));
    const coverSrc = img && img.attrs ? (img.attrs['data-original'] || img.attrs.src || '') : '';
    return buildDetail(aid, baseUrl, {
      title,
      cover: fixUrl(coverSrc, baseUrl),
      description,
      tags,
      category,
      pageCount,
      favorites,
      uploader,
      uploaderId,
      libraryId,
    });
  }

  // Mobile template: .Introduct_Sub + .sub_r summary, .dv-tag tags, .dv-desc-text description.
  async function parseMobileDetail(html, aid, baseUrl) {
    const root = await safeFirst(html, '.sub_r');
    const coverImg = (await safeFirst(html, '#Cover img')) || (await safeFirst(html, '.Introduct_Sub img'));
    const titleNode = root ? await safeFirst(root.html || root.outerHtml || '', 'div') : null;
    let title = clean(titleNode && titleNode.text);
    if (!title && coverImg && coverImg.attrs) title = clean(coverImg.attrs.title);
    if (!title) {
      const heading = await safeFirst(html, '.Title');
      title = clean(heading && heading.text);
    }
    if (!title) throw host.error('PARSE_ERROR', '无法解析作品标题，站点页面结构可能已变化');

    let uploader = '';
    let uploaderId = '';
    const uploaderNode = await safeFirst(html, '.sub_r a.introName');
    if (uploaderNode) {
      uploader = clean(uploaderNode.text);
      const m = /albums-user-uid-(\d+)/.exec(String((uploaderNode.attrs && uploaderNode.attrs.href) || ''));
      if (m) uploaderId = m[1];
    }
    if (!uploaderId) {
      for (const anchor of await safeSelect(html, '.sub_r a')) {
        const m = /albums-user-uid-(\d+)/.exec(String((anchor.attrs && anchor.attrs.href) || ''));
        if (!m) continue;
        uploaderId = m[1];
        if (!uploader) uploader = clean(anchor.text);
        break;
      }
    }

    let category = '';
    for (const anchor of await safeSelect(html, '.sub_r a.pd')) {
      const href = String((anchor.attrs && anchor.attrs.href) || '');
      const text = clean(anchor.text);
      if (text && href.indexOf('albums-index-cate-') !== -1) {
        category = text;
        break;
      }
    }

    let pageCount = 0;
    let favorites = 0;
    const dateNode = await safeFirst(html, '.sub_r span.date');
    const dateText = clean(dateNode && dateNode.text);
    const pageMatch = /(\d[\d,]*)\s*P\b/i.exec(dateText);
    if (pageMatch) pageCount = parseInt(pageMatch[1].replace(/,/g, ''), 10) || 0;
    const favMatch = /(?:收藏|收藏數|收藏数)\s*[:：]?\s*(\d[\d,]*)/.exec(dateText);
    if (favMatch) favorites = parseInt(favMatch[1].replace(/,/g, ''), 10) || 0;

    const tags = collectTags(await safeSelect(html, '.dv-tag'));

    let description = '';
    const descNode = await safeFirst(html, '.dv-desc-text');
    if (descNode) {
      const text = clean(descNode.text);
      if (text && !/^(暫無簡介|暂无简介)$/.test(text)) description = text;
    }

    const coverSrc = coverImg && coverImg.attrs ? (coverImg.attrs['data-src'] || coverImg.attrs.src || '') : '';
    return buildDetail(aid, baseUrl, {
      title,
      cover: fixUrl(coverSrc, baseUrl),
      description,
      tags,
      category,
      pageCount,
      favorites,
      uploader,
      uploaderId,
      libraryId: 'wnacg' + aid,
    });
  }

  async function parseDetail(html, aid, baseUrl) {
    const mobileRoot = await safeFirst(html, '.sub_r');
    if (mobileRoot) return await parseMobileDetail(html, aid, baseUrl);
    return await parseDesktopDetail(html, aid, baseUrl);
  }

  // ---------- reader page list (photos-item-aid-*.html) ----------

  function fnv32(text) {
    let hash = 2166136261 >>> 0;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return hash >>> 0;
  }

  function hex8(value) {
    return (value >>> 0).toString(16).padStart(8, '0');
  }

  function normalizedHost(baseUrl) {
    return String(baseUrl)
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .replace(/:\d+$/, '')
      .toLowerCase()
      .replace(/\.+$/, '')
      .replace(/^www\./, '');
  }

  const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  // Binary-safe base64 decode (host.crypto.base64Decode is UTF-8 text oriented, not byte safe).
  function base64ToBytes(input) {
    const text = String(input || '').replace(/[^A-Za-z0-9+/=]/g, '');
    const out = [];
    for (let i = 0; i < text.length; i += 4) {
      const c0 = B64_ALPHABET.indexOf(text.charAt(i));
      const c1 = B64_ALPHABET.indexOf(text.charAt(i + 1));
      if (c0 < 0 || c1 < 0) break;
      const ch2 = text.charAt(i + 2);
      const ch3 = text.charAt(i + 3);
      const c2 = ch2 === '=' || ch2 === '' ? -1 : B64_ALPHABET.indexOf(ch2);
      const c3 = ch3 === '=' || ch3 === '' ? -1 : B64_ALPHABET.indexOf(ch3);
      out.push(((c0 << 2) | (c1 >> 4)) & 255);
      if (c2 >= 0) {
        out.push((((c1 & 15) << 4) | (c2 >> 2)) & 255);
        if (c3 >= 0) out.push((((c2 & 3) << 6) | c3) & 255);
      }
    }
    return out;
  }

  function utf8Decode(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length;) {
      const b = bytes[i];
      if (b < 0x80) {
        out += String.fromCharCode(b);
        i += 1;
      } else if (b >= 0xC2 && b <= 0xDF && i + 1 < bytes.length) {
        out += String.fromCharCode(((b & 0x1F) << 6) | (bytes[i + 1] & 0x3F));
        i += 2;
      } else if (b >= 0xE0 && b <= 0xEF && i + 2 < bytes.length) {
        out += String.fromCharCode(((b & 0x0F) << 12) | ((bytes[i + 1] & 0x3F) << 6) | (bytes[i + 2] & 0x3F));
        i += 3;
      } else if (b >= 0xF0 && b <= 0xF4 && i + 3 < bytes.length) {
        const cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3F) << 12) | ((bytes[i + 2] & 0x3F) << 6) | (bytes[i + 3] & 0x3F);
        const v = cp - 0x10000;
        out += String.fromCharCode(0xD800 + (v >> 10), 0xDC00 + (v & 0x3FF));
        i += 4;
      } else {
        out += '\uFFFD';
        i += 1;
      }
    }
    return out;
  }

  // xorshift32 keystream XOR, identical to the site's public reader script.
  function decodePagePath(b64, k1, idx) {
    const bytes = base64ToBytes(b64);
    let x = (k1 ^ (Math.imul(idx | 0, 2654435761) >>> 0)) >>> 0;
    if (x === 0) x = 0x9E3779B9;
    for (let j = 0; j < bytes.length; j++) {
      x = (x ^ ((x << 13) >>> 0)) >>> 0;
      x = (x ^ (x >>> 17)) >>> 0;
      x = (x ^ ((x << 5) >>> 0)) >>> 0;
      bytes[j] = (bytes[j] ^ (x & 255)) & 255;
    }
    return utf8Decode(bytes);
  }

  function extractInitData(html) {
    let at = html.indexOf('mReader.initData(');
    if (at < 0) at = html.indexOf('initData(');
    if (at < 0) return null;
    const start = html.indexOf('{', at);
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < html.length; i++) {
      const ch = html.charAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(start, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }

  function buildPageUrls(data, baseUrl) {
    const urls = [];
    const rawPages = Array.isArray(data.page_url) ? data.page_url : [];
    for (const raw of rawPages) {
      const fixed = fixUrl(raw, baseUrl);
      if (fixed) urls.push(fixed);
    }
    const encrypted = Array.isArray(data.p_enc) ? data.p_enc : [];
    if (encrypted.length) {
      const ownHost = normalizedHost(baseUrl);
      const candidates = [];
      for (const candidate of [ownHost, 'wnacg.com', 'wnacg.ru']) {
        if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
      }
      const signature = String(data.h_sig || '');
      let k1 = null;
      for (const candidate of candidates) {
        if (hex8(fnv32(candidate + '|' + SALT_B)) === signature) {
          k1 = fnv32(candidate + '|' + SALT_A);
          break;
        }
      }
      if (k1 === null) {
        throw host.error('SOURCE_ERROR', '图片清单的签名校验失败，站点可能已更新解析规则');
      }
      const hostMap = Array.isArray(data.h_map) ? data.h_map : [];
      const baseLen = urls.length;
      for (let j = 0; j < encrypted.length; j++) {
        const pair = encrypted[j];
        if (!Array.isArray(pair) || typeof pair[1] !== 'string') continue;
        const hostIndex = pair[0] | 0;
        const prefix = fixUrl(hostMap[hostIndex], baseUrl);
        if (!prefix) continue;
        let path = '';
        try {
          path = decodePagePath(pair[1], k1, baseLen + j);
        } catch {
          path = '';
        }
        if (!path) continue;
        const full = prefix.replace(/\/+$/, '') + (path.charAt(0) === '/' ? path : '/' + path);
        const fixed = fixUrl(full, baseUrl);
        if (fixed) urls.push(fixed);
      }
    }
    return urls;
  }

  // ---------- public plugin surface ----------

  return {
    async settings() {
      return {
        items: [{
          key: 'line',
          title: '线路',
          description: '选择主站或镜像站点；切换后重新进入发现页即可生效',
          type: 'radio',
          role: 'line',
          defaultValue: 'main',
          options: {
            main: '主站 www.wnacg.com',
            mirror: '镜像 www.wnacg.ru',
          },
        }],
      };
    },

    async filters() {
      return {
        items: {
          category: { title: '分类', default: 'all', options: CATEGORY_OPTIONS },
          rank: { title: '榜单', default: 'week', options: RANK_OPTIONS },
        },
      };
    },

    async latest(input = {}) {
      const baseUrl = resolveBase(input);
      const current = assertPage(input.page);
      const url = discoverListUrl(baseUrl, input.filter, input.settings, current);
      const html = await fetchText(url, baseUrl);
      return { items: await parseListing(html, baseUrl), nextPage: await nextPageFromHtml(html, current) };
    },

    async search(input = {}) {
      const { query = '', page, filter = {}, field, tagId, settings } = input;
      const baseUrl = resolveBase(input);
      const current = assertPage(page);
      const q = typeof query === 'string' ? query.trim() : '';
      const values = filter && typeof filter === 'object' ? filter : {};
      const sort = firstFilterValue(values.sort);

      let url;
      if (tagId || (field === 'tag' && q)) {
        const tag = String(tagId || q).trim();
        if (!tag) throw host.error('BAD_INPUT', '缺少标签名称');
        url = listingUrl(baseUrl, 'tag', current, tag);
      } else if (!q) {
        url = discoverListUrl(baseUrl, values, settings, current);
      } else {
        url = baseUrl + '/search/?q=' + encodeURIComponent(q) + '&p=' + current;
        if (sort && Object.prototype.hasOwnProperty.call(SORTS, sort)) {
          url += '&s=' + encodeURIComponent(sort);
        }
      }

      const html = await fetchText(url, baseUrl);
      return { items: await parseListing(html, baseUrl), nextPage: await nextPageFromHtml(html, current) };
    },

    async detail({ itemId, settings }) {
      const baseUrl = resolveBase({ settings });
      const aid = assertAid(itemId);
      const html = await fetchText(baseUrl + '/photos-index-aid-' + aid + '.html', baseUrl);
      return await parseDetail(html, aid, baseUrl);
    },

    async chapters({ itemId, page, settings }) {
      const aid = assertAid(itemId);
      const current = assertPage(page);
      if (current > 1) return { items: [], nextPage: null };
      return { items: [{ id: aid, title: '全一话', chapterCount: 1 }], nextPage: null };
    },

    async read({ itemId, chapterId, settings }) {
      const baseUrl = resolveBase({ settings });
      const aid = assertAid(itemId || chapterId);
      const html = await fetchText(baseUrl + '/photos-item-aid-' + aid + '.html', baseUrl);
      const data = extractInitData(html);
      if (!data) throw host.error('PARSE_ERROR', '无法解析章节图片清单，站点页面结构可能已变化');
      const urls = buildPageUrls(data, baseUrl);
      if (!urls.length) throw host.error('PARSE_ERROR', '章节没有可读的图片');

      const ua = host.runtime && host.runtime.userAgent ? String(host.runtime.userAgent) : FALLBACK_UA;
      return {
        kind: 'manga',
        pages: urls.map((url) => ({
          url,
          headers: { Referer: baseUrl + '/', 'User-Agent': ua },
        })),
      };
    },

    async related({ itemId, page, settings }) {
      const baseUrl = resolveBase({ settings });
      const aid = assertAid(itemId);
      const current = assertPage(page);
      if (current > 1) return { items: [], nextPage: null };
      const html = await fetchText(baseUrl + '/photos-index-aid-' + aid + '.html', baseUrl);
      const items = [];
      const seen = new Set([aid]);
      let nodes = await safeSelect(html, '.ar_item');
      if (!nodes.length) nodes = await safeSelect(html, '.dv-rec-item');
      for (const node of nodes) {
        const href = String((node.attrs && node.attrs.href) || '');
        const m = /-aid-(\d+)/.exec(href);
        if (!m || seen.has(m[1])) continue;
        const inner = node.html || node.outerHtml || '';
        let titleNode = await safeFirst(inner, '.ar_title');
        if (!titleNode) titleNode = await safeFirst(inner, '.dv-rec-title');
        let img = await safeFirst(inner, '.ar_cover img');
        if (!img) img = await safeFirst(inner, '.dv-rec-cover img');
        let title = clean(node.attrs && node.attrs.title) || clean(titleNode && titleNode.text);
        if (!title && img) title = clean(img.attrs && img.attrs.alt);
        if (!title) continue;
        seen.add(m[1]);
        const src = img && img.attrs ? (img.attrs['data-original'] || img.attrs['data-src'] || img.attrs.src || '') : '';
        const item = {
          id: m[1],
          title,
          url: baseUrl + '/photos-index-aid-' + m[1] + '.html',
          sourceName: SITE_NAME,
          chapterCount: 1,
        };
        const cover = fixUrl(src, baseUrl);
        if (cover) item.cover = { url: cover };
        items.push(item);
        if (items.length >= 24) break;
      }
      return { items, nextPage: null };
    },
  };
}
