import asyncio
import errno
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from telethon.errors import MessageDeleteForbiddenError

from jmshelf import jobs, pdf, ui
from jmshelf.bot import Bot
from jmshelf.jobs import JobError


def enqueue(worker, jm_id=100):
    job_id, created = worker.db.add_job("publish", jm_id, 42, None)
    assert created
    return job_id


def checkpoint(worker, job_id):
    return json.loads(worker.db.job(job_id)["progress_data"])


@pytest.fixture
def volumes(worker):
    """用真实的单卷生成器，每页封一卷，记下各次生成的起始页。"""
    starts = []

    async def generate(args, cwd, timeout):
        spec = json.loads(Path(args[1]).read_text())
        assert not list(Path(spec["out_dir"]).glob("*.pdf"))
        assert spec["min_free_bytes"] == jobs.MIN_FREE_BYTES
        assert spec["volume"] == spec["start_page"]
        starts.append(spec["start_page"])
        return json.dumps(pdf.build_volume(dict(spec, volume_bytes=1)))

    worker._run_module = generate
    return starts


def test_submit_persists_before_notice_and_falls_back_after_failure(worker, caplog):
    async def fail(*args, **kwargs):
        assert worker.db.active_job("publish", 100)
        raise OSError("断网")

    worker.client.send_message.side_effect = fail

    async def run():
        status, job_id = await worker.submit("publish", 100, 42)
        assert status == "created" and worker._wake.is_set()
        job = worker.db.job(job_id)
        assert job["msg_id"] is None and job["status"] == "queued"
        worker.client.send_message.side_effect = None
        await worker._status(job, "开始上传")
        assert worker.db.job(job_id)["msg_id"] == 500

    asyncio.run(run())
    assert "发送通知失败" in caplog.text


def test_single_volume_real_pdf_process_and_redirect(worker):
    worker.jm._album.return_value["title"] = "超长标题" * 100
    job_id = enqueue(worker, 101)
    asyncio.run(worker._process(worker.db.job(job_id)))
    job = worker.db.job(job_id)
    assert job["status"] == "done" and job["jm_id"] == 100
    pick = worker.db.pick(100)
    assert pick["channel_id"] == -100111 and pick["msg_ids"] == "11"
    assert worker.db.pick(101) is None and worker.db.chapter(101)["page_count"] == 2
    assert (worker.cfg.data_dir / "meta/JM100.json").exists()
    assert not (worker.cfg.data_dir / "meta/JM101.json").exists()
    assert worker.client.upload_file.await_count == 1
    sent = worker.client.send_file.await_args.kwargs
    name = sent["attributes"][0].file_name
    assert len(name.encode()) <= 240 and name.startswith("[JM100] ") and name.endswith(".pdf")
    assert "卷" not in name and "卷" not in sent["caption"]
    assert not (worker.cfg.work_dir / f"job{job_id}").exists()


@pytest.mark.parametrize("conflict", ["pick", "job"])
def test_redirect_does_not_publish_twice(worker, conflict):
    job_id = enqueue(worker, 101)
    if conflict == "pick":
        worker.db.add_pick(100, [8], 3, "sha", 42)
    else:
        enqueue(worker)
    asyncio.run(worker._process(worker.db.job(job_id)))
    assert worker.db.job(job_id)["status"] == "done"
    worker.client.upload_file.assert_not_awaited()
    worker.jm._chapter.assert_not_called()


