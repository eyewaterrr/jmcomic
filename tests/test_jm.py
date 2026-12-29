import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from jmshelf import jm


@pytest.fixture
def client():
    c = jm.JM()
    try:
        yield c
    finally:
        c.close()


@pytest.mark.parametrize("kind", ["album", "chapter"])
def test_concurrent_cold_requests_share_task_despite_cancellation(client, kind, monkeypatch):
    started, release = threading.Event(), threading.Event()

    def slow(number):
        started.set()
        assert release.wait(5)
        return {"jm_id": 100, "photo_id": number}

    load = Mock(side_effect=slow)
    monkeypatch.setattr(client, "_" + kind, load)
    request = getattr(client, kind)

    async def run():
        tasks = [asyncio.create_task(request(101)) for _ in range(20)]
        try:
            assert await asyncio.to_thread(started.wait, 2)
            tasks[0].cancel()
            with pytest.raises(asyncio.CancelledError):
                await tasks[0]
            assert load.call_count == 1
        finally:
            release.set()
        results = await asyncio.gather(*tasks[1:])
        assert all(r is results[0] for r in results) and not client._inflight
        assert await request(101) is results[0]
        if kind == "album":
            assert await request(100) is results[0]
        assert load.call_count == 1
        await request(101, fresh=True)
        assert load.call_count == 2

    asyncio.run(run())


@pytest.mark.parametrize("kind", ["album", "chapter"])
def test_failure_eviction_lru_and_ttl(client, kind, monkeypatch):
    monkeypatch.setattr(jm, kind.upper() + "_LIMIT", 2)
    clock = SimpleNamespace(monotonic=Mock(return_value=0))
    monkeypatch.setattr(jm, "time", clock)
    load = Mock(side_effect=OSError("网络中断"))
    monkeypatch.setattr(client, "_" + kind, load)
    request = getattr(client, kind)
    cache = getattr(client, "_" + kind + "s")

    async def run():
        with pytest.raises(OSError):
            await request(1)
        assert not client._inflight and not cache
        load.side_effect = lambda i: {"jm_id": i}
        first = await request(1)
        await request(2)
        assert await request(1) is first
        await request(3)
        assert list(cache) == [1, 3]
        clock.monotonic.return_value = 3601
        if kind == "album":
            assert client.cached_album(1) is None
        assert await request(1) is not first
        assert load.call_count == 5

    asyncio.run(run())


def test_forget_during_download_does_not_restore_old_chapter(client):
    gate = threading.Event()
    started = threading.Event()

    def load(n):
        if not started.is_set():
            started.set()
            assert gate.wait(5)
            return "旧地址"
        return "新地址"

    client._chapter = load

    async def run():
        old = asyncio.create_task(client.chapter(1))
        try:
            assert await asyncio.to_thread(started.wait, 2)
            client.forget_chapter(1)
            assert await client.chapter(1) == "新地址"
        finally:
            gate.set()
        assert await old == "旧地址"
        assert await client.chapter(1) == "新地址"

    asyncio.run(run())


def test_client_reuses_sessions_and_limits_attempts(client, monkeypatch):
    # 初始化会自动访问 JM 更新域名和 Cookie，测试只构造真实的传输层。
    monkeypatch.setattr(jm.jmcomic.JmApiClient, "after_init", lambda self: None)
    api = client._cl()
    assert api is client._cl() and api.retry_times == 2
    assert api.postman.postman_key == "curl_cffi_session"
    assert api.postman.session.timeout == 15
    session = client._covers
    assert session is not api.postman.session and session.impersonate == "chrome" and session.discard_cookies
    monkeypatch.setattr(jm.JmcomicText, "get_album_cover_url", lambda n, size: "https://cover.test/" + n)
    session.get = Mock(return_value=SimpleNamespace(status_code=200, content=b"\xff\xd8\xff"))
    client.fetch_cover(1)
    client.fetch_cover(2)
    assert session.get.call_count == 2 and session.get.call_args.kwargs["timeout"] == 15


def test_chapter_suffix_is_restricted(client, monkeypatch):
    class Photo(list):
        photo_id, album_id, album_index, name = "1", "10", 1, "标题"

    photo = Photo(SimpleNamespace(img_file_suffix=s, is_gif=True, download_url="u")
                  for s in (".PNG", ".JpEg", "../.jpg", ".jpg/../../x", None, ".exe"))
    monkeypatch.setattr(client, "_cl", lambda: SimpleNamespace(get_photo_detail=lambda *args: photo))
    assert [p["ext"] for p in client._chapter(1)["pages"]] == [".png", ".jpeg"] + [".webp"] * 4


