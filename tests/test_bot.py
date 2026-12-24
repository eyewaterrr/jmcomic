import asyncio
import json
import shutil
import subprocess
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from telethon.errors import FileReferenceExpiredError, RPCError

from jmshelf.bot import Bot, MAX_PHOTOS


@pytest.fixture
def bot(tmp_path):
    cfg = SimpleNamespace(owner_id=1, cover_dir=tmp_path)
    return Bot(AsyncMock(), cfg, Mock(), None, AsyncMock(), None)


@pytest.mark.parametrize("uid,role", [(2, "owner"), (1, "user"), (1, "owner")])
def test_owner_commands_and_callbacks_check_role_and_id(bot, uid, role):
    bot.db.user.return_value = {"name": "测试", "role": role}
    pick = {"channel_id": -100123, "msg_ids": "7", "added_at": 1}
    bot.db.pick.return_value = pick
    bot.worker.remove_pick.return_value = (1, [])
    bot._jmsync_callback = AsyncMock()
    event = AsyncMock(sender_id=uid, raw_text="/deluser 42")

    async def run():
        await bot.on_message(event)
        for data in (b"js:auto", f"rmy:123:{bot._pick_tag(pick)}".encode()):
            event.data = data
            await bot.on_callback(event)

    asyncio.run(run())
    allowed = uid == 1 and role == "owner"
    assert bot.db.remove_user.called == allowed
    assert bot._jmsync_callback.await_count == bot.worker.remove_pick.await_count == int(allowed)


def test_expired_photo_reuploads_local_cover_once(bot):
    bot._album_view = AsyncMock(return_value=({"jm_id": 10}, "标题", [["按钮"]]))
    old, new = object(), object()
    bot._photos[10] = old
    bot.client.send_file.side_effect = [FileReferenceExpiredError(None), SimpleNamespace(photo=new)]
    event = AsyncMock(chat_id=42)
    asyncio.run(bot._send_album(event, 10, 1))
    first, second = bot.client.send_file.await_args_list
    assert first.args == (42, old) and second.args == (42, bot.cfg.cover_dir / "10.jpg")
    assert first.kwargs == second.kwargs == dict(caption="标题", parse_mode="html", buttons=[["按钮"]])
    bot.worker.ensure_cover.assert_awaited_once_with(10)
    assert bot._photos[10] is new


def test_failed_reupload_drops_reference_and_propagates(bot):
    bot._album_view = AsyncMock(return_value=({"jm_id": 10}, "标题", None))
    bot._photos[10] = object()
    bot.client.send_file.side_effect = RPCError(None, "error")
    with pytest.raises(RPCError):
        asyncio.run(bot._send_album(AsyncMock(), 10, 1))
    assert 10 not in bot._photos and bot.client.send_file.await_count == 2


def test_photo_cache_keeps_recently_used_entries(bot):
    bot._album_view = AsyncMock(side_effect=lambda jm_id, uid: ({"jm_id": jm_id}, "标题", None))
    bot._photos = dict.fromkeys(range(MAX_PHOTOS), object())
    bot.client.send_file.return_value = SimpleNamespace(photo=object())

    async def run():
        await bot._send_album(AsyncMock(), 0, 1)
        await bot._send_album(AsyncMock(), MAX_PHOTOS, 1)

    asyncio.run(run())
    assert len(bot._photos) == MAX_PHOTOS and 0 in bot._photos and 1 not in bot._photos
    bot.worker.ensure_cover.assert_awaited_once_with(MAX_PHOTOS)


def test_redirected_detail_and_bulk_use_real_id(worker):
    bot = Bot(worker.client, worker.cfg, worker.db, worker.jm, worker, worker.storage)
    event = AsyncMock(chat_id=42)
    worker.ensure_cover.return_value = worker.cfg.cover_dir / "100_thumb.jpg"
    worker.client.send_file.side_effect = [SimpleNamespace(photo=object())]

    async def run():
        await bot._send_album(event, 101, 42)
        await bot._multi_view(event, 42, [("album", 101), ("album", 100)])
        await bot._multi_action(event, 42)

    asyncio.run(run())
    assert bot._multi[42] == [100] and list(bot._photos) == [100]
    worker.ensure_cover.assert_awaited_once_with(100)
    assert worker.client.send_file.await_args.args[1].name == "100.jpg"
    assert worker.db.is_favorited(42, 100) and not worker.db.is_favorited(42, 101)
    assert worker.jm._album.call_count == 1