def test_retry_from_second_volume_skips_first_page_and_ignores_cdn_change(worker, volumes):
    worker.jm._album.return_value["title"] = "中文𠀀" * 100
    worker.client.upload_file.side_effect = ["u1", OSError("上传失败"), "u2", "u3"]
    job_id = enqueue(worker)

    async def run():
        await worker._process(worker.db.job(job_id))
        assert worker.db.job(job_id)["status"] == "queued" and not worker.db.pick(100)
        state = checkpoint(worker, job_id)
        assert state["jm_id"] == 100 and state["channel_id"] == -100111 and state["total_pages"] == 3
        assert state["sending"] is None and [s["msg_id"] for s in state["sent"]] == [11]
        worker.cache.path(101, 1, ".png").unlink()
        orig = worker.jm._chapter.side_effect

        def new_cdn(pid):
            ch = orig(pid)
            for p in ch["pages"]:
                p["url"] = p["url"].replace("img.test", "img2.test").replace("ts=1", "ts=2")
            return ch

        worker.jm._chapter.side_effect = new_cdn
        worker.jm.image_bytes.reset_mock()
        await worker._process(worker.db.job(job_id))

    asyncio.run(run())
    assert volumes == [1, 2, 2, 3]
    worker.jm.image_bytes.assert_not_called()
    assert worker.db.job(job_id)["status"] == "done"
    parts = checkpoint(worker, job_id)["sent"]
    assert [s["last"] for s in parts] == [1, 2, 3]
    pick = worker.db.pick(100)
    assert pick["msg_ids"] == "11,12,13" and pick["file_size"] == sum(s["size"] for s in parts)
    assert pick["sha256"].split(",") == [s["sha256"] for s in parts]
    assert worker.client.send_file.await_count == 3
    for i, call in enumerate(worker.client.send_file.await_args_list, 1):
        name = call.kwargs["attributes"][0].file_name
        label = f"卷 {i} · 第 {i}–{i} 页"
        assert name.endswith(label + ".pdf") and label in call.kwargs["caption"]
        assert len(name.encode()) <= 240 and "�" not in name


def test_restart_after_final_message_only_writes_pick(worker, volumes, monkeypatch):
    job_id = enqueue(worker)
    add_pick = worker.db.add_pick

    def interrupt(*args, **kwargs):
        raise asyncio.CancelledError

    async def run():
        monkeypatch.setattr(worker.db, "add_pick", interrupt)
        with pytest.raises(asyncio.CancelledError):
            await worker._process(worker.db.job(job_id))
        assert len(checkpoint(worker, job_id)["sent"]) == 3 and worker.db.pick(100) is None
        monkeypatch.setattr(worker.db, "add_pick", add_pick)
        worker.db.requeue_running()
        await worker._process(worker.db.next_job())

    asyncio.run(run())
    assert worker.db.pick(100)["msg_ids"] == "11,12,13" and volumes == [1, 2, 3]
    assert worker.client.send_file.await_count == worker.client.upload_file.await_count == 3
    assert worker.ensure_cover.await_count == 1


@pytest.mark.parametrize("when", ["cancel", "timeout", "invalid_id", "after_send"])
def test_unconfirmed_message_blocks_retry_until_owner_clears(worker, volumes, when, monkeypatch):
    job_id = enqueue(worker)

    async def send(*args, **kwargs):
        state = checkpoint(worker, job_id)
        assert state["sending"]["first"] == len(state["sent"]) + 1
        if state["sent"]:
            if when == "cancel":
                raise asyncio.CancelledError
            if when == "timeout":
                raise TimeoutError
            if when == "invalid_id":
                return SimpleNamespace(id=0)
        return SimpleNamespace(id=11 + len(state["sent"]))

    worker.client.send_file.side_effect = send
    update_job = worker.db.update_job

    def update(job_id, **kwargs):
        if when == "after_send" and "progress_data" in kwargs and len(json.loads(kwargs["progress_data"])["sent"]) == 2:
            raise OSError("发帖成功，写入失败")
        update_job(job_id, **kwargs)

    monkeypatch.setattr(worker.db, "update_job", update)

    async def run():
        if when == "cancel":
            with pytest.raises(asyncio.CancelledError):
                await worker._process(worker.db.job(job_id))
            worker.db.requeue_running()
        await worker._process(worker.db.job(job_id))
        job = worker.db.job(job_id)
        assert job["status"] == "failed" and "第 2–2 页" in job["error"]
        assert "未确认" in job["error"] and "https://t.me/c/111/11" in job["error"]
        assert checkpoint(worker, job_id)["sending"]["first"] == 2
        with pytest.raises(JobError, match="/remove"):
            await worker.publish(42, 100)
        assert worker.client.send_file.await_count == 2 and volumes == [1, 2]
        assert not worker.db.pick(100)

        bot = Bot(worker.client, worker.cfg, worker.db, worker.jm, worker, worker.storage)
        event = AsyncMock(sender_id=42, raw_text="/remove JM100")
        await bot.on_message(event)
        assert "手动" in event.respond.await_args.args[0]
        event.data = event.respond.await_args.kwargs["buttons"][0][0].type.data
        assert event.data.startswith(b"rmc:100:") and len(event.data) <= 64
        worker.db.add_user(43)
        event.sender_id = 43
        await bot.on_callback(event)
        assert worker.db.failed_publish(100)
        event.sender_id = 42
        await bot.on_callback(event)
        assert not worker.db.failed_publish(100)
        worker.client.delete_messages.assert_not_awaited()
        assert await worker.publish(42, 100) == "created"

    asyncio.run(run())


