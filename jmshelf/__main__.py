"""启动服务：python -m jmshelf

运维用的子命令（服务运行时也能用）：
    python -m jmshelf enqueue publish <JM号>...       上传精选（跳过已上传和已在队列的），由服务里的队列执行
    python -m jmshelf export-meta                      只新增或更新库中作品的元数据 JSON
    python -m jmshelf export-meta --prune              导出后删除库中没有的 JM<号>.json
    python -m jmshelf restore-meta <目录>               用元数据 JSON 恢复数据库（先停服务）
"""
import asyncio
import logging
import shutil
import signal
import sys
import threading
from contextlib import AsyncExitStack, asynccontextmanager, closing
from pathlib import Path

import uvicorn
from telethon import TelegramClient

from . import config, meta
from .bot import Bot
from .cache import DimsRecorder, PageCache
from .db import DB
from .jm import JM
from .jobs import Worker
from .tg import Storage
from .web import create_app

log = logging.getLogger("jmshelf")
META_VERSION = "2"


def prepare(cfg) -> DB:
    """打开数据库（需要时自动迁移到 v3），按需导出元数据，删掉 v1.1 的旧页面缓存。"""
    cfg.data_dir.mkdir(parents=True, exist_ok=True)
    db = DB(cfg.db_path)
    db.ensure_owner(cfg.owner_id)
    has_meta = any(path.is_file() for path in meta.meta_dir(cfg.data_dir).glob("JM*.json"))
    if has_meta and db.conn.execute("SELECT 1 FROM albums LIMIT 1").fetchone() is None:
        log.warning("数据库为空，但检测到现存元数据文件。为保护现场已跳过自动导出，迁移或恢复请停服后运行 restore-meta %s",
                    meta.meta_dir(cfg.data_dir))
    elif db.get_meta("meta_version") != META_VERSION or not has_meta:
        log.info("已导出 %s 本作品的元数据", meta.export_all(db, cfg.data_dir, prune=False))
        db.set_meta("meta_version", META_VERSION)
    if cfg.cache_dir.is_dir():
        # v1.1 的页面缓存是 cache/<章节ID>/，存的是从频道读回的 WebP，v3 用不上
        old = [d for d in cfg.cache_dir.iterdir() if d.is_dir() and d.name.isdigit()]
        for d in old:
            shutil.rmtree(d, ignore_errors=True)
        if old:
            log.info("已删除 v1.1 的旧页面缓存 %s 个目录", len(old))
    return db


