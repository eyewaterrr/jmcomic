"""在主进程里调用 jmcomic：搜索、取作品和章节详情、下载封面和原图（都只是网络请求，放在线程里跑）。

普通阅读只下载 JM 原图，阅读页用 Canvas 还原（images.py、webapp/static/strips.js）。
"""
import asyncio
import re
import threading
import time
from collections import OrderedDict
from pathlib import Path

import jmcomic
from curl_cffi import requests
from jmcomic import JmcomicText, JmImageTool

from .images import IMAGE_EXT

jmcomic.disable_jm_log()
ALBUM_TTL = 600
CHAPTER_TTL = 3600  # 章节详情里有图片地址和打乱参数，缓存 1 小时
ALBUM_LIMIT = 512
CHAPTER_LIMIT = 128
TIMEOUT = 15

# 搜索方式 → JM 接口的 main_tag
SEARCH_BY = {"site": 0, "work": 1, "author": 2, "tag": 3, "actor": 4}
# 实测（2026-10-24）移动端接口真正生效的排序；评分 tr / 评论 md 结果相同，看不出是否生效，不提供
ORDERS = ("mr", "mv", "mp", "tf")
# 时间范围要拼进排序参数（mv_w、mv_m），而且只对“最多观看”有效
TIMES = ("a", "t", "w", "m")
# 分类浏览：cosplay、英文站在移动端会退回成“同人”“全部”，不提供
CATEGORIES = ("0", "doujin", "single", "short", "another", "hanman", "meiman", "3D")


_SEARCH_SPACES = re.compile(r"[\s\u3000]+")
_MYSQL_DELIMS = str.maketrans({ch: " " for ch in '()<>~@"&|｜'})


def _clean_search_words(text: str) -> list[str]:
    out = []
    for raw in text.translate(_MYSQL_DELIMS).split():
        word = raw.lstrip("+-*＋－")
        if word:
            out.append(word)
    return out


def format_search_query(query: str) -> str:
    """把搜索词转成 JM 接口支持的布尔查询：空格为 AND（+），前缀 - 为排除，| 或 OR 为或。"""
    s = _SEARCH_SPACES.sub(" ", query or "").strip()
    if not s:
        return ""

    raw_tokens: list[tuple[str, list[str], bool]] = []
    i, n = 0, len(s)
    while i < n:
        ch = s[i]
        if ch == " ":
            i += 1
            continue
        if ch in ("|", "｜"):
            raw_tokens.append(("OR", [], False))
            i += 1
            continue

        op = None
        if ch in ("+", "＋", "-", "－"):
            nxt = s[i + 1] if i + 1 < n else ""
            if not nxt or nxt in (" ", "|", "｜"):
                i += 1
                continue
            op = "-" if ch in ("-", "－") else "+"
            i += 1

        if i < n and s[i] == '"':
            i += 1
            end = s.find('"', i)
            if end == -1:
                phrase, i = s[i:], n
            else:
                phrase, i = s[i:end], end + 1
            words = _clean_search_words(phrase)
            if words:
                raw_tokens.append(("TERM", words, op == "-"))
            continue

        start = i
        while i < n and s[i] not in (" ", "|", "｜", '"'):
            i += 1
        word = s[start:i]
        if op is None and word.upper() == "OR":
            raw_tokens.append(("OR_KW", ["OR"], False))
            continue
        words = _clean_search_words(word)
        if words:
            raw_tokens.append(("TERM", words, op == "-"))

    has_other_pos = any(kind == "TERM" and not neg for kind, _, neg in raw_tokens)
    clauses: list[list[str]] = [[]]
    neg_words: list[str] = []
    for kind, words, neg in raw_tokens:
        if kind == "OR" or (kind == "OR_KW" and has_other_pos):
            if clauses[-1]:
                clauses.append([])
        elif neg:
            neg_words.extend(words)
        else:
            clauses[-1].extend(words)

    pos_clauses = [c for c in clauses if c]
    pos_words = list(dict.fromkeys(w for c in pos_clauses for w in c))
    neg_words = list(dict.fromkeys(neg_words))
    if len(pos_clauses) >= 2:
        parts = [*pos_words, *(f"-{w}" for w in neg_words)]
    else:
        parts = [*(f"+{w}" for w in pos_words), *(f"-{w}" for w in neg_words)]
    return " ".join(parts)


def order_param(order: str, time_range: str) -> str:
    if order == "mv" and time_range in ("t", "w", "m"):
        return f"mv_{time_range}"
    return order


def _new_client():
    return jmcomic.JmOption.construct({"client": {
        "impl": "api", "retry_times": 2,
        "postman": {"type": "curl_cffi_session", "meta_data": {"timeout": TIMEOUT}},
    }}).new_jm_client()


def _cached(cache, key):
    hit = cache.get(key)
    if hit:
        if hit[0] > time.monotonic():
            cache.move_to_end(key)
            return hit[1]
        del cache[key]
    return None


