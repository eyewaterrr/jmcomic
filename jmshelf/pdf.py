"""每次只合成一卷 PDF：python -m jmshelf.pdf <任务描述.json>

从 start_page（从 1 起）逐页还原缓存原图，直接存成 JPEG，再用 img2pdf 原样封装。
img2pdf 会把整卷图片放在内存里，按体积分卷控制峰值内存。子进程以较低优先级运行。
"""
import errno
import json
import os
import shutil
import sys
from pathlib import Path

import img2pdf

from . import images


def build_volume(spec: dict) -> dict:
    pages = spec["pages"]
    first = spec.get("start_page", 1)
    volume = spec.get("volume", 1)
    if not 1 <= first <= len(pages):
        raise ValueError("PDF 起始页超出范围")
    out_dir = Path(spec["out_dir"])
    target = out_dir / f"vol-{volume:04d}.pdf"
    jpg_dir = out_dir / "jpg"
    jpg_dir.mkdir(parents=True)

    def check(extra=0):
        if shutil.disk_usage(out_dir).free < spec.get("min_free_bytes", 0) + extra:
            raise OSError(errno.ENOSPC, "剩余磁盘空间不足，停止生成 PDF")

    files, size = [], 0
    try:
        for n in range(first, len(pages) + 1):
            check()
            path, num = pages[n - 1]
            jpg = jpg_dir / f"{n:06d}.jpg"
            try:
                with open(path, "rb") as fp, images.open_page(fp, decode=True) as im:
                    page = im.convert("RGB")
            except images.IMAGE_ERRORS as e:
                if isinstance(e, OSError) and e.errno is not None:
                    raise
                return {"bad_page": n}  # 主进程核对缓存后只重取这一页
            images.descramble(page, num).save(jpg, "JPEG", quality=spec["quality"], optimize=True)
            del page
            files.append(str(jpg))
            size += jpg.stat().st_size
            if size >= spec["volume_bytes"]:
                break

        last = first + len(files) - 1
        check(size)  # 封装时临时 JPEG 和 PDF 会同时占用磁盘
        with target.open("wb") as f:
            img2pdf.convert(files, outputstream=f, title=spec["title"], author=spec["author"],
                            subject=f"jm={spec['jm_id']} vol={volume} pages={first}-{last}",
                            creator="jmshelf", producer="img2pdf")
        check()
        return {"path": str(target), "first": first, "last": last, "pages": len(files), "finished": last == len(pages)}
    except Exception:
        target.unlink(missing_ok=True)
        raise
    finally:
        shutil.rmtree(jpg_dir, ignore_errors=True)


def main():
    try:
        os.nice(10)
    except OSError:
        pass
    spec = json.loads(Path(sys.argv[1]).read_text())
    try:
        print(json.dumps(build_volume(spec)))
    except OSError as e:
        if e.errno != errno.ENOSPC:
            raise
        print(e, file=sys.stderr)
        sys.exit(errno.ENOSPC)


if __name__ == "__main__":
    main()
