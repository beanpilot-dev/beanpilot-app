"""Exercise release tooling offline. The Docker and network paths stay disabled."""

import hashlib
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import smoke


class ReleaseCleanup(unittest.TestCase):
    def test_termination_closes_project_and_removes_private_workspace(self):
        calls = []

        def docker(command, *, cwd, **kwargs):
            self.assertTrue(kwargs["start_new_session"])
            calls.append((cwd, command))
            proc = MagicMock()
            child = proc.__enter__.return_value
            child.pid = 123
            child.returncode = 0

            def wait(data=None, *, timeout):
                if command[6] == "run" and data is not None:
                    signal.raise_signal(signal.SIGTERM)
                return "", ""

            child.communicate.side_effect = wait
            return proc

        previous = signal.getsignal(signal.SIGTERM)
        self.addCleanup(signal.signal, signal.SIGTERM, previous)
        with (
            patch.object(sys, "argv", ["smoke.py", __file__]),
            patch.object(os, "getuid", return_value=1000),
            patch.object(os, "getgid", return_value=1000),
            patch.object(smoke.socket, "socket") as sock,
            patch.object(smoke.subprocess, "Popen", side_effect=docker),
            patch.object(os, "killpg") as stop_group,
            self.assertRaises(SystemExit) as error,
        ):
            sock.return_value.__enter__.return_value.getsockname.return_value = ("", 5298)
            smoke.main()
        self.assertEqual(error.exception.code, 143)
        stop_group.assert_called_once_with(123, signal.SIGTERM)
        (folder, start), (other, stop) = calls
        self.assertEqual(folder, other)
        self.assertFalse(folder.exists())
        self.assertTrue(start[3].startswith("bp-test-"))
        self.assertEqual(stop, (*start[:6], "down", "--volumes"))

    def test_core_checkout_keeps_artifacts_and_cleans_failed_fetch(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        repo = root / "source"
        repo.mkdir()
        scratch = root / "scratch"
        scratch.mkdir()
        env = dict(
            PATH=os.environ["PATH"], HOME=str(root), TMPDIR=str(scratch),
            GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file",
            GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0=f"url.{repo.as_uri()}.insteadOf",
            GIT_CONFIG_VALUE_0="https://github.com/beanpilot-dev/bean-agent-core.git",
        )

        def git(*args):
            return subprocess.check_output(
                ["git", "-C", repo, *args], env=env, text=True, stderr=subprocess.PIPE
            ).strip()

        git("init", "-b", "main")
        for name in ("Dockerfile", "pyproject.toml", "uv.lock", "src", "LICENSE"):
            (repo / name).touch()
        (repo / "ledger-tools.sha256").write_text(hashlib.sha256(b"[]").hexdigest() + "\n")
        git("add", ".")
        git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "fixture")
        release = root / "release"
        release.mkdir()
        shutil.copyfile(Path(__file__).with_name("product.py"), release / "product.py")
        catalog = root / "srv/src/services/ledger-tools.json"
        catalog.parent.mkdir(parents=True)
        catalog.write_text("[]")
        pin = release / "core-revision"
        pin.write_text(git("rev-parse", "HEAD"))
        checkout = ["bash", Path(__file__).with_name("checkout-core.sh").resolve(), "output"]
        subprocess.run(checkout, cwd=root, env=env, capture_output=True, check=True)
        self.assertEqual(list(scratch.iterdir()), [])
        self.assertTrue((root / "output/Dockerfile").exists())
        self.assertTrue((root / "bean-agent-core.tar.gz").is_file())
        env["GIT_ALLOW_PROTOCOL"] = ""
        result = subprocess.run([*checkout[:-1], "unused"], cwd=root, env=env, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(list(scratch.iterdir()), [])
