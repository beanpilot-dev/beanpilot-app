#!/usr/bin/env python3
"""Verify the standalone release from one trusted Compose file and preloaded images."""

import argparse
import json
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import suppress
from http.client import HTTPConnection
from http.cookies import SimpleCookie
from pathlib import Path
from types import FrameType
from typing import Any


def require(condition: bool, message: str) -> None:
    if not condition:
        raise SystemExit(f"Release smoke failed: {message}")


class Client:
    """Keep the owner's session and the assistant's bearer credentials separate."""

    def __init__(self, port: int) -> None:
        self.port = port
        self.origin = f"http://127.0.0.1:{port}"
        self.cookies = SimpleCookie()
        self.csrf = ""
        self.token = ""
        self.endpoint = ""

    def request(
        self,
        path: str,
        body: dict[str, Any] | None = None,
        *,
        assistant: bool = False,
        status: int = 200,
    ) -> dict[str, Any]:
        headers = {"Content-Type": "application/json"}
        if assistant:
            headers["Authorization"] = "Bearer " + self.token
            headers["MCP-Protocol-Version"] = "2025-11-25"
            headers["Accept"] = "application/json, text/event-stream"
        else:
            headers["Origin"] = self.origin
            headers["Cookie"] = self.cookies.output(header="", sep=";").strip()
            headers["X-CSRF-Token"] = self.csrf
        connection = HTTPConnection("127.0.0.1", self.port, timeout=90)
        try:
            method = "POST" if body is not None else "GET"
            data = json.dumps(body) if body is not None else None
            connection.request(method, "/api" + path, data, headers)
            response = connection.getresponse()
            require(
                response.status == status,
                f"expected HTTP {status}, got {response.status}",
            )
            if status >= 400:
                return {}
            if not assistant:
                for cookie in response.headers.get_all("Set-Cookie", []):
                    self.cookies.load(cookie)
            raw = response.read()
            if "text/event-stream" in response.headers.get("Content-Type", ""):
                raw = next(
                    line[5:] for line in raw.splitlines() if line.startswith(b"data:")
                )
            return json.loads(raw)
        finally:
            connection.close()

    def wait_ready(self, *, initialized: bool) -> None:
        # A proxy without a health check can start listening just after Compose returns.
        deadline = time.monotonic() + 10
        while True:
            try:
                mode = self.request("/app/mode")
            except ConnectionError:
                require(time.monotonic() < deadline, "web listener did not start")
                time.sleep(0.25)
            else:
                require(
                    mode["mode"] == "standalone" and mode["initialized"] is initialized,
                    "unexpected installation mode",
                )
                return

    def login(self, credentials: dict[str, str]) -> None:
        self.cookies.clear()
        self.csrf = ""
        self.request("/auth/sign-in/email", credentials)
        self.csrf = self.request("/mcp/connections")["csrf_token"]
        require(self.request("/mcp/ledger")["status"] == "ready", "ledger not ready")

    def connect(self) -> None:
        binding = self.request("/mcp/ledger")["binding"]
        path = "/mcp/connections"
        row = self.request(
            path, {"label": "Release check", "expected_binding": binding}, status=201
        )
        identifier = row["connection"]["id"]
        self.endpoint = "/mcp/c/" + identifier
        require(
            row["connection"]["endpoint"] == self.origin + "/api" + self.endpoint,
            "MCP origin",
        )
        self.token = self.request(
            f"{path}/{identifier}/developer-token",
            {"scopes": ["ledger:read", "ledger:propose"]},
            status=201,
        )["token"]

    def tool(self, name: str, **arguments: object) -> dict[str, Any]:
        rpc = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        }
        response = self.request(self.endpoint, rpc, assistant=True)
        require(
            "result" in response and not response["result"].get("isError"),
            f"MCP {name}",
        )
        return json.loads(response["result"]["content"][0]["text"])