class JM:
    def __init__(self):
        self._client = None
        self._lock = threading.Lock()
        self._init_lock = threading.Lock()
        self._albums = OrderedDict()
        self._chapters = OrderedDict()
        self._inflight: dict[tuple[str, int], asyncio.Task] = {}
        self._covers = requests.Session(impersonate="chrome", discard_cookies=True)

    def close(self):
        self._covers.close()
        if self._client is not None:
            self._client.postman.session.close()

    def _cl(self):
        if self._client is None:
            with self._init_lock:  # 下载图片不拿接口锁，客户端只能建一次
                if self._client is None:
                    self._client = _new_client()
        return self._client

    async def _detail(self, kind: str, number: int, fresh: bool):
        """合并同一详情的并发请求。取消单个等待者不影响其余读者。"""
        if kind == "album":
            cache, load, limit, ttl = self._albums, self._album, ALBUM_LIMIT, ALBUM_TTL
        else:
            cache, load, limit, ttl = self._chapters, self._chapter, CHAPTER_LIMIT, CHAPTER_TTL
        if not fresh and (hit := _cached(cache, number)) is not None:
            return hit
        key = (kind, number)

        async def fetch():
            try:
                value = await asyncio.to_thread(load, number)
                if self._inflight.get(key) is asyncio.current_task():
                    # 用章节号查作品时，JM 会重定向到所属作品，两个号都能命中。
                    ids = (number, value["jm_id"]) if kind == "album" else (number,)
                    expires = time.monotonic() + ttl
                    for i in ids:
                        cache[i] = (expires, value)
                        cache.move_to_end(i)
                    while len(cache) > limit:
                        cache.popitem(last=False)
                return value
            finally:
                if self._inflight.get(key) is asyncio.current_task():
                    del self._inflight[key]

        if key not in self._inflight:
            task = self._inflight[key] = asyncio.create_task(fetch())
            task.add_done_callback(lambda t: t.cancelled() or t.exception())  # 等待者可能都已退出
        return await asyncio.shield(self._inflight[key])

    @staticmethod
    def _page(result) -> dict:
        items = [{"jm_id": int(aid), "title": info.get("name", ""), "author": info.get("author", "")}
                 for aid, info in result.content]
        return {"total": int(result.total), "pages": result.page_count, "items": items}

    def _search(self, query: str, page: int, by: str = "site", order: str = "mr", time_range: str = "a") -> dict:
        formatted = format_search_query(query)
        if not formatted:
            return {"total": 0, "pages": 0, "items": []}
        with self._lock:
            result = self._cl().search(formatted, page, SEARCH_BY.get(by, 0), order_param(order, time_range),
                                       "a", "0", None)
        return self._page(result)

    def _browse(self, page: int, category: str, order: str, time_range: str) -> dict:
        """分类浏览和排行榜（排行榜 = 最多观看 + 时间范围）。"""
        with self._lock:
            result = self._cl().categories_filter(page, time_range, category, order)
        return self._page(result)

    def _album(self, jm_id: int) -> dict:
        with self._lock:
            al = self._cl().get_album_detail(str(jm_id))
        chapters = [{"photo_id": int(pid), "sort": int(sort), "title": title or f"第{sort}章"}
                    for pid, sort, title in al.episode_list]
        chapters.sort(key=lambda c: c["sort"])
        return {
            "jm_id": int(al.album_id), "title": al.name, "authors": list(al.authors),
            "works": list(al.works), "tags": list(al.tags), "page_count": int(al.page_count or 0),
            "chapters": chapters,
        }

    def _cover(self, jm_id: int, path: Path):
        with self._lock:
            self._cl().download_album_cover(str(jm_id), str(path))

    def _photo_album(self, photo_id: int) -> int:
        with self._lock:
            photo = self._cl().get_photo_detail(str(photo_id), False, False)
        return int(photo.album_id)

    @staticmethod
    def _login(username: str, password: str):
        client = _new_client()
        client.login(username, password)
        return client

    @staticmethod
    def collect_ids(client, folder_id: str) -> tuple[list[int], list]:
        """读出某个收藏夹（"0" 表示全部收藏）的作品号，以及账号的收藏夹列表。"""
        ids, folders, page = [], [], 1
        while page <= 500:
            fav = client.favorite_folder(page=page, folder_id=folder_id)
            if page == 1:
                folders = list(fav.iter_folder_id_name())
            batch = [int(i) for i in fav.iter_id()]
            ids += [i for i in batch if i not in ids]
            if not batch or len(ids) >= int(fav.total):
                break
            page += 1
        return ids, folders

    @classmethod
    def _favorites(cls, username: str, password: str) -> dict:
        """登录 JM 账号，读出全部收藏。返回各收藏夹的作品号，以及不在任何收藏夹里的（未分类）。"""
        client = cls._login(username, password)
        everything, folders = cls.collect_ids(client, "0")
        result, placed = [], set()
        for fid, name in folders:
            ids, _ = cls.collect_ids(client, str(fid))
            placed.update(ids)
            result.append({"id": str(fid), "name": name, "items": ids})
        rest = [i for i in everything if i not in placed]
        return {"total": len(everything), "folders": result, "uncategorized": rest}

    @classmethod
    def push_with_client(cls, client, jm_ids: list[int]) -> dict:
        """把作品加进 JM 收藏（反向同步）。

        JM 移动端的收藏接口是“切换”：对已收藏的作品再调用会先取消再由 jmcomic 回滚，
        可能打乱它在 JM 收藏夹里的位置。所以先读一遍现有收藏，已收藏的直接跳过。
        移动端接口不支持指定收藏夹，新加的都进默认收藏。
        """
        have = set(cls.collect_ids(client, "0")[0])
        added, skipped, failed = [], [], []
        for jm_id in dict.fromkeys(jm_ids):
            if jm_id in have:
                skipped.append(jm_id)
                continue
            try:
                client.add_favorite_album(str(jm_id))
                added.append(jm_id)
            except Exception as e:
                if "已自动回滚" in str(e):
                    # jmcomic 发现其实已经收藏过，已回滚还原，等于已收藏
                    skipped.append(jm_id)
                else:
                    failed.append((jm_id, str(e)[:120]))
        return {"added": added, "skipped": skipped, "failed": failed}

    def _chapter(self, photo_id: int) -> dict:
        with self._lock:
            photo = self._cl().get_photo_detail(str(photo_id), False, True)
        pages = []
        for i in range(len(photo)):
            img = photo[i]
            suffix = (img.img_file_suffix or ".webp").lower()
            if suffix not in IMAGE_EXT:
                suffix = ".webp"
            num = 0 if img.is_gif else JmImageTool.get_num_by_detail(img)
            pages.append({"url": img.download_url, "num": num, "ext": suffix})
        return {"photo_id": int(photo.photo_id), "jm_id": int(photo.album_id), "title": photo.name,
                "sort": photo.album_index, "pages": pages}

    async def chapter(self, photo_id: int, fresh: bool = False) -> dict:
        """章节详情：所属作品、每页的图片地址、扩展名和打乱参数 num（阅读页按它还原）。缓存 1 小时。"""
        return await self._detail("chapter", photo_id, fresh)

    def forget_chapter(self, photo_id: int):
        """图片取不到时丢掉缓存的章节详情（图片地址可能变了），下次重新取。"""
        self._chapters.pop(photo_id, None)
        self._inflight.pop(("chapter", photo_id), None)

    def cached_chapter(self, photo_id: int) -> dict | None:
        return _cached(self._chapters, photo_id)

    def image_bytes(self, url: str) -> bytes:
        """下载一张原图（不解码）。不占用接口锁：jmcomic 的客户端本来就支持多线程下载图片。"""
        resp = self._cl().get_jm_image(url)
        resp.require_success()
        return resp.content

    async def photo_album(self, photo_id: int) -> int:
        return await asyncio.to_thread(self._photo_album, photo_id)

    async def favorites(self, username: str, password: str) -> dict:
        return await asyncio.to_thread(self._favorites, username, password)

    async def push_favorites(self, username: str, password: str, jm_ids: list[int]) -> dict:
        return await asyncio.to_thread(lambda: self.push_with_client(self._login(username, password), jm_ids))

    async def search(self, query: str, page: int = 1, by: str = "site", order: str = "mr",
                     time_range: str = "a") -> dict:
        """by：site 关键词、work 作品、author 作者、tag 标签、actor 角色。每页 80 条。"""
        return await asyncio.to_thread(self._search, query, page, by, order, time_range)

    async def browse(self, page: int = 1, category: str = "0", order: str = "mr", time_range: str = "a") -> dict:
        return await asyncio.to_thread(self._browse, page, category, order, time_range)

    async def album(self, jm_id: int, fresh: bool = False) -> dict:
        """作品详情，缓存 10 分钟（Bot 和书架共用）；上传精选时用 fresh=True 取最新章节。"""
        return await self._detail("album", jm_id, fresh)

    def cached_album(self, jm_id: int) -> dict | None:
        return _cached(self._albums, jm_id)

    def fetch_cover(self, jm_id: int) -> bytes:
        """直接从 JM 图片服务器取竖版封面（不经过接口客户端，可以并发）。"""
        for size in ("_3x4", ""):
            resp = self._covers.get(JmcomicText.get_album_cover_url(str(jm_id), size=size), timeout=TIMEOUT)
            if resp.status_code == 200 and resp.content[:3] == b"\xff\xd8\xff":
                return resp.content
        raise LookupError(f"JM{jm_id} 没有封面")

    async def cover(self, jm_id: int, path: Path):
        await asyncio.to_thread(self._cover, jm_id, path)
