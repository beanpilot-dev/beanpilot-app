"""Check the two public manuals without starting an instance or running examples."""
import json
from pathlib import Path
import re
import subprocess

DOCS = Path(__file__).resolve().parent
ROOT = DOCS.parent
LANGS = ("en", "zh-CN")
NAV = json.loads((DOCS / "navigation.json").read_text())
PAGES = [page for group in NAV["groups"] for page in group["pages"]]
ANCHOR = re.compile(r'^<a id="([a-z][a-z0-9-]*)"></a>\n\n## ', re.M)
BLOCK = re.compile(r"^```(\w+)\n(.*?)^```$", re.M | re.S)


def check(condition, message):
    if not condition:
        raise SystemExit(message)


def check_links(path):
    for url in re.findall(r"\]\(([^)]+)\)", path.read_text()):
        if url.startswith(("https://", "http://127.0.0.1:")):
            continue
        name, _, section = url.partition("#")
        target = (path.parent / name).resolve() if name else path
        check(target.is_relative_to(DOCS) and target.is_file(), f"{path}: broken link {url}")
        if section:
            check(section in ANCHOR.findall(target.read_text()), f"{path}: unknown section {url}")


def check_reference(lang):
    endpoint = "http://127.0.0.1:5298/api/mcp/c/<connection-id>"
    check(endpoint in (DOCS / lang / "mcp.md").read_text(), f"{lang}: missing connection ID in endpoint")
    compose = (ROOT / "release/compose.yaml.in").read_text()
    settings = set(re.findall(r"\$\{([A-Z_0-9]+)", compose)) | {"COMPOSE_PROFILES"}
    config = (DOCS / lang / "config.md").read_text()
    check(settings == set(re.findall(r"^\| `(\w+)` \|", config, re.M)), f"{lang}: Compose settings drift")
    catalog = json.loads((ROOT / "srv/src/services/ledger-tools.json").read_text())
    required = {name: tool["inputSchema"].get("required", []) for name, tool in catalog.items()}
    required.update(proposal_get=["proposal_id"], operation_get=["operation_id"])
    tools = (DOCS / lang / "tools.md").read_text()
    rows = dict(re.findall(r"^\| `(\w+)` \| ([^|]+)\|", tools, re.M))
    check(rows.keys() == required.keys(), f"{lang}: MCP tools drift")
    for name, keys in required.items():
        check(all(f"`{key}`" in rows[name] for key in keys), f"{lang}: check arguments for {name}")


def main():
    check(len(set(PAGES)) == len(PAGES), "Duplicate page in navigation")
    check_links(DOCS / "README.md")
    for lang in LANGS:
        check(all(g[lang] for g in NAV["groups"]), f"{lang}: missing group label")
        check({p.stem for p in (DOCS / lang).glob("*.md")} == set(PAGES), f"{lang}: check navigation")
        check_reference(lang)

    for page in PAGES:
        layouts = []
        for lang in LANGS:
            path = DOCS / lang / f"{page}.md"
            check_links(path)
            body = path.read_text()
            anchors = ANCHOR.findall(body)
            check(body.startswith("# ") and anchors and len(set(anchors)) == len(anchors)
                  == len(re.findall("^## ", body, re.M)), f"{path}: check section anchors")
            blocks = BLOCK.findall(body)
            layouts.append((anchors, blocks))
            for kind, snippet in blocks:
                if kind == "json":
                    json.loads(snippet)
                if kind == "sh":
                    subprocess.run(["bash", "-n"], input=snippet, text=True, check=True)
            if page == "quickstart":
                check(f"/download/{NAV['version']}/compose.yaml" in body, f"{path}: check release URL")
        check(layouts[0] == layouts[1], f"{page}: align anchors and examples across translations")
    print(f"Checked {len(PAGES)} pages in {len(LANGS)} languages")


if __name__ == "__main__":
    main()
