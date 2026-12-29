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
    addEventListener(k, fn) {
      (this._listeners ||= {})[k] ||= new Set();
      this._listeners[k].add(fn);
      this.events[k] = (...a) => { for (const f of [...(this._listeners[k] || [])]) f(...a); };
    }
    removeEventListener(k, fn) {
      const set = this._listeners && this._listeners[k];
      if (!set) return;
      if (fn) set.delete(fn); else set.clear();
      if (!set.size) delete this.events[k];
    }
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


// ---- 多级导航返回栈与列表回到顶部按钮测试 ----
function appBrowser(fetch, { search = '', hash = '' } = {}) {
  const observers = [], scrollCalls = [];
  class Node {
    constructor(tag = 'div') {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.parentNode = null;
      this.children = [];
      this.dataset = {};
      this.style = { setProperty(k, v) { this[k] = v; } };
      this.events = {};
      this._listeners = {};
      this._attrs = {};
      this._classes = new Set();
      this._className = '';
      this.textContent = '';
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.isConnected = true;
      this.classList = {
        add: (...cs) => cs.forEach((c) => this._classes.add(c)),
        remove: (...cs) => cs.forEach((c) => this._classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !this._classes.has(c) : !!force;
          on ? this._classes.add(c) : this._classes.delete(c);
          return on;
        },
        contains: (c) => this._classes.has(c),
      };
    }
    get className() { return this._className; }
    set className(v) {
      this._className = String(v || '');
      this._classes = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    get childElementCount() { return this.children.filter((c) => c && c.nodeType === 1).length; }
    append(...items) {
      for (const it of items) {
        if (it && typeof it === 'object' && it.nodeType) {
          it.parentNode = this;
          this.children.push(it);
        } else if (it != null) {
          this.children.push(String(it));
          this.textContent += String(it);
        }
      }
    }
    replaceChildren(...items) {
      this.children = [];
      this.textContent = '';
      this.append(...items);
    }
    replaceWith(other) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) { other.parentNode = this.parentNode; this.parentNode.children[idx] = other; }
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
    setAttribute(k, v) {
      this._attrs[k] = String(v);
      if (k === 'data-n') this.dataset.n = String(v);
      else if (k === 'data-jm') this.dataset.jm = String(v);
      else this[k] = v;
    }
    getAttribute(k) { return this._attrs[k] ?? this[k] ?? null; }
    removeAttribute(k) { delete this._attrs[k]; delete this[k]; }
    addEventListener(k, fn) {
      (this._listeners[k] ||= new Set()).add(fn);
      this.events[k] = (...a) => { for (const f of [...(this._listeners[k] || [])]) f(...a); };
    }
    removeEventListener(k, fn) {
      const set = this._listeners[k];
      if (!set) return;
      if (fn) set.delete(fn); else set.clear();
      if (!set.size) delete this.events[k];
    }
    blur() {}
    focus() {}
    scrollIntoView() {}
    getBoundingClientRect() { return { top: 2000, height: 400 }; }
    matches(sel) {
      if (sel === 'a[href^="#/"]') return this.tagName === 'A' && String(this.getAttribute('href') || '').startsWith('#/');
      if (sel === 'button') return this.tagName === 'BUTTON';
      if (sel === 'input') return this.tagName === 'INPUT';
      if (sel === '.pg') return this._classes.has('pg');
      if (sel === '.pg.failed') return this._classes.has('pg') && this._classes.has('failed');
      if (sel && sel.startsWith('.') && !sel.slice(1).includes('.')) return this._classes.has(sel.slice(1));
      const m = /^\[data-jm="(\d+)"\]$/.exec(sel);
      if (m) return String(this.dataset.jm) === m[1];
      return false;
    }
    closest(sel) {
      for (let cur = this; cur; cur = cur.parentNode) {
        if (cur.matches && cur.matches(sel)) return cur;
      }
      return null;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c && c.nodeType === 1) {
            if (!sel || c.matches(sel)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    allText() {
      let s = '';
      for (const c of this.children) s += typeof c === 'string' ? c : (c.allText ? c.allText() : '');
      return s || this.textContent;
    }
  }

  class Observer {
    constructor(cb) { this.cb = cb; this.nodes = new Set(); observers.push(this); }
    observe(node) { this.nodes.add(node); }
    unobserve(node) { this.nodes.delete(node); }
    disconnect() { this.nodes.clear(); }
    fire(target, isIntersecting = true) { this.cb([{ target, isIntersecting }]); }
  }

  const app = new Node('div');
  const toastEl = new Node('div');
  const body = new Node('body');
  const document = Object.assign(new Node('document'), {
    body,
    visibilityState: 'visible',
    getElementById: (id) => (id === 'toast' ? toastEl : app),
    createElement: (tag) => new Node(tag),
    elementFromPoint: () => null,
    querySelectorAll: () => [],
  });

  const backButton = {
    isVisible: false,
    _cb: null,
    show() { this.isVisible = true; },
    hide() { this.isVisible = false; },
    onClick(fn) { this._cb = fn; },
    press() { assert.ok(this.isVisible, 'BackButton 未显示'); this._cb(); },
  };

  const location = { href: 'https://jm.test/' + search + hash, pathname: '/', search, hash };
  const histEntries = [{ state: null, url: location.href }];
  let histIdx = 0;
  const applyUrl = (url) => {
    const str = String(url);
    const hPos = str.indexOf('#');
    location.hash = hPos >= 0 ? str.slice(hPos) : '';
    location.href = 'https://jm.test' + location.pathname + location.search + location.hash;
  };
  const openedLinks = [], confirmPrompts = [];
  let confirmNext = true;
  const window = Object.assign(new Node('window'), {
    scrollY: 0,
    open(url) { openedLinks.push(url); },
    confirm(msg) { confirmPrompts.push(msg); return confirmNext; },
    Telegram: {
      WebApp: {
        initData: 'signed',
        colorScheme: 'dark',
        ready() {},
        expand() {},
        disableVerticalSwipes() {},
        setHeaderColor() {},
        setBackgroundColor() {},
        openTelegramLink(url) { openedLinks.push(url); },
        BackButton: backButton,
      },
    },
    scrollTo(x, y) {
      scrollCalls.push(typeof x === 'object' ? x : [x, y]);
      window.scrollY = typeof x === 'object' ? (x.top ?? 0) : (y ?? 0);
      if (window.events.scroll) window.events.scroll();
    },
  });
  const history = {
    scrollRestoration: 'auto',
    get state() { return histEntries[histIdx].state; },
    pushState(state, _, url) {
      applyUrl(url);
      histIdx++;
      histEntries.length = histIdx;
      histEntries[histIdx] = { state, url: location.href };
    },
    replaceState(state, _, url) {
      applyUrl(url);
      histEntries[histIdx] = { state, url: location.href };
    },
    back() {
      assert.ok(histIdx > 0, '浏览器历史已到底');
      histIdx--;
      const entry = histEntries[histIdx];
      applyUrl(entry.url);
      if (window.events.popstate) window.events.popstate({ state: entry.state });
    },
  };
  const storage = () => {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
  };
  const context = {
    document, window, location, history, localStorage: storage(), sessionStorage: storage(),
    innerWidth: 400, innerHeight: 700, AbortController, DOMException, IntersectionObserver: Observer,
    MutationObserver: class { observe() {} },
    URL: { createObjectURL: () => 'blob:1', revokeObjectURL() {} },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    fetch: (...a) => fetch(...a),
    createImageBitmap: async () => ({ width: 100, height: 120, close() {} }),
    strips: () => [],
    makeScrubber: () => ({ el: new Node('div'), show() {}, set() {}, pin() {} }),
  };

  vm.runInNewContext(source.replace('  boot();',
    '  globalThis.nav = { S, boot, pushRoute, replaceRoute, switchTab, goBack, toTopBtn };'), context);

  const clickLink = (node) => {
    let prevented = false, stopped = false;
    const ev = {
      target: node, button: 0,
      get defaultPrevented() { return prevented; },
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
    };
    if (node.events.click) node.events.click({ ...ev, currentTarget: node });
    if (!prevented && !stopped && app.events.click) app.events.click(ev);
  };
  const findButton = (label, root = app) =>
    root.querySelectorAll('button').find((b) => b.allText() === label);
  const findLink = (predicate, root = app) =>
    root.querySelectorAll().filter((n) => n.tagName === 'A').find(predicate);
  const setConfirm = (val) => { confirmNext = val; };

  return { ...context.nav, app, body, toastEl, window, location, history, backButton, observers, scrollCalls,
    openedLinks, confirmPrompts, setConfirm, clickLink, findButton, findLink };
}

const flush = async (n = 4) => { for (let i = 0; i < n; i++) await tick(); };

test('搜索关键词 a → 点作品 b → 点 b 的作者 → 逐级返回恢复 b 与 a（保留结果、滚动位置和收藏状态）', async () => {
  const apiCalls = [];
  let fav200 = false;
  const itemsA = Array.from({ length: 45 }, (_, i) => ({
    jmId: 200 + i, title: `作品A-${i + 1}`, author: '作者乙', fav: false, pick: 'none',
  }));
  const itemsAuthor = [
    { jmId: 200, title: '作品A-1', author: '作者乙', fav: true, pick: 'none' },
    { jmId: 501, title: '作者乙新作', author: '作者乙', fav: false, pick: 'none' },
  ];
  const env = appBrowser(async (url) => {
    apiCalls.push(url);
    if (url === '/api/auth') return reply(200, { token: 't', user: { id: 1, readMode: 'scroll' }, startParam: '' });
    if (url === '/api/library') return reply(200, { items: [], folders: [{ id: 1, name: '默认收藏夹', source: 'local', default: true, count: 0 }] });
    if (url.startsWith('/api/jm/search?q=a&')) {
      return reply(200, { mode: 'search', items: itemsA.map((x) => ({ ...x })), total: 45, page: 1, pages: 1 });
    }
    if (url.startsWith('/api/jm/search?q=%E4%BD%9C%E8%80%85%E4%B9%99&by=author')) {
      return reply(200, { mode: 'search', items: itemsAuthor.map((x) => ({ ...x })), total: 2, page: 1, pages: 1 });
    }
    if (url === '/api/favorite') { fav200 = true; return reply(200, { ok: true }); }
    if (url === '/api/album/200') {
      return reply(200, {
        jmId: 200, title: '作品A-1', authors: ['作者乙'], works: ['东方'], tags: ['纯爱'],
        pageCount: 24, offline: false, chapters: [{ photoId: 2001, sort: 1, title: '第1章', pages: 24, cached: 0 }],
        fav: fav200, folders: [{ id: 1, name: '默认收藏夹', source: 'local', default: true, count: fav200 ? 1 : 0, member: fav200 }],
        pick: 'none', pickLink: null, pickProgress: null, progress: null,
      });
    }
    if (url.startsWith('/jmcover/')) return reply(404, {});
    throw new Error('unexpected ' + url);
  });

  await env.boot();
  await flush();
  assert.equal(env.backButton.isVisible, false);

  // 切到搜索页：初始首页 BackButton 仍隐藏
  env.findButton('搜索').events.click();
  await flush();
  assert.equal(env.location.hash, '#/search');
  assert.equal(env.backButton.isVisible, false);

  // 搜索关键词 a
  const input = env.app.querySelectorAll().find((n) => n.tagName === 'TEXTAREA');
  input.value = 'a';
  env.findButton('搜索', env.app.children[1]).events.click();
  await flush();
  assert.equal(env.location.hash, '#/search?q=a');
  assert.equal(env.backButton.isVisible, true);
  assert.equal(env.app.querySelectorAll('a[href^="#/"]').length, 20);

  // 下滑加载第二批（40 条）并停在 scrollY = 1280
  const searchIo = env.observers.at(-1);
  const endNode = [...searchIo.nodes][0];
  searchIo.fire(endNode, true);
  await flush();
  assert.equal(env.app.querySelectorAll('a[href^="#/"]').length, 40);
  env.window.scrollY = 1280;
  env.window.events.scroll();
  assert.equal(env.toTopBtn.classList.contains('on'), true);

  // 点击结果列表里的 b 作品（JM200）
  const cardB = env.findLink((a) => a.getAttribute('href') === '#/jm/200');
  env.clickLink(cardB);
  await flush();
  assert.equal(env.location.hash, '#/jm/200');
  assert.equal(env.backButton.isVisible, true);
  assert.equal(env.window.scrollY, 0);
  assert.equal(env.toTopBtn.classList.contains('on'), false);

  // 在 b 作品页点击收藏，再点击作者“作者乙”
  await env.findButton('收藏').events.click({ currentTarget: env.findButton('收藏') });
  await flush();
  const authorLink = env.findLink((a) => a.allText() === '作者乙');
  env.clickLink(authorLink);
  await flush();

  // 作者搜索结果页：BackButton 保持显示，不消失！
  assert.equal(env.location.hash, '#/search?q=%E4%BD%9C%E8%80%85%E4%B9%99&by=author');
  assert.equal(env.backButton.isVisible, true);
  assert.ok(env.app.allText().includes('作者“作者乙”共 2 条'));

  // 第 1 次点返回：回到 b 作品介绍页（#/jm/200），不会直接退回主页
  env.backButton.press();
  await flush();
  assert.equal(env.location.hash, '#/jm/200');
  assert.equal(env.backButton.isVisible, true);
  assert.ok(env.app.allText().includes('作品A-1'));

  // 第 2 次点返回：回到关键词 a 的搜索结果列表，保留 40 条已展开项、滚动位置 1280 与 b 的已收藏标记，且不重发搜索请求
  env.backButton.press();
  await flush();
  assert.equal(env.location.hash, '#/search?q=a');
  assert.equal(env.backButton.isVisible, true);
  assert.equal(apiCalls.filter((u) => u.startsWith('/api/jm/search?q=a&')).length, 1);
  assert.equal(env.app.querySelectorAll('a[href^="#/"]').length, 40);
  assert.equal(env.window.scrollY, 1280);
  const restoredCardB = env.findLink((a) => a.getAttribute('href') === '#/jm/200');
  assert.ok(restoredCardB.allText().includes('已收藏'));

  // 第 3 次点返回：回到搜索初始页（排行榜与分类浏览），此时 BackButton 隐藏
  env.backButton.press();
  await flush();
  assert.equal(env.location.hash, '#/search');
  assert.equal(env.backButton.isVisible, false);
  assert.ok(env.app.allText().includes('排行榜'));
});

test('深层多级跳转、筛选原地替换、跨标签切换与阅读器切章返回栈保持一致', async () => {
  const env = appBrowser(async (url) => {
    if (url === '/api/auth') return reply(200, { token: 't', user: { id: 1, readMode: 'scroll' }, startParam: '' });
    if (url === '/api/library') {
      return reply(200, {
        items: [{ jmId: 200, title: '书架作品B', chapters: 1, pages: 10, fav: true, folders: [1], pick: false, progress: null }],
        folders: [{ id: 1, name: '默认收藏夹', source: 'local', default: true, count: 1 }],
      });
    }
    if (url === '/api/jobs') return reply(200, { items: [], queued: 0, running: 0 });
    if (url.startsWith('/api/jm/search?q=%E7%BA%AF%E7%88%B1&by=tag')) {
      return reply(200, {
        mode: 'search',
        items: [{ jmId: 300, title: '标签作品C', author: '作者丙', fav: false, pick: 'none' }],
        total: 1, page: 1, pages: 1,
      });
    }
    if (url === '/api/album/200') {
      return reply(200, {
        jmId: 200, title: '书架作品B', authors: ['作者乙'], works: [], tags: ['纯爱'],
        pageCount: 10, offline: false, chapters: [{ photoId: 201, sort: 1, title: '单章', pages: 10, cached: 0 }],
        fav: true, folders: [{ id: 1, name: '默认收藏夹', source: 'local', default: true, count: 1, member: true }],
        pick: 'none', pickLink: null, pickProgress: null, progress: null,
      });
    }
    if (url === '/api/album/300') {
      return reply(200, {
        jmId: 300, title: '标签作品C', authors: ['作者丙'], works: [], tags: ['纯爱'],
        pageCount: 20, offline: false,
        chapters: [
          { photoId: 301, sort: 1, title: '上篇', pages: 10, cached: 0 },
          { photoId: 302, sort: 2, title: '下篇', pages: 10, cached: 0 },
        ],
        fav: false, folders: [], pick: 'none', pickLink: null, pickProgress: null, progress: null,
      });
    }
    if (url === '/api/chapter/301') {
      return reply(200, {
        photoId: 301, jmId: 300, albumTitle: '标签作品C', title: '上篇', sort: 1, chapterCount: 2, index: 1,
        prev: null, next: 302, pages: [[0, 100, 140]], page: 1,
      });
    }
    if (url === '/api/chapter/302') {
      return reply(200, {
        photoId: 302, jmId: 300, albumTitle: '标签作品C', title: '下篇', sort: 2, chapterCount: 2, index: 2,
        prev: 301, next: null, pages: [[0, 100, 140]], page: 1,
      });
    }
    if (url === '/api/progress' || url.startsWith('/jmcover/')) return reply(200, { ok: true });
    throw new Error('unexpected ' + url);
  });

  await env.boot();
  await flush();
  env.window.scrollY = 640;
  env.window.events.scroll();

  // 书架 → 作品 200 → 点标签“纯爱” → 切换排序“最多观看”（原地替换）
  env.clickLink(env.findLink((a) => a.getAttribute('href') === '#/a/200'));
  await flush();
  env.clickLink(env.findLink((a) => a.allText() === '纯爱'));
  await flush();
  assert.equal(env.location.hash, '#/search?q=%E7%BA%AF%E7%88%B1&by=tag');
  env.findButton('最多观看').events.click();
  await flush();
  assert.equal(env.location.hash, '#/search?q=%E7%BA%AF%E7%88%B1&by=tag&order=mv');

  // 切换到“任务”标签（BackButton 隐藏），再切回“搜索”标签（恢复当前深层栈）
  env.findButton('任务').events.click();
  await flush();
  assert.equal(env.location.hash, '#/jobs');
  assert.equal(env.backButton.isVisible, false);
  env.findButton('搜索').events.click();
  await flush();
  assert.equal(env.location.hash, '#/search?q=%E7%BA%AF%E7%88%B1&by=tag&order=mv');
  assert.equal(env.backButton.isVisible, true);

  // 打开作品 300 → 阅读第 1 章（301）→ 点“下一章”（302，原地替换阅读页）
  env.clickLink(env.findLink((a) => a.getAttribute('href') === '#/jm/300'));
  await flush();
  env.findButton('开始阅读').events.click();
  await flush();
  assert.equal(env.location.hash, '#/r/301/1');
  assert.equal(env.toTopBtn.classList.contains('on'), false);
  env.findButton('下一章').events.click();
  await flush();
  assert.equal(env.location.hash, '#/r/302/1');

  // 逐级返回：302 → 直接退回作品 300（不经过 301）→ 标签页 → 作品 200 → 书架（恢复滚动 640）
  env.backButton.press();
  await flush();
  assert.equal(env.location.hash, '#/jm/300');
  env.backButton.press();
  await flush();
  assert.equal(env.location.hash, '#/search?q=%E7%BA%AF%E7%88%B1&by=tag&order=mv');
  env.backButton.press();
  await flush();
  assert.equal(env.location.hash, '#/a/200');
  env.backButton.press();
  await flush();
  assert.equal(env.location.hash, '#/');
  assert.equal(env.window.scrollY, 640);
  assert.equal(env.backButton.isVisible, false);
});

test('新版搜索页（ui=2）同样保留多级搜索返回栈，列表回到顶部按钮支持普通与超长列表一键回顶', async () => {
  let searchACalls = 0;
  const env = appBrowser(async (url) => {
    if (url === '/api/auth') return reply(200, { token: 't', user: { id: 1, readMode: 'scroll' }, startParam: '' });
    if (url.startsWith('/api/jm/browse?')) {
      return reply(200, { mode: 'browse', items: [{ jmId: 10, title: '榜单作品', author: '甲', fav: false, pick: 'none' }], total: 1, page: 1, pages: 1 });
    }
    if (url.startsWith('/api/jm/search?q=alpha&')) {
      searchACalls++;
      return reply(200, { mode: 'search', items: [{ jmId: 200, title: 'Alpha作品', author: '作者Z', fav: false, pick: 'none' }], total: 1, page: 1, pages: 1 });
    }
    if (url.startsWith('/api/jm/search?q=%E4%BD%9C%E8%80%85Z&by=author')) {
      return reply(200, { mode: 'search', items: [{ jmId: 201, title: 'Z另一作', author: '作者Z', fav: false, pick: 'none' }], total: 1, page: 1, pages: 1 });
    }
    if (url === '/api/album/200') {
      return reply(200, {
        jmId: 200, title: 'Alpha作品', authors: ['作者Z'], works: [], tags: [],
        pageCount: 12, offline: false, chapters: [{ photoId: 2001, sort: 1, title: '单章', pages: 12, cached: 0 }],
        fav: false, folders: [], pick: 'none', pickLink: null, pickProgress: null, progress: null,
      });
    }
    if (url.startsWith('/jmcover/')) return reply(404, {});
    throw new Error('unexpected ' + url);
  }, { search: '?ui=2&tab=search' });

  await env.boot();
  await flush();
  assert.equal(env.location.hash, '#/search');
  assert.equal(env.backButton.isVisible, false);

  const input = env.app.querySelectorAll().find((n) => n.tagName === 'TEXTAREA');
  input.value = 'alpha';
  env.findButton('搜索').events.click();
  await flush();
  assert.equal(env.location.hash, '#/search?q=alpha');
  assert.equal(env.backButton.isVisible, true);

  // 测试列表页回到顶部快捷按钮：未过阈值隐藏，超过阈值显示，超长距离先跳近端再平滑回顶
  env.window.scrollY = 200;
  env.window.events.scroll();
  assert.equal(env.toTopBtn.classList.contains('on'), false);

  env.window.scrollY = 4200;
  env.window.events.scroll();
  assert.equal(env.toTopBtn.classList.contains('on'), true);
  env.scrollCalls.length = 0;
  env.toTopBtn.events.click();
  assert.deepEqual(JSON.parse(JSON.stringify(env.scrollCalls)), [[0, 840], { top: 0, behavior: 'smooth' }]);
  assert.equal(env.window.scrollY, 0);
  assert.equal(env.toTopBtn.classList.contains('on'), false);

  // 再次滑到 960，点进作品 200，再点作者Z，两次返回后恢复 alpha 结果与滚动位置 960
  env.window.scrollY = 960;
  env.window.events.scroll();
  env.clickLink(env.findLink((a) => a.getAttribute('href') === '#/jm/200'));
  await flush();
  env.clickLink(env.findLink((a) => a.allText() === '作者Z'));
  await flush();
  assert.equal(env.location.hash, '#/search?q=%E4%BD%9C%E8%80%85Z&by=author');
  assert.equal(env.backButton.isVisible, true);

  env.backButton.press();
  await flush();
  assert.equal(env.location.hash, '#/jm/200');
  env.backButton.press();
  await flush();
  assert.equal(env.location.hash, '#/search?q=alpha');
  assert.equal(searchACalls, 1);
  assert.equal(env.window.scrollY, 960);
});


test('书架本地 0ms 秒搜：多关键词跨标题/作者/原作/标签/JM号 AND 匹配，与收藏夹筛选无缝联动且零网络请求', async () => {
  const apiCalls = [];
  const shelfItems = [
    {
      jmId: 401001, title: '幻想乡夏日祭', chapters: 1, pages: 28, fav: true, folders: [1, 2], pick: true,
      authors: ['作者甲', '画师K'], works: ['东方Project'], tags: ['纯爱', '日常'],
      progress: { photoId: 4101, page: 12, sort: 1, updatedAt: 1700000500, chapterTitle: '', chapterPages: 28 },
    },
    {
      jmId: 401002, title: '深海夜航记', chapters: 3, pages: 90, fav: true, folders: [1], pick: false,
      authors: ['作者乙'], works: ['舰队Collection'], tags: ['纯爱', '剧情'],
      progress: null,
    },
    {
      jmId: 401003, title: '学园午后小憩', chapters: 1, pages: 18, fav: false, folders: [], pick: false,
      authors: ['作者乙'], works: ['蔚蓝档案'], tags: ['校园', '喜剧'],
      progress: { photoId: 4301, page: 5, sort: 1, updatedAt: 1700000900, chapterTitle: '', chapterPages: 18 },
    },
  ];
  const env = appBrowser(async (url) => {
    apiCalls.push(url);
    if (url === '/api/auth') return reply(200, { token: 't', user: { id: 1, owner: false, readMode: 'scroll' }, startParam: '' });
    if (url === '/api/library') {
      return reply(200, {
        items: shelfItems.map((x) => ({ ...x })),
        folders: [
          { id: 1, name: '默认收藏夹', source: 'local', default: true, count: 2 },
          { id: 2, name: '东方专题', source: 'local', default: false, count: 1 },
        ],
      });
    }
    if (url.startsWith('/jmcover/')) return reply(404, {});
    throw new Error('unexpected ' + url);
  });

  await env.boot();
  await flush();
  const callsAfterBoot = apiCalls.length;
  assert.equal(apiCalls.filter((u) => u === '/api/library').length, 1);

  const searchInput = env.app.querySelector('.shelf-input');
  const clearBtn = env.app.querySelector('.shelf-search-box').querySelector('.clear-btn');
  const continueSec = env.app.querySelector('.continue-sec');
  const grid = env.app.querySelector('.grid');
  const sub = env.app.querySelector('.sub');
  assert.ok(searchInput && continueSec && grid && sub);
  assert.equal(continueSec.hidden, false);
  assert.equal(clearBtn.hidden, true);
  assert.equal(sub.allText(), '3 本');

  // 多关键词跨字段（作者 + 标签，带大小写与多余空白）
  searchInput.value = '  作者乙   纯爱 ';
  searchInput.events.input();
  assert.equal(apiCalls.length, callsAfterBoot, '本地秒搜不应触发任何网络请求');
  assert.equal(continueSec.hidden, true, '搜索激活时隐藏置顶继续阅读条');
  assert.equal(clearBtn.hidden, false);
  assert.equal(sub.allText(), '匹配 1 / 共 3 本');
  assert.deepEqual(grid.querySelectorAll('.card').map((c) => c.dataset.jm), ['401002']);

  // 按 JM 号（含 JM 前缀大小写不敏感）与原作名组合匹配
  searchInput.value = 'JM401001 project';
  searchInput.events.input();
  assert.equal(sub.allText(), '匹配 1 / 共 3 本');
  assert.deepEqual(grid.querySelectorAll('.card').map((c) => c.dataset.jm), ['401001']);

  // 无匹配时给出明确空状态文案
  searchInput.value = '不存在的冷门词';
  searchInput.events.input();
  assert.equal(grid.querySelectorAll('.card').length, 0);
  assert.ok(env.app.allText().includes('书架里没有匹配“不存在的冷门词”的作品'));

  // 与“已收藏 + 指定收藏夹”组合过滤
  searchInput.value = '纯爱';
  searchInput.events.input();
  assert.equal(sub.allText(), '匹配 2 / 共 3 本');
  env.findButton('已收藏').events.click();
  env.findButton('东方专题 1').events.click();
  assert.equal(sub.allText(), '匹配 1 / 共 1 本');
  assert.deepEqual(grid.querySelectorAll('.card').map((c) => c.dataset.jm), ['401001']);

  // 点清空按钮恢复完整列表与继续阅读区，全程零额外请求
  clearBtn.events.click();
  assert.equal(searchInput.value, '');
  assert.equal(clearBtn.hidden, true);
  assert.equal(continueSec.hidden, false);
  assert.equal(sub.allText(), '1 本');
  assert.equal(apiCalls.length, callsAfterBoot);
});

test('继续阅读置顶按 updatedAt 排序、一键跳阅读页，以及已收藏/未收藏移除阅读记录', async () => {
  const deletedProgress = [];
  let albumProgress502 = { photoId: 5022, page: 9, sort: 2, updatedAt: 2000, chapterTitle: '中篇', chapterPages: 20 };
  const initialItems = [
    {
      jmId: 501, title: '较早读过A', chapters: 1, pages: 20, fav: false, folders: [], pick: false,
      authors: ['甲'], works: [], tags: [],
      progress: { photoId: 5011, page: 4, sort: 1, updatedAt: 1000, chapterTitle: '', chapterPages: 20 },
    },
    {
      jmId: 502, title: '已收藏最近读B', chapters: 3, pages: 60, fav: true, folders: [1], pick: false,
      authors: ['乙'], works: [], tags: [],
      progress: albumProgress502,
    },
    {
      jmId: 503, title: '未收藏最新读C', chapters: 1, pages: 25, fav: false, folders: [], pick: false,
      authors: ['丙'], works: [], tags: [],
      progress: { photoId: 5031, page: 15, sort: 1, updatedAt: 3000, chapterTitle: '', chapterPages: 25 },
    },
    {
      jmId: 504, title: '同时间戳后序D', chapters: 1, pages: 16, fav: false, folders: [], pick: false,
      authors: ['丁'], works: [], tags: [],
      progress: { photoId: 5041, page: 2, sort: 1, updatedAt: 2000, chapterTitle: '', chapterPages: 16 },
    },
    {
      jmId: 505, title: '未读收藏E', chapters: 1, pages: 30, fav: true, folders: [1], pick: true,
      authors: ['戊'], works: [], tags: [], progress: null,
    },
  ];
  let libraryFetchCount = 0;

  const env = appBrowser(async (url, opts) => {
    if (url === '/api/auth') return reply(200, { token: 't', user: { id: 1, owner: false, readMode: 'scroll' }, startParam: '' });
    if (url === '/api/library') {
      libraryFetchCount++;
      return reply(200, {
        items: initialItems.map((x) => ({ ...x, progress: x.jmId === 502 ? albumProgress502 : x.progress })),
        folders: [{ id: 1, name: '默认收藏夹', source: 'local', default: true, count: 2 }],
      });
    }
    if (url === '/api/progress/delete') {
      const body = JSON.parse(opts.body);
      deletedProgress.push(body.jmId);
      const isFav = body.jmId === 502 || body.jmId === 505;
      if (body.jmId === 502) albumProgress502 = null;
      return reply(200, { ok: true, removed: true, fav: isFav });
    }
    if (url === '/api/chapter/5031') {
      return reply(200, {
        photoId: 5031, jmId: 503, albumTitle: '未收藏最新读C', title: '单章', sort: 1, chapterCount: 1, index: 1,
        prev: null, next: null, pages: Array.from({ length: 25 }, () => [0, 100, 140]), page: 15,
      });
    }
    if (url === '/api/album/502') {
      return reply(200, {
        jmId: 502, title: '已收藏最近读B', authors: ['乙'], works: [], tags: [],
        pageCount: 60, offline: false,
        chapters: [
          { photoId: 5021, sort: 1, title: '上篇', pages: 20, cached: 0 },
          { photoId: 5022, sort: 2, title: '中篇', pages: 20, cached: 0 },
          { photoId: 5023, sort: 3, title: '下篇', pages: 20, cached: 0 },
        ],
        fav: true, folders: [{ id: 1, name: '默认收藏夹', source: 'local', default: true, count: 2, member: true }],
        pick: 'none', pickLink: null, pickProgress: null, progress: albumProgress502,
      });
    }
    if (url === '/api/progress' || url.startsWith('/jmcover/')) return reply(200, { ok: true });
    throw new Error('unexpected ' + url);
  });

  await env.boot();
  await flush();
  assert.equal(libraryFetchCount, 1);

  // 1) 继续阅读置顶最多展示 3 本，按 updatedAt DESC 排序，相同时间戳保持书架原序（503[3000], 502[2000], 504[2000]）
  const contCards = () => env.app.querySelector('.continue-list').querySelectorAll('.continue-card');
  assert.deepEqual(contCards().map((c) => c.dataset.jm), ['503', '502', '504']);
  assert.ok(contCards()[0].allText().includes('第 15/25 页'));
  assert.equal(contCards()[0].querySelector('.mini-bar').style.cssText, '--p: 60%');
  assert.ok(contCards()[1].allText().includes('第 2 章 · 中篇 · 第 9/20 页'));

  // 2) 在继续阅读卡片上移除未收藏作品 503：不触发跳转，从继续阅读与书架网格同时消失，且保留当前滚动位置
  env.window.scrollY = 420;
  env.window.events.scroll();
  const remove503 = env.findButton('移除', contCards()[0]);
  env.clickLink(remove503);
  await flush();
  assert.equal(env.location.hash, '#/');
  assert.deepEqual(deletedProgress, [503]);
  assert.equal(libraryFetchCount, 1, '移除书架阅读记录在内存原地刷新，不重拉 /api/library');
  assert.equal(env.window.scrollY, 420);
  assert.deepEqual(contCards().map((c) => c.dataset.jm), ['502', '504', '501']);
  assert.ok(!env.app.querySelector('.grid').querySelectorAll('.card').some((c) => c.dataset.jm === '503'));

  // 3) 点击书架网格卡片右上角 × 移除未收藏作品 504：防冒泡不误进 #/a/504，直接从书架移出
  const card504 = env.app.querySelector('.grid').querySelector('[data-jm="504"]');
  const quickRm504 = card504.querySelector('.card-remove');
  assert.ok(quickRm504);
  env.clickLink(quickRm504);
  await flush();
  assert.equal(env.location.hash, '#/');
  assert.deepEqual(deletedProgress, [503, 504]);
  assert.ok(!env.app.querySelector('.grid').querySelector('[data-jm="504"]'));

  // 4) 在继续阅读上移除已收藏作品 502：从继续阅读移除，但保留在书架网格中并清除“读到”标记
  albumProgress502 = { photoId: 5022, page: 9, sort: 2, updatedAt: 2000, chapterTitle: '中篇', chapterPages: 20 };
  const remove502 = env.findButton('移除', contCards()[0]);
  env.clickLink(remove502);
  await flush();
  assert.deepEqual(contCards().map((c) => c.dataset.jm), ['501']);
  const shelfCard502 = env.app.querySelector('.grid').querySelector('[data-jm="502"]');
  assert.ok(shelfCard502, '已收藏作品清除进度后仍留在书架');
  assert.ok(!shelfCard502.allText().includes('读到'));

  // 5) 点击继续阅读主区域一键直达 #/r/5011/4（这里先验证详情页清除阅读进度）
  albumProgress502 = { photoId: 5022, page: 9, sort: 2, updatedAt: 2000, chapterTitle: '中篇', chapterPages: 20 };
  env.clickLink(shelfCard502);
  await flush();
  assert.equal(env.location.hash, '#/a/502');
  assert.ok(env.findButton('继续阅读：第 2 章 第 9 页'));
  const clearOnAlbum = env.findButton('清除阅读进度');
  assert.ok(clearOnAlbum);
  await clearOnAlbum.events.click();
  await flush();
  assert.ok(env.findButton('开始阅读'));
  assert.equal(env.findButton('清除阅读进度'), undefined);

  // 返回书架后点击继续阅读卡片一键跳进阅读页
  initialItems.splice(0, initialItems.length, {
    jmId: 503, title: '未收藏最新读C', chapters: 1, pages: 25, fav: false, folders: [], pick: false,
    authors: ['丙'], works: [], tags: [],
    progress: { photoId: 5031, page: 15, sort: 1, updatedAt: 3000, chapterTitle: '', chapterPages: 25 },
  });
  env.backButton.press();
  await flush();
  const mainLink = env.app.querySelector('.continue-main');
  assert.equal(mainLink.getAttribute('href'), '#/r/5031/15');
  env.clickLink(mainLink);
  await flush();
  assert.equal(env.location.hash, '#/r/5031/15');
});

test('任务页与作品页失败任务重试、管理员断点清理弹层与非管理员权限隐藏', async () => {
  let isOwner = false;
  const publishCalls = [], clearCalls = [];
  let jobsData = {
    running: 0,
    queued: 0,
    items: [
      {
        id: 11, kind: 'publish', jmId: 701, title: '普通失败作品', status: 'failed',
        error: 'JM 下载连接超时', updatedAt: 1700001000,
        canRetry: true, checkpointBlocked: false, checkpointNotice: '',
      },
      {
        id: 12, kind: 'publish', jmId: 702, title: '分卷断点作品', status: 'failed',
        error: '第 2 卷发送中断', updatedAt: 1700002000,
        canRetry: true, checkpointBlocked: true,
        checkpointNotice: '已发送分卷：https://t.me/c/123456/78 与 https://t.me/c/123456/79 请先核对',
      },
    ],
  };
  let album702Failed = {
    jobId: 12, error: '第 2 卷发送中断', hasCheckpoint: true, blocked: true,
    notice: '已发送分卷：https://t.me/c/123456/78 请先核对',
  };

  const makeFetch = () => async (url, opts) => {
    if (url === '/api/auth') return reply(200, { token: 't', user: { id: 1, owner: isOwner, readMode: 'scroll' }, startParam: '' });
    if (url === '/api/jobs') return reply(200, jobsData);
    if (url === '/api/publish') {
      const body = JSON.parse(opts.body);
      publishCalls.push(body.jmId);
      jobsData = {
        ...jobsData,
        queued: 1,
        items: jobsData.items.map((j) => (j.jmId === body.jmId ? { ...j, status: 'queued', canRetry: false } : j)),
      };
      return reply(200, { ok: true, result: 'created' });
    }
    if (url === '/api/publish/clear-checkpoint') {
      const body = JSON.parse(opts.body);
      clearCalls.push(body);
      album702Failed = null;
      jobsData = {
        ...jobsData,
        queued: body.retry ? 1 : 0,
        items: jobsData.items.map((j) => (j.jmId === body.jmId
          ? { ...j, status: body.retry ? 'queued' : 'failed', canRetry: !body.retry, checkpointBlocked: false }
          : j)),
      };
      return reply(200, { ok: true, cleared: true, result: body.retry ? 'created' : null });
    }
    if (url === '/api/album/702') {
      return reply(200, {
        jmId: 702, title: '分卷断点作品', authors: ['作者X'], works: [], tags: [],
        pageCount: 120, offline: false, chapters: [{ photoId: 7021, sort: 1, title: '全卷', pages: 120, cached: 0 }],
        fav: false, folders: [], pick: album702Failed ? 'none' : 'running',
        pickLink: null, pickProgress: { percent: 5, queued: true, text: '排队中' },
        progress: null, failedPublish: album702Failed,
      });
    }
    if (url === '/api/album/701') {
      return reply(200, {
        jmId: 701, title: '普通失败作品', authors: ['作者Y'], works: [], tags: [],
        pageCount: 30, offline: false, chapters: [{ photoId: 7011, sort: 1, title: '单章', pages: 30, cached: 0 }],
        fav: false, folders: [], pick: 'none', pickLink: null, pickProgress: null, progress: null,
        failedPublish: { jobId: 11, error: 'JM 下载连接超时', hasCheckpoint: false, blocked: false, notice: '' },
      });
    }
    if (url.startsWith('/jmcover/')) return reply(404, {});
    throw new Error('unexpected ' + url);
  };

  // --- A. 非管理员视角 ---
  const userEnv = appBrowser(makeFetch(), { search: '?tab=jobs' });
  await userEnv.boot();
  await flush();
  assert.equal(userEnv.location.hash, '#/jobs');
  assert.ok(userEnv.findButton('重试'), '普通失败任务对普通用户显示重试');
  assert.equal(userEnv.findButton('清除断点并重试'), undefined, '断点阻塞按钮对非管理员隐藏');

  // 点击卡片内的“重试”按钮不会误跳到 #/a/701
  userEnv.clickLink(userEnv.findButton('重试'));
  await flush();
  assert.equal(userEnv.location.hash, '#/jobs');
  assert.deepEqual(publishCalls, [701]);

  // 非管理员进入断点阻塞作品 702：显示失败原因，但不显示断点处理按钮，且上传精选禁用
  userEnv.clickLink(userEnv.findLink((a) => a.getAttribute('href') === '#/a/702'));
  await flush();
  assert.equal(userEnv.location.hash, '#/a/702');
  assert.equal(userEnv.findButton('处理失败断点并重试'), undefined);
  assert.equal(userEnv.findButton('上传精选').disabled, true);

  // 非管理员进入普通失败作品 701：显示“重新上传精选”并可一键重试
  await userEnv.pushRoute('#/a/701');
  await flush();
  const retryAlbumBtn = userEnv.findButton('重新上传精选');
  assert.ok(retryAlbumBtn);
  await retryAlbumBtn.events.click();
  await flush();
  assert.deepEqual(publishCalls, [701, 701]);

  // --- B. 管理员视角 ---
  isOwner = true;
  jobsData.items[1] = {
    id: 12, kind: 'publish', jmId: 702, title: '分卷断点作品', status: 'failed',
    error: '第 2 卷发送中断', updatedAt: 1700002000,
    canRetry: true, checkpointBlocked: true,
    checkpointNotice: '已发送分卷：https://t.me/c/123456/78 与 https://t.me/c/123456/79 请先核对',
  };
  const ownerEnv = appBrowser(makeFetch(), { search: '?tab=jobs' });
  await ownerEnv.boot();
  await flush();
  const cpBtn = ownerEnv.findButton('清除断点并重试');
  assert.ok(cpBtn, '管理员可见清除断点并重试按钮');

  // 点击不跳转作品页，而是弹出断点核对弹层
  ownerEnv.clickLink(cpBtn);
  await flush();
  assert.equal(ownerEnv.location.hash, '#/jobs');
  const sheet = ownerEnv.app.querySelector('.sheet-bg');
  assert.ok(sheet);
  const linkBtns = sheet.querySelectorAll('.link-item');
  assert.equal(linkBtns.length, 2);
  linkBtns[0].events.click();
  assert.deepEqual(ownerEnv.openedLinks, ['https://t.me/c/123456/78']);

  // 测试“仅清除断点”
  await ownerEnv.findButton('仅清除断点').events.click();
  await flush();
  assert.deepEqual(clearCalls, [{ jmId: 702, retry: false }]);
  assert.equal(ownerEnv.app.querySelector('.sheet-bg'), null);

  // 在作品详情页 702 测试管理员“处理失败断点并重试” -> “已核对频道，清除断点并重试”
  album702Failed = {
    jobId: 12, error: '第 2 卷发送中断', hasCheckpoint: true, blocked: true,
    notice: '已发送分卷：https://t.me/c/123456/78 请先核对',
  };
  await ownerEnv.pushRoute('#/a/702');
  await flush();
  const handleBtn = ownerEnv.findButton('处理失败断点并重试');
  assert.ok(handleBtn);
  handleBtn.events.click();
  await flush();
  await ownerEnv.findButton('已核对频道，清除断点并重试').events.click();
  await flush();
  assert.deepEqual(clearCalls, [{ jmId: 702, retry: false }, { jmId: 702, retry: true }]);
  assert.equal(ownerEnv.app.querySelector('.sheet-bg'), null);
});

test('管理员删除精选：确认弹窗、搜索缓存状态同步与 >48h 旧频道帖子手动清理弹层', async () => {
  let pickState = 'done';
  const removeCalls = [];
  const env = appBrowser(async (url, opts) => {
    if (url === '/api/auth') return reply(200, { token: 't', user: { id: 1, owner: true, readMode: 'scroll' }, startParam: '' });
    if (url.startsWith('/api/jm/search?q=picked&')) {
      return reply(200, {
        mode: 'search',
        items: [{ jmId: 888, title: '夏日回忆录', author: '作者M', fav: true, pick: 'done' }],
        total: 1, page: 1, pages: 1,
      });
    }
    if (url === '/api/album/888') {
      return reply(200, {
        jmId: 888, title: '夏日回忆录', authors: ['作者M'], works: [], tags: ['经典'],
        pageCount: 42, offline: false, chapters: [{ photoId: 8881, sort: 1, title: '全一卷', pages: 42, cached: 1 }],
        fav: true, folders: [{ id: 1, name: '默认收藏夹', source: 'local', default: true, count: 1, member: true }],
        pick: pickState, pickLink: pickState === 'done' ? 'https://t.me/c/999/10' : null,
        pickProgress: null, progress: null, failedPublish: null,
      });
    }
    if (url === '/api/pick/remove') {
      const body = JSON.parse(opts.body);
      removeCalls.push(body.jmId);
      pickState = 'none';
      return reply(200, {
        ok: true,
        deleted: 1,
        manual: ['https://t.me/c/999/10', 'https://t.me/c/999/11'],
      });
    }
    if (url.startsWith('/jmcover/')) return reply(404, {});
    throw new Error('unexpected ' + url);
  }, { search: '?tab=search' });

  await env.boot();
  await flush();

  // 先在搜索页搜索以填充 S.searchCache（带“精选”角标）
  const input = env.app.querySelectorAll().find((n) => n.tagName === 'TEXTAREA');
  input.value = 'picked';
  env.findButton('搜索', env.app.children[1]).events.click();
  await flush();
  const cardBefore = env.findLink((a) => a.getAttribute('href') === '#/jm/888');
  assert.ok(cardBefore.allText().includes('精选'));

  // 进入作品页，验证“查看精选”与“删除精选”并列展示
  env.clickLink(cardBefore);
  await flush();
  assert.equal(env.location.hash, '#/jm/888');
  assert.ok(env.findButton('查看精选'));
  const delPickBtn = env.findButton('删除精选');
  assert.ok(delPickBtn);

  // 取消确认时不调用删除接口
  env.setConfirm(false);
  await delPickBtn.events.click();
  await flush();
  assert.equal(removeCalls.length, 0);

  // 确认删除：调用 /api/pick/remove，刷新作品状态为未上传，并弹出 >48h 旧消息手动删除弹层
  env.setConfirm(true);
  await delPickBtn.events.click();
  await flush();
  assert.deepEqual(removeCalls, [888]);
  assert.ok(env.confirmPrompts.at(-1).includes('确认删除 JM888 的精选？'));
  assert.ok(env.findButton('上传精选'), '删除精选后作品页恢复为可上传状态');

  const manualSheet = env.app.querySelector('.sheet-bg');
  assert.ok(manualSheet, '存在 >48h 未删帖子时应保留手动删除提示弹层');
  assert.ok(manualSheet.allText().includes('超过 48 小时'));
  const manualLinks = manualSheet.querySelectorAll('.link-item');
  assert.equal(manualLinks.length, 2);
  manualLinks[0].events.click();
  manualLinks[1].events.click();
  assert.deepEqual(env.openedLinks, ['https://t.me/c/999/10', 'https://t.me/c/999/11']);

  env.findButton('完成', manualSheet).events.click();
  assert.equal(env.app.querySelector('.sheet-bg'), null);

  // 返回搜索结果页：缓存中的 JM888 已同步移除“精选”标记，保留“已收藏”
  env.backButton.press();
  await flush();
  assert.equal(env.location.hash, '#/search?q=picked');
  const cardAfter = env.findLink((a) => a.getAttribute('href') === '#/jm/888');
  assert.deepEqual(cardAfter.querySelectorAll('.badge').map((b) => b.allText()), ['已收藏']);
  assert.ok(!cardAfter.allText().includes('精选'));
  assert.ok(cardAfter.allText().includes('已收藏'));
});


test('书架布尔搜索（AND / NOT / 纯排除 / OR / 全角符号 / 引号短语 / 词内连字符）与在线搜索 +a -b 路由往返', async () => {
  const apiCalls = [];
  const shelfItems = [
    {
      jmId: 600101, title: 'Re-Zero 异世界纯爱篇', chapters: 1, pages: 24, fav: true, folders: [1], pick: false,
      authors: ['长月 Studio'], works: ['原神'], tags: ['纯爱', '白丝'],
      progress: { photoId: 6101, page: 3, sort: 1, updatedAt: 1700001000, chapterTitle: '', chapterPages: 24 },
    },
    {
      jmId: 600102, title: '提瓦特暗夜谭', chapters: 1, pages: 32, fav: true, folders: [1], pick: false,
      authors: ['暗黑社'], works: ['原神'], tags: ['NTR', '剧情'],
      progress: null,
    },
    {
      jmId: 600103, title: '星穹列车日常', chapters: 1, pages: 20, fav: true, folders: [1], pick: false,
      authors: ['开拓者'], works: ['崩坏星穹铁道'], tags: ['纯爱', '喜剧'],
      progress: null,
    },
    {
      jmId: 600104, title: 'Spider-Man: Exact Phrase Special', chapters: 1, pages: 18, fav: false, folders: [], pick: false,
      authors: ['Peter'], works: ['Marvel'], tags: ['动作', 'NTR'],
      progress: null,
    },
  ];

  const env = appBrowser(async (url) => {
    apiCalls.push(url);
    if (url === '/api/auth') return reply(200, { token: 't', user: { id: 1, owner: false, readMode: 'scroll' }, startParam: '' });
    if (url === '/api/library') {
      return reply(200, {
        items: shelfItems.map((x) => ({ ...x })),
        folders: [{ id: 1, name: '默认收藏夹', source: 'local', default: true, count: 3 }],
      });
    }
    if (url.startsWith('/api/jm/search?')) {
      return reply(200, {
        mode: 'search',
        items: [{ jmId: 901, title: '在线布尔结果', author: '作者Q', fav: false, pick: 'none' }],
        total: 1, page: 1, pages: 1,
      });
    }
    if (url === '/api/album/901') {
      return reply(200, {
        jmId: 901, title: '在线布尔结果', authors: ['作者Q'], works: [], tags: [],
        pageCount: 16, offline: false, chapters: [{ photoId: 9011, sort: 1, title: '单章', pages: 16, cached: 0 }],
        fav: false, folders: [], pick: 'none', pickLink: null, pickProgress: null, progress: null,
      });
    }
    if (url.startsWith('/jmcover/')) return reply(404, {});
    throw new Error('unexpected ' + url);
  });

  await env.boot();
  await flush();

  const searchInput = env.app.querySelector('.shelf-input');
  const continueSec = env.app.querySelector('.continue-sec');
  const grid = env.app.querySelector('.grid');
  const sub = env.app.querySelector('.sub');
  const matchedIds = () => grid.querySelectorAll('.card').map((c) => c.dataset.jm);

  // 确认占位符与默认计数文案保持原样，未新增任何提示文案
  assert.equal(searchInput.placeholder, '搜索书架：标题、作者、标签、JM号');
  assert.equal(sub.allText(), '4 本');
  assert.equal(continueSec.hidden, false);

  const runShelf = (q) => {
    searchInput.value = q;
    searchInput.events.input();
    return matchedIds();
  };

  // 1) +a +b 与 a -b（排除项）
  assert.deepEqual(runShelf('+原神 +纯爱'), ['600101']);
  assert.deepEqual(runShelf('原神 -ntr'), ['600101']);

  // 2) 纯排除查询（-ntr）：展示所有不含 ntr 的书，同时隐藏置顶继续阅读条并更新匹配计数
  assert.deepEqual(runShelf('-ntr'), ['600101', '600103']);
  assert.equal(continueSec.hidden, true);
  assert.equal(sub.allText(), '匹配 2 / 共 4 本');

  // 3) 全角运算符与全角空格（＋ / － / ｜ / \u3000）
  assert.deepEqual(runShelf('＋原神\u3000－NTR'), ['600101']);
  assert.deepEqual(runShelf('原神｜崩坏　－ntr'), ['600101', '600103']);

  // 4) OR 语法（|、紧贴 a|b、独立关键字 OR）结合 -exclude：语义为 (A OR B) AND NOT C
  assert.deepEqual(runShelf('原神 | 崩坏 -ntr'), ['600101', '600103']);
  assert.deepEqual(runShelf('原神|Marvel -ntr'), ['600101']);
  assert.deepEqual(runShelf('原神 OR 崩坏 -白丝 -ntr'), ['600103']);
  assert.deepEqual(runShelf('原神 白丝 | 崩坏 喜剧'), ['600101', '600103']);

  // 5) 引号精确短语与词内连字符（re-zero / spider-man / jm-600101）及孤立 + / - 忽略
  assert.deepEqual(runShelf('"exact phrase"'), ['600104']);
  assert.deepEqual(runShelf('"phrase exact"'), []);
  assert.deepEqual(runShelf('re-zero'), ['600101']);
  assert.deepEqual(runShelf('spider-man -纯爱'), ['600104']);
  assert.deepEqual(runShelf('jm-600101'), ['600101']);
  assert.deepEqual(runShelf('+ -'), ['600101', '600102', '600103', '600104']);
  assert.equal(continueSec.hidden, false, '仅有孤立符号时不激活过滤');

  // 6) 在线搜索 URL hash 编解码往返：+原神 -纯爱 与 原神 | 崩坏 -NTR 不丢失 + / | / -
  env.findButton('搜索').events.click();
  await flush();
  const onlineInput = env.app.querySelectorAll().find((n) => n.tagName === 'TEXTAREA');
  onlineInput.value = '+原神 -纯爱';
  env.findButton('搜索', env.app.children[1]).events.click();
  await flush();
  assert.equal(env.location.hash, '#/search?q=%2B%E5%8E%9F%E7%A5%9E%20-%E7%BA%AF%E7%88%B1');
  const firstSearchCall = apiCalls.find((u) => u.startsWith('/api/jm/search?'));
  assert.ok(firstSearchCall.includes('q=%2B%E5%8E%9F%E7%A5%9E%20-%E7%BA%AF%E7%88%B1'));
  const onlineInputAfter = env.app.querySelectorAll().find((n) => n.tagName === 'TEXTAREA');
  assert.equal(onlineInputAfter.value, '+原神 -纯爱');

  // 点进作品页再按 BackButton 返回：+ 号不会在 decodeQuery 中被误转为空格
  env.clickLink(env.findLink((a) => a.getAttribute('href') === '#/jm/901'));
  await flush();
  assert.equal(env.location.hash, '#/jm/901');
  env.backButton.press();
  await flush();
  assert.equal(env.location.hash, '#/search?q=%2B%E5%8E%9F%E7%A5%9E%20-%E7%BA%AF%E7%88%B1');
  assert.equal(env.app.querySelectorAll().find((n) => n.tagName === 'TEXTAREA').value, '+原神 -纯爱');

  // 再测试带 | 与 OR 的在线搜索参数编解码
  const input2 = env.app.querySelectorAll().find((n) => n.tagName === 'TEXTAREA');
  input2.value = '原神 | 崩坏 -NTR';
  env.findButton('搜索', env.app.children[1]).events.click();
  await flush();
  assert.ok(apiCalls.at(-1).includes('q=%E5%8E%9F%E7%A5%9E%20%7C%20%E5%B4%A9%E5%9D%8F%20-NTR'));
  assert.equal(env.app.querySelectorAll().find((n) => n.tagName === 'TEXTAREA').value, '原神 | 崩坏 -NTR');

  // 7) Bot 深链 (?search=%2B...+-...) 与新版搜索页 (ui=2) 同样完整保留 + / - / |
  const v2Calls = [];
  const v2Env = appBrowser(async (url) => {
    v2Calls.push(url);
    if (url === '/api/auth') return reply(200, { token: 't', user: { id: 1, owner: false, readMode: 'scroll' }, startParam: '' });
    if (url.startsWith('/api/jm/search?')) {
      return reply(200, { mode: 'search', items: [], total: 0, page: 1, pages: 0 });
    }
    throw new Error('unexpected ' + url);
  }, { search: '?ui=2&search=%2B%E5%8E%9F%E7%A5%9E+-NTR' });
  await v2Env.boot();
  await flush();
  assert.equal(v2Env.location.hash, '#/search?q=%2B%E5%8E%9F%E7%A5%9E%20-NTR');
  assert.ok(v2Calls.some((u) => u.includes('/api/jm/search?q=%2B%E5%8E%9F%E7%A5%9E%20-NTR&')));
  assert.equal(v2Env.app.querySelectorAll().find((n) => n.tagName === 'TEXTAREA').value, '+原神 -NTR');
});
