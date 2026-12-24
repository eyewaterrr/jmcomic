"""JM 图片还原和文件工具。

JM 的图片按行切成若干条后倒序排列（“打乱”）。切几条由 jmcomic 的 JmImageTool.get_num_by_detail 算出，
随章节信息一起发给阅读页。正常阅读只检查图片头，刷新坏页和合成 PDF 时才解码。
服务器只在生成精选 PDF 时用这里的 descramble 还原。两边的算法和 jmcomic 的 decode_and_save 逐行一致。
"""
import hashlib
from contextlib import contextmanager
from pathlib import Path

from PIL import Image

IMAGE_EXT = {".webp", ".jpg", ".jpeg", ".png", ".gif"}
MAX_PIXELS = 64_000_000
FORMATS = ("WEBP", "JPEG", "PNG", "GIF")
IMAGE_ERRORS = (OSError, ValueError, SyntaxError, EOFError, Image.DecompressionBombError)


@contextmanager
def open_page(fp, *, decode=False):
    """检查格式、尺寸和文件是否截断。正常阅读不展开像素。"""
    with Image.open(fp, formats=FORMATS) as im:
        if min(im.size) <= 0 or im.width * im.height > MAX_PIXELS:
            raise ValueError(f"图片尺寸异常：{im.width}×{im.height}")
        pos = fp.tell()
        if im.format == "WEBP":
            fp.seek(4)
            length = int.from_bytes(fp.read(4), "little") + 8
            if fp.seek(0, 2) < length:
                raise ValueError("WebP 数据不完整")
        else:
            end = {"JPEG": b"\xff\xd9", "PNG": b"IEND\xaeB\x60\x82", "GIF": b";"}[im.format]
            # 有些扫图在结束标记后带少量对齐填充。
            size = fp.seek(0, 2)
            fp.seek(max(0, size - 64))
            if not fp.read(64).rstrip(b"\x00\r\n\t ").endswith(end):
                raise ValueError("图片结尾不完整")
        fp.seek(pos)
        if decode:
            im.load()
        yield im


def strips(height: int, num: int) -> list[tuple[int, int, int]]:
    """[(源 y, 目标 y, 高度), ...]：原图从下往上切成 num 条，依次从上往下摆。num 为 0 表示没打乱。"""
    if not num:
        return [(0, 0, height)]
    move, over = divmod(height, num)
    out = []
    for i in range(num):
        size, sy, dy = move, height - move * (i + 1) - over, move * i
        if i == 0:
            size += over
        else:
            dy += over
        out.append((sy, dy, size))
    return out


def descramble(img: Image.Image, num: int) -> Image.Image:
    if not num:
        return img
    width, height = img.size
    out = Image.new("RGB", (width, height))
    for sy, dy, size in strips(height, num):
        out.paste(img.crop((0, sy, width, sy + size)), (0, dy))
    return out


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()
