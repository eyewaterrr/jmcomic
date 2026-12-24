"""发布、Bot 和阅读页共用的隔离书库。只替换 JM 和 Telegram 的网络调用。"""
import io
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from PIL import Image

from jmshelf.cache import PageCache
from jmshelf.db import DB
from jmshelf.jm import JM
from jmshelf.jobs import Worker
from jmshelf.tg import Storage


@pytest.fixture
def worker(tmp_path):
    cfg = SimpleNamespace(data_dir=tmp_path, db_path=tmp_path / "test.db", work_dir=tmp_path / "work",
                          cover_dir=tmp_path / "covers", cache_dir=tmp_path / "cache", public_url="",
                          pdf_quality=85, pdf_volume_mb=300, jm_username="", owner_id=42,
                          bot_token="123456:TEST-token", fav_channel_id=-100111)
    db = DB(cfg.db_path)
    db.ensure_owner(cfg.owner_id)
    db.set_user_name(cfg.owner_id, "测试")
    jm = JM()
    jm._album = Mock(return_value={
        "jm_id": 100, "title": "作品", "authors": ["作者"], "works": [], "tags": [], "page_count": 3,
        "chapters": [{"photo_id": 101, "sort": 1, "title": "上"}, {"photo_id": 102, "sort": 2, "title": "下"}]})

    def chapter(pid):
        return {"photo_id": pid, "jm_id": 100, "title": "章节", "sort": pid - 100,
                "pages": [{"url": f"https://img.test/{pid}/{n}.png?ts=1", "ext": ".png", "num": 2}
                          for n in range(2 if pid == 101 else 1)]}

    jm._chapter = Mock(side_effect=chapter)
    buf = io.BytesIO()
    Image.new("RGB", (100, 150)).save(buf, "PNG")
    jm.image_bytes = Mock(return_value=buf.getvalue())
    client = AsyncMock()
    client.send_message.return_value = SimpleNamespace(id=500)
    client.send_file.side_effect = [SimpleNamespace(id=i) for i in range(11, 30)]
    storage = Storage(client, cfg.fav_channel_id)
    storage.fav_channel = "精选"
    cache = PageCache(cfg.cache_dir, jm, 10**8, 7, 3, 2)
    w = Worker(cfg, db, jm, storage, client, "testbot", cache)
    w.ensure_cover = AsyncMock(return_value=None)
    try:
        yield w
    finally:
        cache.close()
        jm.close()
        db.close()


@pytest.fixture
def damaged_png():
    """保留 PNG 文件头和结尾，破坏像素压缩流。"""
    buf = io.BytesIO()
    Image.new("RGB", (100, 150)).save(buf, "PNG")
    data = bytearray(buf.getvalue())
    data[data.index(b"IDAT") + 4] = 0
    return bytes(data)
