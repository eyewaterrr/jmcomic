import errno
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

from jmshelf import pdf


@pytest.fixture
def spec(tmp_path):
    src = tmp_path / "p.png"
    Image.new("RGB", (120, 180)).save(src)
    return {"out_dir": str(tmp_path), "title": "作品" * 300, "author": "测试", "jm_id": 10,
            "quality": 85, "volume_bytes": 1, "pages": [[str(src), 0]] * 3, "min_free_bytes": 100}


def test_one_volume_at_a_time_and_clean_jpegs(spec, tmp_path):
    spec["pages"][0] = None  # 续传不再访问第一页
    vol = pdf.build_volume(dict(spec, start_page=2, volume=2))
    assert vol == {"path": str(tmp_path / "vol-0002.pdf"), "first": 2, "last": 2, "pages": 1, "finished": False}
    assert Path(vol["path"]).read_bytes().startswith(b"%PDF")
    assert not (tmp_path / "jpg").exists() and len(list(tmp_path.glob("*.pdf"))) == 1
    assert pdf.build_volume(dict(spec, start_page=3, volume=3))["finished"]


@pytest.mark.parametrize("free", [[10**6, 1], [10**6, 10**6, 10**6, 101]])
def test_disk_watermark_during_decode_or_before_convert(spec, tmp_path, monkeypatch, free):
    space = iter(free)
    monkeypatch.setattr(pdf.shutil, "disk_usage", lambda path: SimpleNamespace(free=next(space)))
    with pytest.raises(OSError) as e:
        pdf.build_volume(dict(spec, volume_bytes=10**6))
    assert e.value.errno == errno.ENOSPC
    assert not list(tmp_path.glob("*.pdf")) and not (tmp_path / "jpg").exists()


def test_convert_failure_cleans_partial_files(spec, tmp_path, monkeypatch):
    def fail(*args, **kwargs):
        kwargs["outputstream"].write(b"partial")
        raise RuntimeError("封装失败")

    monkeypatch.setattr(pdf.img2pdf, "convert", fail)
    with pytest.raises(RuntimeError):
        pdf.build_volume(spec)
    assert not list(tmp_path.glob("*.pdf")) and not (tmp_path / "jpg").exists()