@pytest.mark.parametrize("raw,expected", [
    # 空格默认 AND（既要 a 又要 b），兼容显式 +
    ("原神", "+原神"),
    ("原神 纯爱", "+原神 +纯爱"),
    ("+原神 +纯爱", "+原神 +纯爱"),
    ("原神 +纯爱 甘雨", "+原神 +纯爱 +甘雨"),
    # 前缀 - 排除（要 a 但不要 b / 纯排除）
    ("原神 -NTR", "+原神 -NTR"),
    ("原神 纯爱 -NTR -猎奇", "+原神 +纯爱 -NTR -猎奇"),
    ("-NTR", "-NTR"),
    ("-NTR -猎奇", "-NTR -猎奇"),
    # 全角运算符（＋、－、｜）与全角空格（\u3000）归一化
    ("＋原神\u3000纯爱\u3000－NTR", "+原神 +纯爱 -NTR"),
    ("原神｜崩坏", "原神 崩坏"),
    ("原神｜崩坏　－NTR", "原神 崩坏 -NTR"),
    # 显式 OR（|、紧贴 a|b、独立大小写不敏感 OR）及 OR + 排除组合
    ("原神 | 崩坏", "原神 崩坏"),
    ("原神|崩坏", "原神 崩坏"),
    ("原神 OR 崩坏", "原神 崩坏"),
    ("原神 or 崩坏 -NTR", "原神 崩坏 -NTR"),
    ("+原神 | +崩坏 -纯爱 -NTR", "原神 崩坏 -纯爱 -NTR"),
    ("order for actor", "+order +for +actor"),  # 词内含 or 不触发布尔 OR
    # 引号短语（JM 接口对字面双引号做 HTML 转义会导致 0 结果，内部保护运算符并拆分为有效词项）
    ('"genshin impact"', "+genshin +impact"),
    ('"genshin impact" -ntr', "+genshin +impact -ntr"),
    ('原神 -"纯爱"', "+原神 -纯爱"),
    ('"a | b" c', "+a +b +c"),
    ('"OR" 原神', "+OR +原神"),
    ('"-ntr" 原神', "+ntr +原神"),
    ('原神 "未闭合短语', "+原神 +未闭合短语"),
    # 词内连字符与后缀符号保留
    ("re-zero", "+re-zero"),
    ("re-zero spider-man -jm-123456", "+re-zero +spider-man -jm-123456"),
    ("我才不是藍色大肥魚-有花無實", "+我才不是藍色大肥魚-有花無實"),
    ("C++", "+C++"),
    # 作者/社团/作品名带括号、未闭合括号或 MySQL 布尔特殊字符时安全拆分不报错
    ("社团 (作者)", "+社团 +作者"),
    ("Circle(Author)", "+Circle +Author"),
    ("社团 (作者", "+社团 +作者"),
    ("ml (ml)", "+ml"),
    ("John   Doe", "+John +Doe"),
    ("A & B", "+A +B"),
    ("user@twitter <tag> ~noise *wild", "+user +twitter +tag +noise +wild"),
    # 独立孤立运算符忽略；空查询或纯符号返回空串
    ("原神 -", "+原神"),
    ("- 原神 +", "+原神"),
    ("原神 |", "+原神"),
    ("| 原神", "+原神"),
    ("原神 OR", "+原神"),
    ("OR", "+OR"),
    ("-", ""),
    ("+", ""),
    ("|", ""),
    ("+ - | ()", ""),
    ("   \u3000  ", ""),
])
def test_format_search_query(raw, expected):
    assert jm.format_search_query(raw) == expected


def test_jm_search_applies_formatted_boolean_query_and_short_circuits_empty(client, monkeypatch):
    raw_result = SimpleNamespace(total="2", page_count=1, content=[("100", {"name": "作品", "author": "作者"})])
    api_search = Mock(return_value=raw_result)
    monkeypatch.setattr(client, "_cl", lambda: SimpleNamespace(search=api_search))

    res = client._search("原神 纯爱 -NTR", 2, by="site", order="mv", time_range="w")
    api_search.assert_called_once_with("+原神 +纯爱 -NTR", 2, 0, "mv_w", "a", "0", None)
    assert res["total"] == 2 and res["items"][0]["jm_id"] == 100

    api_search.reset_mock()
    client._search("社团 (作者)", 1, by="author")
    api_search.assert_called_once_with("+社团 +作者", 1, 2, "mr", "a", "0", None)

    api_search.reset_mock()
    assert client._search(" - ", 1) == {"total": 0, "pages": 0, "items": []}
    api_search.assert_not_called()
