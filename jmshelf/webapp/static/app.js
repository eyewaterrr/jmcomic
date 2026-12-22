'use strict';
// 书架 Mini App（v3：阅读直接从 JM 取，服务器只缓存原图，这里用 Canvas 还原）
// 路由：顶部标签 #/ 书架、#/search 搜索、#/jobs 任务；#/folders 收藏夹管理，#/a/<JM号> 作品（#/jm/<JM号> 同一页），
//       #/r/<章节ID>/<页码> 阅读
// 启动参数：startapp=c<章节ID> 打开该章；startapp=a<JM号>、?read=<JM号> 从上次位置继续读这本
(() => {
  const tg = window.Telegram && window.Telegram.WebApp;
  const app = document.getElementById('app');
  const toastEl = document.getElementById('toast');
  const S = { token: '', user: null, cleanup: null, parent: null, tab: 'library', search: null,
    search2: null, pendingSearch: null, ui2: false };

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
      resolve(window.confirm(message));
    });
  }

  const notice = (text) => app.replaceChildren(el('p', { class: 'notice' }, text));
  const go = (hash) => { location.hash = hash; };
  const openLink = (url) => {
    try { if (tg.openTelegramLink && url.startsWith('https://t.me/')) { tg.openTelegramLink(url); return; } } catch (e) { /* 旧版客户端 */ }
    window.open(url, '_blank');
  };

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

  // ---- 路由 ----
  function parse() {
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    if (parts[0] === 'a' && parts[1]) return { view: 'album', jm: Number(parts[1]) };
    if (parts[0] === 'r' && parts[1]) return { view: 'reader', photo: Number(parts[1]), page: Number(parts[2]) || null };
    if (parts[0] === 'folders') return { view: 'folders' };
    if (parts[0] === 'search') return { view: 'search' };
    if (parts[0] === 'jobs') return { view: 'jobs' };
    if (parts[0] === 'jm' && parts[1]) return { view: 'album', jm: Number(parts[1]) };
    return { view: 'library' };
  }

  function themeDark(dark) {
    try {
      tg.setHeaderColor(dark ? '#000000' : 'bg_color');
      tg.setBackgroundColor(dark ? '#000000' : 'bg_color');
    } catch (e) { /* 旧版客户端不支持 */ }
  }

  async function render() {
    for (const img of covers.keys()) releaseCover(img);
    if (S.cleanup) { S.cleanup(); S.cleanup = null; }
    document.querySelectorAll('.sheet-bg').forEach((n) => n.remove());
    document.body.classList.remove('reading');
    themeDark(false);
    const route = parse();
    // 新页面画好之后再滚动，避免旧页面先跳到顶部；需要恢复位置的页面自己设置 S.scrollTo，null 表示不动
    S.scrollTo = 0;
    try {
      if (route.view === 'album') await renderAlbum(route.jm);
      else if (route.view === 'reader') await renderReader(route.photo, route.page);
      else if (route.view === 'folders') await renderFolders();
      else if (route.view === 'search') await (S.ui2 ? renderSearchV2() : renderSearch());
      else if (route.view === 'jobs') await renderJobs();
      else await renderLibrary();
    } catch (e) {
      if (e.name === 'AbortError') return;
      notice(e.message || String(e));
    }
    if (S.scrollTo !== null) window.scrollTo(0, S.scrollTo);
    const top = ['library', 'search', 'jobs'].includes(route.view);
    if (tg.BackButton) top ? tg.BackButton.hide() : tg.BackButton.show();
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

  // ---- 书架 ----
  async function renderLibrary() {
    S.parent = null;
    S.tab = 'library';
    const data = await api('/api/library');
    let filter = store.get('jm.filter', 'all');
    let folder = Number(store.get('jm.folder', '0')) || 0;
    if (folder && !data.folders.some((f) => f.id === folder)) folder = 0;

    const count = el('span', { class: 'muted' });
    const seg = el('div', { class: 'seg' });
    const chips = el('div', { class: 'chips' });
    const grid = el('div', { class: 'grid' });
    const empty = el('p', { class: 'notice' });

    const draw = () => {
      seg.replaceChildren(...[['all', '全部'], ['fav', '已收藏'], ['unfav', '未收藏']].map(([key, label]) =>
        el('button', { class: key === filter ? 'on' : '', onclick: () => { filter = key; store.set('jm.filter', key); draw(); } }, label)));

      chips.hidden = filter !== 'fav';
      chips.replaceChildren(
        el('button', { class: folder === 0 ? 'chip on' : 'chip', onclick: () => { folder = 0; store.set('jm.folder', '0'); draw(); } }, '全部收藏夹'),
        ...data.folders.map((f) => el('button', {
          class: folder === f.id ? 'chip on' : 'chip',
          onclick: () => { folder = f.id; store.set('jm.folder', String(f.id)); draw(); },
        }, `${f.name} ${f.count}`)),
        el('button', { class: 'chip ghost', onclick: () => go('#/folders') }, '管理收藏夹'));

      let items = data.items;
      if (filter === 'fav') items = items.filter((i) => i.fav && (!folder || i.folders.includes(folder)));
      else if (filter === 'unfav') items = items.filter((i) => !i.fav);
      count.textContent = `${items.length} 本`;
      grid.replaceChildren(...items.map(card));
      empty.hidden = items.length > 0;
      empty.textContent = data.items.length
        ? (filter === 'fav' ? '这里还没有作品。在作品页点“收藏”，或在 Bot 里点“收藏”。' : '没有符合条件的作品。')
        : '书架是空的。收藏的作品和读过的作品会出现在这里。可以在“搜索”里找作品，或者在 Bot 里发 JM 号。';
    };
    draw();
    app.replaceChildren(tabsBar('library'), seg, chips, el('div', { class: 'sub' }, count), grid, empty);
  }

  function card(it) {
    const meta = [];
    if (it.chapters > 1) meta.push(`${it.chapters} 章`);
    else if (it.pages) meta.push(`${it.pages} 页`);
    if (it.progress) meta.push(it.chapters > 1 ? `读到 ${it.progress.sort}-${it.progress.page}` : `读到 ${it.progress.page}`);
    return el('a', { class: 'card', href: `#/a/${it.jmId}` },
      el('div', { class: 'cover' },
        coverImage(it.jmId),
        it.pick ? el('span', { class: 'badge' }, '精选') : null,
        it.fav ? el('span', { class: 'badge right' }, '已收藏') : null),
      el('div', { class: 't' }, it.title || `JM${it.jmId}`),
      el('div', { class: 'm' }, meta.join(' · ') || `JM${it.jmId}`));
  }

  // ---- 收藏夹管理 ----
  async function renderFolders() {
    S.parent = '#/';
    const { folders } = await api('/api/folders');
    const name = el('input', { class: 'input', placeholder: '新收藏夹的名字', maxLength: 30 });
    const create = el('button', {
      class: 'primary small',
      onclick: async () => {
        try { await api('/api/folders', { name: name.value }); render(); } catch (e) { toast(e.message); }
      },
    }, '新建');

    const row = (f) => {
      const info = el('div', { class: 'grow' }, el('div', {}, f.name), el('div', { class: 'muted small' },
        `${f.count} 本` + (f.source === 'jm' ? ' · 由 JM 同步，不能手动修改' : f.default ? ' · 默认' : '')));
      const actions = [];
      if (f.source === 'local') {
        actions.push(el('button', {
          class: 'chip',
          onclick: () => {
            const input = el('input', { class: 'input', value: f.name, maxLength: 30 });
            li.replaceChildren(input,
              el('button', {
                class: 'chip',
                onclick: async () => {
                  try { await api(`/api/folders/${f.id}/rename`, { name: input.value }); render(); } catch (e) { toast(e.message); }
                },
              }, '保存'),
              el('button', { class: 'chip ghost', onclick: () => render() }, '取消'));
            input.focus();
          },
        }, '改名'));
      }
      if (f.source === 'local' && !f.default) {
        actions.push(el('button', {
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
  async function renderAlbum(jm) {
    S.parent = S.tab === 'jobs' ? '#/jobs' : S.tab === 'search' ? '#/search' : '#/';
    let a = await api(`/api/album/${jm}`);
    jm = a.jmId;  // 输入的可能是章节号，后续收藏、上传和刷新都用作品号
    const multi = a.chapters.length > 1;
    const actions = el('div', { class: 'actions' });
    const pickBox = el('div', { class: 'actions' });
    const statusLine = el('p', { class: 'muted small' });
    let prog = null;   // 上传精选的进度条：每次轮询只改宽度和文字，不重建
    let timer = null;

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
      const btn = el('button', { class: 'progress-btn', disabled: true }, bar, label);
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
      const pickText = { done: '已上传', running: '上传中' }[a.pick] || '未上传';
      statusLine.textContent = `收藏：${member.length ? member.join('、') : '未收藏'}　精选：${pickText}`;
    };

    const drawActions = () => {
      const read = readTarget();
      const items = [el('button', { class: 'primary', disabled: !read.hash, onclick: () => go(read.hash) },
        read.hash ? read.label : '没有章节')];
      if (a.fav) {
        items.push(el('button', { class: 'secondary', onclick: () => openFolderSheet(a) }, '管理收藏夹'));
      } else {
        items.push(el('button', {
          class: 'secondary',
          onclick: async (e) => {
            e.currentTarget.disabled = true;
            try { await api('/api/favorite', { jmId: jm }); toast('已收藏到默认收藏夹'); } catch (err) { toast(err.message); }
            await refresh(true);
          },
        }, '收藏'));
      }
      actions.replaceChildren(...items);

      prog = null;
      if (a.pick === 'done') {
        pickBox.replaceChildren(el('button', { class: 'secondary', onclick: () => openLink(a.pickLink) }, '查看精选'));
      } else if (a.pick === 'running') {
        prog = progressBox();
        updateProgress(a.pickProgress);
        pickBox.replaceChildren(prog.box);
      } else {
        pickBox.replaceChildren(el('button', {
          class: 'secondary',
          onclick: async (e) => {
            const btn = e.currentTarget;
            if (!await confirmDialog('上传精选：从 JM 取整本，生成 PDF 发到精选频道，方便在 Telegram 里长期保存、离线看。确定吗？')) return;
            btn.disabled = true;
            try {
              const r = await api('/api/publish', { jmId: jm });
              toast(r.result === 'done' ? '已经上传过了' : '已加入队列，进度也会发到 Bot 私聊');
            } catch (err) { toast(err.message); }
            await refresh(true);
          },
        }, '上传精选'));
      }
      drawStatus();
    };

    // 重新取状态：上传中只更新进度条；状态变了才重画按钮
    const refresh = async (force) => {
      let b;
      try { b = await api(`/api/album/${jm}`); } catch (e) { return; }
      const changed = force === true || b.pick !== a.pick || b.fav !== a.fav;
      const finished = a.pick === 'running' && b.pick !== 'running';
      a = b;
      if (changed || !prog) drawActions();
      else updateProgress(a.pickProgress);
      if (finished) toast(a.pick === 'done' ? '精选已上传' : '上传精选没有完成，可以到“任务”里看原因');
      if (a.pick === 'running' && !timer) timer = setInterval(refresh, 1500);
      if (a.pick !== 'running' && timer) { clearInterval(timer); timer = null; }
    };

    drawActions();
    const p = a.progress;
    const chapterList = multi ? el('ol', { class: 'chapters' }, a.chapters.map((c) => {
      const here = p && p.photoId === c.photoId;
      const info = here ? `读到 ${p.page}${c.pages ? `/${c.pages}` : ''}` : (c.pages ? `${c.pages} 页` : '');
      return el('li', {}, el('a', { href: `#/r/${c.photoId}` },
        el('span', { class: 'name' }, `第 ${c.sort} 章  ${c.title}`),
        el('span', { class: here ? 'info here' : 'info' }, info + (c.cached ? (info ? ' · 已缓存' : '已缓存') : ''))));
    })) : null;

    app.replaceChildren(el('div', { class: 'album' },
      el('div', { class: 'album-head' },
        el('div', { class: 'cover' }, coverImage(jm)),
        el('div', {},
          el('h2', {}, a.title),
          el('p', { class: 'muted' }, `JM${jm}`),
          a.authors.length ? searchLinks(a.authors, 'author') : null,
          a.works.length ? searchLinks(a.works, 'work') : null,
          el('p', { class: 'muted' }, `${a.chapters.length} 章` + (a.pageCount ? ` · ${a.pageCount} 页` : '')))),
      a.tags.length ? searchLinks(a.tags, 'tag', 'muted small') : null,
      a.offline ? el('p', { class: 'muted small' }, 'JM 暂时连不上，下面是之前保存的信息，阅读可能打不开。') : null,
      actions, pickBox, statusLine,
      multi ? el('h3', {}, `章节（${a.chapters.length}）`) : null,
      chapterList));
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

    const close = () => bg.remove();
    const save = el('button', {
      class: 'primary',
      onclick: async () => {
        save.disabled = true;
        const ids = [...checks].filter(([, box]) => box.checked).map(([id]) => id);
        try {
          const r = await api(`/api/album/${a.jmId}/folders`, { folderIds: ids });
          close();
          toast(r.fav ? '已保存' : '已取消收藏');
          render();
        } catch (e) {
          toast(e.message);
          save.disabled = false;
        }
      },
    }, '完成');

    const bg = el('div', { class: 'sheet-bg', onclick: (e) => { if (e.target === bg) close(); } },
      el('div', { class: 'sheet' },
        el('h3', {}, '收藏到'),
        options,
        synced.length ? el('p', { class: 'muted small' }, `JM 同步的收藏夹：${synced.join('、')}（不能在这里修改）`) : null,
        el('div', { class: 'row' }, name, create),
        el('p', { class: 'muted small' }, '全部取消勾选就是取消收藏；精选不受影响。'),
        save));
    document.body.append(bg);
  }

  // ---- 顶部标签 ----
  const TABS = [['library', '书架', '#/'], ['search', '搜索', '#/search'], ['jobs', '任务', '#/jobs']];
  function tabsBar(active) {
    const tabs = TABS.map(([key, label, hash]) => [key, key === 'search' && S.ui2 ? '搜索·新版' : label, hash]);
    return el('nav', { class: 'tabs' }, tabs.map(([key, label, hash]) =>
      el('button', { class: key === active ? 'on' : '', onclick: () => { if (key !== active) go(hash); } }, label)));
  }


  // ---- 搜索：下拉选择搜索方式，结果可排序；没有输入时显示排行榜和分类浏览 ----
  const STEP = 20;
  const SEARCH_BY = [['site', '关键词'], ['work', '作品'], ['author', '作者'], ['tag', '标签'], ['actor', '角色']];
  const ORDERS = [['mr', '最新'], ['mv', '最多观看'], ['mp', '最多图片'], ['tf', '最多点赞']];
  const TIMES = [['a', '全部时间'], ['t', '今天'], ['w', '本周'], ['m', '本月']];
  const RANKS = [['t', '日榜'], ['w', '周榜'], ['m', '月榜'], ['a', '总榜']];
  const CATEGORIES = [['0', '全部'], ['doujin', '同人'], ['single', '单本'], ['short', '短篇'],
    ['another', '其他'], ['hanman', '韩漫'], ['meiman', '美漫'], ['3D', '3D']];
  const labelOf = (list, key) => (list.find(([k]) => k === key) || [key, key])[1];

  const newSearch = (q = '', by = 'site') => ({
    q, by, order: 'mr', time: 'a', browse: null,
    mode: '', items: [], page: 0, pages: 0, total: 0, shown: STEP, scroll: 0, pending: !!q,
  });

  // 点作者、作品、标签：跳到搜索页按对应方式搜索
  function searchBy(by, value) {
    S.pendingSearch = { q: value, by };
    go('#/search');
  }

  function searchLinks(values, by, cls = 'muted') {
    const p = el('p', { class: cls });
    values.forEach((value, i) => {
      if (i) p.append(by === 'tag' ? ' · ' : '、');
      p.append(el('a', { class: 'link', href: '#/search', onclick: (e) => { e.preventDefault(); searchBy(by, value); } }, value));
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

  async function renderSearch() {
    S.tab = 'search';
    if (S.pendingSearch) {
      S.search = newSearch(S.pendingSearch.q, S.pendingSearch.by);
      S.pendingSearch = null;
    }
    const st = S.search || (S.search = newSearch());
    let loading = false;

    const select = el('select', { class: 'by-select' },
      SEARCH_BY.map(([k, label]) => el('option', { value: k, selected: k === st.by }, label)));
    const input = el('textarea', { class: 'input search-input', rows: 1, value: st.q });
    const clearBtn = el('button', { class: 'clear-btn', 'aria-label': '清空', onclick: () => reset() }, '×');
    const filters = el('div', { class: 'filters' });
    const discover = el('div', { class: 'discover' });
    const info = el('p', { class: 'muted small search-info' });
    const bulk = el('div', { class: 'chips bulk' });
    const grid = el('div', { class: 'grid' });
    const end = el('p', { class: 'notice small' });  // 列表底部：滑到附近时自动加载下一批

    const chipRow = (list, active, pick) => el('div', { class: 'chips' }, list.map(([k, label]) =>
      el('button', { class: k === active ? 'chip on' : 'chip', onclick: () => pick(k) }, label)));
    const hasMore = () => st.shown < st.items.length || st.page < st.pages;

    const drawControls = () => {
      clearBtn.hidden = !input.value && !st.mode;
      // 搜索结果的排序和时间（时间范围只对“最多观看”有效，选了时间会自动切到最多观看）
      filters.replaceChildren();
      if (st.mode === 'search') {
        filters.append(
          chipRow(ORDERS, st.order, (k) => { st.order = k; if (k !== 'mv') st.time = 'a'; run(st.q); }),
          chipRow(TIMES, st.time, (k) => { st.time = k; if (k !== 'a') st.order = 'mv'; run(st.q); }));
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
        bulk.append(el('button', { class: 'chip', onclick: () => bulkFavorite(st.items.map((i) => i.jmId)) }, '全部收藏'));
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

    const url = (page) => {
      if (st.browse) {
        const b = st.browse;
        return `/api/jm/browse?category=${b.category}&order=${b.order}&time=${b.time}&page=${page}`;
      }
      return `/api/jm/search?q=${encodeURIComponent(st.q)}&by=${st.by}&order=${st.order}&time=${st.time}&page=${page}`;
    };

    // 换条件时旧结果先留着并变淡，新结果到了直接替换，不会闪回首页
    const load = async () => {
      loading = true;
      st.pending = false;
      grid.classList.add('busy');
      drawControls();
      info.textContent = '加载中…';
      info.hidden = false;
      try {
        const d = await api(url(1));
        Object.assign(st, { mode: d.mode, items: d.items, page: d.page, pages: d.pages, total: d.total, shown: STEP });
        drawAll();
        if (d.mode === 'ids') fillTitles(st.items, grid);
      } catch (e) {
        info.textContent = e.message;
        info.hidden = false;
      }
      grid.classList.remove('busy');
      loading = false;
      fillScreen();
    };

    const run = (q) => {
      q = q.trim();
      if (!q || loading) return;
      input.blur();
      st.q = q;
      st.browse = null;
      load();
    };

    const browse = (b) => {
      if (loading) return;
      input.value = '';
      st.q = '';
      st.browse = b;
      load();
    };

    const reset = () => {
      input.value = '';
      Object.assign(st, newSearch('', st.by));
      drawAll();
      input.focus();
    };

    // 滑到接近底部时自动接上：每次多显示 20 本，当前一页看完了就取下一页（接口每页 80 条）
    const showMore = async () => {
      if (loading || !st.mode || !hasMore()) return;
      loading = true;
      end.textContent = '加载中…';
      try {
        if (st.shown + STEP > st.items.length && st.page < st.pages) {
          const d = await api(url(st.page + 1));
          const seen = new Set(st.items.map((i) => i.jmId));
          st.items.push(...d.items.filter((i) => !seen.has(i.jmId)));
          st.page = d.page;
        }
        const before = st.shown;
        st.shown = Math.min(st.shown + STEP, st.items.length);
        grid.append(...st.items.slice(before, st.shown).map(searchCard));
      } catch (e) {
        toast(e.message);
      }
      loading = false;
      drawInfo();
      fillScreen();
    };
    // 底部已经在视野附近时观察器不会再触发（状态没变），内容不够撑满屏幕就继续加载；
    // 已经离开这个页面（底部不在文档里）就停，免得在后台一页页取下去
    const fillScreen = () => {
      if (hasMore() && end.isConnected && !end.hidden && end.getBoundingClientRect().top < innerHeight + 800) showMore();
    };

    const bulkFavorite = async (jmIds) => {
      try {
        await api('/api/jm/favorite', { jmIds });
        toast(`已全部收藏（${jmIds.length} 本）`);
        const d = await api(url(1));
        const byId = new Map(d.items.map((i) => [i.jmId, i]));
        st.items.forEach((it) => Object.assign(it, byId.get(it.jmId) || {}, { title: it.title, author: it.author }));
        drawAll();
      } catch (e) {
        toast(e.message);
      }
    };

    select.addEventListener('change', () => { st.by = select.value; if (input.value.trim()) run(input.value); });
    input.addEventListener('input', () => { clearBtn.hidden = !input.value && !st.mode; });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run(input.value); }
    });
    app.replaceChildren(tabsBar('search'),
      el('div', { class: 'searchbar' }, select, el('div', { class: 'input-wrap' }, input, clearBtn),
        el('button', { class: 'primary small', onclick: () => run(input.value) }, '搜索')),
      filters, discover, info, bulk, grid, end);
    drawAll();
    if (st.pending) run(st.q);
    else if (st.items.length) S.scrollTo = st.scroll;
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) showMore(); },
      { rootMargin: '800px 0px' });
    io.observe(end);
    S.cleanup = () => { st.scroll = window.scrollY; io.disconnect(); };
  }

  // ---- 搜索页新版（预览）：页面上始终是一个结果列表 ----
  // 有输入时是搜索结果，没输入时是分类浏览；排行榜 = 分类浏览 + “今日 / 本周 / 本月 / 历史最热”排序
  const SORTS = [['mr', '最新'], ['mv_t', '今日最热'], ['mv_w', '本周最热'], ['mv_m', '本月最热'],
    ['mv', '历史最热'], ['mp', '图片最多'], ['tf', '点赞最多']];
  const CHUNK = 20;
  const sortParams = (v) => (v.startsWith('mv_') ? `order=mv&time=${v.slice(3)}` : `order=${v}&time=a`);

  async function renderSearchV2() {
    S.tab = 'search';
    if (!S.search2) {
      S.search2 = { q: '', by: 'site', sortQ: 'mr', sortB: 'mv_w', cat: '0',
        mode: '', items: [], page: 0, pages: 0, total: 0, shown: CHUNK, scroll: 0, loaded: false };
    }
    const st = S.search2;
    let fresh = !st.loaded;
    if (S.pendingSearch) {
      Object.assign(st, { q: S.pendingSearch.q, by: S.pendingSearch.by });
      S.pendingSearch = null;
      fresh = true;
    }
    let loading = false;

    const pick = (list, value, onChange, cls) => {
      const sel = el('select', { class: cls }, list.map(([k, label]) => el('option', { value: k, selected: k === value }, label)));
      sel.addEventListener('change', () => onChange(sel.value));
      return sel;
    };
    const bySel = pick(SEARCH_BY, st.by, (v) => { st.by = v; if (input.value.trim()) run(input.value); }, 'by-select');
    const input = el('textarea', { class: 'input search-input', rows: 1, value: st.q });
    const clearBtn = el('button', { class: 'clear-btn', 'aria-label': '清空', onclick: () => { input.value = ''; run(''); } }, '×');
    const controls = el('div', { class: 'pills' });
    const info = el('p', { class: 'muted small search-info' });
    const bulk = el('div', { class: 'chips bulk' });
    const grid = el('div', { class: 'grid' });
    const end = el('p', { class: 'notice small' });
    const hasMore = () => st.shown < st.items.length || st.page < st.pages;

    const drawControls = () => {
      clearBtn.hidden = !input.value && !st.q;
      controls.replaceChildren();
      if (!st.q) {
        controls.append(pick(CATEGORIES.map(([k, label]) => [k, k === '0' ? '全部分类' : label]), st.cat,
          (v) => { st.cat = v; reload(); }, 'pill-select'));
      }
      if (st.mode !== 'ids') {
        controls.append(st.q
          ? pick(SORTS, st.sortQ, (v) => { st.sortQ = v; reload(); }, 'pill-select')
          : pick(SORTS, st.sortB, (v) => { st.sortB = v; reload(); }, 'pill-select'));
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
        bulk.append(el('button', { class: 'chip', onclick: () => bulkFavorite(st.items.map((i) => i.jmId)) }, '全部收藏'));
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

    const url = (page) => (st.q
      ? `/api/jm/search?q=${encodeURIComponent(st.q)}&by=${st.by}&${sortParams(st.sortQ)}&page=${page}`
      : `/api/jm/browse?category=${st.cat}&${sortParams(st.sortB)}&page=${page}`);

    // 换条件时旧结果先变淡，新结果到了再替换
    const reload = async () => {
      if (loading) return;
      loading = true;
      grid.classList.add('busy');
      drawControls();
      info.textContent = '加载中…';
      info.hidden = false;
      try {
        const d = await api(url(1));
        Object.assign(st, { mode: d.mode, items: d.items, page: d.page, pages: d.pages, total: d.total,
          shown: CHUNK, loaded: true });
        drawAll();
        window.scrollTo(0, 0);
        if (d.mode === 'ids') fillTitles(st.items, grid);
      } catch (e) {
        info.textContent = e.message;
        info.hidden = false;
      }
      grid.classList.remove('busy');
      loading = false;
    };

    const run = (q) => {
      st.q = q.trim();
      input.blur();
      reload();
    };

    // 滑到接近底部时自动接上：先显示已取到的，不够了再取下一页（接口每页 80 条）
    const showMore = async () => {
      if (loading || !hasMore()) return;
      loading = true;
      end.textContent = '加载中…';
      try {
        if (st.shown + CHUNK > st.items.length && st.page < st.pages) {
          const d = await api(url(st.page + 1));
          const seen = new Set(st.items.map((i) => i.jmId));
          st.items.push(...d.items.filter((i) => !seen.has(i.jmId)));
          st.page = d.page;
        }
        const before = st.shown;
        st.shown = Math.min(st.shown + CHUNK, st.items.length);
        grid.append(...st.items.slice(before, st.shown).map(searchCard));
      } catch (e) {
        toast(e.message);
      }
      loading = false;
      drawInfo();
      // 内容还不够撑满屏幕时继续加载；已经离开这个页面就停
      if (hasMore() && end.isConnected && end.getBoundingClientRect().top < innerHeight + 800) showMore();
    };

    const bulkFavorite = async (jmIds) => {
      try {
        await api('/api/jm/favorite', { jmIds });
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
        el('button', { class: 'primary small', onclick: () => run(input.value) }, '搜索')),
      controls, info, bulk, grid, end);
    drawAll();
    if (fresh) reload();
    else S.scrollTo = st.scroll;
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) showMore(); },
      { rootMargin: '800px 0px' });
    io.observe(end);
    S.cleanup = () => { st.scroll = window.scrollY; io.disconnect(); };
  }

  // ---- 任务 ----
  const STATUS_TEXT = { queued: '排队中', running: '进行中', done: '完成', failed: '失败' };
  const KIND_TEXT = { publish: '上传精选' };

  async function renderJobs() {
    S.tab = 'jobs';
    const head = el('p', { class: 'muted small jobs-head' });
    const list = el('ol', { class: 'chapters jobs' });
    app.replaceChildren(tabsBar('jobs'), head, list);
    const draw = (d) => {
      head.textContent = d.running || d.queued ? `进行中 ${d.running} 个，排队 ${d.queued} 个，每 3 秒自动刷新` : '当前没有进行中的任务';
      if (!d.items.length) {
        list.replaceChildren(el('li', {}, el('p', { class: 'notice' }, '还没有任务。')));
        return;
      }
      list.replaceChildren(...d.items.map((j) => {
        const status = j.status === 'queued' && j.retryAt ? '等待重试' : (STATUS_TEXT[j.status] || j.status);
        const time = new Date(j.updatedAt * 1000).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
        const detail = j.status === 'failed' ? j.error : j.status === 'done' ? '' : j.step;
        return el('li', {}, el('a', { class: 'job', href: `#/a/${j.jmId}` },
          el('div', { class: 'grow' },
            el('div', { class: 'name' }, `${KIND_TEXT[j.kind] || j.kind} · JM${j.jmId}`),
            j.title ? el('div', { class: 'muted small clip' }, j.title) : null,
            detail ? el('div', { class: j.status === 'failed' ? 'small err' : 'small muted' }, detail) : null,
            j.percent != null ? el('div', { class: 'mini-bar', style: `--p: ${j.percent}%` }) : null),
          el('div', { class: 'job-side' }, el('span', { class: `pill ${j.status}` }, status), el('span', { class: 'muted small' }, time))));
      }));
    };
    draw(await api('/api/jobs'));
    const timer = setInterval(async () => {
      try { draw(await api('/api/jobs')); } catch (e) { /* 下次再试 */ }
    }, 3000);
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
    S.parent = `#/a/${c.jmId}`;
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
      el('button', { disabled: !c.prev, onclick: () => go(`#/r/${c.prev}`) }, '上一章'),
      el('button', { onclick: () => switchMode() }, mode === 'scroll' ? '切换为翻页' : '切换为滑动'),
      el('button', { disabled: !c.next, onclick: () => go(`#/r/${c.next}`) }, '下一章'));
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
      history.replaceState(null, '', `#/r/${photo}/${n}`);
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
          ? el('button', { class: 'primary', onclick: () => go(`#/r/${c.next}`) }, '下一章')
          : el('button', { class: 'secondary', onclick: () => go(S.parent) }, '返回作品'));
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
        else if (c.next) go(`#/r/${c.next}`);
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
    tg.ready();
    tg.expand();
    try { if (tg.disableVerticalSwipes) tg.disableVerticalSwipes(); } catch (e) { /* 旧版客户端 */ }
    if (tg.BackButton) tg.BackButton.onClick(() => go(S.parent || '#/'));

    try {
      const ui = new URLSearchParams(location.search).get('ui');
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
      const params = new URLSearchParams(location.search);
      const sp = d.startParam || '';
      const chapter = /^c(\d+)$/.exec(sp);
      const album = /^a(\d+)$/.exec(sp);
      const jm = (album && album[1]) || params.get('read') || params.get('a') || '';
      const by = SEARCH_BY.some(([k]) => k === params.get('by')) ? params.get('by') : 'site';
      let target = '#/';
      if (chapter) target = `#/r/${chapter[1]}`;
      else if (/^\d+$/.test(jm)) target = await continueTarget(Number(jm));
      else if (params.get('search')) { S.pendingSearch = { q: params.get('search'), by }; target = '#/search'; }
      else if (['search', 'jobs'].includes(params.get('tab'))) target = `#/${params.get('tab')}`;
      history.replaceState(null, '', location.pathname + location.search + target);
    }
    window.addEventListener('hashchange', render);
    render();
  }

  boot();
})();
