"""Assemble the public files for one tested App and Core pair. No network access."""

import argparse
import hashlib
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = "ghcr.io/beanpilot-dev/beanpilot"
COMPONENTS = ("ui", "srv", "core")
SHA = r"[0-9a-f]{40}"
DIGEST = r"sha256:[0-9a-f]{64}"
VERSION = r"v(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}"


def require(pattern: str, value: str, field: str) -> str:
    if not re.fullmatch(pattern, value):
        raise ValueError(f"Invalid {field}")
    return value


def core_pin() -> str:
    return require(
        SHA, (ROOT / "release/core-revision").read_text().removesuffix("\n"), "Core pin"
    )


def catalog() -> str:
    tools = json.loads((ROOT / "srv/src/services/ledger-tools.json").read_bytes())
    encoded = json.dumps(
        tools, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )
    return hashlib.sha256(encoded.encode()).hexdigest()


def compose(version: str, images: dict[str, str]) -> bytes:
    text = (ROOT / "release/compose.yaml.in").read_text()
    for name in COMPONENTS:
        token = f"__{name.upper()}_IMAGE__"
        if text.count(token) != 1:
            raise ValueError("Missing or repeated image placeholder")
        text = text.replace(token, images[name])
    return text.replace("__VERSION__", require(VERSION, version, "version")).encode()


def metadata(
    version: str, app_sha: str, run_id: str, digests: list[str]
) -> tuple[bytes, dict]:
    require(SHA, app_sha, "App revision")
    require(r"[1-9][0-9]{0,18}", run_id, "workflow run")
    if len(digests) != 3 or len(set(digests)) != 3:
        raise ValueError("Expected three different images")
    images = {
        name: PACKAGE + "@" + require(DIGEST, digest, "digest")
        for name, digest in zip(COMPONENTS, digests, strict=True)
    }
    data = compose(version, images)
    return data, {
        "schema": 1,
        "version": version,
        "app_sha": app_sha,
        "core_sha": core_pin(),
        "run_id": int(run_id),
        "images": images,
        "compose_sha256": hashlib.sha256(data).hexdigest(),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    check = commands.add_parser("check")
    check.add_argument("core", type=Path)
    build = commands.add_parser("local")
    build.add_argument("version")
    build.add_argument("output", type=Path)
    bundle = commands.add_parser("bundle")
    bundle.add_argument("version")
    bundle.add_argument("output", type=Path)
    bundle.add_argument("app_sha")
    bundle.add_argument("run_id")
    bundle.add_argument("digests", nargs=3, metavar="DIGEST")
    args = parser.parse_args()
    if args.action == "check":
        core_pin()
        if (args.core / "ledger-tools.sha256").read_text() != catalog() + "\n":
            raise ValueError("App and Core must declare the same tool catalog")
        print(catalog())
        return
    if args.action == "local":
        data = compose(
            args.version, {key: f"beanpilot-test:{key}" for key in COMPONENTS}
        )
    else:
        data, manifest = metadata(args.version, args.app_sha, args.run_id, args.digests)
        (args.output / "beanpilot.json").write_text(
            json.dumps(manifest, indent=2) + "\n"
        )
    (args.output / "compose.yaml").write_bytes(data)


if __name__ == "__main__":
    try:
        main()
    except ValueError as exc:
        raise SystemExit(str(exc)) from None
