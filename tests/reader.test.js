'use strict';
// 用应用本身的请求、观察器和阅读逻辑，控制网络回包顺序、视口事件和计时器。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../jmshelf/webapp/static/app.js'), 'utf8');
const tick = () => new Promise((ok) => setImmediate(ok));
const reply = (status, data) => ({ status, ok: status === 200, json: async () => data, blob: async () => data });
const abort = { name: 'AbortError' };
const chapter = { jmId: 100, page: 1, pages: Array.from({ length: 40 }, () => [0, 100, 120]) };

function browser(fetch) {
  const urls = new Map(), timers = new Map(), observers = [];
  let id = 0;
  const env = { urls, timers, observers, fetch };
  class Element {
    constructor() {
      this.nodeType = 1;
      this.children = [];
      this.dataset = {};
      this.style = {};
      this.events = {};
      this.classList = { add() {}, remove() {} };
      this.isConnected = true;
      this.naturalWidth = 100;
      this.naturalHeight = 120;
    }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute(k, v) { if (k === 'data-n') this.dataset.n = String(v); else this[k] = v; }
    removeAttribute(k) { delete this[k]; }
    addEventListener(k, fn) { this.events[k] = fn; }
    removeEventListener(k) { delete this.events[k]; }
    querySelectorAll() { return this.children; }
    scrollIntoView() {}
    getContext() { return { drawImage() {} }; }
    async decode() {
      if (env.decode) return env.decode(this);
      if (urls.get(this.src).bad) throw new Error('img.decode');
    }
  }
  class Observer {
    constructor(cb) { this.cb = cb; this.nodes = new Set(); observers.push(this); }
    observe(node) { this.nodes.add(node); }
    unobserve(node) { this.nodes.delete(node); }
    disconnect() { this.nodes.clear(); }
    fire(target, isIntersecting = true) { this.cb([{ target, isIntersecting }]); }
  }
  const app = new Element();
  const document = Object.assign(new Element(), {
    body: new Element(), getElementById: () => app, createElement: () => new Element(),
    elementFromPoint: () => ({ closest: () => env.visible }), querySelectorAll: () => [],
  });
  const window = Object.assign(new Element(), { Telegram: { WebApp: { initData: 'test' } }, scrollTo() {} });
  const context = {
    document, window, location: { hash: '#/r/101' }, history: { replaceState() {} }, innerWidth: 400, innerHeight: 700,
    AbortController, DOMException, IntersectionObserver: Observer,
    MutationObserver: class { constructor(fn) { env.mutation = fn; } observe() {} },
    URL: {
      createObjectURL(blob) { const url = 'blob:' + ++id; urls.set(url, blob); return url; },
      revokeObjectURL(url) { assert.ok(urls.delete(url)); },
    },
    setTimeout(fn, ms) { timers.set(++id, { fn, ms }); return id; },
    clearTimeout(n) { timers.delete(n); },
    requestAnimationFrame(fn) { env.frame = fn; return 1; },
    cancelAnimationFrame() { env.frame = null; },
    fetch: (...args) => env.fetch(...args),
    async createImageBitmap(blob) {
      if (blob.bad) throw new Error('createImageBitmap');
      return { width: 100, height: 120, close() {} };
    },
    strips: () => [],
    makeScrubber(opts) { env.seek = opts.onSeek; return { el: new Element(), show() {}, set() {} }; },
  };
  // 只替换自动启动这一行，无需给正式页面增加测试接口。
  vm.runInNewContext(source.replace('  boot();',
    '  globalThis.ui = { S, api, request, coverImage, covers, pageLoader, readPosition, renderReader, render };'), context);
  const ui = context.ui;
  ui.S.token = 'old';
  ui.S.user = { readMode: 'page' };
  return Object.assign(env, ui, { app, window, document });
}

test('并发 401 与晚到的旧 401 共用一次登录', async () => {
  let logins = 0, release;
  const env = browser(async (url, opts) => {
    if (url === '/api/auth') {
      logins++;
      await tick();
      return reply(200, { token: 'new', user: {} });
    }
    if (opts.headers.Authorization === 'Bearer new') return reply(200, { ok: true });
    if (url === '/late') await new Promise((ok) => { release = ok; });
    return reply(401);
  });
  const late = env.api('/late');
  const results = await Promise.all(Array.from({ length: 20 }, () => env.api('/api/library')));
  release();
  assert.ok((await late).ok && results.every((r) => r.ok));
  assert.equal(logins, 1);
});