async def serve(cfg):
    # 按注册的逆序收尾。启动中途失败，或某一步清理报错时，其余资源也能释放。
    async with AsyncExitStack() as cleanup:
        db = prepare(cfg)
        cleanup.callback(db.close)
        client = TelegramClient(str(cfg.session_path), cfg.api_id, cfg.api_hash,
                                use_ipv6=False, flood_sleep_threshold=120)
        cleanup.push_async_callback(client.disconnect)
        await client.start(bot_token=cfg.bot_token)
        me = await client.get_me()
        if not getattr(me, "bot", False) or str(me.id) != cfg.bot_token.partition(":")[0]:
            raise RuntimeError("bot.session 登录的账号不是 TG_BOT_TOKEN 指定的 Bot，请检查会话文件和配置")
        log.info("Bot @%s 已登录，DC%s", me.username, client.session.dc_id)

        storage = Storage(client, cfg.fav_channel_id)
        await storage.init()
        jm = JM()
        cleanup.callback(jm.close)
        dims = DimsRecorder(db)
        cleanup.callback(dims.flush)
        cache = PageCache(cfg.page_dir, jm, cfg.cache_mb * 1024 * 1024, cfg.cache_days, cfg.read_ahead,
                          cfg.image_threads, on_dims=dims)
        cleanup.callback(cache.close)
        worker = Worker(cfg, db, jm, storage, client, me.username, cache)
        bot = Bot(client, cfg, db, jm, worker, storage)
        bot.register()
        try:
            await bot.setup_menu()
        except Exception:
            log.warning("设置 Bot 菜单失败", exc_info=True)

        stopping = failed = False

        def core_done(task):
            nonlocal failed
            if stopping or server.should_exit:
                return
            failed = server.should_exit = True
            if task.cancelled():
                log.error("核心任务 %s 意外被取消", task.get_name())
            else:
                log.error("核心任务 %s 意外结束", task.get_name(), exc_info=task.exception())

        async def stop_tasks(tasks):
            nonlocal stopping
            stopping = True
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

        @asynccontextmanager
        async def lifespan(app):
            tasks = []
            cleanup.push_async_callback(stop_tasks, tasks)
            try:
                for name, run in (("worker", worker.run), ("telegram", client.run_until_disconnected),
                                  ("cache-cleanup", cache.cleanup_loop), ("dims", dims.loop)):
                    task = asyncio.create_task(run(), name=name)
                    tasks.append(task)
                    if name in ("worker", "telegram"):
                        task.add_done_callback(core_done)
                yield
            finally:
                await cleanup.aclose()

        app = create_app(cfg, db, worker, cache, dims, lifespan=lifespan)
        server = uvicorn.Server(uvicorn.Config(app, host=cfg.http_host, port=cfg.http_port,
                                               log_level="warning", proxy_headers=True, lifespan="on",
                                               timeout_graceful_shutdown=20))
        log.info("阅读页监听 %s:%s；缓存上限 %sMB，%s 天没打开的章节删除，预读 %s 页",
                 cfg.http_host, cfg.http_port, cfg.cache_mb, cfg.cache_days, cfg.read_ahead)
        # Uvicorn 收尾后会向原处理器重发 SIGTERM。默认动作会在检查 shutdown_failed 前终止进程。
        def on_term(signum, frame):
            server.should_exit = True

        default_term = (threading.current_thread() is threading.main_thread()
                        and signal.getsignal(signal.SIGTERM) == signal.SIG_DFL)
        if default_term:
            signal.signal(signal.SIGTERM, on_term)
        try:
            await server.serve()
        finally:
            if default_term:
                signal.signal(signal.SIGTERM, signal.SIG_DFL)
        if failed or server.lifespan.shutdown_failed:
            raise SystemExit(1)


def enqueue_publish(cfg, jm_ids: list[int]):
    with closing(DB(cfg.db_path)) as db:
        todo, skipped = [], []
        for jm_id in dict.fromkeys(db.resolve_jm_id(i) for i in jm_ids):
            if db.pick(jm_id):
                skipped.append(jm_id)
                continue
            _, created = db.add_job("publish", jm_id, cfg.owner_id, cfg.owner_id)
            (todo if created else skipped).append(jm_id)
        print(f"新建 {len(todo)} 个上传精选任务 {todo}；跳过 {len(skipped)} 本（已上传或已在队列）{skipped}")


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("telethon").setLevel(logging.WARNING)
    cfg = config.load()
    args = sys.argv[1:]
    if args[:2] == ["enqueue", "publish"] and len(args) >= 3 and all(a.isdigit() for a in args[2:]):
        enqueue_publish(cfg, [int(a) for a in args[2:]])
    elif args in (["export-meta"], ["export-meta", "--prune"]):
        with closing(DB(cfg.db_path)) as db:
            count = meta.export_all(db, cfg.data_dir, prune="--prune" in args)
            print(f"已导出 {count} 本，目录 {meta.meta_dir(cfg.data_dir)}")
    elif args[:1] == ["restore-meta"] and len(args) == 2:
        with closing(DB(cfg.db_path)) as db:
            db.ensure_owner(cfg.owner_id)
            count = meta.restore_all(db, Path(args[1]))
            if count:
                db.set_meta("meta_version", "")  # 下次启动时把旧格式 JSON 更新为当前版本
            print(f"已恢复 {count} 本")
    elif not args:
        asyncio.run(serve(cfg))
    else:
        print(__doc__)
        sys.exit(2)


if __name__ == "__main__":
    main()
