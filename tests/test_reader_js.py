import shutil
import subprocess
from pathlib import Path

import pytest


@pytest.mark.skipif(shutil.which("node") is None, reason="没有 node")
def test_reader_js():
    script = Path(__file__).with_name("reader.test.js")
    subprocess.run(["node", "--test", str(script)], check=True, timeout=30)
