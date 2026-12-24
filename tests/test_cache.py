import asyncio
import io
import os
import threading
import time

import pytest
from PIL import Image

from jmshelf.cache import OPENED, DimsRecorder, PageCache
from jmshelf.db import DB


def png(width=8, height=12) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height)).save(buf, "PNG")
    return buf.getvalue()


class FakeJM:
    """记录下载顺序；gate 不为空时，下载 u1 会卡住直到放行。"""

    def __init__(self, gate=None, fail=()):
        self.calls = []
        self.gate = gate
        self.fail = set(fail)
        self._lock = threading.Lock()

    def image_bytes(self, url):
        with self._lock:
            self.calls.append(url)
        if self.gate is not None and url == "u1":
            self.gate.wait(5)
        if url in self.fail:
            raise IOError("JM 取不到")
        return png()


def chapter(n):
    return {"pages": [{"url": f"u{i}", "num": 0, "ext": ".png"} for i in range(1, n + 1)]}


def make(tmp_path, jm, threads=2, ahead=5, max_bytes=10**9, days=7, on_dims=None):
    return PageCache(tmp_path / "pages", jm, max_bytes, days, ahead, threads, on_dims=on_dims)


def run_downloads(cache, coro):
    async def run():
        task = asyncio.create_task(coro)
        try:
            # 有些沙箱禁止线程写入 asyncio 的唤醒套接字，定时唤醒事件循环处理下载回调。
            while not task.done():
                await asyncio.wait([task], timeout=0.01)
            return task.result()
        finally:
            cache.close()

    return asyncio.run(run())


def test_page_downloads_once_and_reports_size(tmp_path):
    jm = FakeJM()
    seen = []
    cache = make(tmp_path, jm, on_dims=lambda *a: seen.append(a))

    async def run():
        first = await cache.page(7, 1, chapter(3))
        again = await cache.page(7, 1, chapter(3))
        return first, again

    first, again = run_downloads(cache, run())
    assert first == again and first.read_bytes() == png()
    assert jm.calls == ["u1"] and seen == [(7, 1, 8, 12)]
    assert cache.cached_pages(7) == 1 and cache.downloaded_bytes == len(png())


def test_reader_request_jumps_the_queue_and_stale_read_ahead_is_dropped(tmp_path):
    gate = threading.Event()
    jm = FakeJM(gate)
    cache = make(tmp_path, jm, threads=1, ahead=10)
    ch = chapter(40)

    async def run():
        first = asyncio.create_task(cache.page(1, 1, ch))
        await asyncio.sleep(0.05)          # u1 正在下载（卡住），唯一的下载位被占着
        cache.read_ahead(1, 1, ch)         # 排进 2–11 的预读
        jump = asyncio.create_task(cache.page(1, 20, ch))   # 读者直接跳到第 20 页
        await asyncio.sleep(0.05)
        gate.set()
        await first
        await jump
        cache.read_ahead(1, 20, ch)
        await asyncio.sleep(0.3)

    run_downloads(cache, run())
    assert jm.calls[:2] == ["u1", "u20"]
    assert not {"u2", "u3", "u11"} & set(jm.calls)      # 跳走后，窗口外的预读放弃
    assert {"u21", "u25", "u30"} <= set(jm.calls)        # 新位置往后预读


def test_fill_downloads_everything_and_reports_progress(tmp_path):
    jm = FakeJM()
    cache = make(tmp_path, jm, ahead=2)
    ch = chapter(12)
    progress = []

    async def run():
        await cache.page(3, 1, ch)
        return await cache.fill(3, ch, lambda done, total: progress.append((done, total)))

    paths = run_downloads(cache, run())
    assert len(paths) == 12 and all(p.exists() for p in paths)
    assert progress[0] == (1, 12) and progress[-1] == (12, 12)
    assert sorted(jm.calls, key=lambda u: int(u[1:])) == [f"u{i}" for i in range(1, 13)]


def test_failed_download_raises_and_can_retry(tmp_path):
    jm = FakeJM(fail={"u2"})
    cache = make(tmp_path, jm)

    async def run():
        try:
            await cache.page(5, 2, chapter(3))
        except IOError:
            pass
        else:
            raise AssertionError("应该报错")
        jm.fail.clear()
        return await cache.page(5, 2, chapter(3))

    assert run_downloads(cache, run()).exists()


def test_close_cancels_downloads_and_shuts_down_pool(tmp_path):
    cache = make(tmp_path, FakeJM(), threads=1)

    async def run():
        cache.read_ahead(5, 1, chapter(3))
        pending = list(cache._futures.values())
        cache.close()
        await asyncio.gather(*cache._workers, return_exceptions=True)
        assert len(pending) == 2 and all(f.cancelled() for f in pending)
        assert not cache._futures and not cache._info
        assert all(task.cancelled() for task in cache._workers)
        with pytest.raises(RuntimeError):
            cache._pool.submit(lambda: None)

    asyncio.run(run())


