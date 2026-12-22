"""原图缓存：阅读时从 JM 按页下载原图（不解码），存在 <缓存目录>/pages/<章节ID>/0001.webp……

- 读者请求某页：缓存里有就直接给；没有就马上下载，排在所有预读前面，最多等 30 秒。
- 预读：每次请求后保证“当前页往后 N 页”在下载队列里。读者跳走后，窗口外还没开始的预读直接放弃。
- 上传精选时滚动补图（fill），排在读者请求之后、预读之前。
- 清理：超过 days 天没打开的章节删除；总大小超过上限时，按最近打开时间从旧到新删，降到上限的 90%。
  正在上传精选（加了锁）、正在下载、10 分钟内刚看过的章节不删。
- 每页尺寸在下载时从图片头里读出，交给 on_dims 回调（DimsRecorder 定时写进数据库，阅读页排版用）。

正常阅读不解码像素，只有客户端报告坏图时才完整校验该页。
"""
import asyncio
import io
import itertools
import logging
import os
import shutil
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

from . import images

log = logging.getLogger(__name__)

OPENED = ".opened"
WAIT_SECONDS = 30
ACTIVE_SECONDS = 600
READER_TTL = 120
READER_LIMIT = 8
PRIO_READER, PRIO_FILL, PRIO_AHEAD = 0, 1, 2


def _fetch(jm, url: str, decode=False) -> tuple[bytes, tuple[int, int]]:
    data = jm.image_bytes(url)
    with images.open_page(io.BytesIO(data), decode=decode) as im:
        return data, im.size


def _valid(path: Path, decode: bool) -> bool:
    try:
        with path.open("rb") as fp, images.open_page(fp, decode=decode):
            return True
    except images.IMAGE_ERRORS as e:
        if isinstance(e, OSError) and e.errno is not None:
            raise
        return False


