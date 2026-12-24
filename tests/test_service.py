import asyncio
import json
import signal
import sys
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import uvicorn

from jmshelf import __main__ as service
from jmshelf import config, meta
from jmshelf.cache import DimsRecorder, PageCache
from jmshelf.db import DB
from jmshelf.jobs import Worker


@pytest.fixture
def cfg(tmp_path, monkeypatch):
    for key, value in dict(TG_BOT_TOKEN="123:test", TG_API_ID="1", TG_API_HASH="test",
                           TG_FAV_CHANNEL_ID="-1001", TG_OWNER_ID="1", JM_DATA_DIR=str(tmp_path)).items():
        monkeypatch.setenv(key, value)
    return config.load()


def test_prepare_protects_existing_meta_and_retries_after_restore(cfg, caplog):
    with closing(DB(cfg.db_path)) as db:
        db.set_meta("meta_version", "1")
    folder = meta.meta_dir(cfg.data_dir)
    folder.mkdir()
    backup = folder / "JM20.json"
    backup.write_bytes(b"backup")
    with closing(service.prepare(cfg)) as db:
        assert "数据库为空" in caplog.text and "restore-meta" in caplog.text
        assert db.get_meta("meta_version") == "1" and backup.read_bytes() == b"backup"
        db.ensure_album_stub(10)
    with closing(service.prepare(cfg)) as db:
        assert db.get_meta("meta_version") == service.META_VERSION
        assert json.loads((folder / "JM10.json").read_text())["jm_id"] == 10
        assert backup.read_bytes() == b"backup"


def test_restore_meta_refreshes_old_json_only_once(cfg, monkeypatch, caplog):
    with closing(service.prepare(cfg)) as db:
        assert db.get_meta("meta_version") == service.META_VERSION

    folder = meta.meta_dir(cfg.data_dir)
    folder.mkdir()
    backup = folder / "JM10.json"
    backup.write_text(json.dumps({"version": 1, "jm_id": 10, "title": "旧", "authors": [], "works": [],
                                  "tags": [], "chapters": [], "added_at": 1}))
    with closing(service.prepare(cfg)):
        assert "restore-meta" in caplog.text and json.loads(backup.read_text())["version"] == 1

    monkeypatch.setattr(sys, "argv", ["jmshelf", "restore-meta", str(folder)])
    service.main()
    with closing(service.prepare(cfg)) as db:
        assert db.get_meta("meta_version") == service.META_VERSION
        assert json.loads(backup.read_text())["version"] == 2

    export_all = Mock(wraps=meta.export_all)
    monkeypatch.setattr(meta, "export_all", export_all)
    with closing(service.prepare(cfg)):
        export_all.assert_not_called()


def test_export_meta_cli(cfg, monkeypatch):
    folder = meta.meta_dir(cfg.data_dir)
    folder.mkdir()
    backup = folder / "JM20.json"
    backup.touch()
    monkeypatch.setattr(sys, "argv", ["jmshelf", "export-meta"])
    service.main()
    assert backup.exists()
    monkeypatch.setattr(sys, "argv", ["jmshelf", "export-meta", "--prune"])
    service.main()
    assert not backup.exists()


@pytest.fixture
def client(monkeypatch):
    client = AsyncMock(add_event_handler=Mock(), session=SimpleNamespace(dc_id=1))
    client.get_me.return_value = SimpleNamespace(bot=True, id=123, username="test")
    monkeypatch.setattr(service, "TelegramClient", Mock(return_value=client))
    return client


@pytest.mark.parametrize("me", [None, SimpleNamespace(bot=False, id=123), SimpleNamespace(bot=True, id=321)])
def test_wrong_session_disconnects_before_startup(cfg, client, me):
    client.get_me.return_value = me
    with pytest.raises(RuntimeError, match="bot.session") as exc:
        asyncio.run(service.serve(cfg))
    assert cfg.bot_token not in str(exc.value)
    client.disconnect.assert_awaited_once()
    client.get_entity.assert_not_awaited()


