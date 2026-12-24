"""任务队列和后台工作（v3）：

- publish（上传精选）：从缓存取原图，缺的从 JM 补下。逐卷生成 PDF、上传、发帖并保存断点。
  任务串行执行，卷内分块并行上传。
- 收藏只改收藏夹，不建任务；新收藏、读过的作品在后台补元数据和封面（书架显示用）。
- 开启后每 24 小时同步一次 JM 账号收藏夹（只镜像收藏夹）。

数据库备份不在这里做：服务器的每周 R2 备份已经包含数据库快照和配置。
"""
import asyncio
import errno
import hashlib
import json
import logging
import os
import shutil
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from PIL import Image
from telethon import Button, utils
from telethon.errors import MessageDeleteForbiddenError, MessageNotModifiedError

from . import images, meta, sync, ui
from .fmt import clip, esc, size_text

log = logging.getLogger(__name__)

MAX_ATTEMPTS = 3
MIN_FREE_BYTES = 1536 * 1024 * 1024
STATUS_INTERVAL = 3
SYNC_INTERVAL = 24 * 3600
UPDATE_REQUEST_INTERVAL = 6 * 3600
PACKAGE_ROOT = Path(__file__).resolve().parent.parent


class JobError(Exception):
    """不需要重试的错误，原样告诉用户。"""


def _pdf_name(jm_id: int, title: str, label: str) -> str:
    prefix, suffix = f"[JM{jm_id}] ", (f" {label}" if label else "") + ".pdf"
    title = "".join("_" if ch in '/\\:*?"<>|' or ord(ch) < 32 else ch for ch in title).strip()
    room = 240 - len((prefix + suffix).encode())
    return prefix + title.encode()[:room].decode(errors="ignore").rstrip() + suffix


def _spec_hash(cfg, jm_id: int, chapters: list[dict], details: list[dict]) -> str:
    # 同一张图的域名和签名可能随时改变，只比较路径、还原参数和生成设置。
    pages = [[c["photo_id"], [[urlsplit(p["url"]).path, p["num"]] for p in d["pages"]]]
             for c, d in zip(chapters, details)]
    spec = [jm_id, pages, cfg.pdf_quality, cfg.pdf_volume_mb]
    return hashlib.sha256(json.dumps(spec, separators=(",", ":")).encode()).hexdigest()


def _checkpoint(job) -> dict | None:
    if not job or not job["progress_data"]:
        return None
    try:
        data = json.loads(job["progress_data"])
        if (data["v"] != 1 or data["jm_id"] != job["jm_id"] or not isinstance(data["channel_id"], int)
                or not isinstance(data["total_pages"], int) or data["total_pages"] <= 0
                or not data["spec_hash"] or not isinstance(data["sent"], list)):
            raise ValueError
        first = 1
        for part in data["sent"]:
            if (part["first"] != first or part["last"] > data["total_pages"] or part["pages"] <= 0
                    or part["last"] != first + part["pages"] - 1 or part["msg_id"] <= 0
                    or not part["sha256"] or part["size"] <= 0):
                raise ValueError
            first = part["last"] + 1
        sending = data["sending"]
        if sending is not None and (sending["first"] != first or not first <= sending["last"] <= data["total_pages"]):
            raise ValueError
        return data
    except (ValueError, TypeError, KeyError):
        raise JobError(f"分卷断点异常，暂停上传。请所有者核对频道后用 /remove JM{job['jm_id']} 清理断点")


