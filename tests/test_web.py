import asyncio
import hashlib
import hmac
import json
import time
import urllib.parse
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx

from jmshelf.__main__ import enqueue_publish
from jmshelf.bot import Bot
from jmshelf.fmt import text_table
from jmshelf.web import check_init_data, create_app, make_token, page_list, read_token

TOKEN = "123456:TEST-token"


def signed_init_data(user_id=42, auth_date=None, extra=None):
    fields = {
        "auth_date": str(int(auth_date or time.time())),
        "query_id": "AAE",
        "user": json.dumps({"id": user_id, "first_name": "测试"}, ensure_ascii=False),
        "start_param": "c123",
    }
    fields.update(extra or {})
    secret = hmac.new(b"WebAppData", TOKEN.encode(), hashlib.sha256).digest()
    check = "\n".join(f"{k}={v}" for k, v in sorted(fields.items()))
    fields["hash"] = hmac.new(secret, check.encode(), hashlib.sha256).hexdigest()
    return urllib.parse.urlencode(fields)


def test_init_data_valid():
    info = check_init_data(signed_init_data(), TOKEN)
    assert info["user"]["id"] == 42 and info["start_param"] == "c123"


def test_auth_does_not_report_stale_owner(tmp_path):
    cfg = SimpleNamespace(bot_token=TOKEN, owner_id=42, cache_dir=tmp_path)
    db = SimpleNamespace(user=lambda uid: {"role": "owner", "read_mode": "scroll"})
    app = create_app(cfg, db, SimpleNamespace(jm=None), None)

    async def run():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            for uid in (42, 43):
                response = await client.post("/api/auth", json={"initData": signed_init_data(uid)})
                assert response.json()["user"]["owner"] == (uid == cfg.owner_id)

    asyncio.run(run())


def test_init_data_with_signature_field():
    assert check_init_data(signed_init_data(extra={"signature": "abc"}), TOKEN)["user"]["id"] == 42


def test_init_data_rejects_tampering_wrong_token_and_expiry():
    data = signed_init_data()
    assert check_init_data(data.replace("c123", "c999"), TOKEN) is None
    assert check_init_data(data, "999:other") is None
    assert check_init_data(signed_init_data(auth_date=time.time() - 3 * 86400), TOKEN) is None
    assert check_init_data("", TOKEN) is None


def test_token_roundtrip_and_expiry():
    key = b"k" * 32
    token = make_token(key, 7, ttl=60)
    assert read_token(key, token) == 7
    assert read_token(b"x" * 32, token) is None
    assert read_token(key, token, now=time.time() + 120) is None
    assert read_token(key, "garbage") is None


def test_page_list_fills_unknown_sizes_with_zero():
    chapter = {"pages": [{"num": 10}, {"num": 0}, {"num": 4}]}
    assert page_list(chapter, [[800, 1200], None]) == [[10, 800, 1200], [0, 0, 0], [4, 0, 0]]
    assert page_list(chapter, []) == [[10, 0, 0], [0, 0, 0], [4, 0, 0]]


def test_text_table_alignment():
    out = text_table(["ID", "NAME"], [[1, "ab"], [123, "c"]], right={0})
    assert out == "<code> ID  NAME\n---  ----\n  1  ab\n123  c</code>"


@asynccontextmanager
async def web_client(worker):
    app = create_app(worker.cfg, worker.db, worker, worker.cache)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        res = await client.post("/api/auth", json={"initData": signed_init_data()})
        client.headers["authorization"] = f"Bearer {res.json()['token']}"
        yield client


def test_album_redirect_shares_favorites_progress_and_channel_link(worker):
    db = worker.db
    db.add_pick(100, [7], 10, "s", 42, channel_id=-100222)
    db.save_progress(42, 100, 101, 2)

    async def run():
        async with web_client(worker) as client:
            album = (await client.get("/api/album/101")).json()
            assert album["jmId"] == 100 and album["progress"] == {"photoId": 101, "page": 2}
            assert album["pick"] == "done" and album["pickLink"] == "https://t.me/c/222/7"
            assert worker.jm.cached_album(101) is worker.jm.cached_album(100)
            assert (await client.post("/api/favorite", json={"jmId": 101})).is_success
            assert db.is_favorited(42, 100) and not db.is_favorited(42, 101)
            assert (await client.get("/api/album/101")).json()["fav"]
            assert (await client.post("/api/publish", json={"jmId": 101})).json()["result"] == "done"
            assert (worker.cfg.data_dir / "meta/JM100.json").is_file()
            assert not (worker.cfg.data_dir / "meta/JM101.json").exists()

    asyncio.run(run())