test('封面共用懒加载，加载成功后保留 URL，出错、移除或切换路由时释放', async () => {
  const calls = [];
  const env = browser(async (url, opts) => {
    if (url.startsWith('/api/')) return reply(200, chapter);
    calls.push({ url, opts });
    if (url === '/jmcover/200') return new Promise(() => {});
    return reply(200, {});
  });
  const observer = env.observers[0];
  const first = env.coverImage(100), second = env.coverImage(100);
  observer.fire(first, false);
  assert.equal(calls.length, 0);
  assert.equal(env.observers.length, 1);
  observer.fire(first);
  await tick();
  assert.equal(env.urls.size, 1);
  first.onload();
  assert.ok(env.urls.has(first.src) && !calls[0].opts.signal.aborted);
  assert.equal(env.covers.get(first).controller, null);
  assert.equal(first.onload, null);
  assert.equal(first.onerror, null);
  observer.fire(first);
  assert.equal(calls.length, 1);
  env.S.token = 'new';
  observer.fire(second);
  await tick();
  second.onerror();
  assert.ok(!env.covers.has(second) && env.urls.has(first.src));
  first.isConnected = false;
  env.mutation([{ removedNodes: [first] }]);
  assert.equal(env.urls.size, 0);
  assert.deepEqual(calls.map((x) => x.url), ['/jmcover/100', '/jmcover/100']);
  assert.deepEqual(calls.map((x) => x.opts.headers.Authorization), ['Bearer old', 'Bearer new']);
  const third = env.coverImage(200);
  observer.fire(third);
  third.isConnected = false;
  env.mutation([{ removedNodes: [third] }]);
  assert.ok(calls.at(-1).opts.signal.aborted);
  const fourth = env.coverImage(300);
  observer.fire(fourth);
  observer.fire(env.coverImage(200));
  await tick();
  fourth.onload();
  assert.equal(env.urls.size, 1);
  env.S.user.readMode = 'scroll';
  await env.render();
  assert.ok(calls.at(-1).opts.signal.aborted);
  assert.equal(env.covers.size + env.urls.size + observer.nodes.size, 0);
  env.S.cleanup();
});

for (const [num, type] of [[0, 'image/png'], [8, 'image/gif'], [8, 'image/webp']]) {
  test('解码失败后按原 URL 刷新一次，成功才缓存 ' + type, async () => {
    const calls = [];
    const env = browser(async (url, opts) => {
      calls.push({ url, opts });
      return reply(200, { bad: calls.length === 1, type });
    });
    const position = env.readPosition(3);
    const loader = env.pageLoader(101, [[num]], () => position);
    loader.prefetch(1);
    await tick();
    const pg = await loader.render(1);
    if (!num || type === 'image/gif') {
      assert.equal(env.urls.size, 1);
      assert.equal(env.urls.get(pg.node.src).type, type);
    }
    pg.free();
    assert.equal(pg.node.src, undefined);
    assert.equal(env.urls.size, 0);
    (await loader.render(1)).free();
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.url === '/img/101/1' && c.opts.headers['X-Read-Page'] === '3'));
    assert.equal(calls[0].opts.headers['X-Cache-Refresh'], undefined);
    assert.equal(calls[1].opts.headers['X-Cache-Refresh'], '1');
    assert.equal(calls[1].opts.cache, 'reload');
    assert.equal(env.urls.size, 0);
    loader.close();
  });
}

test('第二次解码仍失败可手动重试，坏 Blob 不会被复用', async () => {
  let count = 0;
  const env = browser(async () => reply(200, { bad: ++count <= 2 }));
  const loader = env.pageLoader(5, [[0]], () => env.readPosition(1));
  await assert.rejects(loader.render(1), /img.decode/);
  assert.equal(env.urls.size, 0);
  assert.equal(count, 2);
  (await loader.render(1)).free();
  assert.equal(count, 3);
  assert.equal(env.urls.size, 0);
});