class Worker:
    def __init__(self, cfg, db, jm, storage, client, bot_username: str, cache=None):
        self.cfg = cfg
        self.db = db
        self.jm = jm
        self.storage = storage
        self.client = client
        self.bot_username = bot_username
        self.cache = cache
        self._wake = asyncio.Event()
        self._notifying: dict[int, asyncio.Event] = {}
        self._removing: set[int] = set()
        self._last_status: dict[int, float] = {}
        self._push_lock = asyncio.Lock()
        self._meta_queue: asyncio.Queue | None = None
        self._meta_pending: set[int] = set()
        self._background: set[asyncio.Task] = set()
        self.live: dict[int, dict] = {}  # 任务 ID → {"percent", "text"}，作品页的进度条用

    def _spawn(self, coro):
        task = asyncio.create_task(coro)
        self._background.add(task)
        task.add_done_callback(self._background.discard)

    def known_id(self, jm_id: int) -> int:
        """收藏和入队复用已知的章节重定向，不为此额外请求 JM。"""
        album = self.jm.cached_album(jm_id) if self.jm else None
        return album["jm_id"] if album else self.db.resolve_jm_id(jm_id)

    async def album(self, jm_id: int, fresh: bool = False) -> dict:
        """解析章节号的重定向，合并详情返回前已收藏的占位作品。"""
        album = await self.jm.album(jm_id, fresh)
        real_id = album["jm_id"]
        if self.db.redirect_favorites(jm_id, real_id):
            self.db.upsert_album(album)
            self.save_meta(real_id)
            self.save_meta(jm_id)  # 旧占位文件不再带收藏，恢复时也不会重复
        return album

    # ---- 上传精选 ----
    async def submit(self, kind: str, jm_id: int, user_id: int) -> tuple[str, int]:
        """建任务并在私聊里发一条进度消息。返回 (状态, 任务 ID)，状态为 created / exists。"""
        job_id, created = self.db.add_job(kind, jm_id, user_id, user_id)
        if not created:
            return "exists", job_id
        self._notifying[job_id] = asyncio.Event()
        try:
            msg = await self.client.send_message(user_id, f"JM{jm_id} {ui.KIND_NAME[kind]}：已加入队列")
        except Exception:
            log.warning("任务 %s 已入队，发送通知失败", job_id, exc_info=True)
        else:
            self.db.update_job(job_id, msg_id=msg.id)
        finally:
            self._notifying.pop(job_id).set()
            self._wake.set()
        return "created", job_id

    async def publish(self, user_id: int, jm_id: int) -> str:
        """返回 done（已经上传过）/ created / exists。"""
        jm_id = self.known_id(jm_id)
        if self.db.pick(jm_id):
            return "done"
        self._check_checkpoint(_checkpoint(self.db.failed_publish(jm_id)))
        status, _ = await self.submit("publish", jm_id, user_id)
        return status

    # ---- 收藏（只改收藏夹） ----
    async def favorite(self, user_id: int, jm_id: int):
        jm_id = self.known_id(jm_id)
        was = self.db.is_favorited(user_id, jm_id)
        self.db.add_to_folder(self.db.default_folder(user_id), jm_id)
        self.remember(jm_id)
        self.save_meta(jm_id)
        if not was:
            self.queue_jm_push(user_id, [jm_id])

    async def favorite_many(self, user_id: int, jm_ids: list[int]):
        jm_ids = list(dict.fromkeys(self.known_id(i) for i in jm_ids))
        self.queue_jm_push(user_id, [j for j in jm_ids if not self.db.is_favorited(user_id, j)])
        folder = self.db.default_folder(user_id)
        for jm_id in jm_ids:
            self.db.add_to_folder(folder, jm_id)
            self.remember(jm_id)
            self.save_meta(jm_id)

    def queue_jm_push(self, user_id: int, jm_ids: list[int]):
        """反向同步：所有者在这边收藏时，也加进 JM 账号的收藏。开关在 /jmsync，默认关闭；只加不删。"""
        if (user_id != self.cfg.owner_id or not jm_ids or not self.cfg.jm_username
                or self.db.get_meta("jm_reverse") != "1"):
            return
        self._spawn(self._push_jm(list(jm_ids)))

    async def _push_jm(self, jm_ids: list[int]):
        async with self._push_lock:
            try:
                result = await self.jm.push_favorites(self.cfg.jm_username, self.cfg.jm_password, jm_ids)
            except Exception as e:
                result = {"added": [], "skipped": [], "failed": [(i, clip(str(e) or type(e).__name__, 120)) for i in jm_ids]}
            self.db.set_meta("jm_reverse_last", json.dumps({
                "at": int(time.time()), "added": len(result["added"]),
                "skipped": len(result["skipped"]), "failed": len(result["failed"])}))
            log.info("反向同步到 JM：加入 %s，已在 JM 收藏 %s，失败 %s",
                     result["added"], result["skipped"], result["failed"])
            if result["failed"]:
                lines = [f"JM{i}：{esc(err)}" for i, err in result["failed"][:10]]
                try:
                    await self.client.send_message(self.cfg.owner_id, "反向同步到 JM 失败：\n" + "\n".join(lines),
                                                   parse_mode="html")
                except Exception:
                    log.warning("发送反向同步失败通知失败", exc_info=True)

    def save_meta(self, jm_id: int):
        try:
            meta.write_album(self.db, self.cfg.data_dir, jm_id)
        except Exception:
            log.warning("写 JM%s 元数据文件失败", jm_id, exc_info=True)

    # ---- 作品元数据（书架显示用） ----
    def remember(self, jm_id: int, album: dict | None = None):
        """记下这本作品：已有详情就直接写进数据库，否则先占位，由后台慢慢补（一次一本，不扎堆请求 JM）。"""
        if album is not None:
            jm_id = album["jm_id"]
            self.db.upsert_album(album)
            self.save_meta(jm_id)
            if not (self.cfg.cover_dir / f"{jm_id}.jpg").exists():
                self._queue_meta(jm_id)
            return
        self.db.ensure_album_stub(jm_id)
        row = self.db.album(jm_id)
        if not row["title"] or not (self.cfg.cover_dir / f"{jm_id}.jpg").exists():
            self._queue_meta(jm_id)

    def _queue_meta(self, jm_id: int):
        if self._meta_queue is None:
            self._meta_queue = asyncio.Queue()
        if jm_id not in self._meta_pending:
            self._meta_pending.add(jm_id)
            self._meta_queue.put_nowait(jm_id)

    async def _meta_loop(self):
        for jm_id in self.db.stub_albums():
            self._queue_meta(jm_id)
        if self._meta_queue is None:
            self._meta_queue = asyncio.Queue()
        while True:
            requested = jm_id = await self._meta_queue.get()
            try:
                jm_id = self.known_id(requested)
                row = self.db.album(jm_id)
                missing = row is None or not row["title"]
                if missing:
                    album = await self.jm.album(jm_id)
                    jm_id = album["jm_id"]
                    self.db.upsert_album(album)
                moved = self.db.redirect_favorites(requested, jm_id)
                if missing or moved:
                    self.save_meta(jm_id)
                if moved:
                    self.save_meta(requested)
                await self.ensure_cover(jm_id)
            except Exception as e:
                log.info("补 JM%s 的元数据失败：%s", jm_id, e)
            finally:
                self._meta_pending.discard(requested)
            await asyncio.sleep(0.5)

    # ---- 主循环 ----
    async def run(self):
        self.db.requeue_running()
        for d in (self.cfg.work_dir, self.cfg.cover_dir, self.cfg.cache_dir):
            d.mkdir(parents=True, exist_ok=True)
        self._spawn(self._sync_loop())
        self._spawn(self._meta_loop())
        try:
            while True:
                job = self.db.next_job()
                if job is None:
                    self._wake.clear()
                    try:
                        await asyncio.wait_for(self._wake.wait(), timeout=10)
                    except asyncio.TimeoutError:
                        pass
                    continue
                await self._process(job)
        finally:
            tasks = list(self._background)
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _process(self, job):
        attempt = job["attempts"] + 1
        self.db.update_job(job["id"], status="running", attempts=attempt, error="")
        workdir = self.cfg.work_dir / f"job{job['id']}"
        try:
            shutil.rmtree(workdir, ignore_errors=True)
            workdir.mkdir(parents=True)
            if job["kind"] == "publish":
                await self._publish(job, workdir)
            else:
                raise JobError(f"未知任务类型 {job['kind']}")
            self.db.update_job(job["id"], status="done", step="")
        except asyncio.CancelledError:
            raise
        except Exception as e:
            log.exception("任务 %s 失败", job["id"])
            reason = str(e) if isinstance(e, JobError) else clip(str(e) or type(e).__name__, 300)
            if not isinstance(e, JobError) and attempt < MAX_ATTEMPTS:
                self.db.update_job(job["id"], status="queued", error=reason,
                                   run_after=int(time.time()) + 60 * attempt)
                await self._status(job, f"出错，{attempt} 分钟后自动重试（第 {attempt}/{MAX_ATTEMPTS} 次）：{esc(reason)}", force=True)
            else:
                self.db.update_job(job["id"], status="failed", error=reason)
                await self._status(job, f"失败：{esc(reason)}", force=True)
        finally:
            self.live.pop(job["id"], None)
            shutil.rmtree(workdir, ignore_errors=True)

    async def _status(self, job, text: str, force: bool = False, buttons=None):
        now = time.monotonic()
        if not force and now - self._last_status.get(job["id"], 0) < STATUS_INTERVAL:
            return
        self._last_status[job["id"]] = now
        pending = self._notifying.get(job["id"])
        if pending:
            await pending.wait()
        self.db.update_job(job["id"], step=clip(text, 200))
        row = self.db.job(job["id"])
        if not row["chat_id"]:
            return
        body = f"JM{row['jm_id']} {ui.KIND_NAME.get(row['kind'], row['kind'])}：{text}"
        await self._edit_or_send(row["chat_id"], row["msg_id"], body, buttons,
                                 lambda mid: self.db.update_job(job["id"], msg_id=mid))

    async def _edit_or_send(self, chat_id, msg_id, body, buttons, remember):
        try:
            (body, _), *rest = utils.split_text(body, [])
            if msg_id:
                await self.client.edit_message(chat_id, msg_id, body, parse_mode="html",
                                               buttons=buttons, link_preview=False)
            else:
                msg = await self.client.send_message(chat_id, body, parse_mode="html",
                                                     buttons=buttons, link_preview=False)
                remember(msg.id)
            for part, _ in rest:
                await self.client.send_message(chat_id, part, parse_mode="html", link_preview=False)
        except MessageNotModifiedError:
            pass
        except Exception:
            log.warning("更新进度消息失败", exc_info=True)

    def _progress(self, job, label: str, span: tuple[float, float] | None = None):
        """上传进度回调：更新私聊进度消息；给了 span（起点, 终点，0–1）时同时更新进度条。"""
        def callback(done, total):
            frac = done / max(total, 1)
            if span:
                self._set_live(job, span[0] + (span[1] - span[0]) * frac, f"{label}上传 {frac * 100:.0f}%")
            if time.monotonic() - self._last_status.get(job["id"], 0) >= STATUS_INTERVAL:
                self._spawn(self._status(job, f"{label}上传 {frac * 100:.0f}%（{size_text(total)}）"))
        return callback

    def _set_live(self, job, fraction: float, text: str):
        self.live[job["id"]] = {"percent": max(0, min(100, round(fraction * 100))), "text": text}

    def progress_for(self, kind: str, jm_id: int) -> dict | None:
        """某作品进行中的任务进度：正在跑的给百分比，排队中的给前面还有几个任务。"""
        job = self.db.active_job(kind, jm_id)
        if job is None:
            return None
        if job["status"] == "running":
            return dict(self.live.get(job["id"], {"percent": 0, "text": "准备中"}), queued=False)
        ahead = self.db.jobs_ahead(job["id"])
        return {"percent": 0, "text": f"排队中，前面还有 {ahead} 个任务" if ahead else "排队中", "queued": True}

    async def _run_module(self, args: list[str], cwd: Path, timeout: int) -> str:
        env = dict(os.environ, PYTHONPATH=str(PACKAGE_ROOT))
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-m", *args, cwd=str(cwd), env=env,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except (asyncio.TimeoutError, asyncio.CancelledError) as e:
            proc.kill()
            await proc.wait()
            if isinstance(e, asyncio.CancelledError):
                raise
            raise RuntimeError(f"{args[0]} 超时")
        if proc.returncode != 0:
            if proc.returncode == errno.ENOSPC:
                raise JobError("剩余磁盘空间不足，已停止生成 PDF")
            tail = err.decode(errors="replace").strip().splitlines()[-3:]
            raise RuntimeError(f"{args[0]} 出错：{' | '.join(tail)}")
        return out.decode().strip().splitlines()[-1]

    def request_update_check(self):
        """从 JM 下载出错可能是 JM 改了接口：请求自动更新服务检查一次 jmcomic 新版本（6 小时内最多一次）。"""
        last = int(self.db.get_meta("update_request_at", "0"))
        if time.time() - last < UPDATE_REQUEST_INTERVAL:
            return
        try:
            (self.cfg.data_dir / "update-request").write_text(str(int(time.time())))
            self.db.set_meta("update_request_at", str(int(time.time())))
            log.info("已请求检查 jmcomic 更新")
        except OSError:
            log.warning("写更新请求文件失败", exc_info=True)

    # ---- 封面 ----
    async def ensure_cover(self, jm_id: int) -> Path | None:
        web = self.cfg.cover_dir / f"{jm_id}.jpg"
        thumb = self.cfg.cover_dir / f"{jm_id}_thumb.jpg"
        if web.exists() and thumb.exists():
            return thumb
        self.cfg.cover_dir.mkdir(parents=True, exist_ok=True)
        raw = self.cfg.cover_dir / f"{jm_id}_raw.jpg"  # jmcomic 按扩展名决定保存格式
        try:
            await self.jm.cover(jm_id, raw)
            await asyncio.to_thread(self._make_covers, raw, web, thumb)
            return thumb
        except Exception:
            log.warning("JM%s 封面下载失败", jm_id, exc_info=True)
            return None
        finally:
            raw.unlink(missing_ok=True)

    @staticmethod
    def _make_covers(raw: Path, web: Path, thumb: Path):
        with Image.open(raw) as im:
            im = im.convert("RGB")
            big = im.copy()
            big.thumbnail((480, 960))
            big.save(web, "JPEG", quality=85)
            im.thumbnail((320, 320))
            im.save(thumb, "JPEG", quality=80)

    def _caption(self, title: str, jm_id: int, detail: str) -> str:
        # 只放给人看的内容；JM 号、卷号等机器信息在 PDF 元数据里
        return f"<b>[JM{jm_id}] {esc(clip(title, 300))}</b>\n{esc(detail)}\n#JM{jm_id}"

    def _read_button(self, param: str):
        if not self.cfg.public_url:
            return None
        return [Button.url("在线阅读", ui.startapp_link(self.bot_username, param))]

    def _check_space(self):
        free = shutil.disk_usage(self.cfg.data_dir).free
        if free < MIN_FREE_BYTES:
            raise JobError(f"服务器磁盘只剩 {size_text(free)}，已暂停上传")

    def _partial_notice(self, state: dict, reason: str) -> str:
        lines = [reason, f"请所有者核对频道 {state['channel_id']}，手动清理残卷后用 /remove JM{state['jm_id']} 清除断点。"]
        for i, part in enumerate(state["sent"], 1):
            link = self.storage.post_link(state["channel_id"], part["msg_id"])
            lines.append(f"已发卷 {i}（第 {part['first']}–{part['last']} 页）{link}")
        return "\n".join(lines)

    def _check_checkpoint(self, state: dict | None):
        if not state:
            return
        part = state["sending"]
        if part is not None:
            reason = f"卷 {len(state['sent']) + 1}（第 {part['first']}–{part['last']} 页）发送结果未确认，暂停上传。"
            raise JobError(self._partial_notice(state, reason))
        if state["sent"] and state["channel_id"] != self.storage.fav_channel_id:
            raise JobError(self._partial_notice(state, "精选频道已变化，不能续传。"))

    def partial_notice(self, job) -> str:
        try:
            state = _checkpoint(job)
            self._check_checkpoint(state)
        except JobError as e:
            return str(e)
        return self._partial_notice(state, "上次上传未完成。原频道和作品规格未变时，再次上传会从断点继续。")

    async def _publish(self, job, workdir: Path):
        requested = job["jm_id"]
        if self.db.pick(requested):
            await self._status(job, "已经上传过了", force=True)
            return
        previous = _checkpoint(job) or _checkpoint(self.db.failed_publish(requested))
        self._check_checkpoint(previous)
        if not previous:
            self._check_space()
        self._set_live(job, 0, "获取作品信息")
        await self._status(job, "获取作品信息", force=True)
        try:
            album = await self.album(requested, fresh=True)
        except Exception:
            self.request_update_check()
            raise
        jm_id = album["jm_id"]
        if previous and previous["sent"] and previous["jm_id"] != jm_id:
            raise JobError(self._partial_notice(previous, "所属作品已变化，不能续传。"))
        if self.db.pick(jm_id):
            await self._status(job, f"JM{jm_id} 已经上传过了", force=True)
            return
        bound = self.db.bind_publish(job["id"], jm_id)
        if not bound:
            await self._status(job, f"JM{jm_id} 已有上传任务", force=True)
            return
        job = bound
        state = _checkpoint(job)
        self._check_checkpoint(state)
        chapters = album["chapters"]
        try:
            details = [await self.jm.chapter(c["photo_id"], fresh=True) for c in chapters]
        except Exception:
            self.request_update_check()
            raise
        total = sum(len(d["pages"]) for d in details)
        digest = _spec_hash(self.cfg, jm_id, chapters, details)
        if state and state["sent"]:
            if state["spec_hash"] != digest or state["total_pages"] != total:
                raise JobError(self._partial_notice(state, "章节、图片或 PDF 设置已变化，不能续传。"))
        else:
            state = {"v": 1, "jm_id": jm_id, "channel_id": self.storage.fav_channel_id,
                     "spec_hash": digest, "total_pages": total, "sent": [], "sending": None}
        if not total:
            raise JobError("JM 上这本没有图片")
        self.db.upsert_album(album)
        for c, d in zip(chapters, details):
            self.db.set_chapter_pages(c["photo_id"], len(d["pages"]))

        first = state["sent"][-1]["last"] + 1 if state["sent"] else 1
        if first <= total:
            self.save_meta(jm_id)
            self._check_space()
            thumb = await self.ensure_cover(jm_id)
            with self.cache.lock(c["photo_id"] for c in chapters):
                pages = await self._fill_pages(job, details, first, total)
                spec = {"jm_id": jm_id, "out_dir": str(workdir / "pdf"), "title": album["title"],
                        "chapter_count": len(chapters),
                        "author": ", ".join(album["authors"]), "quality": self.cfg.pdf_quality,
                        "volume_bytes": self.cfg.pdf_volume_mb * 1024 * 1024, "min_free_bytes": MIN_FREE_BYTES,
                        "pages": pages, "start_page": first}
                while spec["start_page"] <= total:
                    await self._publish_volume(job, state, spec, workdir, thumb)
                    spec["start_page"] = state["sent"][-1]["last"] + 1

        # 最后一卷已发、写 picks 前重启时，只需补写记录。
        sent = state["sent"]
        msg_ids = [part["msg_id"] for part in sent]
        total_size = sum(part["size"] for part in sent)
        self.db.add_pick(jm_id, msg_ids, total_size, ",".join(part["sha256"] for part in sent),
                         job["user_id"], channel_id=state["channel_id"])
        self.save_meta(jm_id)
        link = self.storage.post_link(state["channel_id"], msg_ids[0])
        count = f"{len(sent)} 卷，" if len(sent) > 1 else ""
        await self._status(job, f"完成，PDF {count}{size_text(total_size)}", force=True,
                           buttons=[[Button.url("查看精选", link)]])

    async def _fill_pages(self, job, details, first, total):
        # 保留全书页码，已发部分既不读取也不下载。
        pages = [None] * (first - 1)
        before = 0
        for i, d in enumerate(details, 1):
            start = max(1, first - before)
            before += len(d["pages"])
            if start > len(d["pages"]):
                continue

            def progress(done, count):
                text = f"第 {i}/{len(details)} 章，准备图片 {done}/{count} 页"
                self._set_live(job, 0.6 * (before - count + done) / total, text)
                if time.monotonic() - self._last_status.get(job["id"], 0) >= STATUS_INTERVAL:
                    self._spawn(self._status(job, text))

            try:
                paths = await self.cache.fill(d["photo_id"], d, progress, check=self._check_space, start_page=start)
            except JobError:
                raise
            except Exception as e:
                if isinstance(e, OSError) and e.errno == errno.ENOSPC:
                    raise JobError("剩余磁盘空间不足，已停止补图") from e
                self.jm.forget_chapter(d["photo_id"])
                self.request_update_check()
                raise
            pages.extend([str(p), info["num"]] for p, info in zip(paths, d["pages"][start - 1:], strict=True))
        return pages

    async def _publish_volume(self, job, state, spec, workdir, thumb):
        jm_id, total = state["jm_id"], state["total_pages"]
        k, first = len(state["sent"]) + 1, spec["start_page"]
        text = f"生成 PDF 第 {k} 卷（从第 {first} 页开始）"
        self._set_live(job, 0.6 + 0.4 * (first - 1) / total, text)
        await self._status(job, text, force=True)
        self._check_space()
        spec["volume"] = k
        spec_path = workdir / "pdf.json"
        spec_path.write_text(json.dumps(spec, ensure_ascii=False))
        vol = json.loads(await self._run_module(["jmshelf.pdf", str(spec_path)], cwd=workdir, timeout=3600))
        if "bad_page" in vol:
            n = vol["bad_page"]
            await self.cache.discard_bad(Path(spec["pages"][n - 1][0]))
            raise RuntimeError(f"第 {n} 页原图损坏，重试时将重新下载")
        path = Path(vol["path"])
        last = vol["last"]
        if (vol["first"] != first or not first <= last <= total or vol["pages"] != last - first + 1
                or vol["finished"] != (last == total)):
            raise JobError("PDF 分卷页码异常，已停止上传")
        try:
            size = path.stat().st_size
            sha = await asyncio.to_thread(images.file_sha256, path)
            label = "" if first == 1 and vol["finished"] else f"卷 {k} · 第 {first}–{last} 页"
            detail = f"PDF · {spec['chapter_count']} 章 · {vol['pages']} 页 · {size_text(size)}"
            if label:
                detail += " · " + label
            span = (0.6 + 0.4 * (first - 1) / total, 0.6 + 0.4 * last / total)
            handle = await self.storage.upload(path, self._progress(job, label + " " if label else "", span))

            # 分块上传不会创建帖子。发帖前先记下待确认的卷，拿到消息 ID 后再一次性转入已发列表。
            part = {"first": first, "last": last, "pages": vol["pages"], "size": size, "sha256": sha}
            state["sending"] = part
            self.db.update_job(job["id"], progress_data=json.dumps(state))
            try:
                msg = await self.storage.send_uploaded(
                    self.storage.fav_channel, handle, self._caption(spec["title"], jm_id, detail),
                    _pdf_name(jm_id, spec["title"], label), thumb=thumb, buttons=self._read_button(f"a{jm_id}"))
                if not isinstance(msg.id, int) or msg.id <= 0:
                    raise ValueError("频道没有返回有效消息 ID")
                sent = [*state["sent"], dict(part, msg_id=msg.id)]
                self.db.update_job(job["id"], progress_data=json.dumps(dict(state, sent=sent, sending=None)))
            except Exception as e:
                reason = f"卷 {k}（第 {first}–{last} 页）发送结果未确认，暂停上传。"
                raise JobError(self._partial_notice(state, reason)) from e
            state.update(sent=sent, sending=None)
        finally:
            path.unlink(missing_ok=True)

    # ---- 删除精选 ----
    async def remove_pick(self, jm_id: int) -> tuple[int, list[str]]:
        """只在原频道删帖子。保留临时失败和还没处理的消息，供下次 /remove 继续。"""
        if jm_id in self._removing:
            raise JobError("正在删除这本的精选")
        pick = self.db.pick(jm_id)
        if not pick:
            return 0, []
        channel_id = pick["channel_id"] or self.storage.fav_channel_id
        msg_ids = [int(mid) for mid in pick["msg_ids"].split(",")]
        deleted, manual = 0, []
        self._removing.add(jm_id)
        try:
            for mid in msg_ids:
                if channel_id != self.storage.fav_channel_id:
                    manual.append(self.storage.post_link(channel_id, mid))
                    continue
                try:
                    await self.storage.delete(self.storage.fav_channel, [mid])
                    deleted += 1
                except MessageDeleteForbiddenError:
                    manual.append(self.storage.post_link(channel_id, mid))
        finally:
            self._removing.discard(jm_id)
            processed = deleted + len(manual)
            self.db.trim_pick(pick, processed, channel_id)
            self.save_meta(jm_id)
            if manual and processed < len(msg_ids):
                # 后续请求失败，调用方拿不到返回值。单独告知已经划归手动处理的帖子。
                text = f"JM{jm_id} 删除中断，请重试 /remove。以下帖子需手动删除：\n" + "\n".join(manual)
                try:
                    for part, _ in utils.split_text(text, []):
                        await self.client.send_message(self.cfg.owner_id, part, link_preview=False)
                except Exception:
                    log.warning("手动删除通知失败：%s", text, exc_info=True)
        return deleted, manual

    # ---- JM 收藏夹同步 ----
    async def jm_sync(self, user_id: int, data: dict | None = None) -> dict:
        """把 JM 收藏夹镜像成本地收藏夹；新出现的作品在后台补元数据和封面。"""
        if data is None:
            data = await self.jm.favorites(self.cfg.jm_username, self.cfg.jm_password)
        plan = sync.apply(self.db, user_id, data)
        for jm_id in plan["new"]:
            self.remember(jm_id)
        for jm_id in plan["changed"]:
            self.save_meta(jm_id)
        self.db.set_meta("jmsync_at", str(int(time.time())))
        return plan

    async def _sync_loop(self):
        while True:
            await asyncio.sleep(600)
            if self.db.get_meta("jmsync_auto") != "1" or not self.cfg.jm_username:
                continue
            if time.time() - int(self.db.get_meta("jmsync_at", "0")) < SYNC_INTERVAL:
                continue
            try:
                plan = await self.jm_sync(self.cfg.owner_id)
                log.info("JM 收藏夹自动同步：%s", sync.summary_counts(plan))
            except Exception as e:
                log.exception("JM 收藏夹自动同步失败")
                self.db.set_meta("jmsync_at", str(int(time.time())))
                try:
                    await self.client.send_message(self.cfg.owner_id, f"JM 收藏夹自动同步失败：{clip(str(e), 200)}")
                except Exception:
                    pass
