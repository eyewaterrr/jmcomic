import asyncio
import hashlib
import hmac
import json
import time
import urllib.parse
from types import SimpleNamespace

import httpx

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