def fake_chapter_dir(root, photo_id, size, age_days):
    d = root / str(photo_id)
    d.mkdir(parents=True)
    (d / "0001.webp").write_bytes(b"x" * size)
    (d / OPENED).touch()
    t = time.time() - age_days * 86400
    os.utime(d / OPENED, (t, t))


def test_cleanup_expires_old_and_evicts_least_recent(tmp_path):
    cache = make(tmp_path, FakeJM(), max_bytes=1000, days=7)
    root = tmp_path / "pages"
    fake_chapter_dir(root, 1, 100, age_days=10)    # 过期
    fake_chapter_dir(root, 2, 100, age_days=9)     # 过期但正在上传精选（加锁）
    fake_chapter_dir(root, 3, 500, age_days=3)     # 超出上限时最先删
    fake_chapter_dir(root, 4, 400, age_days=2)
    fake_chapter_dir(root, 5, 300, age_days=1)
    with cache.lock([2]):
        result = asyncio.run(cache.cleanup())
    assert result["expired"] == 1 and result["evicted"] == 1
    assert sorted(int(d.name) for d in root.iterdir()) == [2, 4, 5]
    assert cache.usage() == (800, 3)


def test_cleanup_keeps_chapter_being_read(tmp_path):
    cache = make(tmp_path, FakeJM(), max_bytes=10, days=7)
    fake_chapter_dir(tmp_path / "pages", 9, 100, age_days=30)
    cache.observe(9, 5)
    result = asyncio.run(cache.cleanup())
    assert result["expired"] == result["evicted"] == 0


def test_dims_recorder_merges_into_db(tmp_path):
    db = DB(tmp_path / "t.db")
    db.upsert_album({"jm_id": 1, "title": "t", "authors": [], "works": [], "tags": [],
                     "chapters": [{"photo_id": 1, "sort": 1, "title": ""}]})
    db.set_chapter_pages(1, 4)
    rec = DimsRecorder(db)
    rec(1, 3, 800, 1200)
    rec(1, 1, 700, 1000)
    rec(99, 1, 1, 1)                                   # 数据库里没有的章节忽略
    rec.flush()
    assert db.chapter_dims(1) == [[700, 1000], None, [800, 1200], None]
    rec(1, 2, 600, 900)
    rec.flush()
    assert db.chapter_dims(1)[1] == [600, 900] and rec.pending == {}


def test_failed_fill_stops_at_first_window(tmp_path):
    jm = FakeJM(fail={"u1"})
    cache = make(tmp_path, jm, threads=1)

    async def run():
        with pytest.raises(IOError):
            await cache.fill(3, chapter(300))
        await asyncio.sleep(0.1)
        assert not cache._futures
        assert len(jm.calls) <= 8
        assert all(int(url[1:]) <= 8 for url in jm.calls)

    run_downloads(cache, run())


def test_fill_checks_disk_before_advancing_and_skips_sent_pages(tmp_path):
    jm = FakeJM()
    cache = make(tmp_path, jm, threads=1)
    checks = []

    def check():
        checks.append(len(jm.calls))
        if len(checks) == 2:
            raise OSError("空间不足")

    async def run():
        with pytest.raises(OSError, match="空间不足"):
            await cache.fill(3, chapter(100), check=check, start_page=21)
        await asyncio.sleep(0.1)
        assert checks[0] == 0 and 1 <= len(jm.calls) <= 8
        assert jm.calls[0] == "u21" and not cache._futures

    run_downloads(cache, run())


def test_cancel_fill_keeps_reader_waiting_for_same_page(tmp_path):
    gate = threading.Event()
    jm = FakeJM(gate)
    cache = make(tmp_path, jm, threads=1)
    ch = chapter(100)

    async def run():
        fill = asyncio.create_task(cache.fill(1, ch))
        try:
            while not jm.calls:
                await asyncio.sleep(0.01)
            assert len(cache._futures) == 8
            reader = asyncio.create_task(cache.page(1, 3, ch))
            await asyncio.sleep(0)
            fill.cancel()
            with pytest.raises(asyncio.CancelledError):
                await fill
            assert set(cache._futures) == {(1, 1), (1, 3)}
        finally:
            gate.set()
        assert (await reader).exists()
        assert jm.calls == ["u1", "u3"]

    run_downloads(cache, run())