@pytest.mark.parametrize("change", ["channel", "quality", "volume", "num", "path", "order"])
def test_changed_spec_or_channel_preserves_partial_links(worker, volumes, change):
    job_id = enqueue(worker)
    worker.client.upload_file.side_effect = ["u1", OSError("断网")]

    async def run():
        await worker._process(worker.db.job(job_id))
        if change == "channel":
            worker.storage.fav_channel_id = -100222
        elif change == "quality":
            worker.cfg.pdf_quality -= 1
        elif change == "volume":
            worker.cfg.pdf_volume_mb += 1
        elif change == "order":
            worker.jm._album.return_value["chapters"].reverse()
        else:
            orig = worker.jm._chapter.side_effect

            def changed(pid):
                ch = orig(pid)
                if change == "num":
                    ch["pages"][0]["num"] = 4
                else:
                    ch["pages"][0]["url"] = "/replaced.png"
                return ch

            worker.jm._chapter.side_effect = changed
        await worker._process(worker.db.job(job_id))

    asyncio.run(run())
    job = worker.db.job(job_id)
    assert job["status"] == "failed" and "变化" in job["error"]
    assert "https://t.me/c/111/11" in job["error"]
    assert volumes == [1, 2] and worker.client.send_file.await_count == 1
    assert not worker.db.pick(100)


def test_new_job_adopts_confirmed_partial_checkpoint(worker, volumes, monkeypatch):
    monkeypatch.setattr(jobs, "MAX_ATTEMPTS", 1)
    job_id = enqueue(worker)
    worker.client.upload_file.side_effect = ["u1", OSError("断网"), "u2", "u3"]

    async def run():
        await worker._process(worker.db.job(job_id))
        assert worker.db.failed_publish(100)
        assert await worker.publish(42, 100) == "created"
        await worker._process(worker.db.next_job())

    asyncio.run(run())
    assert volumes == [1, 2, 2, 3] and not worker.db.failed_publish(100)
    assert worker.db.pick(100)["msg_ids"] == "11,12,13"


def test_disk_falls_below_watermark_before_next_volume(worker, volumes, monkeypatch):
    job_id = enqueue(worker)

    def usage(path):
        return SimpleNamespace(free=0 if worker.client.send_file.await_count else 2**35)

    monkeypatch.setattr(jobs.shutil, "disk_usage", usage)
    asyncio.run(worker._process(worker.db.job(job_id)))
    assert "磁盘" in worker.db.job(job_id)["error"] and volumes == [1]
    assert worker.db.failed_publish(100) and not worker.db.pick(100)
    assert not (worker.cfg.data_dir / "update-request").exists()


def test_disk_full_during_fill_removes_partial_page_and_stops(worker, volumes, monkeypatch):
    job_id = enqueue(worker)
    write = Path.write_bytes

    def disk_full(path, data):
        write(path, data[:5])
        raise OSError(errno.ENOSPC, "磁盘已满")

    monkeypatch.setattr(Path, "write_bytes", disk_full)
    asyncio.run(worker._process(worker.db.job(job_id)))
    job = worker.db.job(job_id)
    assert job["status"] == "failed" and "停止补图" in job["error"]
    assert not volumes and not list(worker.cfg.cache_dir.rglob("*.tmp"))
    assert not (worker.cfg.data_dir / "update-request").exists()
    worker.client.upload_file.assert_not_awaited()


def test_background_album_redirect_repairs_early_favorite(worker):
    async def run():
        await worker.favorite(42, 101)
        assert worker.db.is_favorited(42, 101)
        worker.ensure_cover.side_effect = asyncio.CancelledError
        with pytest.raises(asyncio.CancelledError):
            await worker._meta_loop()

    asyncio.run(run())
    worker.ensure_cover.assert_awaited_once_with(100)
    assert worker.db.is_favorited(42, 100) and not worker.db.is_favorited(42, 101)
    saved = json.loads((worker.cfg.data_dir / "meta/JM100.json").read_text())
    assert saved["title"] == "作品" and saved["folders"]["42"][0]["default"]