def test_chapter_without_album_detail_can_save_progress_and_keeps_siblings(worker):
    worker.jm._album.side_effect = OSError("暂时不可用")
    worker.db.upsert_chapter(102, 100, 2, "下")

    async def run():
        async with web_client(worker) as client:
            ch = (await client.get("/api/chapter/101")).json()
            assert ch["jmId"] == 100 and ch["next"] == 102
            assert worker.db.album(100) and worker.db.chapter(101)["page_count"] == 2
            assert (await client.post("/api/progress", json={"photoId": 101, "page": 2})).is_success
            assert (await client.post("/api/progress", json={"photoId": 101, "page": 3})).status_code == 400
            assert worker.db.progress(42, 100)["page"] == 2
            worker.jm._album.side_effect = None
            worker.jm._album.return_value["chapters"] = []  # 目录暂未收录，仍可前后翻章
            ch = (await client.get("/api/chapter/101")).json()
            assert ch["page"] == 2 and ch["albumTitle"] == "作品" and ch["next"] == 102
            meta = json.loads((worker.cfg.data_dir / "meta/JM100.json").read_text())
            assert meta["chapters"][0]["page_count"] == 2

    asyncio.run(run())


def test_favorite_before_album_redirect_is_merged_into_real_book(worker):
    db = worker.db

    async def run():
        async with web_client(worker) as client:
            assert (await client.post("/api/jm/favorite", json={"jmIds": [101, 100]})).is_success
            other = db.create_folder(42, "另一个收藏夹")
            db.add_to_folder(other, 101)
            album = (await client.get("/api/album/101")).json()
            assert album["jmId"] == 100 and album["fav"]
            assert len(db.album_folders(42, 100)) == 2 and not db.is_favorited(42, 101)
            assert [i["jmId"] for i in (await client.get("/api/library")).json()["items"]] == [100]

    asyncio.run(run())
    folder = worker.cfg.data_dir / "meta"
    assert not json.loads((folder / "JM101.json").read_text())["folders"]
    assert len(json.loads((folder / "JM100.json").read_text())["folders"]["42"]) == 2


def test_web_bot_and_cli_share_one_job_during_notification(worker, capsys):
    worker.db.upsert_chapter(101, 100, 1, "上")
    bot = Bot(worker.client, worker.cfg, worker.db, worker.jm, worker, worker.storage)
    event = AsyncMock(sender_id=42, data=b"pb:101")
    sending, release = asyncio.Event(), asyncio.Event()

    async def slow_notice(*args, **kwargs):
        sending.set()
        await release.wait()
        return SimpleNamespace(id=777)

    worker.client.send_message.side_effect = slow_notice

    async def run():
        async with web_client(worker) as client:
            first = asyncio.create_task(client.post("/api/publish", json={"jmId": 100}))
            await asyncio.wait_for(sending.wait(), timeout=2)
            job = worker.db.active_job("publish", 100)
            assert job["msg_id"] is None
            progress = asyncio.create_task(worker._status(job, "开始上传", force=True))
            enqueue_publish(worker.cfg, [101, 100])
            await bot.on_callback(event)
            other = await client.post("/api/publish", json={"jmId": 100})
            release.set()
            assert (await first).json()["result"] == "created"
            await progress
            assert other.json()["result"] == "exists"
            assert "已经在队列" in event.answer.await_args.args[0]

    asyncio.run(run())
    assert "新建 0 个" in capsys.readouterr().out
    assert len(worker.db.recent_jobs()) == 1 and worker.db.next_job()["msg_id"] == 777
    worker.client.send_message.assert_awaited_once()
    assert worker.client.edit_message.await_args.args[:2] == (42, 777)


def test_web_blocks_unconfirmed_sending(worker):
    job_id, _ = worker.db.add_job("publish", 100, 42, 42)
    state = {"v": 1, "jm_id": 100, "channel_id": -100111, "spec_hash": "old", "total_pages": 3,
             "sent": [], "sending": {"first": 1, "last": 2}}
    worker.db.update_job(job_id, status="failed", progress_data=json.dumps(state))

    async def run():
        async with web_client(worker) as client:
            res = await client.post("/api/publish", json={"jmId": 100})
            assert res.status_code == 409
            assert "第 1–2 页" in res.json()["detail"] and "/remove JM100" in res.json()["detail"]
            assert not worker.db.next_job()

    asyncio.run(run())