def test_only_last_cancelled_fill_drops_shared_queue(tmp_path):
    gate = threading.Event()
    jm = FakeJM(gate)
    cache = make(tmp_path, jm, threads=1)

    async def run():
        first, second = [asyncio.create_task(cache.fill(1, chapter(50))) for _ in range(2)]
        try:
            while not jm.calls:
                await asyncio.sleep(0.01)
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first
            assert len(cache._futures) == 8
            second.cancel()
            with pytest.raises(asyncio.CancelledError):
                await second
            assert set(cache._futures) == {(1, 1)}
        finally:
            gate.set()
        await asyncio.gather(*cache._futures.values())
        assert jm.calls == ["u1"]

    run_downloads(cache, run())


@pytest.mark.parametrize("data", [b"<html>error</html>", b'{"error":true}', b"\x89PNG", png()[:-4]])
def test_invalid_image_is_never_cached(tmp_path, data):
    jm = FakeJM()
    jm.image_bytes = lambda url: data
    cache = make(tmp_path, jm)

    async def run():
        with pytest.raises((OSError, ValueError)):
            await cache.page(1, 1, chapter(1))
        assert not cache.cached_pages(1) and cache.downloaded_bytes == 0

    run_downloads(cache, run())


@pytest.mark.parametrize("fmt", ["JPEG", "PNG", "GIF"])
def test_padded_image_keeps_end_marker_and_rejects_truncation(tmp_path, fmt):
    buf = io.BytesIO()
    Image.new("RGB", (20, 15)).save(buf, fmt)
    data = buf.getvalue()
    padding = b"\x00\x00\r\n\t "
    jm = FakeJM()
    jm.image_bytes = {"u1": data + padding, "u2": data[:-1] + padding, "u3": data + b"x"}.__getitem__
    cache = make(tmp_path, jm)

    async def run():
        ch = chapter(3)
        path = await cache.page(1, 1, ch)
        assert path.read_bytes() == data + padding
        assert await cache.page(1, 1, ch, refresh=True) == path
        for n in (2, 3):
            with pytest.raises(ValueError, match="结尾不完整"):
                await cache.page(1, n, ch)
        assert cache.cached_pages(1) == 1

    run_downloads(cache, run())


@pytest.mark.parametrize("fmt", ["JPEG", "PNG", "WEBP", "GIF", "BMP"])
def test_image_format_size_and_pixel_limit(tmp_path, fmt, monkeypatch):
    from jmshelf import images

    buf = io.BytesIO()
    Image.new("RGB", (20, 15)).save(buf, fmt)
    jm = FakeJM()
    jm.image_bytes = lambda url: buf.getvalue()
    cache = make(tmp_path, jm)

    async def run():
        if fmt == "BMP":
            with pytest.raises(OSError):
                await cache.page(1, 1, chapter(1))
            return
        monkeypatch.setattr(images, "MAX_PIXELS", 299)
        with pytest.raises(ValueError, match="尺寸"):
            await cache.page(1, 1, chapter(1))
        monkeypatch.setattr(images, "MAX_PIXELS", 300)
        path = await cache.page(1, 1, chapter(1))
        assert path.read_bytes() == buf.getvalue()
        assert await cache.page(1, 1, chapter(1), refresh=True) == path

    run_downloads(cache, run())


def test_normal_read_does_not_decode_pixels(tmp_path, monkeypatch):
    from PIL import PngImagePlugin

    jm = FakeJM()
    data = png()
    jm.image_bytes = lambda url: data
    cache = make(tmp_path, jm)
    monkeypatch.setattr(PngImagePlugin.PngImageFile, "load", lambda *a: pytest.fail("普通阅读不应解码"))

    async def run():
        for _ in range(2):
            assert (await cache.page(1, 1, chapter(1))).exists()

    run_downloads(cache, run())


def test_cleanup_rechecks_new_locks_reads_and_downloads_after_scan(tmp_path, monkeypatch):
    gate = threading.Event()
    cache = make(tmp_path, FakeJM(gate), days=1)
    for pid in range(1, 6):
        fake_chapter_dir(cache.root, pid, 100, 10)
    scanned, resume = threading.Event(), threading.Event()
    main = threading.get_ident()
    scan, busy = cache.scan, cache._busy

    def paused_scan():
        assert threading.get_ident() != main
        rows = scan()
        scanned.set()
        assert resume.wait(5)
        return rows

    def on_loop(pid, now):
        assert threading.get_ident() == main
        return busy(pid, now)

    monkeypatch.setattr(cache, "scan", paused_scan)
    monkeypatch.setattr(cache, "_busy", on_loop)

    async def run():
        cleaning = asyncio.create_task(cache.cleanup())
        try:
            assert await asyncio.to_thread(scanned.wait, 2)
            cache.touch(1)
            cache.observe(2, 1)
            download = asyncio.create_task(cache.fill(3, chapter(1)))
            await asyncio.sleep(0)
            with cache.lock([4]):
                resume.set()
                result = await cleaning
            assert result == {"expired": 1, "evicted": 0, "total": 400}
            assert {p.name for p in cache.root.iterdir()} == {"1", "2", "3", "4"}
        finally:
            resume.set()
            gate.set()
        await download

    run_downloads(cache, run())