def test_remove_old_channel_never_touches_current_channel(worker):
    worker.db.ensure_album_stub(100)
    worker.db.add_pick(100, [7, 8], 10, "a,b", 42, channel_id=-100999)
    assert ui.pick_link(worker.storage, worker.db.pick(100)) == "https://t.me/c/999/7"
    deleted, manual = asyncio.run(worker.remove_pick(100))
    assert deleted == 0 and manual == ["https://t.me/c/999/7", "https://t.me/c/999/8"]
    worker.client.delete_messages.assert_not_awaited()
    assert not worker.db.pick(100)
    assert json.loads((worker.cfg.data_dir / "meta/JM100.json").read_text())["pick"] is None


def test_delete_network_error_persists_remaining_ids_and_retry(worker):
    worker.db.ensure_album_stub(100)
    worker.db.add_pick(100, [7, 8, 9], 10, "a,b,c", 42)
    assert ui.pick_link(worker.storage, worker.db.pick(100)) == "https://t.me/c/111/7"
    calls = []

    async def delete(channel, ids):
        assert worker.db.pick(100) is not None
        calls.append(ids[0])
        if len(calls) == 2:
            raise TimeoutError
        if ids == [9]:
            raise MessageDeleteForbiddenError(None)

    worker.client.delete_messages.side_effect = delete
    with pytest.raises(TimeoutError):
        asyncio.run(worker.remove_pick(100))
    pick = worker.db.pick(100)
    assert pick["msg_ids"] == "8,9" and pick["sha256"] == "b,c"
    saved = json.loads((worker.cfg.data_dir / "meta/JM100.json").read_text())["pick"]
    assert saved["msg_ids"] == [8, 9]
    assert asyncio.run(worker.remove_pick(100)) == (1, ["https://t.me/c/111/9"])
    assert calls == [7, 8, 8, 9] and worker.db.pick(100) is None


def test_forbidden_then_timeout_preserves_manual_link_and_original_channel(worker):
    worker.db.ensure_album_stub(100)
    worker.db.add_pick(100, [7, 8, 9], 10, "a,b,c", 42)
    worker.client.delete_messages.side_effect = [MessageDeleteForbiddenError(None), TimeoutError()]
    with pytest.raises(TimeoutError):
        asyncio.run(worker.remove_pick(100))
    notice = worker.client.send_message.await_args.args
    assert notice[0] == 42 and "https://t.me/c/111/7" in notice[1]
    pick = worker.db.pick(100)
    assert pick["msg_ids"] == "8,9" and pick["channel_id"] == -100111
    worker.storage.fav_channel_id = -100222
    assert asyncio.run(worker.remove_pick(100)) == (0, ["https://t.me/c/111/8", "https://t.me/c/111/9"])
    assert worker.client.delete_messages.await_count == 2


def test_remove_does_not_trim_replacement_while_waiting_for_telegram(worker):
    worker.db.ensure_album_stub(100)
    worker.db.add_pick(100, [7], 10, "a", 42)

    async def replace(channel, ids):
        with pytest.raises(JobError, match="正在删除"):
            await worker.remove_pick(100)
        worker.db.add_pick(100, [8], 10, "b", 42)

    worker.client.delete_messages.side_effect = replace
    assert asyncio.run(worker.remove_pick(100)) == (1, [])
    assert worker.db.pick(100)["msg_ids"] == "8"
    saved = json.loads((worker.cfg.data_dir / "meta/JM100.json").read_text())
    assert saved["pick"]["msg_ids"] == [8]


def test_pdf_reports_broken_cached_pixels_and_retry_only_refills_that_page(worker, damaged_png):
    worker.cache.touch(101)
    broken = worker.cache.path(101, 1, ".png")
    broken.write_bytes(damaged_png)
    job_id = enqueue(worker)

    async def run():
        await worker._process(worker.db.job(job_id))
        job = worker.db.job(job_id)
        assert job["status"] == "queued" and "第 1 页原图损坏" in job["error"]
        assert not broken.exists() and 101 not in worker.jm._chapters
        assert worker.cache.path(101, 2, ".png").exists()
        worker.client.upload_file.assert_not_awaited()
        worker.jm.image_bytes.reset_mock()
        await worker._process(job)

    asyncio.run(run())
    assert worker.db.job(job_id)["status"] == "done" and worker.db.pick(100)
    worker.jm.image_bytes.assert_called_once_with("https://img.test/101/0.png?ts=1")
    assert broken.read_bytes() == worker.jm.image_bytes.return_value
