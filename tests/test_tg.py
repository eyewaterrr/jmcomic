import asyncio
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from telethon import types

from jmshelf import tg


@pytest.fixture
def large_pdf(tmp_path):
    path = tmp_path / "vol-0001.pdf"
    with path.open("wb") as f:
        f.truncate(tg.SMALL_FILE + 17)
    return path


def test_parts_are_bounded_and_cover_entire_file(large_pdf):
    tasks, parts, progress = set(), {}, []

    async def send(req):
        tasks.add(asyncio.current_task())
        assert req.file_part not in parts
        parts[req.file_part] = len(req.bytes)
        await asyncio.sleep(0)
        return True

    handle = asyncio.run(tg.Storage(send, -1).upload(large_pdf, lambda n, total: progress.append((n, total))))
    size = large_pdf.stat().st_size
    assert isinstance(handle, types.InputFileBig) and handle.parts == len(parts) == 21
    assert len(tasks) == tg.UPLOAD_CONCURRENCY == 4
    assert [parts[i] for i in range(21)] == [tg.UPLOAD_PART] * 20 + [17]
    assert progress[-1] == (size, size)


def test_failed_part_joins_workers_before_close(large_pdf, monkeypatch):
    closed = False
    after_close, exited = [], []
    started = asyncio.Event()

    def read(fd, size, offset):
        if closed:
            after_close.append(offset)
        return os.pread(fd, size, offset)

    def close(fd):
        nonlocal closed
        os.close(fd)
        closed = True
        assert sorted(exited) == [0, 1, 2, 3]

    async def send(req):
        i = req.file_part
        try:
            if i == 3:
                started.set()
            if i == 0:
                await started.wait()
                raise RuntimeError("分块失败")
            await asyncio.Event().wait()
        finally:
            await asyncio.sleep(0)
            exited.append(i)

    monkeypatch.setattr(tg, "os", SimpleNamespace(open=os.open, O_RDONLY=os.O_RDONLY, pread=read, close=close))

    async def run():
        with pytest.raises(ExceptionGroup) as exc:
            await asyncio.wait_for(tg.Storage(send, -1).upload(large_pdf), timeout=3)
        assert isinstance(exc.value.exceptions[0], RuntimeError)
        await asyncio.sleep(0)
        assert closed and not after_close

    asyncio.run(run())


def test_short_read_never_uploads_part(large_pdf, monkeypatch):
    client = AsyncMock()
    monkeypatch.setattr(tg.os, "pread", lambda *args: b"")
    with pytest.raises(ExceptionGroup) as exc:
        asyncio.run(tg.Storage(client, -1).upload(large_pdf))
    assert all("读取不完整" in str(e) for e in exc.value.exceptions)
    client.assert_not_awaited()