def test_cleanup_moves_directory_before_background_reap(tmp_path, monkeypatch):
    import shutil

    cache = make(tmp_path, FakeJM(), days=1)
    fake_chapter_dir(cache.root, 1, 100, 10)
    started, resume = threading.Event(), threading.Event()
    main = threading.get_ident()
    remove = shutil.rmtree

    def paused(path):
        assert threading.get_ident() != main and path.parent.name == ".trash"
        started.set()
        assert resume.wait(5)
        remove(path)

    monkeypatch.setattr(shutil, "rmtree", paused)

    async def run():
        cleaning = asyncio.create_task(cache.cleanup())
        try:
            assert await asyncio.to_thread(started.wait, 2)
            assert not (cache.root / "1").exists()
            fresh = await cache.page(1, 1, chapter(1))
        finally:
            resume.set()
        assert (await cleaning)["expired"] == 1
        assert fresh.exists()

    run_downloads(cache, run())


def test_failed_reap_does_not_deduct_bytes_and_next_cleanup_retries(tmp_path, monkeypatch):
    import shutil

    cache = make(tmp_path, FakeJM(), days=1)
    fake_chapter_dir(cache.root, 3, 123, 10)

    def fail(path):
        raise OSError("暂时无法删除")

    with monkeypatch.context() as m:
        m.setattr(shutil, "rmtree", fail)
        assert asyncio.run(cache.cleanup()) == {"expired": 0, "evicted": 0, "total": 123}
        assert cache.usage() == (123, 0)
        assert asyncio.run(cache.cleanup())["total"] == 123
    assert asyncio.run(cache.cleanup())["total"] == 0
    assert not (cache.root / ".trash").exists()


def test_reader_sequence_stale_disk_hit_and_intentional_jump(tmp_path, monkeypatch):
    cache = make(tmp_path, FakeJM(), ahead=20)
    ch = chapter(200)
    cache.touch(1)
    for n in (3, 150):
        cache.path(1, n, ".png").write_bytes(png())
    queued = []
    monkeypatch.setattr(cache, "_request", lambda pid, n, *args: queued.append(n))

    async def read(n, seq):
        pos = dict(uid=42, reader_id="phone", page=n, seq=seq)
        await cache.page(1, n, ch, **pos)
        cache.read_ahead(1, n, ch, **pos)

    async def run():
        await read(150, 10)
        await read(3, 2)
        assert queued == list(range(151, 171))
        assert cache._in_window(1, 151) and not cache._in_window(1, 4)
        queued.clear()
        await read(3, 11)
        assert queued == list(range(4, 24))
        assert cache._in_window(1, 4) and not cache._in_window(1, 151)

    run_downloads(cache, run())


def test_reader_union_ttl_and_instance_limit(tmp_path, monkeypatch):
    from jmshelf import cache as mod

    cache = make(tmp_path, FakeJM())
    cache.observe(1, 1, uid=42, reader_id="phone", seq=2)
    cache.observe(1, 90, uid=42, reader_id="tablet", seq=1)
    cache.observe(2, 4, uid=7, reader_id="phone", seq=1)
    assert cache._in_window(1, 3) and cache._in_window(1, 92) and cache._in_window(2, 5)
    cache.observe(3, 1, uid=42, reader_id="phone", seq=3)
    assert not cache._in_window(1, 3) and cache._in_window(1, 92)
    for i in range(mod.READER_LIMIT + 1):
        cache.observe(4, i + 1, uid=42, reader_id=str(i))
    assert len(cache._readers) == mod.READER_LIMIT + 1 and cache._in_window(2, 5)
    future = time.time() + mod.READER_TTL + 1
    monkeypatch.setattr(mod.time, "time", lambda: future)
    assert not cache._in_window(2, 5) and cache._busy(2, future)
    cache.observe(5, 1)
    assert len(cache._readers) == 1


def test_switch_chapter_drops_queued_prefetch(tmp_path):
    gate = threading.Event()
    jm = FakeJM(gate)
    cache = make(tmp_path, jm, threads=1)
    ch = chapter(20)

    async def run():
        pos = dict(uid=42, reader_id="a", seq=4)
        first = asyncio.create_task(cache.page(1, 1, ch, **pos))
        try:
            await asyncio.sleep(0)
            cache.read_ahead(1, 1, ch, **pos)
            cache.observe(2, 1, uid=42, reader_id="a", seq=5)
            old = list(cache._futures.values())
        finally:
            gate.set()
        await first
        await asyncio.gather(*old, return_exceptions=True)
        assert jm.calls == ["u1"] and not cache._futures

    run_downloads(cache, run())