test('解码中取消立即释放 URL，迟到的解码结果不会重复释放', async () => {
  let finish;
  const env = browser(async () => reply(200, { type: 'image/gif' }));
  env.decode = () => new Promise((ok) => { finish = ok; });
  const loader = env.pageLoader(5, [[0]], () => env.readPosition(1));
  const page = loader.render(1);
  await tick();
  assert.equal(env.urls.size, 1);
  loader.cancel(1);
  assert.equal(env.urls.size, 0);
  finish();
  await assert.rejects(page, abort);
});

test('取消后迟到的 401 不登录，旧 finally 不会删除同页新请求', async () => {
  const calls = [];
  const env = browser((url, opts) => new Promise((ok) => calls.push({ url, opts, ok })));
  const loader = env.pageLoader(5, [[0]], () => env.readPosition(1));
  const old = loader.render(1);
  loader.cancel(1);
  const current = loader.render(1);
  calls[0].ok(reply(401));
  await assert.rejects(old, abort);
  assert.equal(calls.length, 2);
  loader.close();
  assert.ok(calls.every(({ opts }) => opts.signal.aborted));
  calls[1].ok(reply(502));
  await assert.rejects(current, abort);
  assert.equal(env.timers.size, 0);
});

test('重试沿用发起时位置，退出立即取消等待中的定时器', async () => {
  const headers = [];
  const env = browser(async (_, opts) => { headers.push(opts.headers); return reply(503); });
  let view = env.readPosition(10);
  const loader = env.pageLoader(7, [[0]], () => view);
  const task = loader.render(1);
  await tick();
  view = env.readPosition(100);
  const [[id, timer]] = env.timers;
  env.timers.delete(id);
  timer.fn();
  await tick();
  assert.equal(headers.length, 2);
  assert.equal(headers[1]['X-Read-Page'], '10');
  assert.equal(headers[0]['X-Read-Seq'], headers[1]['X-Read-Seq']);
  assert.equal(env.timers.size, 1);
  loader.close();
  await assert.rejects(task, abort);
  assert.equal(env.timers.size, 0);
});

test('翻页的 3 页预取保持视口，跳远、切章和切换模式会中止旧请求', async () => {
  const requests = [];
  const env = browser(async (url, opts) => {
    requests.push({ url, ...opts });
    if (url.startsWith('/api/chapter/')) return reply(200, chapter);
    if (url.startsWith('/api/')) return reply(200, {});
    if (url === '/img/101/2' || url === '/img/101/20') return reply(200, {});
    return new Promise(() => {});
  });
  await env.renderReader(101, 2);
  await tick();
  const stage = env.app.children[0].children[0];
  const oldUrl = stage.children[0].src;
  assert.ok(env.urls.has(oldUrl));
  assert.deepEqual(requests.map((r) => r.url),
    ['/api/chapter/101', '/img/101/2', '/img/101/3', '/img/101/4', '/img/101/5']);
  const first = requests[0].headers;
  assert.ok(first['X-Reader-Id']);
  assert.ok(requests.every((r) => r.headers['X-Read-Seq'] === first['X-Read-Seq']
    && r.headers['X-Read-Page'] === '2' && r.headers['X-Reader-Id'] === first['X-Reader-Id']));
  env.seek(20);
  assert.ok(requests.slice(2, 5).every((r) => r.signal.aborted));
  await tick();
  assert.ok(!env.urls.has(oldUrl) && env.urls.has(stage.children[0].src));
  const seq = +requests[5].headers['X-Read-Seq'];
  assert.ok(seq > +first['X-Read-Seq']);
  assert.ok(requests.slice(5).every((r) => +r.headers['X-Read-Seq'] === seq && r.headers['X-Read-Page'] === '20'));
  const bottom = env.app.children[0].children[2];
  bottom.children[1].events.click();
  await tick();
  assert.equal(env.urls.size, 0);
  assert.ok(requests.slice(6, 9).every((r) => r.signal.aborted));
  const progress = requests.find((r) => r.url === '/api/progress');
  assert.ok(progress.keepalive && JSON.parse(progress.body).page === 20);
  assert.equal(+progress.headers['X-Read-Seq'], seq);
  assert.equal(progress.headers['X-Read-Page'], '20');
  const earlier = +requests.at(-1).headers['X-Read-Seq'];
  env.S.cleanup();
  await env.renderReader(102, 1);
  assert.ok(+requests.at(-1).headers['X-Read-Seq'] > earlier);
  assert.equal(requests.at(-1).headers['X-Reader-Id'], first['X-Reader-Id']);
  env.S.cleanup();
  assert.equal(env.timers.size, 0);
});

