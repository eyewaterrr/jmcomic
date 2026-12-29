'use strict';
// 书架 Mini App（v3：阅读直接从 JM 取，服务器只缓存原图，这里用 Canvas 还原）
// 路由：顶部标签 #/ 书架、#/search 搜索、#/jobs 任务；#/folders 收藏夹管理，#/a/<JM号> 作品（#/jm/<JM号> 同一页），
//       #/r/<章节ID>/<页码> 阅读
// 启动参数：startapp=c<章节ID> 打开该章；startapp=a<JM号>、?read=<JM号> 从上次位置继续读这本
(() => {
  const tg = window.Telegram && window.Telegram.WebApp;
  const app = document.getElementById('app');
  const toastEl = document.getElementById('toast');
  const TAB_ROOT = { library: '#/', search: '#/search', jobs: '#/jobs' };
  const SEARCH_CACHE_MAX = 20;
  const TO_TOP_THRESHOLD = 320;
  const STEP = 20;
  const CHUNK = 20;
  const SEARCH_BY = [['site', '关键词'], ['work', '作品'], ['author', '作者'], ['tag', '标签'], ['actor', '角色']];
  const ORDERS = [['mr', '最新'], ['mv', '最多观看'], ['mp', '最多图片'], ['tf', '最多点赞']];
  const TIMES = [['a', '全部时间'], ['t', '今天'], ['w', '本周'], ['m', '本月']];
  const RANKS = [['t', '日榜'], ['w', '周榜'], ['m', '月榜'], ['a', '总榜']];
  const CATEGORIES = [['0', '全部'], ['doujin', '同人'], ['single', '单本'], ['short', '短篇'],
    ['another', '其他'], ['hanman', '韩漫'], ['meiman', '美漫'], ['3D', '3D']];
  const SORTS = [['mr', '最新'], ['mv_t', '今日最热'], ['mv_w', '本周最热'], ['mv_m', '本月最热'],
    ['mv', '历史最热'], ['mp', '图片最多'], ['tf', '点赞最多']];
  const labelOf = (list, key) => (list.find(([k]) => k === key) || [key, key])[1];
  const validKey = (list, key, fallback) => (list.some(([k]) => k === key) ? key : fallback);

  const S = {
    token: '', user: null, cleanup: null, tab: 'library', ui2: false,
    stack: ['#/'],
    savedStacks: { library: ['#/'], search: ['#/search'], jobs: ['#/jobs'] },
    searchCache: new Map(),
    libraryScroll: 0,
    libraryQuery: '',
    scrollTo: 0,
  };

  function syncTheme() {
    if (tg && tg.colorScheme && document.documentElement && document.documentElement.dataset) {
      document.documentElement.dataset.theme = tg.colorScheme;
    }
  }
  syncTheme();
  try { if (tg && tg.onEvent) tg.onEvent('themeChanged', syncTheme); } catch (e) { /* 旧版客户端 */ }

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'style') node.style.cssText = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k in node) node[k] = v;
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c != null && c !== false) node.append(c.nodeType ? c : String(c));
    }
    return node;
  }

  function svgIcon(paths, strokeWidth = '1.8', fallback = null) {
    if (!document.createElementNS) return fallback;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', strokeWidth);
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.append(p);
    }
    return svg;
  }

  const store = {
    get(key, fallback) {
      try { return localStorage.getItem(key) ?? fallback; } catch (e) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, value); } catch (e) { /* 隐私模式等 */ }
    },
  };

  let toastTimer = null;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2800);
  }

  function confirmDialog(message) {
    return new Promise((resolve) => {
      if (tg && tg.showConfirm) {
        try { tg.showConfirm(message, (ok) => resolve(!!ok)); return; } catch (e) { /* 旧版客户端 */ }
      }
      resolve(typeof window.confirm === 'function' ? !!window.confirm(message) : true);
    });
  }

  const notice = (text) => app.replaceChildren(el('p', { class: 'notice' }, text));

  function closeSheets() {
    document.querySelectorAll('.sheet-bg').forEach((n) => n.remove());
    if (app.children) {
      [...app.children].forEach((n) => {
        if (n && (n.className === 'sheet-bg' || (n.classList && n.classList.contains && n.classList.contains('sheet-bg')))) {
          n.remove();
        }
      });
    }
  }

  function mountSheet(sheetContent) {
    closeSheets();
    const close = () => bg.remove();
    const bg = el('div', { class: 'sheet-bg', onclick: (e) => { if (e && e.target === bg) close(); } },
      el('div', { class: 'sheet' }, sheetContent(close)));
    app.append(bg);
    return close;
  }

  function extractUrls(text) {
    const matches = String(text || '').match(/https?:\/\/[^\s<>")]+/g);
    return matches ? [...new Set(matches)] : [];
  }

  function encodeQuery(pairs) {
    const out = [];
    for (const [k, v] of pairs) {
      if (v !== '' && v != null) out.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    }
    return out.join('&');
  }

  function decodeQuery(qs) {
    const map = new Map();
    for (const part of String(qs || '').split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const k = eq >= 0 ? part.slice(0, eq) : part;
      const v = eq >= 0 ? part.slice(eq + 1) : '';
      try {
        map.set(decodeURIComponent(k.replace(/\+/g, ' ')), decodeURIComponent(v.replace(/\+/g, ' ')));
      } catch (e) { /* 忽略损坏的编码 */ }
    }
    return { get: (k) => map.get(k) ?? null };
  }

  function buildSearchHash({ q = '', by = 'site', order = 'mr', time = 'a', browse = null } = {}) {
    const trimmed = String(q || '').trim();
    const pairs = [];
    if (browse) {
      pairs.push(['kind', browse.kind]);
      if (browse.kind === 'rank') {
        pairs.push(['time', browse.time]);
      } else {
        pairs.push(['cat', browse.category]);
        if (browse.order && browse.order !== 'mr') pairs.push(['order', browse.order]);
      }
    } else if (trimmed) {
      pairs.push(['q', trimmed]);
      if (by && by !== 'site') pairs.push(['by', by]);
      if (order && order !== 'mr') pairs.push(['order', order]);
      if (order === 'mv' && time && time !== 'a') pairs.push(['time', time]);
    }
    const qs = encodeQuery(pairs);
    return qs ? `#/search?${qs}` : '#/search';
  }

  function parseSearchParams(params) {
    const q = (params.get('q') || '').trim();
    const by = validKey(SEARCH_BY, params.get('by'), 'site');
    let order = validKey(ORDERS, params.get('order'), 'mr');
    const time = validKey(TIMES, params.get('time'), 'a');
    if (time !== 'a' && order !== 'mv') order = 'mv';
    if (q) return { q, by, order, time, browse: null };
    const kind = params.get('kind');
    if (kind === 'rank') {
      const t = validKey(RANKS, params.get('time'), 'w');
      return { q: '', by: 'site', order: 'mr', time: 'a',
        browse: { kind: 'rank', category: '0', order: 'mv', time: t, label: labelOf(RANKS, t) } };
    }
    if (kind === 'cat') {
      const cat = validKey(CATEGORIES, params.get('cat'), '0');
      const ord = validKey(ORDERS, params.get('order'), 'mr');
      return { q: '', by: 'site', order: 'mr', time: 'a',
        browse: { kind: 'cat', category: cat, order: ord, time: 'a', label: labelOf(CATEGORIES, cat) } };
    }
    return { q: '', by: 'site', order: 'mr', time: 'a', browse: null };
  }

  function buildSearchV2Hash({ q = '', by = 'site', sortQ = 'mr', cat = '0', sortB = 'mv_w' } = {}) {
    const trimmed = String(q || '').trim();
    const pairs = [];
    if (trimmed) {
      pairs.push(['q', trimmed]);
      if (by && by !== 'site') pairs.push(['by', by]);
      if (sortQ && sortQ !== 'mr') pairs.push(['sort', sortQ]);
    } else {
      if (cat && cat !== '0') pairs.push(['cat', cat]);
      if (sortB && sortB !== 'mv_w') pairs.push(['sort', sortB]);
    }
    const qs = encodeQuery(pairs);
    return qs ? `#/search?${qs}` : '#/search';
  }

  function parseSearchV2Params(params) {
    const q = (params.get('q') || '').trim();
    const by = validKey(SEARCH_BY, params.get('by'), 'site');
    let rawSort = params.get('sort') || '';
    if (!rawSort && params.get('order')) {
      const o = params.get('order');
      const t = params.get('time') || 'a';
      rawSort = o === 'mv' && t !== 'a' ? `mv_${t}` : o;
    }
    if (q) return { q, by, sortQ: validKey(SORTS, rawSort, 'mr'), cat: '0', sortB: 'mv_w' };
    const cat = validKey(CATEGORIES, params.get('cat'), '0');
    return { q: '', by: 'site', sortQ: 'mr', cat, sortB: validKey(SORTS, rawSort, 'mv_w') };
  }

  function rememberSearch(key, st) {
    S.searchCache.delete(key);
    S.searchCache.set(key, st);
    while (S.searchCache.size > SEARCH_CACHE_MAX) {
      S.searchCache.delete(S.searchCache.keys().next().value);
    }
  }

  function syncCachedAlbumState(jmId, patch) {
    for (const st of S.searchCache.values()) {
      for (const it of st.items) {
        if (it.jmId === jmId) Object.assign(it, patch);
      }
    }
  }

  // ---- 回到顶部快捷按钮（非阅读页下滑超过阈值时显示） ----
  const topIcon = () => svgIcon(['M5 4h14', 'M12 20V8M7 13l5-5 5 5'], '2.2', '↑');
  const searchIcon = () => svgIcon(['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.35-4.35'], '1.8', null);

  function scrollToTop() {
    const y = window.scrollY || 0;
    const h = typeof innerHeight === 'number' ? innerHeight : 700;
    if (y > h * 4) window.scrollTo(0, Math.round(h * 1.2));
    try {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (e) {
      window.scrollTo(0, 0);
    }
  }

  const toTopBtn = el('button', {
    class: 'to-top', type: 'button', 'aria-label': '回到顶部', title: '回到顶部',
    onclick: () => scrollToTop(),
  }, topIcon());
  document.body.append(toTopBtn);

  function updateToTop() {
    const show = parse().view !== 'reader' && (window.scrollY || 0) > TO_TOP_THRESHOLD;
    if (show) toTopBtn.classList.add('on');
    else toTopBtn.classList.remove('on');
  }
  window.addEventListener('scroll', updateToTop, { passive: true });
  const openLink = (url) => {
    try { if (tg && tg.openTelegramLink && url.startsWith('https://t.me/')) { tg.openTelegramLink(url); return; } } catch (e) { /* 旧版客户端 */ }
    if (typeof window.open === 'function') window.open(url, '_blank');
  };

  // ---- 精选断点处理与 >48h 旧消息手动清理弹层 ----
  function openCheckpointSheet({ jmId, notice: noteText = '', error = '', onDone }) {
    const urls = extractUrls(noteText);
    const infoText = String(noteText || error || '').trim();
    mountSheet((close) => {
      const retryBtn = el('button', {
        type: 'button',
        class: 'primary',
        onclick: () => submit(true),
      }, '已核对频道，清除断点并重试');
      const clearOnlyBtn = el('button', {
        type: 'button',
        class: 'secondary',
        onclick: () => submit(false),
      }, '仅清除断点');
      const cancelBtn = el('button', {
        type: 'button',
        class: 'btn-ghost',
        onclick: () => close(),
      }, '取消');

      async function submit(retry) {
        retryBtn.disabled = true;
        clearOnlyBtn.disabled = true;
        try {
          const r = await api('/api/publish/clear-checkpoint', { jmId, retry });
          close();
          if (retry) {
            toast(r.result === 'done' ? '精选已存在' : '已清除断点并重新加入队列');
          } else {
            toast('已清除失败断点');
          }
          if (onDone) await onDone(r);
        } catch (err) {
          toast(err.message);
          retryBtn.disabled = false;
          clearOnlyBtn.disabled = false;
        }
      }

      return [
        el('h3', {}, `处理上传断点 · JM${jmId}`),
        el('p', { class: 'sheet-desc' }, '上次上传在部分分卷发送后中断。请先核对或删除频道内已发送的分卷消息，再清除断点重新上传。'),
        infoText ? el('div', { class: 'sheet-box' }, infoText) : null,
        urls.length ? el('div', { class: 'link-list' }, urls.map((url, idx) =>
          el('button', {
            type: 'button',
            class: 'link-item',
            onclick: (e) => { e?.preventDefault?.(); e?.stopPropagation?.(); openLink(url); },
          },
          el('span', { class: 'clip' }, urls.length > 1 ? `已发分卷 ${idx + 1}：${url}` : url),
          el('span', { class: 'link-act' }, '查看')))) : null,
        el('div', { class: 'sheet-actions' }, retryBtn, clearOnlyBtn, cancelBtn),
      ];
    });
  }

  function openManualDeleteSheet(manualUrls, deletedCount = 0) {
    mountSheet((close) => [
      el('h3', {}, '需手动删除旧频道帖子'),
      el('p', { class: 'sheet-desc' },
        `已移除精选记录${deletedCount ? `并自动删除 ${deletedCount} 条频道消息` : ''}。以下 ${manualUrls.length} 条帖子发送已超过 48 小时，Telegram 限制 Bot 无法自动删除，请点击打开后在频道内手动删除：`),
      el('div', { class: 'link-list' }, manualUrls.map((url) =>
        el('button', {
          type: 'button',
          class: 'link-item',
          onclick: (e) => { e?.preventDefault?.(); e?.stopPropagation?.(); openLink(url); },
        },
        el('span', { class: 'clip' }, url),
        el('span', { class: 'link-act' }, '打开')))),
      el('button', { type: 'button', class: 'primary', onclick: () => close() }, '完成'),
    ]);
  }

  // ---- 登录与请求 ----
  let loggingIn = null;
  let session = 0;
  function login() {
    if (!loggingIn) loggingIn = authenticate().finally(() => { loggingIn = null; });
    return loggingIn;
  }

  async function authenticate() {
    const r = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: tg.initData }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.detail || `登录失败（${r.status}）`);
    session++;
    S.token = d.token;
    S.user = d.user;
    return d;
  }

  function checkAbort(signal) {
    if (signal && signal.aborted) throw new DOMException('已取消', 'AbortError');
  }

  async function request(path, opts = {}) {
    const start = session;
    const send = () => fetch(path, { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${S.token}` } });
    checkAbort(opts.signal);
    const r = await send();
    checkAbort(opts.signal);
    if (r.status !== 401) return r;
    // 并发 401 共用一次登录。旧请求的响应可能在登录完成后才到达。
    if (start === session) await login();
    checkAbort(opts.signal);
    return send();
  }

  async function api(path, body, opts = {}) {
    if (body !== undefined) {
      opts = { ...opts, method: 'POST', body: JSON.stringify(body),
        headers: { ...opts.headers, 'Content-Type': 'application/json' } };
    }
    const r = await request(path, opts);
    const d = await r.json().catch(() => ({}));
    checkAbort(opts.signal);
    if (!r.ok) throw new Error(d.detail || `请求失败（${r.status}）`);
    return d;
  }

  // 封面共用一个观察器。滚回屏幕时可能需要重新解码，卡片移除前保留 URL。
  const covers = new Map();
  const coverObserver = new IntersectionObserver((entries) => {
    for (const { target: img, isIntersecting } of entries) {
      const item = covers.get(img);
      if (!isIntersecting || !item || item.controller || item.url) continue;
      coverObserver.unobserve(img);
      loadCover(img, item);
    }
  }, { rootMargin: '100% 0px' });

  function coverImage(jmId) {
    const img = el('img', { alt: '' });
    covers.set(img, { jmId });
    coverObserver.observe(img);
    return img;
  }

  function releaseCover(img) {
    const item = covers.get(img);
    if (!item) return;
    covers.delete(img);
    coverObserver.unobserve(img);
    img.onload = img.onerror = null;
    if (item.controller) item.controller.abort();
    if (item.url) URL.revokeObjectURL(item.url);
  }

  async function loadCover(img, item) {
    item.controller = new AbortController();
    const { signal } = item.controller;
    try {
      const r = await request(`/jmcover/${item.jmId}`, { signal });
      if (!r.ok) return releaseCover(img);
      const blob = await r.blob();
      if (signal.aborted || !img.isConnected) return releaseCover(img);
      item.url = URL.createObjectURL(blob);
      img.onload = () => {
        item.controller = null;
        img.onload = img.onerror = null;
      };
      img.onerror = () => releaseCover(img);
      img.src = item.url;
    } catch (e) {
      releaseCover(img);
    }
  }

  // 筛选和刷新搜索结果也会移除卡片，此时路由并未改变。
  new MutationObserver((records) => {
    if (covers.size && records.some((r) => r.removedNodes.length)) {
      for (const img of covers.keys()) if (!img.isConnected) releaseCover(img);
    }
  }).observe(app, { childList: true, subtree: true });

  // ---- 路由与导航历史栈 ----
  let bIdx = 0;
  let renderSeq = 0;
  const browserEntries = [];

  function parse(hash = location.hash) {
    const raw = String(hash || '').replace(/^#\/?/, '');
    const qIdx = raw.indexOf('?');
    const pathPart = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
    const query = qIdx >= 0 ? raw.slice(qIdx + 1) : '';
    const parts = pathPart.split('/').filter(Boolean);
    if ((parts[0] === 'a' || parts[0] === 'jm') && parts[1]) return { view: 'album', jm: Number(parts[1]) };
    if (parts[0] === 'r' && parts[1]) return { view: 'reader', photo: Number(parts[1]), page: Number(parts[2]) || null };
    if (parts[0] === 'folders') return { view: 'folders' };
    if (parts[0] === 'search') return { view: 'search', params: decodeQuery(query) };
    if (parts[0] === 'jobs') return { view: 'jobs' };
    return { view: 'library' };
  }

  function currentHash() {
    return S.stack[S.stack.length - 1] || location.hash || '#/';
  }

  function snapshotEntry(hash) {
    return { hash, stack: [...S.stack], tab: S.tab };
  }

  function setUrlHash(hash, push, base = '') {
    const url = base ? base + hash : hash;
    if (push && typeof history.pushState === 'function') {
      history.pushState({ bIdx }, '', url);
    } else if (typeof history.replaceState === 'function') {
      history.replaceState({ bIdx }, '', url);
    }
    if (!('href' in location)) location.hash = hash;
  }

  function pushRoute(hash) {
    if (!hash || hash === currentHash()) return;
    S.stack.push(hash);
    bIdx++;
    browserEntries.length = bIdx;
    browserEntries[bIdx] = snapshotEntry(hash);
    setUrlHash(hash, true);
    return render();
  }

  function replaceRoute(hash, rerender = true) {
    if (!hash) return;
    S.stack[S.stack.length - 1] = hash;
    browserEntries[bIdx] = snapshotEntry(hash);
    setUrlHash(hash, false);
    if (rerender) return render();
  }

  function switchTab(targetTab, currentVisualTab) {
    if (currentVisualTab) S.savedStacks[currentVisualTab] = [...S.stack];
    const next = S.savedStacks[targetTab];
    S.stack = next && next.length ? [...next] : [TAB_ROOT[targetTab]];
    S.tab = targetTab;
    const hash = S.stack[S.stack.length - 1];
    bIdx++;
    browserEntries.length = bIdx;
    browserEntries[bIdx] = snapshotEntry(hash);
    setUrlHash(hash, true);
    return render();
  }

  function goBack() {
    if (S.stack.length <= 1) return;
    const prevHash = S.stack[S.stack.length - 2];
    const prevEntry = bIdx > 0 ? browserEntries[bIdx - 1] : null;
    if (prevEntry && prevEntry.hash === prevHash
        && prevEntry.stack.length === S.stack.length - 1
        && typeof history.back === 'function') {
      history.back();
      return;
    }
    S.stack.pop();
    browserEntries[bIdx] = snapshotEntry(prevHash);
    setUrlHash(prevHash, false);
    return render();
  }

  function onPopState(e) {
    const state = e && e.state !== undefined ? e.state : history.state;
    if (state && typeof state.bIdx === 'number' && browserEntries[state.bIdx]) {
      bIdx = state.bIdx;
      const entry = browserEntries[bIdx];
      S.stack = [...entry.stack];
      S.tab = entry.tab;
      return render();
    }
    const hash = location.hash || '#/';
    if (hash === currentHash()) return;
    S.stack.push(hash);
    bIdx++;
    browserEntries.length = bIdx;
    browserEntries[bIdx] = snapshotEntry(hash);
    setUrlHash(hash, false);
    return render();
  }

  app.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (e.target && e.target.closest && e.target.closest('button')) return;
    const link = e.target && e.target.closest && e.target.closest('a[href^="#/"]');
    if (!link) return;
    e.preventDefault();
    pushRoute(link.getAttribute('href'));
  });

  function themeDark(dark) {
    try {
      tg.setHeaderColor(dark ? '#000000' : 'bg_color');
      tg.setBackgroundColor(dark ? '#000000' : 'bg_color');
    } catch (e) { /* 旧版客户端不支持 */ }
  }

  async function render() {
    const seq = ++renderSeq;
    const isCurrent = () => seq === renderSeq;
    for (const img of covers.keys()) releaseCover(img);
    if (S.cleanup) { S.cleanup(); S.cleanup = null; }
    closeSheets();
    document.body.classList.remove('reading');
    themeDark(false);
    const route = parse();
    // 新页面画好之后再滚动，避免旧页面先跳到顶部；需要恢复位置的页面自己设置 S.scrollTo，null 表示不动
    S.scrollTo = 0;
    try {
      if (route.view === 'album') await renderAlbum(route.jm, isCurrent);
      else if (route.view === 'reader') await renderReader(route.photo, route.page);
      else if (route.view === 'folders') await renderFolders(isCurrent);
      else if (route.view === 'search') await (S.ui2 ? renderSearchV2(route.params, isCurrent) : renderSearch(route.params, isCurrent));
      else if (route.view === 'jobs') await renderJobs(isCurrent);
      else await renderLibrary(isCurrent);
    } catch (e) {
      if (e.name === 'AbortError' || !isCurrent()) return;
      notice(e.message || String(e));
    }
    if (!isCurrent()) return;
    if (S.scrollTo !== null) window.scrollTo(0, S.scrollTo);
    updateToTop();
    if (tg && tg.BackButton) S.stack.length <= 1 ? tg.BackButton.hide() : tg.BackButton.show();
  }

  // 从上次读到的位置继续读这本：返回要跳转的路由
  async function continueTarget(jm) {
    try {
      const a = await api(`/api/album/${jm}`);
      if (a.progress) return `#/r/${a.progress.photoId}/${a.progress.page}`;
      if (a.chapters.length) return `#/r/${a.chapters[0].photoId}`;
      return `#/a/${jm}`;
    } catch (e) {
      toast(e.message);
      return '#/';
    }
  }

  // ---- 书架（继续阅读置顶 + 本地 0ms 秒搜 + 阅读记录移除） ----
  function buildShelfIndex(it) {
    return [
      it.title || '',
      `jm${it.jmId}`,
      `jm-${it.jmId}`,
      String(it.jmId || ''),
      ...(it.authors || []),
      ...(it.works || []),
      ...(it.tags || []),
    ].join('\n').toLowerCase();
  }

  function parseShelfQuery(raw) {
    const s = String(raw || '').replace(/\u3000/g, ' ');
    const tokens = [];
    let i = 0;
    const n = s.length;
    const isSpace = (ch) => /\s/.test(ch);
    const isPipe = (ch) => ch === '|' || ch === '\uFF5C';
    const isSign = (ch) => ch === '+' || ch === '\uFF0B' || ch === '-' || ch === '\uFF0D';

    while (i < n) {
      while (i < n && isSpace(s[i])) i++;
      if (i >= n) break;

      if (isPipe(s[i])) {
        tokens.push({ type: 'or' });
        i++;
        continue;
      }

      let op = null;
      if (isSign(s[i])) {
        while (i < n && isSign(s[i])) {
          op = (s[i] === '-' || s[i] === '\uFF0D') ? '-' : '+';
          i++;
        }
        if (i >= n || isSpace(s[i]) || isPipe(s[i])) continue;
      }

      if (s[i] === '"') {
        i++;
        const start = i;
        while (i < n && s[i] !== '"') i++;
        const phrase = s.slice(start, i).toLowerCase();
        if (i < n && s[i] === '"') i++;
        if (phrase.trim()) tokens.push({ type: 'term', neg: op === '-', value: phrase });
        continue;
      }

      const start = i;
      while (i < n && !isSpace(s[i]) && !isPipe(s[i]) && s[i] !== '"') i++;
      const word = s.slice(start, i).toLowerCase();
      if (!word) continue;
      if (op === null && word === 'or') {
        tokens.push({ type: 'or', word: true });
      } else {
        tokens.push({ type: 'term', neg: op === '-', value: word });
      }
    }

    if (tokens.length === 1 && tokens[0].type === 'or' && tokens[0].word) {
      tokens[0] = { type: 'term', neg: false, value: 'or' };
    }

    const excludes = [];
    const clauses = [];
    let current = [];
    for (const tok of tokens) {
      if (tok.type === 'or') {
        if (current.length) {
          clauses.push(current);
          current = [];
        }
      } else if (tok.neg) {
        excludes.push(tok.value);
      } else {
        current.push(tok.value);
      }
    }
    if (current.length) clauses.push(current);

    return { active: clauses.length > 0 || excludes.length > 0, clauses, excludes };
  }

  function matchShelfQuery(blob, parsed) {
    if (!parsed.active) return true;
    for (const ex of parsed.excludes) {
      if (blob.includes(ex)) return false;
    }
    if (!parsed.clauses.length) return true;
    return parsed.clauses.some((clause) => clause.every((term) => blob.includes(term)));
  }

  function formatContinueMeta(it) {
    const p = it.progress;
    if (!p) return '';
    const page = p.page || 1;
    if (it.chapters > 1) {
      const chTitle = p.chapterTitle ? ` · ${p.chapterTitle}` : '';
      const total = p.chapterPages ? `/${p.chapterPages}` : '';
      return `第 ${p.sort || 1} 章${chTitle} · 第 ${page}${total} 页`;
    }
    const totalPages = p.chapterPages || it.pages || 0;
    return totalPages ? `第 ${page}/${totalPages} 页` : `第 ${page} 页`;
  }

  function continueCard(it, onRemove) {
    const p = it.progress;
    const totalPages = p.chapterPages || (it.chapters <= 1 ? it.pages : 0) || 0;
    const pct = totalPages > 0 ? Math.min(100, Math.max(3, Math.round(((p.page || 1) / totalPages) * 100))) : 0;
    const removeBtn = el('button', {
      type: 'button',
      class: 'btn-quiet danger-text',
      'aria-label': '移除阅读记录',
      onclick: (e) => {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        onRemove(it, removeBtn);
      },
    }, '移除');

    return el('div', { class: 'continue-card', 'data-jm': it.jmId },
      el('a', { class: 'continue-main', href: `#/r/${p.photoId}/${p.page || 1}` },
        el('div', { class: 'cover continue-cover' }, coverImage(it.jmId)),
        el('div', { class: 'continue-body' },
          el('div', { class: 'continue-title' }, it.title || `JM${it.jmId}`),
          el('div', { class: 'continue-meta' }, formatContinueMeta(it)),
          totalPages > 0 ? el('div', { class: 'mini-bar', style: `--p: ${pct}%` }) : null)),
      el('div', { class: 'continue-foot' },
        el('a', { class: 'btn-quiet', href: `#/a/${it.jmId}` }, '详情'),
        removeBtn));
  }

  async function renderLibrary(isCurrent = () => true) {
    S.tab = 'library';
    const data = await api('/api/library');
    if (!isCurrent()) return;
    let filter = store.get('jm.filter', 'all');
    let folder = Number(store.get('jm.folder', '0')) || 0;
    if (folder && !data.folders.some((f) => f.id === folder)) folder = 0;

    const shelfInput = el('input', {
      type: 'search',
      class: 'shelf-input',
      placeholder: '搜索书架：标题、作者、标签、JM号',
      autocomplete: 'off',
      value: S.libraryQuery || '',
    });
    const clearBtn = el('button', {
      type: 'button',
      class: 'clear-btn',
      'aria-label': '清空',
      hidden: !shelfInput.value,
      onclick: () => {
        shelfInput.value = '';
        S.libraryQuery = '';
        resetScroll();
        draw();
        shelfInput.focus();
      },
    }, '×');
    const toolbar = el('div', { class: 'shelf-toolbar' },
      el('div', { class: 'shelf-search-box' }, searchIcon(), shelfInput, clearBtn));

    const continueList = el('div', { class: 'continue-list' });
    const continueSec = el('section', { class: 'continue-sec', hidden: true },
      el('div', { class: 'sec-head' }, el('h2', {}, '继续阅读')),
      continueList);

    const count = el('span', { class: 'muted' });
    const seg = el('div', { class: 'seg' });
    const chips = el('div', { class: 'chips' });
    const grid = el('div', { class: 'grid' });
    const empty = el('p', { class: 'notice' });

    const resetScroll = () => { S.libraryScroll = 0; window.scrollTo(0, 0); };

    const removeProgressOnShelf = async (it, btn) => {
      if (btn) btn.disabled = true;
      const keepScroll = window.scrollY || 0;
      try {
        const res = await api('/api/progress/delete', { jmId: it.jmId });
        const stillFav = res.fav !== undefined ? !!res.fav : !!it.fav;
        if (stillFav) {
          it.progress = null;
          syncCachedAlbumState(it.jmId, { fav: true });
        } else {
          data.items = data.items.filter((x) => x.jmId !== it.jmId);
        }
        draw();
        S.libraryScroll = keepScroll;
        window.scrollTo(0, keepScroll);
        toast(stillFav ? '已清除阅读进度' : '已移除阅读记录');
      } catch (err) {
        toast(err.message);
        if (btn) btn.disabled = false;
      }
    };

    const draw = () => {
      const qRaw = String(shelfInput.value || '');
      const qTrim = qRaw.replace(/\u3000/g, ' ').trim();
      const parsed = parseShelfQuery(qRaw);
      clearBtn.hidden = !qRaw;

      seg.replaceChildren(...[['all', '全部'], ['fav', '已收藏'], ['unfav', '未收藏']].map(([key, label]) =>
        el('button', {
          type: 'button',
          class: key === filter ? 'on' : '',
          onclick: () => { filter = key; store.set('jm.filter', key); resetScroll(); draw(); },
        }, label)));

      chips.hidden = filter !== 'fav';
      chips.replaceChildren(
        el('button', {
          type: 'button',
          class: folder === 0 ? 'chip on' : 'chip',
          onclick: () => { folder = 0; store.set('jm.folder', '0'); resetScroll(); draw(); },
        }, '全部收藏夹'),
        ...data.folders.map((f) => el('button', {
          type: 'button',
          class: folder === f.id ? 'chip on' : 'chip',
          onclick: () => { folder = f.id; store.set('jm.folder', String(f.id)); resetScroll(); draw(); },
        }, `${f.name} ${f.count}`)),
        el('button', { type: 'button', class: 'chip ghost', onclick: () => pushRoute('#/folders') }, '管理收藏夹'));

      let scoped = data.items;
      if (filter === 'fav') scoped = scoped.filter((i) => i.fav && (!folder || (i.folders || []).includes(folder)));
      else if (filter === 'unfav') scoped = scoped.filter((i) => !i.fav);

      const items = parsed.active
        ? scoped.filter((i) => matchShelfQuery(i._q || (i._q = buildShelfIndex(i)), parsed))
        : scoped;

      const recent = !parsed.active
        ? data.items
            .map((item, idx) => ({ item, idx }))
            .filter(({ item }) => item.progress && item.progress.photoId)
            .sort((a, b) => ((b.item.progress.updatedAt || 0) - (a.item.progress.updatedAt || 0)) || (a.idx - b.idx))
            .slice(0, 3)
            .map(({ item }) => item)
        : [];

      continueSec.hidden = !recent.length;
      continueList.classList.toggle('single', recent.length === 1);
      if (recent.length) continueList.replaceChildren(...recent.map((it) => continueCard(it, removeProgressOnShelf)));
      else continueList.replaceChildren();

      count.textContent = parsed.active ? `匹配 ${items.length} / 共 ${scoped.length} 本` : `${items.length} 本`;
      grid.replaceChildren(...items.map((it) => card(it, removeProgressOnShelf)));
      empty.hidden = items.length > 0;
      empty.textContent = parsed.active
        ? `书架里没有匹配“${qTrim}”的作品`
        : data.items.length
          ? (filter === 'fav' ? '这里还没有作品。在作品页点“收藏”，或在 Bot 里点“收藏”。' : '没有符合条件的作品。')
          : '书架是空的。收藏的作品和读过的作品会出现在这里。可以在“搜索”里找作品，或者在 Bot 里发 JM 号。';
    };

    shelfInput.addEventListener('input', () => {
      S.libraryQuery = shelfInput.value;
      resetScroll();
      draw();
    });
    shelfInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && shelfInput.value) {
        e.preventDefault();
        shelfInput.value = '';
        S.libraryQuery = '';
        resetScroll();
        draw();
      }
    });

    draw();
    app.replaceChildren(tabsBar('library'), toolbar, continueSec, seg, chips, el('div', { class: 'sub' }, count), grid, empty);
    S.scrollTo = S.libraryScroll;
    const onScroll = () => { S.libraryScroll = window.scrollY || 0; };
    window.addEventListener('scroll', onScroll, { passive: true });
    S.cleanup = () => window.removeEventListener('scroll', onScroll);
  }

  function card(it, onRemoveProgress) {
    const meta = [];
    if (it.chapters > 1) meta.push(`${it.chapters} 章`);
    else if (it.pages) meta.push(`${it.pages} 页`);
    if (it.progress) meta.push(it.chapters > 1 ? `读到 ${it.progress.sort}-${it.progress.page}` : `读到 ${it.progress.page}`);

    let quickRemove = null;
    if (!it.fav && it.progress && onRemoveProgress) {
      const rmBtn = el('button', {
        type: 'button',
        class: 'card-remove',
        'aria-label': '移除阅读记录',
        title: '移除阅读记录',
        onclick: (e) => {
          e?.preventDefault?.();
          e?.stopPropagation?.();
          onRemoveProgress(it, rmBtn);
        },
      }, '×');
      quickRemove = rmBtn;
    }

    return el('a', { class: 'card', href: `#/a/${it.jmId}`, 'data-jm': it.jmId },
      el('div', { class: 'cover' },
        coverImage(it.jmId),
        it.pick ? el('span', { class: 'badge' }, '精选') : null,
        it.fav ? el('span', { class: 'badge right' }, '已收藏') : quickRemove),
      el('div', { class: 't' }, it.title || `JM${it.jmId}`),
      el('div', { class: 'm' }, meta.join(' · ') || `JM${it.jmId}`));
  }

  // ---- 收藏夹管理 ----
  async function renderFolders(isCurrent = () => true) {
    const { folders } = await api('/api/folders');
    if (!isCurrent()) return;
    const name = el('input', { class: 'input', placeholder: '新收藏夹的名字', maxLength: 30 });
    const create = el('button', {
      type: 'button',
      class: 'primary small',
      onclick: async () => {
        try { await api('/api/folders', { name: name.value }); render(); } catch (e) { toast(e.message); }
      },
    }, '新建');

    const row = (f) => {
      const info = el('div', { class: 'grow' }, el('div', {}, f.name), el('div', { class: 'muted small num' },
        `${f.count} 本` + (f.source === 'jm' ? ' · 由 JM 同步，不能手动修改' : f.default ? ' · 默认' : '')));
      const actions = [];
      if (f.source === 'local') {
        actions.push(el('button', {
          type: 'button',
          class: 'chip',
          onclick: () => {
            const input = el('input', { class: 'input', value: f.name, maxLength: 30 });
            li.replaceChildren(input,
              el('button', {
                type: 'button',
                class: 'chip',
                onclick: async () => {
                  try { await api(`/api/folders/${f.id}/rename`, { name: input.value }); render(); } catch (e) { toast(e.message); }
                },
              }, '保存'),
              el('button', { type: 'button', class: 'chip ghost', onclick: () => render() }, '取消'));
            input.focus();
          },
        }, '改名'));
      }
      if (f.source === 'local' && !f.default) {
        actions.push(el('button', {
          type: 'button',
          class: 'chip danger',
          onclick: async () => {
            if (!await confirmDialog(`删除收藏夹“${f.name}”？里面的作品不会被删除。`)) return;
            try { await api(`/api/folders/${f.id}/delete`, {}); render(); } catch (e) { toast(e.message); }
          },
        }, '删除'));
      }
      const li = el('li', { class: 'folder-row' }, info, ...actions);
      return li;
    };

    app.replaceChildren(el('div', { class: 'album' },
      el('h2', {}, '收藏夹'),
      el('p', { class: 'muted small' }, '作品放进任意一个收藏夹就算收藏。收藏只是记下来，不会下载或上传。'),
      el('div', { class: 'row' }, name, create),
      el('ol', { class: 'chapters' }, folders.map(row))));
  }

  // ---- 作品（书架、搜索结果、任务都进这一页） ----
  async function renderAlbum(jm, isCurrent = () => true) {
    let a = await api(`/api/album/${jm}`);
    if (!isCurrent()) return;
    jm = a.jmId;  // 输入的可能是章节号，后续收藏、上传和刷新都用作品号
    syncCachedAlbumState(jm, { fav: a.fav, pick: a.pick });
    const multi = a.chapters.length > 1;
    const alertSlot = el('div', {});
    const actions = el('div', { class: 'actions' });
    const pickBox = el('div', { class: 'actions' });
    const statusLine = el('p', { class: 'muted small' });
    const chapterWrap = el('div', {});
    let prog = null;   // 上传精选的进度条：每次轮询只改宽度和文字，不重建
    let timer = null;

    const isOwner = () => Boolean(S.user && S.user.owner);

    const readTarget = () => {
      const p = a.progress;
      const at = p && a.chapters.find((c) => c.photoId === p.photoId);
      if (at) {
        return { label: multi ? `继续阅读：第 ${at.sort} 章 第 ${p.page} 页` : `继续阅读：第 ${p.page} 页`,
          hash: `#/r/${at.photoId}/${p.page}` };
      }
      return { label: '开始阅读', hash: a.chapters.length ? `#/r/${a.chapters[0].photoId}` : null };
    };

    const progressBox = () => {
      const bar = el('span', { class: 'bar' });
      const label = el('span', { class: 'label' });
      const btn = el('button', { type: 'button', class: 'progress-btn', disabled: true }, bar, label);
      const text = el('p', { class: 'muted small progress-text' });
      return { box: el('div', { class: 'progress-box' }, btn, text), btn, label, text };
    };
    const updateProgress = (pg) => {
      const percent = pg ? pg.percent : 0;
      prog.btn.classList.toggle('queued', !!(pg && pg.queued));
      prog.btn.style.setProperty('--p', `${percent}%`);
      prog.label.textContent = pg && pg.queued ? '排队中' : `上传精选 ${percent}%`;
      prog.text.textContent = pg ? pg.text : '准备中';
    };

    const drawStatus = () => {
      const member = a.folders.filter((f) => f.member).map((f) => f.name);
      const pickText = { done: '已上传', running: '上传中' }[a.pick] || (a.failedPublish ? '上次上传失败' : '未上传');
      statusLine.textContent = `收藏：${member.length ? member.join('、') : '未收藏'}　精选：${pickText}`;
    };

    const drawChapters = () => {
      if (!multi) { chapterWrap.replaceChildren(); return; }
      const p = a.progress;
      const list = el('ol', { class: 'chapters' }, a.chapters.map((c) => {
        const here = p && p.photoId === c.photoId;
        const info = here ? `读到 ${p.page}${c.pages ? `/${c.pages}` : ''}` : (c.pages ? `${c.pages} 页` : '');
        return el('li', {}, el('a', { href: `#/r/${c.photoId}` },
          el('span', { class: 'name' }, `第 ${c.sort} 章  ${c.title}`),
          el('span', { class: here ? 'info here' : 'info' }, info + (c.cached ? (info ? ' · 已缓存' : '已缓存') : ''))));
      }));
      chapterWrap.replaceChildren(el('h3', {}, `章节（${a.chapters.length}）`), list);
    };

    const triggerPublish = async (btn, needConfirm) => {
      if (needConfirm && !await confirmDialog('上传精选：从 JM 取整本，生成 PDF 发到精选频道，方便在 Telegram 里长期保存、离线看。确定吗？')) {
        return;
      }
      btn.disabled = true;
      try {
        const r = await api('/api/publish', { jmId: jm });
        toast(r.result === 'done' ? '已经上传过了' : '已加入队列，进度也会发到 Bot 私聊');
      } catch (err) {
        toast(err.message);
      }
      await refresh(true);
    };

    const showCheckpointModal = () => {
      const fp = a.failedPublish || {};
      openCheckpointSheet({
        jmId: jm,
        notice: fp.notice || '',
        error: fp.error || '',
        onDone: () => refresh(true),
      });
    };

    const drawActions = () => {
      const read = readTarget();
      const readBtn = el('button', {
        type: 'button',
        class: 'primary',
        disabled: !read.hash,
        onclick: () => pushRoute(read.hash),
      }, read.hash ? read.label : '没有章节');

      let favBtn;
      if (a.fav) {
        favBtn = el('button', { type: 'button', class: 'secondary', onclick: () => openFolderSheet(a) }, '管理收藏夹');
      } else {
        const btn = el('button', {
          type: 'button',
          class: 'secondary',
          onclick: async () => {
            btn.disabled = true;
            try { await api('/api/favorite', { jmId: jm }); toast('已收藏到默认收藏夹'); } catch (err) { toast(err.message); }
            await refresh(true);
          },
        }, '收藏');
        favBtn = btn;
      }

      // 失败上传提示横幅
      const fp = a.pick === 'none' ? a.failedPublish : null;
      if (fp) {
        const blocked = Boolean(fp.blocked);
        const bodyText = fp.error || (blocked ? '上传在部分分卷发送后中断。' : '上传过程中发生异常，可直接重新尝试。');
        const extraNote = blocked && !isOwner() ? '（存在未确认的分卷断点，需管理员处理）' : '';
        alertSlot.replaceChildren(el('div', { class: 'alert-card' },
          el('div', { class: 'alert-title' }, blocked ? '上传精选中断（存在分卷断点）' : '上次上传精选失败'),
          el('div', { class: 'alert-body' }, bodyText + extraNote),
          blocked && isOwner() ? el('div', { class: 'alert-act' },
            el('button', {
              type: 'button',
              class: 'job-btn warn',
              onclick: () => showCheckpointModal(),
            }, '处理失败断点并重试')) : null));
      } else {
        alertSlot.replaceChildren();
      }

      prog = null;
      const actionChildren = [readBtn];
      const pickChildren = [];

      if (a.pick === 'done') {
        actionChildren.push(favBtn);
        const viewBtn = el('button', { type: 'button', class: 'secondary', onclick: () => openLink(a.pickLink) }, '查看精选');
        if (isOwner()) {
          const delBtn = el('button', {
            type: 'button',
            class: 'btn-danger-outline',
            onclick: async () => {
              if (!await confirmDialog(`确认删除 JM${jm} 的精选？精选频道里的 PDF 帖子会一起删除，收藏和阅读进度不受影响。`)) return;
              delBtn.disabled = true;
              try {
                const res = await api('/api/pick/remove', { jmId: jm });
                syncCachedAlbumState(jm, { pick: 'none' });
                const manual = Array.isArray(res.manual) ? res.manual.filter(Boolean) : [];
                toast(manual.length ? `已删除精选，${manual.length} 条旧消息需手动删除` : '已删除精选');
                await refresh(true);
                if (manual.length) openManualDeleteSheet(manual, res.deleted || 0);
              } catch (err) {
                toast(err.message);
                delBtn.disabled = false;
              }
            },
          }, '删除精选');
          pickChildren.push(el('div', { class: 'action-row' }, viewBtn, delBtn));
        } else {
          pickChildren.push(viewBtn);
        }
      } else if (a.pick === 'running') {
        actionChildren.push(favBtn);
        prog = progressBox();
        updateProgress(a.pickProgress);
        pickChildren.push(prog.box);
      } else {
        let pubBtn;
        if (fp && fp.blocked) {
          pubBtn = el('button', {
            type: 'button',
            class: 'secondary',
            disabled: !isOwner(),
            onclick: () => showCheckpointModal(),
          }, '上传精选');
        } else if (fp) {
          const btn = el('button', {
            type: 'button',
            class: 'secondary',
            onclick: () => triggerPublish(btn, false),
          }, '重新上传精选');
          pubBtn = btn;
        } else {
          const btn = el('button', {
            type: 'button',
            class: 'secondary',
            onclick: () => triggerPublish(btn, true),
          }, '上传精选');
          pubBtn = btn;
        }
        actionChildren.push(el('div', { class: 'action-row' }, favBtn, pubBtn));
      }

      if (a.progress) {
        const clearLabel = a.fav ? '清除阅读进度' : '移除阅读记录（移出书架）';
        const clearProgBtn = el('button', {
          type: 'button',
          class: 'btn-ghost',
          onclick: async () => {
            const msg = a.fav
              ? '确认清除这部作品的阅读进度？收藏和精选不受影响。'
              : '确认移除阅读记录？未收藏的作品移除后将不再显示在书架中。';
            if (!await confirmDialog(msg)) return;
            clearProgBtn.disabled = true;
            try {
              const res = await api('/api/progress/delete', { jmId: jm });
              toast(res.fav ? '已清除阅读进度' : '已移除阅读记录');
              await refresh(true);
            } catch (err) {
              toast(err.message);
              clearProgBtn.disabled = false;
            }
          },
        }, clearLabel);
        pickChildren.push(clearProgBtn);
      }

      actions.replaceChildren(...actionChildren);
      pickBox.replaceChildren(...pickChildren);
      pickBox.hidden = !pickChildren.length;
      drawStatus();
      drawChapters();
    };

    // 重新取状态：上传中只更新进度条；状态变了才重画按钮
    const refresh = async (force) => {
      let b;
      try { b = await api(`/api/album/${jm}`); } catch (e) { return; }
      const fpChanged = JSON.stringify(b.failedPublish || null) !== JSON.stringify(a.failedPublish || null);
      const progChanged = JSON.stringify(b.progress || null) !== JSON.stringify(a.progress || null);
      const changed = force === true || b.pick !== a.pick || b.fav !== a.fav || fpChanged || progChanged;
      const finished = a.pick === 'running' && b.pick !== 'running';
      a = b;
      syncCachedAlbumState(jm, { fav: a.fav, pick: a.pick });
      if (changed || !prog) drawActions();
      else updateProgress(a.pickProgress);
      if (finished) toast(a.pick === 'done' ? '精选已上传' : '上传精选没有完成，可以到“任务”里看原因');
      if (a.pick === 'running' && !timer) timer = setInterval(refresh, 1500);
      if (a.pick !== 'running' && timer) { clearInterval(timer); timer = null; }
    };

    drawActions();
    app.replaceChildren(el('div', { class: 'album' },
      el('div', { class: 'album-head' },
        el('div', { class: 'cover' }, coverImage(jm)),
        el('div', { class: 'album-meta' },
          el('h2', {}, a.title),
          el('p', { class: 'muted album-id' }, `JM${jm}`),
          a.authors.length ? searchLinks(a.authors, 'author') : null,
          a.works.length ? searchLinks(a.works, 'work') : null,
          el('p', { class: 'muted num' }, `${a.chapters.length} 章` + (a.pageCount ? ` · ${a.pageCount} 页` : '')))),
      a.tags.length ? searchLinks(a.tags, 'tag', 'muted small album-tags') : null,
      a.offline ? el('p', { class: 'muted small' }, 'JM 暂时连不上，下面是之前保存的信息，阅读可能打不开。') : null,
      alertSlot, actions, pickBox, statusLine, chapterWrap));
    if (a.pick === 'running') timer = setInterval(refresh, 1500);
    S.cleanup = () => { if (timer) clearInterval(timer); };
  }

  function openFolderSheet(a) {
    const checks = new Map();
    const options = el('div', { class: 'checks' });
    const addOption = (f, checked) => {
      const box = el('input', { type: 'checkbox', checked });
      checks.set(f.id, box);
      options.append(el('label', { class: 'check' }, box, el('span', {}, f.name)));
    };
    a.folders.filter((f) => f.source === 'local').forEach((f) => addOption(f, a.fav ? f.member : f.default));
    const synced = a.folders.filter((f) => f.source === 'jm' && f.member).map((f) => f.name);

    const name = el('input', { class: 'input', placeholder: '新建收藏夹', maxLength: 30 });
    const create = el('button', {
      type: 'button',
      class: 'chip',
      onclick: async () => {
        try {
          const r = await api('/api/folders', { name: name.value });
          const f = r.folders.find((x) => x.id === r.id);
          addOption(f, true);
          name.value = '';
        } catch (e) { toast(e.message); }
      },
    }, '新建');

    mountSheet((close) => {
      const save = el('button', {
        type: 'button',
        class: 'primary',
        onclick: async () => {
          save.disabled = true;
          const ids = [...checks].filter(([, box]) => box.checked).map(([id]) => id);
          try {
            const r = await api(`/api/album/${a.jmId}/folders`, { folderIds: ids });
            syncCachedAlbumState(a.jmId, { fav: r.fav });
            close();
            toast(r.fav ? '已保存' : '已取消收藏');
            render();
          } catch (e) {
            toast(e.message);
            save.disabled = false;
          }
        },
      }, '完成');

      return [
        el('h3', {}, '收藏到'),
        options,
        synced.length ? el('p', { class: 'muted small' }, `JM 同步的收藏夹：${synced.join('、')}（不能在这里修改）`) : null,
        el('div', { class: 'row' }, name, create),
        el('p', { class: 'muted small' }, '全部取消勾选就是取消收藏；精选不受影响。'),
        save,
      ];
    });
  }

  // ---- 顶部标签 ----
  const TABS = [['library', '书架', '#/'], ['search', '搜索', '#/search'], ['jobs', '任务', '#/jobs']];
  function tabsBar(active) {
    const tabs = TABS.map(([key, label, hash]) => [key, key === 'search' && S.ui2 ? '搜索·新版' : label, hash]);
    return el('nav', { class: 'tabs' }, tabs.map(([key, label]) =>
      el('button', {
        type: 'button',
        class: key === active ? 'on' : '',
        onclick: () => (key !== active ? switchTab(key, active) : scrollToTop()),
      }, label)));
  }

  // ---- 搜索：每个搜索条件对应独立 URL 路由与历史栈条目，返回时恢复原结果和滚动位置 ----
  function searchBy(by, value) {
    const target = S.ui2 ? buildSearchV2Hash({ q: value, by }) : buildSearchHash({ q: value, by });
    pushRoute(target);
  }

  function searchLinks(values, by, cls = 'muted') {
    const p = el('p', { class: cls });
    values.forEach((value, i) => {
      if (i) p.append(by === 'tag' ? ' · ' : '、');
      const href = S.ui2 ? buildSearchV2Hash({ q: value, by }) : buildSearchHash({ q: value, by });
      p.append(el('a', { class: 'link', href, onclick: (e) => { e?.preventDefault?.(); searchBy(by, value); } }, value));
    });
    return p;
  }

  function searchCard(it) {
    return el('a', { class: 'card', href: `#/jm/${it.jmId}`, 'data-jm': it.jmId },
      el('div', { class: 'cover' },
        coverImage(it.jmId),
        it.pick === 'done' ? el('span', { class: 'badge' }, '精选') : null,
        it.fav ? el('span', { class: 'badge right' }, '已收藏') : null),
      el('div', { class: 't' }, it.title || `JM${it.jmId}`),
      el('div', { class: 'm' }, it.author ? `JM${it.jmId} · ${it.author}` : `JM${it.jmId}`));
  }

  // 多个 JM 号时先列出号码，再逐个补上作品号、标题和状态。
  async function fillTitles(items, grid) {
    for (const it of items.filter((i) => !i.title)) {
      const id = it.jmId;
      try {
        const a = await api(`/api/album/${id}`);
        Object.assign(it, { jmId: a.jmId, title: a.title, author: a.authors.join('、'), fav: a.fav, pick: a.pick });
      } catch (e) {
        it.title = '取不到详情';
      }
      const card = grid.querySelector(`[data-jm="${id}"]`);
      if (card) card.replaceWith(searchCard(it));
    }
  }

  async function renderSearch(params = decodeQuery(''), isCurrent = () => true) {
    const spec = parseSearchParams(params);
    let activeHash = buildSearchHash(spec);
    if (currentHash().startsWith('#/search') && currentHash() !== activeHash) {
      replaceRoute(activeHash, false);
    }
    const cacheKey = (h) => `1:${h}`;
    const hasQuery = Boolean(spec.q || spec.browse);
    const cached = S.searchCache.get(cacheKey(activeHash));
    let st;
    let needLoad = false;
    if (cached && (cached.mode || !hasQuery)) {
      st = cached;
      rememberSearch(cacheKey(activeHash), st);
    } else {
      st = { ...spec, mode: '', items: [], page: 0, pages: 0, total: 0, shown: STEP, scroll: 0 };
      rememberSearch(cacheKey(activeHash), st);
      needLoad = hasQuery;
    }
    let loading = false;

    const select = el('select', { class: 'by-select' },
      SEARCH_BY.map(([k, label]) => el('option', { value: k, selected: k === st.by }, label)));
    const input = el('textarea', { class: 'input search-input', rows: 1, value: st.q });
    const clearBtn = el('button', { type: 'button', class: 'clear-btn', 'aria-label': '清空', onclick: () => reset() }, '×');
    const filters = el('div', { class: 'filters' });
    const discover = el('div', { class: 'discover' });
    const info = el('p', { class: 'muted small search-info' });
    const bulk = el('div', { class: 'chips bulk' });
    const grid = el('div', { class: 'grid' });
    const end = el('p', { class: 'notice small' });  // 列表底部：滑到附近时自动加载下一批

    const chipRow = (list, active, pick) => el('div', { class: 'chips' }, list.map(([k, label]) =>
      el('button', { type: 'button', class: k === active ? 'chip on' : 'chip', onclick: () => pick(k) }, label)));
    const hasMore = () => st.shown < st.items.length || st.page < st.pages;

    const drawControls = () => {
      clearBtn.hidden = !input.value && !st.mode;
      // 搜索结果的排序和时间（时间范围只对“最多观看”有效，选了时间会自动切到最多观看）
      filters.replaceChildren();
      if (st.mode === 'search') {
        filters.append(
          chipRow(ORDERS, st.order, (k) => filterSearch(k, k !== 'mv' ? 'a' : st.time)),
          chipRow(TIMES, st.time, (k) => filterSearch(k !== 'a' ? 'mv' : st.order, k)));
      }
      filters.hidden = !filters.childElementCount;
      // 没有在搜索时：排行榜和分类浏览
      discover.replaceChildren();
      if (st.mode !== 'search' && st.mode !== 'ids') {
        const b = st.browse;
        discover.append(
          el('h3', {}, '排行榜'),
          chipRow(RANKS, b && b.kind === 'rank' ? b.time : '', (k) =>
            browse({ kind: 'rank', category: '0', order: 'mv', time: k, label: labelOf(RANKS, k) })),
          el('h3', {}, '分类浏览'),
          chipRow(CATEGORIES, b && b.kind === 'cat' ? b.category : '', (k) =>
            browse({ kind: 'cat', category: k, order: b && b.kind === 'cat' ? b.order : 'mr', time: 'a', label: labelOf(CATEGORIES, k) })));
        if (b && b.kind === 'cat') {
          discover.append(chipRow(ORDERS, b.order, (k) => browse(Object.assign({}, b, { order: k }))));
        }
      }
      discover.hidden = !discover.childElementCount;
    };

    const drawInfo = () => {
      let text = '';
      if (st.mode === 'ids') text = `识别到 ${st.items.length} 个 JM 号`;
      else if (st.mode === 'search') {
        const by = st.by === 'site' ? '' : labelOf(SEARCH_BY, st.by);
        text = st.total ? `${by}“${st.q}”共 ${st.total} 条` : `${by}“${st.q}”没有找到结果`;
      } else if (st.mode === 'browse') {
        const b = st.browse;
        const name = b.kind === 'rank' ? b.label : `${b.label} · ${labelOf(ORDERS, b.order)}`;
        text = st.total ? `${name}，共 ${st.total} 本` : `${name}暂时没有数据`;
      }
      info.textContent = text;
      info.hidden = !text;

      bulk.replaceChildren();
      if (st.mode === 'ids' && st.items.length > 1) {
        bulk.append(el('button', { type: 'button', class: 'chip', onclick: () => bulkFavorite(st.items.map((i) => i.jmId)) }, '全部收藏'));
      }
      bulk.hidden = !bulk.childElementCount;

      // 隐藏的元素不会触发 IntersectionObserver，所以有结果时底部一直留着，只换文字
      end.hidden = !(st.mode && st.items.length);
      end.textContent = hasMore() ? '' : '没有更多了';
    };
    const drawAll = () => {
      grid.replaceChildren(...st.items.slice(0, st.shown).map(searchCard));
      drawControls();
      drawInfo();
    };

    const url = (page, target = st) => {
      if (target.browse) {
        const b = target.browse;
        return `/api/jm/browse?category=${b.category}&order=${b.order}&time=${b.time}&page=${page}`;
      }
      return `/api/jm/search?q=${encodeURIComponent(target.q)}&by=${target.by}&order=${target.order}&time=${target.time}&page=${page}`;
    };

    // 换条件时旧结果先留着并变淡，新结果到了直接替换，不会闪回首页
    const load = async (resetScroll = false) => {
      const targetSt = st;
      loading = true;
      grid.classList.add('busy');
      drawControls();
      info.textContent = '加载中…';
      info.hidden = false;
      try {
        const d = await api(url(1, targetSt));
        Object.assign(targetSt, { mode: d.mode, items: d.items, page: d.page, pages: d.pages, total: d.total, shown: STEP });
        if (resetScroll) targetSt.scroll = 0;
        if (!isCurrent() || targetSt !== st) return;
        drawAll();
        if (resetScroll) window.scrollTo(0, 0);
        if (d.mode === 'ids') fillTitles(targetSt.items, grid);
      } catch (e) {
        if (!isCurrent() || targetSt !== st) return;
        info.textContent = e.message;
        info.hidden = false;
      } finally {
        if (targetSt === st) {
          grid.classList.remove('busy');
          loading = false;
        }
      }
      if (isCurrent() && targetSt === st) fillScreen();
    };

    const run = (q) => {
      q = q.trim();
      if (!q || loading) return;
      input.blur();
      const target = buildSearchHash({ q, by: select.value, order: 'mr', time: 'a' });
      S.searchCache.delete(cacheKey(target));
      if (target === activeHash) {
        st = { q, by: select.value, order: 'mr', time: 'a', browse: null,
          mode: '', items: [], page: 0, pages: 0, total: 0, shown: STEP, scroll: 0 };
        rememberSearch(cacheKey(activeHash), st);
        load(true);
        return;
      }
      pushRoute(target);
    };

    const filterSearch = (nextOrder, nextTime) => {
      if (loading || !st.q) return;
      const target = buildSearchHash({ q: st.q, by: st.by, order: nextOrder, time: nextTime });
      if (target === activeHash) return;
      activeHash = target;
      st = { ...st, order: nextOrder, time: nextTime, scroll: 0 };
      replaceRoute(activeHash, false);
      rememberSearch(cacheKey(activeHash), st);
      load(true);
    };

    const browse = (b) => {
      if (loading) return;
      input.value = '';
      const target = buildSearchHash({ browse: b });
      if (!st.mode) {
        S.searchCache.delete(cacheKey(target));
        pushRoute(target);
        return;
      }
      if (target === activeHash) return;
      activeHash = target;
      st = { ...st, q: '', browse: b, scroll: 0 };
      replaceRoute(activeHash, false);
      rememberSearch(cacheKey(activeHash), st);
      load(true);
    };

    const reset = () => {
      if (activeHash !== '#/search') {
        pushRoute('#/search');
        return;
      }
      input.value = '';
      clearBtn.hidden = true;
      input.focus();
    };

    // 滑到接近底部时自动接上：每次多显示 20 本，当前一页看完了就取下一页（接口每页 80 条）
    const showMore = async () => {
      if (loading || !st.mode || !hasMore()) return;
      const targetSt = st;
      loading = true;
      end.textContent = '加载中…';
      try {
        if (targetSt.shown + STEP > targetSt.items.length && targetSt.page < targetSt.pages) {
          const d = await api(url(targetSt.page + 1, targetSt));
          const seen = new Set(targetSt.items.map((i) => i.jmId));
          targetSt.items.push(...d.items.filter((i) => !seen.has(i.jmId)));
          targetSt.page = d.page;
        }
        const before = targetSt.shown;
        targetSt.shown = Math.min(targetSt.shown + STEP, targetSt.items.length);
        if (isCurrent() && targetSt === st) {
          grid.append(...targetSt.items.slice(before, targetSt.shown).map(searchCard));
        }
      } catch (e) {
        if (isCurrent()) toast(e.message);
      } finally {
        if (targetSt === st) loading = false;
      }
      if (isCurrent() && targetSt === st) {
        drawInfo();
        fillScreen();
      }
    };
    // 底部已经在视野附近时观察器不会再触发（状态没变），内容不够撑满屏幕就继续加载；
    // 已经离开这个页面（底部不在文档里）就停，免得在后台一页页取下去
    const fillScreen = () => {
      if (hasMore() && end.isConnected && !end.hidden && end.getBoundingClientRect().top < innerHeight + 800) showMore();
    };

    const bulkFavorite = async (jmIds) => {
      try {
        await api('/api/jm/favorite', { jmIds });
        jmIds.forEach((id) => syncCachedAlbumState(id, { fav: true }));
        toast(`已全部收藏（${jmIds.length} 本）`);
        const d = await api(url(1));
        const byId = new Map(d.items.map((i) => [i.jmId, i]));
        st.items.forEach((it) => Object.assign(it, byId.get(it.jmId) || {}, { title: it.title, author: it.author }));
        drawAll();
      } catch (e) {
        toast(e.message);
      }
    };

    select.addEventListener('change', () => { if (input.value.trim()) run(input.value); });
    input.addEventListener('input', () => { clearBtn.hidden = !input.value && !st.mode; });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run(input.value); }
    });
    app.replaceChildren(tabsBar('search'),
      el('div', { class: 'searchbar' }, select, el('div', { class: 'input-wrap' }, input, clearBtn),
        el('button', { type: 'button', class: 'primary small', onclick: () => run(input.value) }, '搜索')),
      filters, discover, info, bulk, grid, end);
    drawAll();
    if (needLoad) {
      load();
    } else {
      S.scrollTo = st.scroll;
      if (st.mode === 'ids' && st.items.some((i) => !i.title)) fillTitles(st.items, grid);
    }
    const onScroll = () => { st.scroll = window.scrollY || 0; };
    window.addEventListener('scroll', onScroll, { passive: true });
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) showMore(); },
      { rootMargin: '800px 0px' });
    io.observe(end);
    S.cleanup = () => { window.removeEventListener('scroll', onScroll); io.disconnect(); };
  }

  // ---- 搜索页新版（预览）：页面上始终是一个结果列表 ----
  // 有输入时是搜索结果，没输入时是分类浏览；排行榜 = 分类浏览 + “今日 / 本周 / 本月 / 历史最热”排序
  const sortParams = (v) => (v.startsWith('mv_') ? `order=mv&time=${v.slice(3)}` : `order=${v}&time=a`);

  async function renderSearchV2(params = decodeQuery(''), isCurrent = () => true) {
    const spec = parseSearchV2Params(params);
    let activeHash = buildSearchV2Hash(spec);
    if (currentHash().startsWith('#/search') && currentHash() !== activeHash) {
      replaceRoute(activeHash, false);
    }
    const cacheKey = (h) => `2:${h}`;
    const cached = S.searchCache.get(cacheKey(activeHash));
    let st;
    let fresh = false;
    if (cached && cached.loaded) {
      st = cached;
      rememberSearch(cacheKey(activeHash), st);
    } else {
      st = { ...spec, mode: '', items: [], page: 0, pages: 0, total: 0, shown: CHUNK, scroll: 0, loaded: false };
      rememberSearch(cacheKey(activeHash), st);
      fresh = true;
    }
    let loading = false;

    const pick = (list, value, onChange, cls) => {
      const sel = el('select', { class: cls }, list.map(([k, label]) => el('option', { value: k, selected: k === value }, label)));
      sel.addEventListener('change', () => onChange(sel.value));
      return sel;
    };
    const bySel = pick(SEARCH_BY, st.by, () => { if (input.value.trim()) run(input.value); }, 'by-select');
    const input = el('textarea', { class: 'input search-input', rows: 1, value: st.q });
    const clearBtn = el('button', { type: 'button', class: 'clear-btn', 'aria-label': '清空', onclick: () => { input.value = ''; run(''); } }, '×');
    const controls = el('div', { class: 'pills' });
    const info = el('p', { class: 'muted small search-info' });
    const bulk = el('div', { class: 'chips bulk' });
    const grid = el('div', { class: 'grid' });
    const end = el('p', { class: 'notice small' });
    const hasMore = () => st.shown < st.items.length || st.page < st.pages;

    const updateFilter = (patch) => {
      if (loading) return;
      const next = { ...st, ...patch, scroll: 0 };
      const target = buildSearchV2Hash(next);
      if (target === activeHash && st.loaded) return;
      activeHash = target;
      st = next;
      replaceRoute(activeHash, false);
      rememberSearch(cacheKey(activeHash), st);
      reload(true);
    };

    const drawControls = () => {
      clearBtn.hidden = !input.value && !st.q;
      controls.replaceChildren();
      if (!st.q) {
        controls.append(pick(CATEGORIES.map(([k, label]) => [k, k === '0' ? '全部分类' : label]), st.cat,
          (v) => updateFilter({ cat: v }), 'pill-select'));
      }
      if (st.mode !== 'ids') {
        controls.append(st.q
          ? pick(SORTS, st.sortQ, (v) => updateFilter({ sortQ: v }), 'pill-select')
          : pick(SORTS, st.sortB, (v) => updateFilter({ sortB: v }), 'pill-select'));
      }
      controls.hidden = !controls.childElementCount;
    };

    const drawInfo = () => {
      let text;
      if (st.mode === 'ids') text = `识别到 ${st.items.length} 个 JM 号`;
      else if (st.q) {
        const by = st.by === 'site' ? '' : `${labelOf(SEARCH_BY, st.by)} `;
        text = st.total ? `${by}“${st.q}”共 ${st.total} 条` : `${by}“${st.q}”没有找到结果`;
      } else {
        text = st.total ? `共 ${st.total} 本` : '暂时没有数据';
      }
      info.textContent = st.loaded ? text : '';
      info.hidden = !info.textContent;

      bulk.replaceChildren();
      if (st.mode === 'ids' && st.items.length > 1) {
        bulk.append(el('button', { type: 'button', class: 'chip', onclick: () => bulkFavorite(st.items.map((i) => i.jmId)) }, '全部收藏'));
      }
      bulk.hidden = !bulk.childElementCount;
      end.hidden = !st.items.length;
      end.textContent = hasMore() ? '' : '没有更多了';
    };
    const drawAll = () => {
      grid.replaceChildren(...st.items.slice(0, st.shown).map(searchCard));
      drawControls();
      drawInfo();
    };

    const url = (page, target = st) => (target.q
      ? `/api/jm/search?q=${encodeURIComponent(target.q)}&by=${target.by}&${sortParams(target.sortQ)}&page=${page}`
      : `/api/jm/browse?category=${target.cat}&${sortParams(target.sortB)}&page=${page}`);

    // 换条件时旧结果先变淡，新结果到了再替换
    const reload = async (resetScroll = false) => {
      if (loading) return;
      const targetSt = st;
      loading = true;
      grid.classList.add('busy');
      drawControls();
      info.textContent = '加载中…';
      info.hidden = false;
      try {
        const d = await api(url(1, targetSt));
        Object.assign(targetSt, { mode: d.mode, items: d.items, page: d.page, pages: d.pages, total: d.total,
          shown: CHUNK, loaded: true });
        if (resetScroll) targetSt.scroll = 0;
        if (!isCurrent() || targetSt !== st) return;
        drawAll();
        if (resetScroll) window.scrollTo(0, 0);
        if (d.mode === 'ids') fillTitles(targetSt.items, grid);
      } catch (e) {
        if (!isCurrent() || targetSt !== st) return;
        info.textContent = e.message;
        info.hidden = false;
      } finally {
        if (targetSt === st) {
          grid.classList.remove('busy');
          loading = false;
        }
      }
    };

    const run = (q) => {
      if (loading) return;
      q = q.trim();
      input.blur();
      const target = buildSearchV2Hash({ q, by: bySel.value, sortQ: 'mr', cat: '0', sortB: 'mv_w' });
      S.searchCache.delete(cacheKey(target));
      if (target === activeHash) {
        st = { q, by: bySel.value, sortQ: 'mr', cat: '0', sortB: 'mv_w',
          mode: '', items: [], page: 0, pages: 0, total: 0, shown: CHUNK, scroll: 0, loaded: false };
        rememberSearch(cacheKey(activeHash), st);
        reload(true);
        return;
      }
      pushRoute(target);
    };

    // 滑到接近底部时自动接上：先显示已取到的，不够了再取下一页（接口每页 80 条）
    const showMore = async () => {
      if (loading || !hasMore()) return;
      const targetSt = st;
      loading = true;
      end.textContent = '加载中…';
      try {
        if (targetSt.shown + CHUNK > targetSt.items.length && targetSt.page < targetSt.pages) {
          const d = await api(url(targetSt.page + 1, targetSt));
          const seen = new Set(targetSt.items.map((i) => i.jmId));
          targetSt.items.push(...d.items.filter((i) => !seen.has(i.jmId)));
          targetSt.page = d.page;
        }
        const before = targetSt.shown;
        targetSt.shown = Math.min(targetSt.shown + CHUNK, targetSt.items.length);
        if (isCurrent() && targetSt === st) {
          grid.append(...targetSt.items.slice(before, targetSt.shown).map(searchCard));
        }
      } catch (e) {
        if (isCurrent()) toast(e.message);
      } finally {
        if (targetSt === st) loading = false;
      }
      if (isCurrent() && targetSt === st) {
        drawInfo();
        if (hasMore() && end.isConnected && end.getBoundingClientRect().top < innerHeight + 800) showMore();
      }
    };

    const bulkFavorite = async (jmIds) => {
      try {
        await api('/api/jm/favorite', { jmIds });
        jmIds.forEach((id) => syncCachedAlbumState(id, { fav: true }));
        toast(`已全部收藏（${jmIds.length} 本）`);
        const d = await api(url(1));
        const byId = new Map(d.items.map((i) => [i.jmId, i]));
        st.items.forEach((it) => Object.assign(it, byId.get(it.jmId) || {}, { title: it.title, author: it.author }));
        drawAll();
      } catch (e) {
        toast(e.message);
      }
    };

    input.addEventListener('input', () => { clearBtn.hidden = !input.value && !st.q; });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run(input.value); }
    });
    app.replaceChildren(tabsBar('search'),
      el('div', { class: 'searchbar' }, bySel, el('div', { class: 'input-wrap' }, input, clearBtn),
        el('button', { type: 'button', class: 'primary small', onclick: () => run(input.value) }, '搜索')),
      controls, info, bulk, grid, end);
    drawAll();
    if (fresh) reload();
    else S.scrollTo = st.scroll;
    const onScroll = () => { st.scroll = window.scrollY || 0; };
    window.addEventListener('scroll', onScroll, { passive: true });
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) showMore(); },
      { rootMargin: '800px 0px' });
    io.observe(end);
    S.cleanup = () => { window.removeEventListener('scroll', onScroll); io.disconnect(); };
  }

  // ---- 任务 ----
  const STATUS_TEXT = { queued: '排队中', running: '进行中', done: '完成', failed: '失败' };
  const KIND_TEXT = { publish: '上传精选' };

  async function renderJobs(isCurrent = () => true) {
    S.tab = 'jobs';
    const initial = await api('/api/jobs');
    if (!isCurrent()) return;
    const head = el('p', { class: 'muted small jobs-head' });
    const list = el('ol', { class: 'chapters jobs' });
    app.replaceChildren(tabsBar('jobs'), head, list);

    const refreshJobs = async () => {
      try {
        const latest = await api('/api/jobs');
        if (isCurrent()) draw(latest);
      } catch (e) { /* 下次再试 */ }
    };

    const draw = (d) => {
      head.textContent = d.running || d.queued ? `进行中 ${d.running} 个，排队 ${d.queued} 个，每 3 秒自动刷新` : '当前没有进行中的任务';
      if (!d.items.length) {
        list.replaceChildren(el('li', {}, el('p', { class: 'notice' }, '还没有任务。')));
        return;
      }
      const owner = Boolean(S.user && S.user.owner);
      list.replaceChildren(...d.items.map((j) => {
        const status = j.status === 'queued' && j.retryAt ? '等待重试' : (STATUS_TEXT[j.status] || j.status);
        const time = new Date(j.updatedAt * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
        const detail = j.status === 'failed' ? j.error : j.status === 'done' ? '' : j.step;

        let actionBtn = null;
        if (j.canRetry) {
          if (!j.checkpointBlocked) {
            const btn = el('button', {
              type: 'button',
              class: 'job-btn retry',
              onclick: async (e) => {
                e?.preventDefault?.();
                e?.stopPropagation?.();
                btn.disabled = true;
                try {
                  const r = await api('/api/publish', { jmId: j.jmId });
                  toast(r.result === 'done' ? '已经上传过了' : '已重新加入队列');
                  await refreshJobs();
                } catch (err) {
                  toast(err.message);
                  btn.disabled = false;
                }
              },
            }, '重试');
            actionBtn = btn;
          } else if (owner) {
            actionBtn = el('button', {
              type: 'button',
              class: 'job-btn warn',
              onclick: (e) => {
                e?.preventDefault?.();
                e?.stopPropagation?.();
                openCheckpointSheet({
                  jmId: j.jmId,
                  notice: j.checkpointNotice || '',
                  error: j.error || '',
                  onDone: refreshJobs,
                });
              },
            }, '清除断点并重试');
          }
        }

        return el('li', {}, el('a', { class: 'job', href: `#/a/${j.jmId}` },
          el('div', { class: 'grow' },
            el('div', { class: 'name' }, `${KIND_TEXT[j.kind] || j.kind} · JM${j.jmId}`),
            j.title ? el('div', { class: 'muted small clip' }, j.title) : null,
            detail ? el('div', { class: j.status === 'failed' ? 'small err' : 'small muted' }, detail) : null,
            j.percent != null ? el('div', { class: 'mini-bar', style: `--p: ${j.percent}%` }) : null),
          el('div', { class: 'job-side' },
            el('span', { class: `pill ${j.status}` }, status),
            el('span', { class: 'muted small' }, time),
            actionBtn)));
      }));
    };
    draw(initial);
    const timer = setInterval(refreshJobs, 3000);
    S.cleanup = () => clearInterval(timer);
  }

  // ---- 阅读 ----
  // 服务器给的是 JM 原图（打乱过的），这里按章节接口里每页的 num 用 Canvas 还原（strips.js，算法和 jmcomic 一致）。
  // 图片请求用请求头带令牌、网址里不带：令牌每次打开都会变，放在网址里手机缓存就永远命中不了。
  const readerId = window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let readSeq = 0;
  const readPosition = (page) => ({
    'X-Reader-Id': readerId, 'X-Read-Seq': String(++readSeq), 'X-Read-Page': String(page),
  });

  function retryDelay(ms, signal) {
    checkAbort(signal);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel);
        resolve();
      }, ms);
      function cancel() {
        clearTimeout(timer);
        reject(new DOMException('已取消', 'AbortError'));
      }
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  function pageLoader(photo, pages, position) {
    const blobs = new Map();    // 只保留最近解码成功的 8 页
    const pending = new Map();  // 正在加载、或翻页模式预取后还没显示的页
    let closed = false;

    async function download(n, job, refresh = false) {
      const { signal } = job.controller;
      const opts = { signal, headers: job.headers };
      if (refresh) {
        opts.headers = { ...job.headers, 'X-Cache-Refresh': '1' };
        opts.cache = 'reload';
      }
      for (let attempt = 0; ; attempt++) {
        let r;
        try {
          r = await request(`/img/${photo}/${n}`, opts);
          if (r.ok) return await r.blob();
        } catch (e) {
          if (e.name === 'AbortError') throw e;
        }
        checkAbort(signal);
        if (refresh || attempt >= 5 || (r && r.status < 500)) {
          throw new Error(r ? `HTTP ${r.status}` : '网络错误');
        }
        await retryDelay(1000 * (attempt + 1), signal);
      }
    }

    function forget(n, job) {
      if (pending.get(n) === job) pending.delete(n);
    }
    function start(n) {
      if (closed) throw new DOMException('已退出阅读', 'AbortError');
      if (pending.has(n)) return pending.get(n);
      // 重试和预取使用发起时的视口快照，不把请求的图片页码当成阅读位置。
      const job = { controller: new AbortController(), headers: position() };
      pending.set(n, job);
      job.blob = blobs.has(n) ? Promise.resolve(blobs.get(n)) : download(n, job);
      return job;
    }
    function prefetch(n) {
      if (closed || pending.has(n) || blobs.has(n)) return;
      const job = start(n);
      job.blob.catch(() => forget(n, job));
    }
    function cancel(n) {
      const job = pending.get(n);
      if (!job) return;
      pending.delete(n);
      job.controller.abort();
    }
    function keep(first, last) {
      for (const n of pending.keys()) if (n < first || n > last) cancel(n);
    }
    function close() {
      closed = true;
      for (const n of pending.keys()) cancel(n);
      blobs.clear();
    }

    async function decode(blob, num, signal) {
      if (!num || blob.type === 'image/gif') {
        let url = URL.createObjectURL(blob);
        const img = el('img', { alt: '', decoding: 'async', src: url });
        // 保留到页面卸载，供 WebKit 重绘和 GIF 后续帧解码。
        const free = () => {
          if (!url) return;
          img.removeAttribute('src');
          URL.revokeObjectURL(url);
          url = null;
        };
        signal.addEventListener('abort', free, { once: true });
        try {
          await img.decode();
          checkAbort(signal);
          return { node: img, w: img.naturalWidth, h: img.naturalHeight, free };
        } catch (e) {
          free();
          throw e;
        } finally {
          signal.removeEventListener('abort', free);
        }
      }
      const bmp = await createImageBitmap(blob);
      try {
        checkAbort(signal);
        const canvas = document.createElement('canvas');
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        const ctx = canvas.getContext('2d');
        for (const [sy, dy, h] of strips(bmp.height, num)) ctx.drawImage(bmp, 0, sy, bmp.width, h, 0, dy, bmp.width, h);
        return { node: canvas, w: canvas.width, h: canvas.height, free: () => { canvas.width = 0; canvas.height = 0; } };
      } finally {
        bmp.close();
      }
    }

    async function render(n) {
      const job = start(n);
      const { signal } = job.controller;
      try {
        let blob = await job.blob;
        for (let retry = 0; ; retry++) {
          checkAbort(signal);
          let pg;
          try {
            pg = await decode(blob, pages[n - 1][0], signal);
          } catch (e) {
            checkAbort(signal);
            blobs.delete(n);
            if (retry) throw e;
            // 同一 URL 强制刷新一次，替换浏览器里的坏缓存。
            blob = await download(n, job, true);
            continue;
          }
          if (signal.aborted) { pg.free(); checkAbort(signal); }
          blobs.delete(n);
          blobs.set(n, blob);
          while (blobs.size > 8) blobs.delete(blobs.keys().next().value);
          return pg;
        }
      } finally {
        forget(n, job);
      }
    }
    return { render, prefetch, cancel, keep, close };
  }

  async function renderReader(photo, page) {
    const controller = new AbortController();
    S.cleanup = () => controller.abort();
    let position = readPosition(page || 1);
    const c = await api(`/api/chapter/${photo}`, undefined, { signal: controller.signal, headers: position });
    checkAbort(controller.signal);
    if (S.stack.length === 2 && S.stack[0] === '#/' && S.stack[1].startsWith('#/r/')) {
      S.stack.splice(1, 0, `#/a/${c.jmId}`);
      browserEntries[bIdx] = snapshotEntry(S.stack[S.stack.length - 1]);
    }
    document.body.classList.add('reading');
    themeDark(true);

    const total = c.pages.length;
    let current = Math.min(Math.max(page || c.page || 1, 1), total);
    if (current !== (page || 1)) position = readPosition(current);
    let saved = null;
    let saveTimer = null;
    const mode = S.user.readMode === 'page' ? 'page' : 'scroll';
    const loader = pageLoader(photo, c.pages, () => position);

    const root = el('div', { class: mode === 'page' ? 'reader page-mode hud-hidden' : 'reader hud-hidden' });
    const counter = el('span', {}, `${current} / ${total}`);
    const top = el('div', { class: 'hud top' },
      el('span', { class: 'title' }, c.chapterCount > 1 ? `第 ${c.sort} 章  ${c.title}` : c.albumTitle), counter);
    const bottom = el('div', { class: 'hud bottom' },
      el('button', { type: 'button', disabled: !c.prev, onclick: () => replaceRoute(`#/r/${c.prev}`) }, '上一章'),
      el('button', { type: 'button', onclick: () => switchMode() }, mode === 'scroll' ? '切换为翻页' : '切换为滑动'),
      el('button', { type: 'button', disabled: !c.next, onclick: () => replaceRoute(`#/r/${c.next}`) }, '下一章'));
    // 右侧进度条：拖动或点轨道跳页（scrubber.js）；跳页的具体做法两种模式不同，下面各自设置 seek
    let seek = () => {};
    const scrub = makeScrubber({ total, onSeek: (n) => seek(n) });
    scrub.set(current);
    const toggleHud = () => {
      root.classList.toggle('hud-hidden');
      scrub.pin(!root.classList.contains('hud-hidden'));
    };

    const save = (keepalive = false) => {
      // 跳走后又回到同一页也要上报新的序号。
      if (position === saved) return;
      saved = position;
      api('/api/progress', { photoId: photo, page: current }, { headers: position, keepalive }).catch(() => {});
    };
    const setCurrent = (n) => {
      if (n === current && saveTimer !== null) return;
      if (n !== current) position = readPosition(n);
      current = n;
      counter.textContent = `${n} / ${total}`;
      scrub.set(n);
      replaceRoute(`#/r/${photo}/${n}`, false);
      clearTimeout(saveTimer);
      saveTimer = setTimeout(save, 1200);
    };
    const onHide = () => { if (document.visibilityState === 'hidden') save(true); };
    document.addEventListener('visibilitychange', onHide);

    const switchMode = () => {
      S.user.readMode = mode === 'scroll' ? 'page' : 'scroll';
      api('/api/settings', { readMode: S.user.readMode }).catch(() => {});
      render();
    };

    let teardown = () => {};
    if (mode === 'scroll') {
      // 尺寸还不知道的页先按 1:1.4 占位，图片画好后按实际尺寸调整；浏览器的滚动锚定会保持当前位置不跳
      const ratio = ([, w, h]) => (w && h ? `${w} / ${h}` : '1 / 1.4');
      const list = el('div', { class: 'pages' }, c.pages.map((pg, i) =>
        el('div', { class: 'pg', 'data-n': i + 1, style: `aspect-ratio: ${ratio(pg)}` })));
      const end = el('div', { class: 'end' },
        el('div', {}, c.next ? '本章完' : '全部读完了'),
        c.next
          ? el('button', { type: 'button', class: 'primary', onclick: () => replaceRoute(`#/r/${c.next}`) }, '下一章')
          : el('button', { type: 'button', class: 'secondary', onclick: () => (S.stack.length > 1 ? goBack() : replaceRoute(`#/a/${c.jmId}`)) }, '返回作品'));
      root.append(top, list, end, bottom, scrub.el);
      app.replaceChildren(root);
      seek = (n) => {
        list.children[n - 1].scrollIntoView({ block: 'start' });
        setCurrent(n);
      };

      // 画好的页只保留屏幕附近的（上下各约 3 屏），离远了就释放 Canvas，长篇也不会占满手机内存
      const shown = new Map();
      const wanted = new Set();
      const loading = new Map();
      const load = async (div) => {
        const n = Number(div.dataset.n);
        if (shown.has(n) || loading.has(n)) return;
        const ticket = {};
        loading.set(n, ticket);
        div.classList.remove('failed');
        try {
          const pg = await loader.render(n);
          if (!wanted.has(n) || loading.get(n) !== ticket || !div.isConnected) { pg.free(); return; }
          div.style.aspectRatio = `${pg.w} / ${pg.h}`;
          div.replaceChildren(pg.node);
          shown.set(n, pg);
        } catch (e) {
          if (e.name !== 'AbortError' && loading.get(n) === ticket) div.classList.add('failed');
        } finally {
          if (loading.get(n) === ticket) loading.delete(n);
        }
      };
      const unload = (div) => {
        const n = Number(div.dataset.n);
        loading.delete(n);
        loader.cancel(n);
        const pg = shown.get(n);
        if (!pg) return;
        shown.delete(n);
        div.replaceChildren();
        pg.free();
      };
      const near = new IntersectionObserver((entries) => entries.forEach((e) => {
        if (!e.isIntersecting) return;
        wanted.add(Number(e.target.dataset.n));
        load(e.target);
      }), { rootMargin: '200% 0px' });
      const far = new IntersectionObserver((entries) => entries.forEach((e) => {
        if (e.isIntersecting) return;
        wanted.delete(Number(e.target.dataset.n));
        unload(e.target);
      }), { rootMargin: '300% 0px' });
      list.querySelectorAll('.pg').forEach((p) => { near.observe(p); far.observe(p); });

      root.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        const failed = e.target.closest('.pg.failed');
        if (failed) { wanted.add(Number(failed.dataset.n)); load(failed); return; }
        toggleHud();
      });

      let frame = null;
      const onScroll = () => {
        scrub.show();
        if (frame !== null) return;
        frame = requestAnimationFrame(() => {
          frame = null;
          const hit = document.elementFromPoint(innerWidth / 2, innerHeight * 0.35);
          const pg = hit && hit.closest && hit.closest('.pg');
          if (pg) setCurrent(Number(pg.dataset.n));
        });
      };
      S.scrollTo = null;
      if (current > 1) list.children[current - 1].scrollIntoView({ block: 'start' });
      setCurrent(current);
      window.addEventListener('scroll', onScroll, { passive: true });
      teardown = () => {
        near.disconnect();
        far.disconnect();
        if (frame !== null) cancelAnimationFrame(frame);
        loading.clear();
        wanted.clear();
        window.removeEventListener('scroll', onScroll);
        shown.forEach((pg) => pg.free());
        shown.clear();
      };
    } else {
      const stage = el('div', { class: 'stage' });
      root.append(stage, top, bottom, scrub.el);
      app.replaceChildren(root);

      let showing = null;
      let ticket = 0;
      let failed = false;
      const show = async (n) => {
        n = Math.min(Math.max(n, 1), total);
        setCurrent(n);
        loader.keep(n, n + 3);
        const mine = ++ticket;
        try {
          const pg = await loader.render(n);
          if (mine !== ticket) { pg.free(); return; }
          if (showing) showing.free();
          showing = pg;
          failed = false;
          stage.replaceChildren(pg.node);
        } catch (e) {
          if (mine !== ticket || e.name === 'AbortError') return;
          if (showing) { showing.free(); showing = null; }
          failed = true;
          stage.replaceChildren(el('p', { class: 'notice' }, '这一页加载失败，点屏幕中间重试'));
          return;
        }
        for (let k = n + 1; k <= Math.min(total, n + 3); k++) loader.prefetch(k);
      };
      const next = () => {
        if (current < total) show(current + 1);
        else if (c.next) replaceRoute(`#/r/${c.next}`);
        else toast('全部读完了');
      };
      const prev = () => {
        if (current > 1) show(current - 1);
        else toast(c.prev ? '已经是本章第一页，可以点“上一章”' : '已经是第一页');
      };

      let startX = 0;
      let startY = 0;
      let swipedAt = 0;
      stage.addEventListener('touchstart', (e) => { startX = e.touches[0].clientX; startY = e.touches[0].clientY; }, { passive: true });
      stage.addEventListener('touchend', (e) => {
        const dx = e.changedTouches[0].clientX - startX;
        const dy = e.changedTouches[0].clientY - startY;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) {
          swipedAt = Date.now();
          dx < 0 ? next() : prev();
        }
      }, { passive: true });
      stage.addEventListener('click', (e) => {
        if (Date.now() - swipedAt < 400) return;
        const x = e.clientX / innerWidth;
        if (x < 0.3) prev();
        else if (x > 0.7) next();
        else if (failed) show(current);
        else toggleHud();
      });
      const onKey = (e) => {
        if (e.key === 'ArrowRight' || e.key === ' ') next();
        else if (e.key === 'ArrowLeft') prev();
      };
      document.addEventListener('keydown', onKey);
      seek = (n) => show(n);
      teardown = () => {
        document.removeEventListener('keydown', onKey);
        ticket++;
        if (showing) showing.free();
      };
      show(current);
    }

    S.cleanup = () => {
      loader.close();
      teardown();
      clearTimeout(saveTimer);
      save(true);
      document.removeEventListener('visibilitychange', onHide);
    };
  }

  // ---- 启动 ----
  async function boot() {
    if (!tg || !tg.initData) {
      notice('请在 Telegram 里通过 Bot 打开这个页面。');
      return;
    }
    syncTheme();
    tg.ready();
    tg.expand();
    try { if (tg.disableVerticalSwipes) tg.disableVerticalSwipes(); } catch (e) { /* 旧版客户端 */ }
    try { if ('scrollRestoration' in history) history.scrollRestoration = 'manual'; } catch (e) { /* 受限环境 */ }
    if (tg.BackButton) tg.BackButton.onClick(() => goBack());

    try {
      const ui = decodeQuery((location.search || '').replace(/^\?/, '')).get('ui');
      if (ui) sessionStorage.setItem('jm.ui', ui);
      S.ui2 = (ui || sessionStorage.getItem('jm.ui')) === '2';
    } catch (e) { /* 存储不可用时只看网址参数 */ }

    let d;
    try {
      d = await login();
    } catch (e) {
      notice(e.message);
      return;
    }
    // Telegram 把启动参数放在 #tgWebAppData=... 里，这时的 hash 不是本页的路由，要换掉
    if (!/^#\/./.test(location.hash)) {
      const params = decodeQuery((location.search || '').replace(/^\?/, ''));
      const sp = d.startParam || '';
      const chapter = /^c(\d+)$/.exec(sp);
      const album = /^a(\d+)$/.exec(sp);
      const jm = (album && album[1]) || params.get('read') || params.get('a') || '';
      const by = validKey(SEARCH_BY, params.get('by'), 'site');
      let target = '#/';
      if (chapter) {
        target = `#/r/${chapter[1]}`;
        S.stack = ['#/', target];
      } else if (/^\d+$/.test(jm)) {
        const jmNum = Number(jm);
        target = await continueTarget(jmNum);
        S.stack = target.startsWith('#/r/') ? ['#/', `#/a/${jmNum}`, target]
          : target.startsWith('#/a/') ? ['#/', target] : ['#/'];
      } else if (params.get('search')) {
        const q = params.get('search');
        target = S.ui2 ? buildSearchV2Hash({ q, by }) : buildSearchHash({ q, by });
        S.tab = 'search';
        S.stack = target === '#/search' ? ['#/search'] : ['#/search', target];
      } else if (['search', 'jobs'].includes(params.get('tab'))) {
        S.tab = params.get('tab');
        target = `#/${S.tab}`;
        S.stack = [target];
      } else {
        S.stack = ['#/'];
      }
      bIdx = 0;
      browserEntries.length = 0;
      browserEntries[0] = snapshotEntry(target);
      setUrlHash(target, false, (location.pathname || '') + (location.search || ''));
    } else {
      const current = location.hash;
      const route = parse(current);
      if (route.view === 'search') {
        S.tab = 'search';
        S.stack = current === '#/search' ? ['#/search'] : ['#/search', current];
      } else if (route.view === 'jobs') {
        S.tab = 'jobs';
        S.stack = ['#/jobs'];
      } else if (route.view === 'library') {
        S.tab = 'library';
        S.stack = ['#/'];
      } else {
        S.tab = 'library';
        S.stack = ['#/', current];
      }
      bIdx = 0;
      browserEntries.length = 0;
      browserEntries[0] = snapshotEntry(current);
      setUrlHash(current, false);
    }
    window.addEventListener('popstate', onPopState);
    window.addEventListener('hashchange', () => {
      if ((location.hash || '#/') !== currentHash()) onPopState({});
    });
    render();
  }

  boot();
})();