class PageCache:
    def __init__(self, root: Path, jm, max_bytes: int, days: int, ahead: int, threads: int, on_dims=None):
        self.root = root
        self.jm = jm
        self.max_bytes = max_bytes
        self.days = days
        self.ahead = ahead
        self.threads = threads
        self.on_dims = on_dims
        self.downloaded_bytes = 0          # 从 JM 下载的总字节数（/status 显示）
        self._pool = ThreadPoolExecutor(max_workers=threads, thread_name_prefix="jmimg")
        self._queue: asyncio.PriorityQueue | None = None
        self._workers: list[asyncio.Task] = []
        self._seq = itertools.count()
        self._futures: dict[tuple[int, int], asyncio.Future] = {}
        self._info: dict[tuple[int, int], dict] = {}
        self._started: set[tuple[int, int]] = set()
        self._fill_only: dict[tuple[int, int], int] = {}  # 仅补图请求持有的页 → 等待数
        self._last_access: dict[int, float] = {}
        self._readers: dict[tuple[int, str], tuple[int, int, int, float]] = {}
        self._locks: dict[int, int] = {}
        self._cleaning = asyncio.Lock()

    def close(self):
        for worker in self._workers:
            worker.cancel()
        for key, fut in list(self._futures.items()):
            fut.cancel()
            self._forget(key)
        self._pool.shutdown(wait=False, cancel_futures=True)

    # ---- 路径 ----
    def _dir(self, photo_id: int) -> Path:
        return self.root / str(photo_id)

    def path(self, photo_id: int, n: int, ext: str) -> Path:
        if ext not in images.IMAGE_EXT:
            raise ValueError("不支持的图片后缀")
        return self._dir(photo_id) / f"{n:04d}{ext}"

    def touch(self, photo_id: int):
        """记录这一章最近一次被打开的时间（清理按它判断）。"""
        self._last_access[photo_id] = time.time()
        d = self._dir(photo_id)
        d.mkdir(parents=True, exist_ok=True)
        (d / OPENED).touch()

    def cached_pages(self, photo_id: int) -> int:
        d = self._dir(photo_id)
        try:
            return sum(1 for f in d.iterdir() if f.name[:4].isdigit() and not f.name.endswith(".tmp"))
        except (FileNotFoundError, NotADirectoryError):
            return 0

    # ---- 阅读位置和下载 ----
    def observe(self, photo_id: int, page: int, *, uid=0, reader_id="", seq=0) -> bool:
        """页面实例各自维护视口。迟到的请求可以取图，但不能把预读窗口拉回去。"""
        now = self._last_access[photo_id] = time.time()
        key = (uid, reader_id)
        for k, (_, _, _, seen) in list(self._readers.items()):
            if now - seen >= READER_TTL:
                del self._readers[k]
        old = self._readers.get(key)
        if old and seq < old[2]:
            return False
        self._readers.pop(key, None)
        mine = [k for k in self._readers if k[0] == uid]
        if len(mine) >= READER_LIMIT:
            del self._readers[mine[0]]
        self._readers[key] = (photo_id, page, seq, now)
        return True

    async def discard_bad(self, path: Path, *, decode=True) -> bool:
        """只清理检查过的那份坏文件，避免误删并发请求刚修好的页。"""
        try:
            before = path.stat()
            if await asyncio.to_thread(_valid, path, decode):
                return False
            current = path.stat()
            if not os.path.samestat(before, current) or before.st_mtime_ns != current.st_mtime_ns:
                return False
            path.unlink()
        except FileNotFoundError:
            return True
        self.jm.forget_chapter(int(path.parent.name))
        return True

    async def page(self, photo_id: int, n: int, chapter: dict, *, uid=0, reader_id="", seq=0,
                   page=None, refresh=False) -> Path:
        """读者请求的页。chapter 是 jm.chapter() 的结果。超过 30 秒抛 TimeoutError。"""
        self.observe(photo_id, page or n, uid=uid, reader_id=reader_id, seq=seq)
        info = chapter["pages"][n - 1]
        path = self.path(photo_id, n, info["ext"])
        if path.exists():
            if not await self.discard_bad(path, decode=refresh):
                return path
            chapter = await self.jm.chapter(photo_id)
            info = chapter["pages"][n - 1]
            refresh = True
        if refresh:
            info = dict(info, decode=True)
        fut = self._request(photo_id, n, info, PRIO_READER)
        return await asyncio.wait_for(asyncio.shield(fut), WAIT_SECONDS)

    def read_ahead(self, photo_id: int, n: int, chapter: dict, *, uid=0, reader_id="", seq=0, page=None):
        n = page or n
        current = self._readers.get((uid, reader_id))
        if current and current[:3] != (photo_id, n, seq):
            return
        if not current:
            self.observe(photo_id, n, uid=uid, reader_id=reader_id, seq=seq)
        total = len(chapter["pages"])
        for m in range(n + 1, min(total, n + self.ahead) + 1):
            info = chapter["pages"][m - 1]
            if (photo_id, m) not in self._futures and not self.path(photo_id, m, info["ext"]).exists():
                self._request(photo_id, m, info, PRIO_AHEAD + (m - n))

    async def fill(self, photo_id: int, chapter: dict, progress=None, check=None, start_page: int = 1) -> list[Path]:
        """从 start_page 起补图并返回这些页的路径。每次推进窗口前检查磁盘。"""
        pages = chapter["pages"]
        paths = [self.path(photo_id, i, p["ext"]) for i, p in enumerate(pages[start_page - 1:], start_page)]
        missing = [i for i, p in enumerate(paths, start_page) if not p.exists()]
        done = len(pages) - len(missing)
        if progress:
            progress(done, len(pages))
        window = max(self.threads * 3, 8)
        pending = {}
        pos = 0
        try:
            while pos < len(missing) or pending:
                if pos < len(missing) and check:
                    check()
                while pos < len(missing) and len(pending) < window:
                    i = missing[pos]
                    pending[self._request(photo_id, i, pages[i - 1], PRIO_FILL)] = (photo_id, i)
                    pos += 1
                ready, _ = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                for fut in ready:
                    pending.pop(fut)
                    fut.result()
                    done += 1
                    if progress:
                        progress(done, len(pages))
        finally:
            for fut, key in pending.items():
                if key not in self._fill_only or key in self._started or self._futures.get(key) is not fut:
                    continue
                self._fill_only[key] -= 1
                if not self._fill_only[key]:
                    self._forget(key)
                    fut.cancel()
        return paths

    def _request(self, photo_id: int, n: int, info: dict, priority: int) -> asyncio.Future:
        if self._queue is None:
            self._queue = asyncio.PriorityQueue()
            loop = asyncio.get_running_loop()
            self._workers = [loop.create_task(self._worker()) for _ in range(self.threads)]
        key = (photo_id, n)
        fut = self._futures.get(key)
        if fut is None:
            fut = asyncio.get_running_loop().create_future()
            fut.add_done_callback(lambda f: f.cancelled() or f.exception())  # 没人等的失败不报警告
            self._futures[key] = fut
            self._info[key] = info
            if priority == PRIO_FILL:
                self._fill_only[key] = 1
        elif priority == PRIO_FILL and key in self._fill_only:
            self._fill_only[key] += 1
            return fut
        else:
            self._fill_only.pop(key, None)  # 读者也在等这页
        if key not in self._started:
            # 同一页可能排进队列多次（例如先是预读、后来读者直接要），按最高优先级的那次执行，其余跳过
            self._queue.put_nowait((priority, next(self._seq), key, fut))
        return fut

    def _in_window(self, photo_id: int, n: int) -> bool:
        now = time.time()
        return any(pid == photo_id and now - seen < READER_TTL and page <= n <= page + self.ahead
                   for pid, page, _, seen in self._readers.values())

    async def _worker(self):
        while True:
            priority, _, key, fut = await self._queue.get()
            if self._futures.get(key) is not fut or fut.done() or key in self._started:
                continue
            photo_id, n = key
            if priority >= PRIO_AHEAD and not self._in_window(photo_id, n):
                self._forget(key)
                fut.cancel()
                continue
            self._started.add(key)
            try:
                fut.set_result(await self._download(photo_id, n, self._info[key]))
            except asyncio.CancelledError:
                fut.cancel()
                raise
            except Exception as e:
                fut.set_exception(e)
            finally:
                self._forget(key)

    def _forget(self, key):
        self._started.discard(key)
        self._fill_only.pop(key, None)
        self._futures.pop(key, None)
        self._info.pop(key, None)

    async def _download(self, photo_id: int, n: int, info: dict) -> Path:
        path = self.path(photo_id, n, info["ext"])
        if path.exists():
            return path
        data, size = await asyncio.get_running_loop().run_in_executor(
            self._pool, _fetch, self.jm, info["url"], info.get("decode", False))
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + ".tmp")
        try:
            tmp.write_bytes(data)
            os.replace(tmp, path)
        except OSError:
            tmp.unlink(missing_ok=True)
            raise
        self.downloaded_bytes += len(data)
        if self.on_dims:
            self.on_dims(photo_id, n, *size)
        return path

    # ---- 锁和清理 ----
    @contextmanager
    def lock(self, photo_ids):
        """上传精选期间锁住这些章节，清理时跳过。"""
        photo_ids = list(photo_ids)
        for pid in photo_ids:
            self._locks[pid] = self._locks.get(pid, 0) + 1
        try:
            yield
        finally:
            for pid in photo_ids:
                self._locks[pid] -= 1
                if not self._locks[pid]:
                    del self._locks[pid]

    def _busy(self, photo_id: int, now: float) -> bool:
        if self._locks.get(photo_id):
            return True
        last = self._last_access.get(photo_id)
        if last is not None and now - last < ACTIVE_SECONDS:
            return True
        return any(k[0] == photo_id for k in self._futures)

    def scan(self) -> list[tuple[float, int, Path, int]]:
        """[(最近打开时间, 章节ID, 目录, 字节数), ...]"""
        out = []
        if not self.root.is_dir():
            return out
        for d in self.root.iterdir():
            if not d.name.isdigit() or d.is_symlink() or not d.is_dir():
                continue
            marker = d / OPENED
            try:
                opened = marker.stat().st_mtime if marker.exists() else d.stat().st_mtime
                size = sum(f.stat().st_size for f in d.iterdir() if f.is_file())
            except FileNotFoundError:
                continue
            out.append((opened, int(d.name), d, size))
        return out

    def usage(self) -> tuple[int, int]:
        """(总字节数, 章节数)"""
        chapters = self.scan()
        return sum(c[3] for c in chapters) + self._trash_bytes(), len(chapters)

    def _trash_bytes(self):
        total = 0
        for path in (self.root / ".trash").rglob("*"):
            try:
                if path.is_file():
                    total += path.stat().st_size
            except FileNotFoundError:  # /status 统计时可能正在回收
                pass
        return total

    @staticmethod
    def _reap(path: Path) -> bool:
        try:
            shutil.rmtree(path)
        except FileNotFoundError:
            pass
        except OSError:
            log.warning("回收缓存目录失败：%s", path, exc_info=True)
        return not path.exists()

    async def cleanup(self, now: float | None = None) -> dict:
        """线程扫描和回收。检查占用和移走目录之间不让出事件循环。"""
        trash = self.root / ".trash"

        def scan():
            left = 0
            if trash.exists() and not self._reap(trash):
                left = self._trash_bytes()
            return sorted(self.scan()), left

        async with self._cleaning:
            chapters, left = await asyncio.to_thread(scan)
            now = time.time() if now is None else now
            self._last_access = {k: t for k, t in self._last_access.items() if now - t < ACTIVE_SECONDS}
            total = left + sum(c[3] for c in chapters)
            expired = evicted = 0
            target = None
            for opened, pid, d, size in chapters:
                old = now - opened > self.days * 86400
                if not old:
                    if target is None:
                        target = int(self.max_bytes * 0.9) if total > self.max_bytes else total
                    if total <= target:
                        break
                if now - opened < ACTIVE_SECONDS or self._busy(pid, now):
                    continue
                dest = trash / f"{pid}-{time.monotonic_ns()}"
                try:
                    trash.mkdir(exist_ok=True)
                    os.replace(d, dest)
                except OSError:
                    log.warning("移走缓存目录失败：%s", d, exc_info=True)
                    continue
                if await asyncio.to_thread(self._reap, dest):
                    total -= size
                    if old:
                        expired += 1
                    else:
                        evicted += 1
            try:
                trash.rmdir()
            except OSError:
                pass  # 没有待删目录，或下次继续回收
            if expired or evicted:
                log.info("缓存清理：过期 %s 章，超出上限删 %s 章，现在 %.0fMB", expired, evicted, total / 1048576)
            return {"expired": expired, "evicted": evicted, "total": total}

    async def cleanup_loop(self, interval: int = 3600):
        while True:
            try:
                await self.cleanup()
            except Exception:
                log.exception("缓存清理失败")
            await asyncio.sleep(interval)


class DimsRecorder:
    """收集下载时读到的每页尺寸，定时合并进 chapters.dims。"""

    def __init__(self, db):
        self.db = db
        self.pending: dict[int, dict[int, list[int]]] = {}

    def __call__(self, photo_id: int, n: int, width: int, height: int):
        self.pending.setdefault(photo_id, {})[n] = [width, height]

    def flush(self):
        pending, self.pending = self.pending, {}
        for photo_id, pages in pending.items():
            row = self.db.chapter(photo_id)
            if row is None:
                continue
            dims = self.db.chapter_dims(photo_id)
            total = max(row["page_count"], max(pages), len(dims))
            dims += [None] * (total - len(dims))
            for n, size in pages.items():
                dims[n - 1] = size
            self.db.set_chapter_dims(photo_id, dims)

    async def loop(self, interval: int = 5):
        while True:
            await asyncio.sleep(interval)
            try:
                self.flush()
            except Exception:
                log.exception("写入页面尺寸失败")
