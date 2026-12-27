"""Loopback-only OpenAI-compatible fixture for an isolated agent container."""

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from time import sleep, time

GUIDE = (
    json.loads(Path("/relay/guide-drafts.json").read_text(encoding="utf-8"))
    if os.getenv("CHAT_TEST_MODELS") == "1"
    else None
)


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):  # noqa: N802
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        personal = os.getenv("CHAT_TEST_MODELS") == "1"
        if personal:
            # Retain counts only. No message, credential, tool body or response.
            with open("/relay/builtin", "a", encoding="ascii") as counts:
                counts.write("c" if body.get("stream") else "t")
        # First-message titles use a separate, tool-free JSON completion.
        if not body.get("stream") and not body.get("tools"):
            late = body["messages"][-1]["content"] == "fixture-late-title"
            title = "上月结账记录" if personal else "Fixture conversation"
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "id": "chatcmpl-title",
                "model": body["model"],
                "object": "chat.completion",
                "created": int(time()),
                "choices": [{
                    "index": 0,
                    "message": {"role": "assistant", "content": "Late title" if late else title},
                    "finish_reason": "stop",
                }],
            }).encode())
            return
        last = body["messages"][-1]
        prompt = str(last["content"])
        message = {"role": "assistant", "content": "Ready."}
        reason = "stop"
        if GUIDE and last["role"] == "user" and GUIDE["cases"][0]["request"] in prompt:
            change = GUIDE["core_event"]["change"]
            tools = {tool["function"]["name"] for tool in body.get("tools", [])}
            if (
                "prepare_guide_change" not in tools
                or change["before"] not in json.dumps(body["messages"], ensure_ascii=False)
            ):
                self.send_error(400)
                return
            reason = "tool_calls"
            message = {
                "role": "assistant",
                "tool_calls": [{
                    "id": "call_guide",
                    "index": 0,
                    "type": "function",
                    "function": {
                        "name": "prepare_guide_change",
                        "arguments": json.dumps({k: change[k] for k in ("action", "before", "after")}),
                    },
                }],
            }
        elif last["role"] == "user" and prompt.startswith("fixture-import-"):
            label = prompt.split("-")[-1]
            if label not in ("approve", "discard", "expired", "stale", "invalid"):
                self.send_error(400)
                return
            amount = "-3" if label == "invalid" else "-4"
            args = {
                "transactions_text": (
                    f'2025-02-01 * "Fixture {label}"\n'
                    "  Expenses:Demo  4 USD\n"
                    f"  Assets:Demo  {amount} USD"
                ),
                "commit_message": "Approved fixture",
            }
            reason = "tool_calls"
            message = {
                "role": "assistant",
                "tool_calls": [{
                    "id": "call_fixture",
                    "index": 0,
                    "type": "function",
                    "function": {
                        "name": "ledger_import_transactions",
                        "arguments": json.dumps(args),
                    },
                }],
            }
        elif last["role"] == "user" and prompt in ("fixture-stalled-followup", "fixture-heartbeat"):
            heartbeat = prompt == "fixture-heartbeat"
            reason = "tool_calls"
            message = {
                "role": "assistant",
                "tool_calls": [{
                    "id": "call_heartbeat" if heartbeat else "call_stall",
                    "index": 0,
                    "type": "function",
                    "function": {"name": "ledger_find_accounts", "arguments": '{"query":"Demo"}'},
                }],
            }
        elif last.get("tool_call_id") == "call_stall":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            try:
                self.wfile.write(b": heartbeat\n\n")
                sleep(50)
            except ConnectionError:
                pass
            return
        elif prompt == "fixture-markdown":
            message["content"] = '```beancount\n2025-02-01 * "Fixture"\n  Expenses:Demo  4 USD\n  Assets:Demo  -4 USD\n```'
        elif prompt == "fixture-model-failure":
            self.send_error(400)
            return

        def response(delta, finish):
            return json.dumps({
                "id": "chatcmpl-fixture",
                "model": body["model"],
                "object": "chat.completion.chunk",
                "created": int(time()),
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            })

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if last.get("tool_call_id") == "call_heartbeat":
            for _ in range(12):
                self.wfile.write(b": heartbeat\n\n")
                sleep(10)
        for data in (response(message, None), response({}, reason), "[DONE]"):
            self.wfile.write(f"data: {data}\n\n".encode())


ThreadingHTTPServer(("127.0.0.1", 8765), Model).serve_forever()
