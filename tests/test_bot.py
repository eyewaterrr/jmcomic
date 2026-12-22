import asyncio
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
    bot.worker.remove_pick.return_value = (1, [])
    bot._jmsync_callback = AsyncMock()
    event = AsyncMock(sender_id=uid, raw_text="/deluser 42")

    async def run():
        await bot.on_message(event)
        for data in (b"js:auto", b"rmy:123"):
            event.data = data
            await bot.on_callback(event)

    asyncio.run(run())
    allowed = uid == 1 and role == "owner"
    assert bot.db.remove_user.called == allowed
    assert bot._jmsync_callback.await_count == bot.worker.remove_pick.await_count == int(allowed)


def test_expired_photo_reuploads_local_cover_once(bot):
    bot._album_view = AsyncMock(return_value=({}, "标题", [["按钮"]]))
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
    bot._album_view = AsyncMock(return_value=({}, "标题", None))
    bot._photos[10] = object()
    bot.client.send_file.side_effect = RPCError(None, "error")
    with pytest.raises(RPCError):
        asyncio.run(bot._send_album(AsyncMock(), 10, 1))
    assert 10 not in bot._photos and bot.client.send_file.await_count == 2


def test_photo_cache_keeps_recently_used_entries(bot):
    bot._album_view = AsyncMock(return_value=({}, "标题", None))
    bot._photos = dict.fromkeys(range(MAX_PHOTOS), object())
    bot.client.send_file.return_value = SimpleNamespace(photo=object())

    async def run():
        await bot._send_album(AsyncMock(), 0, 1)
        await bot._send_album(AsyncMock(), MAX_PHOTOS, 1)

    asyncio.run(run())
    assert len(bot._photos) == MAX_PHOTOS and 0 in bot._photos and 1 not in bot._photos
    bot.worker.ensure_cover.assert_awaited_once_with(MAX_PHOTOS)