test('翻页失败后提示替换旧图，旧图和坏图的 URL 都已释放', async () => {
  const env = browser(async (url) => {
    if (url.startsWith('/api/')) return reply(200, chapter);
    return reply(200, { bad: url === '/img/101/2' });
  });
  await env.renderReader(101, 1);
  await tick();
  assert.equal(env.urls.size, 1);
  env.seek(2);
  await tick();
  assert.equal(env.urls.size, 0);
  env.S.cleanup();
});

test('滑动阅读时保留动图 URL，离开远区和退出阅读器分别释放', async () => {
  const env = browser(async (url) => reply(200, url.startsWith('/img/') ? { type: 'image/gif' } : chapter));
  env.S.user.readMode = 'scroll';
  await env.renderReader(101, 1);
  const [, near, far] = env.observers;
  const [first, second] = near.nodes;
  near.fire(first);
  near.fire(second);
  await tick();
  const url = first.children[0].src;
  assert.ok(env.urls.has(url) && env.urls.has(second.children[0].src));
  far.fire(first, false);
  assert.ok(!env.urls.has(url) && env.urls.has(second.children[0].src));
  env.S.cleanup();
  assert.equal(env.urls.size, 0);
});

test('滑动时离开远区即取消，同页可以重新进入，滚动和主动回跳都递增序号', async () => {
  const images = [];
  const env = browser(async (url, opts) => {
    if (url.startsWith('/api/')) return reply(200, chapter);
    images.push(opts);
    return new Promise(() => {});
  });
  env.S.user.readMode = 'scroll';
  await env.renderReader(101, 1);
  const [, near, far] = env.observers;
  const pages = [...near.nodes];
  near.fire(pages[2]);
  far.fire(pages[2], false);
  assert.ok(images[0].signal.aborted);
  env.visible = pages[28];
  env.window.events.scroll();
  env.frame();
  near.fire(pages[30]);
  env.seek(3);
  near.fire(pages[2]);
  assert.deepEqual(images.map((r) => +r.headers['X-Read-Page']), [1, 29, 3]);
  const seqs = images.map((r) => +r.headers['X-Read-Seq']);
  assert.ok(seqs[0] < seqs[1] && seqs[1] < seqs[2]);
  env.S.cleanup();
  assert.ok(images.every((r) => r.signal.aborted));
  assert.equal(near.nodes.size + far.nodes.size + env.timers.size, 0);
});

test('章节详情尚未返回就离开，不能用旧响应重建阅读器', async () => {
  let release, signal;
  const env = browser((url, opts) => {
    signal = opts.signal;
    return new Promise((ok) => { release = ok; });
  });
  const opening = env.renderReader(101, 1);
  env.S.cleanup();
  assert.ok(signal.aborted);
  release(reply(200, chapter));
  await assert.rejects(opening, abort);
  assert.equal(env.app.children.length, 0);
});

test('跳回上次保存的同一页，仍上报最新视口序号', async () => {
  const saves = [];
  const env = browser(async (url, opts) => {
    if (url === '/api/progress') saves.push(opts.headers);
    return reply(200, chapter);
  });
  env.S.user.readMode = 'scroll';
  await env.renderReader(101, 3);
  const [[id, timer]] = env.timers;
  env.timers.delete(id);
  timer.fn();
  env.seek(40);
  env.seek(3);
  env.S.cleanup();
  assert.deepEqual(saves.map((h) => h['X-Read-Page']), ['3', '3']);
  assert.ok(+saves[1]['X-Read-Seq'] > +saves[0]['X-Read-Seq']);
});