@pytest.mark.parametrize("cause", ["worker", "telegram", "cancel", "SIGTERM", "flush"])
def test_uvicorn_lifespan(cfg, client, monkeypatch, caplog, cause):
    """真实 Uvicorn 启停和信号处理，不绑定端口，不连接 Telegram。"""
    events = []
    signals = []
    real_serve = uvicorn.Server.serve
    real_flush = DimsRecorder.flush
    with closing(DB(cfg.db_path)) as db:
        db.upsert_chapters(10, [{"photo_id": 11, "sort": 1, "title": ""}])

    async def serve_local(server):
        async with asyncio.timeout(5):
            await real_serve(server, sockets=[])

    async def task(*args):
        name = asyncio.current_task().get_name()
        try:
            if name == "worker" and cause == "worker":
                raise OSError("队列出错")
            if name == "dims":
                args[0](11, 1, 800, 1200)
            if name == "telegram":
                if cause == "telegram":
                    return
                if cause == "cancel":
                    raise asyncio.CancelledError
                if cause in ("SIGTERM", "flush"):
                    signal.raise_signal(signal.SIGTERM)
                    return  # 已收到停机信号，核心任务此时返回不算故障
            await asyncio.Event().wait()
        finally:
            await asyncio.sleep(0)
            events.append(name)

    def flush(self):
        events.append("flush")
        if cause == "flush":
            raise OSError("写入失败")
        real_flush(self)

    def trace_close(cls, name):
        close = cls.close

        def traced(self):
            events.append(name)
            close(self)

        monkeypatch.setattr(cls, "close", traced)

    monkeypatch.setattr(uvicorn.Server, "serve", serve_local)
    monkeypatch.setattr(Worker, "run", task)
    monkeypatch.setattr(PageCache, "cleanup_loop", task)
    monkeypatch.setattr(DimsRecorder, "loop", task)
    monkeypatch.setattr(DimsRecorder, "flush", flush)
    trace_close(PageCache, "cache.close")
    trace_close(DB, "db.close")
    client.run_until_disconnected.side_effect = task
    client.disconnect.side_effect = lambda: events.append("disconnect")

    # 覆盖系统默认处理器和已有处理器。若重发时仍是默认动作，测试应报错，不能杀掉 pytest。
    real_raise = signal.raise_signal

    def guarded_raise(sig):
        assert signal.getsignal(sig) != signal.SIG_DFL
        real_raise(sig)

    monkeypatch.setattr(signal, "raise_signal", guarded_raise)
    handler = signal.SIG_DFL if cause == "flush" else lambda sig, frame: signals.append(sig)
    previous = signal.signal(signal.SIGTERM, handler)
    try:
        if cause == "SIGTERM":
            asyncio.run(service.serve(cfg))
        else:
            with pytest.raises(SystemExit) as exc:
                asyncio.run(service.serve(cfg))
            assert exc.value.code == 1
        assert signal.getsignal(signal.SIGTERM) == handler
    finally:
        signal.signal(signal.SIGTERM, previous)

    assert sorted(events[:4]) == ["cache-cleanup", "dims", "telegram", "worker"]
    assert events[4:] == ["cache.close", "flush", "disconnect", "db.close"]
    with closing(DB(cfg.db_path)) as db:
        assert db.chapter_dims(11) == ([] if cause == "flush" else [[800, 1200]])
    if cause in ("SIGTERM", "flush"):
        assert signals == ([signal.SIGTERM] if cause == "SIGTERM" else [])
        assert "核心任务" not in caplog.text
    else:
        assert "核心任务" in caplog.text


def test_worker_survives_workdir_error_and_propagates_cancellation(cfg, monkeypatch):
    monkeypatch.setattr("jmshelf.jobs.MIN_FREE_BYTES", 0)
    with closing(DB(cfg.db_path)) as db:
        worker = Worker(cfg, db, None, None, None, "test")
        first, _ = db.add_job("publish", 10, 1, None)
        second, _ = db.add_job("publish", 20, 1, None)
        cfg.work_dir.mkdir()
        (cfg.work_dir / f"job{first}").touch()  # 同名文件阻止第一个任务创建工作目录

        async def run():
            started = asyncio.Event()

            async def publish(job, workdir):
                assert job["id"] == second
                started.set()
                await asyncio.Event().wait()

            worker._publish = publish
            task = asyncio.create_task(worker.run())
            await asyncio.wait_for(started.wait(), timeout=2)
            children = list(worker._background)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert children and all(t.cancelled() for t in children)

        asyncio.run(run())
        job = db.job(first)
        assert job["status"] == "queued" and job["attempts"] == 1 and job["run_after"] > 0
        assert not (cfg.work_dir / f"job{second}").exists()
        assert db.job(second)["status"] == "running"  # 重启后由 requeue_running 重排