def test_remove_rejects_legacy_and_replaced_pick_buttons(worker):
    bot = Bot(worker.client, worker.cfg, worker.db, worker.jm, worker, worker.storage)
    event = AsyncMock(sender_id=42, raw_text="/remove JM100")
    db = worker.db

    async def run():
        db.add_pick(100, [5], 123, "a", 42)
        await bot.on_message(event)
        old = event.respond.await_args.kwargs["buttons"][0][0].type.data
        assert old.startswith(b"rmy:100:") and len(old) <= 64
        db.add_pick(100, [6], 123, "b", 42)
        for data in (b"rmy:100", old):
            event.data = data
            await bot.on_callback(event)
            assert "记录已变化" in event.answer.await_args.args[0]
            worker.client.delete_messages.assert_not_awaited()
            assert db.pick(100)["msg_ids"] == "6"
        await bot.on_message(event)
        event.data = event.respond.await_args.kwargs["buttons"][0][0].type.data
        await bot.on_callback(event)
        worker.client.delete_messages.assert_awaited_once_with(worker.storage.fav_channel, [6])
        assert db.pick(100) is None
        await bot.on_callback(event)
        assert "已删除" in event.answer.await_args.args[0] and worker.client.delete_messages.await_count == 1

    asyncio.run(run())


def test_long_partial_notice_keeps_links_and_rejects_stale_clear_button(worker):
    bot = Bot(worker.client, worker.cfg, worker.db, worker.jm, worker, worker.storage)
    event = AsyncMock(sender_id=42, raw_text="/remove JM100")
    job_id, _ = worker.db.add_job("publish", 100, 42, 42)
    state = {"v": 1, "channel_id": -100111, "jm_id": 100, "total_pages": 121, "spec_hash": "hash",
             "sent": [{"first": n, "last": n, "pages": 1, "size": 100, "sha256": "sha", "msg_id": n}
                      for n in range(1, 121)], "sending": {"first": 121, "last": 121}}
    worker.db.update_job(job_id, status="failed", progress_data=json.dumps(state))

    async def run():
        await bot.on_message(event)
        texts = [call.args[0] for call in event.respond.await_args_list]
        assert len(texts) > 1 and all(len(text) <= 4096 for text in texts)
        assert sum(text.count("https://t.me/c/111/") for text in texts) == 120
        event.data = event.respond.await_args.kwargs["buttons"][0][0].type.data
        state["sending"] = None
        worker.db.update_job(job_id, progress_data=json.dumps(state))
        await bot.on_callback(event)
        assert "断点已变化" in event.answer.await_args.args[0]
        assert worker.db.failed_publish(100)

    asyncio.run(run())


def test_status_collects_files_and_traffic_off_loop_but_queries_sqlite_on_loop(worker, monkeypatch):
    main = threading.get_ident()
    threads = {}
    bot = Bot(worker.client, worker.cfg, worker.db, worker.jm, worker, worker.storage)

    def capture(name, result):
        def call(*args, **kwargs):
            threads[name] = threading.get_ident()
            return result
        return call

    monkeypatch.setattr(worker.cache, "usage", capture("cache", (123, 1)))
    monkeypatch.setattr(shutil, "disk_usage", capture("disk", SimpleNamespace(free=1000)))
    monkeypatch.setattr(Path, "glob", capture("meta", []))
    output = SimpleNamespace(stdout="IPIngressBytes=15\nIPEgressBytes=20")
    monkeypatch.setattr(subprocess, "run", capture("systemctl", output))
    event = AsyncMock(sender_id=42, raw_text="/status")
    asyncio.run(bot.on_message(event))
    assert set(threads) == {"cache", "disk", "meta", "systemctl"} and main not in threads.values()
    assert "traffic in" in event.respond.await_args.args[0]
