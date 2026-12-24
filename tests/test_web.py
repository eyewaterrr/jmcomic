import asyncio
import hashlib
import hmac
import json
import threading
import time
import urllib.parse
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx

from jmshelf import web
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


def test_all_authenticated_routes_require_bearer_and_stable_cover_url(worker):
    worker.jm.fetch_cover = Mock(return_value=b"cover")

    async def run():
        async with web_client(worker) as client:
            header = client.headers.pop("authorization")
            token = header.split()[1]
            for url in ("/api/library", "/api/album/100", "/img/101/1", "/jmcover/100"):
                assert (await client.get(url, params={"t": token})).status_code == 401
                assert (await client.get(url, headers={"Authorization": token})).status_code == 401
            worker.jm.fetch_cover.assert_not_called()
            worker.db.add_user(43)
            other = await client.post("/api/auth", json={"initData": signed_init_data(user_id=43)})
            for auth in (header, "Bearer " + other.json()["token"]):
                r = await client.get("/jmcover/100", headers={"Authorization": auth})
                assert r.content == b"cover" and not r.url.query
                assert r.headers["cache-control"] == "private, max-age=86400"
            worker.jm.fetch_cover.assert_called_once_with(100)

    asyncio.run(run())


def test_cover_trimming_is_batched_and_runs_off_loop(worker, monkeypatch):
    main = threading.get_ident()
    started, release = threading.Event(), threading.Event()
    calls = []
    glob = Path.glob

    def slow_glob(path, pattern):
        if path.name == "jmcovers":
            calls.append(threading.get_ident())
            started.set()
            assert release.wait(5)
        return glob(path, pattern)

    monkeypatch.setattr(web, "JM_COVER_BATCH", 2)
    monkeypatch.setattr(web, "JM_COVER_LIMIT", 3)
    monkeypatch.setattr(Path, "glob", slow_glob)
    worker.jm.fetch_cover = Mock(return_value=b"cover")

    async def run():
        async with web_client(worker) as client:
            assert (await client.get("/jmcover/1")).is_success and calls == []
            trim = asyncio.create_task(client.get("/jmcover/2"))
            try:
                assert await asyncio.to_thread(started.wait, 2)
                for jm_id in (3, 4):
                    assert (await client.get(f"/jmcover/{jm_id}")).is_success
                assert len(calls) == 1 and calls[0] != main
            finally:
                release.set()
            assert (await trim).is_success
            assert len(list((worker.cfg.cache_dir / "jmcovers").iterdir())) == 2

    asyncio.run(run())


def test_bad_response_never_gets_immutable_header(worker):
    worker.jm.image_bytes.return_value = b"<html>200 OK</html>"

    async def run():
        async with web_client(worker) as client:
            r = await client.get("/img/101/1")
            assert r.status_code == 502 and "immutable" not in r.headers.get("cache-control", "")
            assert not worker.cache.cached_pages(101)

    asyncio.run(run())


def test_refresh_rechecks_pixels_and_only_redownloads_corrupt_page(worker, damaged_png):
    worker.cache.ahead = 0
    worker.cache.touch(101)
    path = worker.cache.path(101, 1, ".png")
    path.write_bytes(damaged_png)
    good = worker.jm.image_bytes.return_value

    async def run():
        async with web_client(worker) as client:
            url = "/img/101/1"
            assert (await client.get(url)).content == damaged_png  # 头部正常，普通读取不解码像素
            for _ in range(2):
                r = await client.get(url, headers={"X-Cache-Refresh": "1"})
                assert r.content == good and "immutable" in r.headers["cache-control"]
            assert path.read_bytes() == good
            worker.jm.image_bytes.assert_called_once()
            assert worker.jm._chapter.call_count == 2

    asyncio.run(run())