def exercise(folder: Path) -> None:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    client = Client(port)
    project = "bp-test-" + secrets.token_hex(10)
    # Never inherit a developer's Compose files, source paths, provider or Git configuration.
    keep = ("PATH", "HOME", "DOCKER_CONFIG", "XDG_RUNTIME_DIR")
    env = {key: os.environ[key] for key in keep if key in os.environ}
    env.update(
        PORT=str(port),
        BEANPILOT_UID=str(os.getuid()),
        BEANPILOT_GID=str(os.getgid()),
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_CONFIG_NOSYSTEM="1",
    )

    def run(*command: str, data: str = "") -> str:
        # Docker may spawn Compose as a plugin. Stop both before tearing down
        # the project or a cancelled "up" could outlive our final "down".
        with subprocess.Popen(
            command,
            cwd=folder,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
            text=True,
        ) as result:
            try:
                stdout, _ = result.communicate(data, timeout=180)
            except BaseException:
                with suppress(ProcessLookupError):
                    os.killpg(result.pid, signal.SIGTERM)
                try:
                    result.communicate(timeout=10)
                except subprocess.TimeoutExpired:
                    with suppress(ProcessLookupError):
                        os.killpg(result.pid, signal.SIGKILL)
                raise
        require(result.returncode == 0, f"{command[0]} exited with {result.returncode}")
        return stdout.strip()

    def compose(*args: str, data: str = "") -> str:
        return run(
            "docker", "compose", "-p", project, "-f", "compose.yaml", *args, data=data
        )

    def git(*args: str) -> str:
        return run("git", "--git-dir=ledger.git", *args)

    initialize = ("run", "--rm", "--pull", "never", "agent", "init")
    up = ("up", "-d", "--pull", "never", "--wait", "--wait-timeout", "120")
    (folder / "ledger.git").mkdir()
    try:
        print(
            "Initialize an empty origin, repeat, then register an existing bare copy.",
            flush=True,
        )
        compose(*initialize)
        initial = git("rev-parse", "main")
        entry = "data/main.beancount"
        require(
            git("ls-tree", "-r", "--name-only", initial) == entry, "initial file set"
        )
        compose(*initialize)
        require(
            git("rev-parse", "main") == initial, "repeated initialization changed Git"
        )
        (folder / "ledger.git").rename(folder / "seed.git")
        run("git", "clone", "--bare", "--no-local", "seed.git", "ledger.git")
        compose(*initialize)
        require(git("rev-parse", "main") == initial, "registration changed Git")

        print("Start the installation and sign in as the local owner.", flush=True)
        compose(*up)
        client.wait_ready(initialized=False)
        credentials = {"email": "owner@example.test", "password": secrets.token_hex(24)}
        compose(
            "exec",
            "-T",
            "srv",
            "beanpilot",
            "owner",
            "init",
            data=json.dumps(credentials),
        )
        client.login(credentials)

        print("Confirm write access independently of account setup.", flush=True)
        access = "/workspace/ledger/access"
        state = client.request(access)
        require(
            not state["management_enabled"] and state["head_sha"] == initial,
            "read-only default",
        )
        plan = client.request(
            access, {"action": "preview", "access_id": state["access_id"]}
        )
        require(
            plan["kind"] == "install" and git("rev-parse", "main") == initial,
            "setup preview",
        )
        result = client.request(
            access, {"action": "confirm", "preview_id": plan["preview_id"]}
        )
        base = git("rev-parse", "main")
        require(
            result["head_sha"] == base and git("rev-parse", "main^") == initial,
            "setup commit",
        )
        paths = git("diff", "--name-only", initial, base).splitlines()
        require(
            set(paths) == {entry, "data/agent_inc/main.beancount"},
            "unexpected setup files",
        )

        print(
            "Simulate and review changes through the MCP and owner interfaces.",
            flush=True,
        )
        client.connect()
        require(client.tool("ledger_status")["head_sha"] == base, "MCP source")
        directive = "2026-01-01 open Assets:Sample USD"
        changes = {
            "expected_head_sha": base,
            "operations": [{"op": "insert", "directive": directive}],
        }
        trial = client.tool("ledger_simulate", **changes)
        require(trial["validation"]["status"] == "validated", "simulation")

        def propose() -> str:
            reply = client.tool("prepare_change_set", **changes)
            identifier = reply["proposal"]["id"]
            require(
                reply["approval_url"] == f"{client.origin}/approve/{identifier}",
                "review link",
            )
            path = "/mcp/proposals/" + identifier
            review = client.request(path)["proposal"]["review"]
            require(
                directive in review["diff"] and git("rev-parse", "main") == base,
                "dry run",
            )
            client.request(path + "/approve", {}, assistant=True, status=401)
            return path

        refused = client.request(propose() + "/reject", {})
        require(
            refused["proposal"]["status"] == "rejected"
            and git("rev-parse", "main") == base,
            "reject",
        )
        path = propose() + "/approve"
        operation = client.request(path, {})["operation"]["id"]
        require(
            client.request(path, {})["operation"]["id"] == operation,
            "duplicate operation",
        )
        head = git("rev-parse", "main")
        require(git("rev-parse", "main^") == base, "expected exactly one new commit")
        paths = git("diff", "--name-only", base, head).splitlines()
        require(
            bool(paths) and all(p.startswith("data/agent_inc/") for p in paths),
            "write scope",
        )
        require(directive in git("diff", base, head), "approved change missing")
        receipt = {"status": "published", "commit_sha": head}
        require(
            client.tool("operation_get", operation_id=operation)["receipt"] == receipt,
            "receipt",
        )

        print(
            "Recreate the containers and verify the binding, client and receipt.",
            flush=True,
        )
        compose("down")
        compose(*up)
        client.wait_ready(initialized=True)
        client.login(credentials)
        require(
            client.tool("ledger_status")["head_sha"] == head, "source after restart"
        )
        require(
            client.tool("operation_get", operation_id=operation)["receipt"] == receipt,
            "lost receipt",
        )
        require(git("rev-parse", "main") == head, "restart changed Git")
    finally:
        failed = sys.exc_info()[0] is not None
        try:
            compose("down", "--volumes")
        except (Exception, SystemExit):
            if not failed:
                raise
            print("Release smoke cleanup also failed.", file=sys.stderr)


def terminate(signum: int, frame: FrameType | None) -> None:
    # Unwind the Compose and temporary directory scopes, even on CI cancellation.
    signal.signal(signum, signal.SIG_IGN)
    raise SystemExit(128 + signum)


def main() -> None:
    signal.signal(signal.SIGTERM, terminate)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("compose", type=Path)
    args = parser.parse_args()
    require(os.getuid() != 0 and os.getgid() != 0, "run as a non-root user")
    with tempfile.TemporaryDirectory(prefix="beanpilot-smoke-") as directory:
        folder = Path(directory)
        shutil.copyfile(args.compose, folder / "compose.yaml")
        exercise(folder)
    print("Standalone release smoke passed.")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        # Credentials, response bodies and raw subprocess diagnostics stay out of CI.
        raise SystemExit(f"Release smoke failed: {type(error).__name__}") from None