def test_file_response_protects_slow_reader_during_cleanup(worker, monkeypatch):
    worker.cache.ahead = 0
    call = web.FileResponse.__call__

    async def slow(response, *args):
        assert worker.cache._locks[101] == 1
        result = await worker.cache.cleanup(now=time.time() + 10 * 86400)
        assert not result["expired"] and response.path.exists()
        await call(response, *args)

    monkeypatch.setattr(web.FileResponse, "__call__", slow)

    async def run():
        async with web_client(worker) as client:
            assert (await client.get("/img/101/1")).is_success
            assert not worker.cache._locks

    asyncio.run(run())


def test_reader_headers_track_viewport_across_chapter_image_and_progress(worker, monkeypatch):
    def position(seq, page, reader="phone"):
        return {"X-Reader-Id": reader, "X-Read-Seq": str(seq), "X-Read-Page": str(page)}

    cache = worker.cache
    cache.ahead = 20
    original = worker.jm._chapter.side_effect

    def many(pid):
        ch = original(pid)
        ch["pages"] = [ch["pages"][0]] * 200
        return ch

    worker.jm._chapter.side_effect = many
    cache.touch(101)
    for n in (3, 153):
        cache.path(101, n, ".png").write_bytes(worker.jm.image_bytes.return_value)
    queued = []
    monkeypatch.setattr(cache, "_request", lambda pid, n, *args: queued.append(n))

    async def run():
        async with web_client(worker) as client:
            assert (await client.get("/api/chapter/101", headers=position(10, 150))).is_success
            assert (await client.get("/img/101/153", headers=position(10, 150))).is_success
            assert queued[0] == 151 and queued[-1] == 170
            queued.clear()
            assert (await client.get("/img/101/3", headers=position(2, 3))).is_success
            assert not queued and cache._in_window(101, 151)
            for seq, page in [(11, 3), (10, 150)]:
                r = await client.post("/api/progress", json={"photoId": 101, "page": page},
                                      headers=position(seq, page))
                assert r.is_success
            assert worker.db.progress(42, 100)["page"] == 3
            assert cache._in_window(101, 4) and not cache._in_window(101, 151)
            await client.get("/api/chapter/102", headers=position(12, 1))
            assert not cache._in_window(101, 4) and cache._in_window(102, 2)
            await client.get("/api/chapter/101", headers=position(1, 90, "tablet"))
            assert cache._in_window(101, 92) and cache._in_window(102, 2)
            assert (await client.get("/img/101/3", headers=position(-1, 3))).status_code == 400

    asyncio.run(run())


def test_concurrent_refresh_only_downloads_one_copy_and_prefetches_new_urls(worker, damaged_png):
    cache = worker.cache
    cache.touch(101)
    cache.path(101, 1, ".png").write_bytes(damaged_png)
    old = worker.jm._chapter.side_effect

    def updated(pid):
        ch = old(pid)
        if worker.jm._chapter.call_count > 1:
            for page in ch["pages"]:
                page["url"] = page["url"].replace("ts=1", "ts=2")
        return ch

    worker.jm._chapter.side_effect = updated

    async def run():
        async with web_client(worker) as client:
            results = await asyncio.gather(*(client.get("/img/101/1", headers={"X-Cache-Refresh": "1"})
                                             for _ in range(10)))
            assert all(r.content == worker.jm.image_bytes.return_value for r in results)
            await asyncio.gather(*cache._futures.values())

    asyncio.run(run())
    urls = [c.args[0] for c in worker.jm.image_bytes.call_args_list]
    assert urls == ["https://img.test/101/0.png?ts=2", "https://img.test/101/1.png?ts=2"]
    assert worker.jm._chapter.call_count == 2


def test_cover_requests_for_the_same_book_share_one_download(worker):
    worker.jm.fetch_cover = Mock(return_value=b"cover")

    async def run():
        async with web_client(worker) as client:
            replies = await asyncio.gather(*(client.get("/jmcover/100") for _ in range(10)))
            assert all(r.content == b"cover" for r in replies)

    asyncio.run(run())
    worker.jm.fetch_cover.assert_called_once_with(100)
