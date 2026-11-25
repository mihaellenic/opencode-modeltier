"""Loopback OpenAI-compatible fake provider used by every validation run."""
from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

BEHAVIORS = frozenset(
    {"ok", "rate_limit", "not_found", "slow", "partial_then_rate_limit"}
)


def _message_text(message: Any) -> str:
    """Extract text from an OpenAI-compatible message content value."""
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            part["text"]
            for part in content
            if isinstance(part, dict) and isinstance(part.get("text"), str)
        )
    return ""


class _FakeServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    block_on_close = False

    def __init__(self, address: tuple[str, int], provider: "FakeProvider") -> None:
        self.provider = provider
        super().__init__(address, _Handler)


class _Handler(BaseHTTPRequestHandler):
    server: _FakeServer

    def log_message(self, *args: Any) -> None:  # keep calibration output clean
        pass

    def _json(self, status: int, payload: dict) -> None:
        encoded = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def _error(self, status: int, message: str, error_type: str) -> None:
        headers = {}
        if status == 429:
            headers["Retry-After"] = "0"
        encoded = json.dumps(
            {"error": {"message": message, "type": error_type, "code": status}}
        ).encode("utf-8")
        self.send_response(status)
        for key, value in headers.items():
            self.send_header(key, value)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def _stream_ok(self, request: dict, provider: "FakeProvider", sequence: int) -> None:
        model = request["model"]
        tool_calls = provider.tool_calls_for(request)
        if tool_calls:
            self._stream_tool_calls(request, provider, sequence, tool_calls)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        base = {
            "id": f"fake-{sequence}",
            "object": "chat.completion.chunk",
            "created": int(time.time()),
            "model": model,
        }
        first = {
            **base,
            "choices": [
                {"index": 0, "delta": {"role": "assistant", "content": provider.text_for(request)}}
            ],
        }
        last = {
            **base,
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
        }
        self.wfile.write(("data: " + json.dumps(first) + "\n\n").encode("utf-8"))
        self.wfile.write(("data: " + json.dumps(last) + "\n\n").encode("utf-8"))
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def _stream_tool_calls(
        self,
        request: dict,
        provider: "FakeProvider",
        sequence: int,
        tool_calls: list[dict[str, Any]],
    ) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        base = {
            "id": f"fake-{sequence}",
            "object": "chat.completion.chunk",
            "created": int(time.time()),
            "model": request["model"],
        }
        calls = []
        for index, tool_call in enumerate(tool_calls):
            arguments = tool_call.get("arguments", "{}")
            if not isinstance(arguments, str):
                arguments = json.dumps(arguments)
            calls.append(
                {
                    "index": index,
                    "id": str(tool_call.get("id") or f"call_fake_{sequence}_{index}"),
                    "type": "function",
                    "function": {
                        "name": str(tool_call["name"]),
                        "arguments": arguments,
                    },
                }
            )
        first = {
            **base,
            "choices": [
                {
                    "index": 0,
                    "delta": {
                        "role": "assistant",
                        "tool_calls": calls,
                    },
                }
            ],
        }
        last = {
            **base,
            "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
        }
        self.wfile.write(("data: " + json.dumps(first) + "\n\n").encode("utf-8"))
        self.wfile.write(("data: " + json.dumps(last) + "\n\n").encode("utf-8"))
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def do_GET(self) -> None:  # noqa: N802 (http.server API)
        if self.path.split("?", 1)[0] not in {"/v1/models", "/models"}:
            self._error(404, "unknown fake endpoint", "not_found")
            return
        provider = self.server.provider
        data = [
            {
                "id": model,
                "object": "model",
                "created": 1,
                "owned_by": "fake",
            }
            for model in sorted(provider.published)
        ]
        self._json(200, {"object": "list", "data": data})

    def do_POST(self) -> None:  # noqa: N802 (http.server API)
        if self.path.split("?", 1)[0] != "/v1/chat/completions":
            self._error(404, "unknown fake endpoint", "not_found")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            request = json.loads(self.rfile.read(length))
        except (ValueError, json.JSONDecodeError):
            self._error(400, "invalid JSON request", "invalid_request_error")
            return
        if not isinstance(request, dict) or not isinstance(request.get("model"), str):
            self._error(400, "request requires a model", "invalid_request_error")
            return

        provider = self.server.provider
        sequence = provider._record(request, dict(self.headers.items()))
        behavior = provider.behavior_for(request)
        if behavior not in BEHAVIORS:
            self._error(500, f"unknown fake behavior {behavior!r}", "server_error")
            return

        if behavior == "rate_limit":
            provider._record_response(sequence, request["model"], behavior, 429)
            self._error(429, "local test rate limit", "rate_limit_error")
            return
        if behavior == "not_found":
            provider._record_response(sequence, request["model"], behavior, 404)
            self._error(404, "local test model not found", "not_found_error")
            return
        if behavior == "slow":
            time.sleep(provider.slow_delay)
            provider._record_response(sequence, request["model"], behavior, 200)
            self._stream_ok(request, provider, sequence)
            return
        if behavior == "partial_then_rate_limit":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            base = {
                "id": f"fake-{sequence}",
                "object": "chat.completion.chunk",
                "created": int(time.time()),
                "model": request["model"],
            }
            partial = {
                **base,
                "choices": [
                    {"index": 0, "delta": {"role": "assistant", "content": "PARTIAL"}}
                ],
            }
            self.wfile.write(("data: " + json.dumps(partial) + "\n\n").encode("utf-8"))
            error = {
                "error": {
                    "message": "local test rate limit after partial output",
                    "type": "rate_limit_error",
                    "code": 429,
                }
            }
            self.wfile.write(("data: " + json.dumps(error) + "\n\n").encode("utf-8"))
            self.wfile.flush()
            provider._record_response(
                sequence,
                request["model"],
                behavior,
                200,
                partial_text="PARTIAL",
                error_after_partial=True,
            )
            self.close_connection = True
            return

        provider._record_response(
            sequence,
            request["model"],
            behavior,
            200,
            tool_calls=bool(provider.tool_calls_for(request)),
        )
        self._stream_ok(request, provider, sequence)


class FakeProvider:
    """A local OpenAI-compatible provider with an exact request log."""

    def __init__(
        self,
        models: list[str],
        published: list[str] | None = None,
        *,
        slow_delay: float = 1.5,
    ) -> None:
        if not models:
            raise ValueError("FakeProvider requires at least one model")
        self.models = list(dict.fromkeys(models))
        self.published: set[str] = set(published if published is not None else models)
        self.behaviors: dict[str, str] = {}
        # Test-only script: the first provider request whose final user message
        # contains one of these tokens returns 429; later attempts use the
        # normal per-model behavior. This keeps retry evidence per child prompt.
        self.first_request_rate_limit: set[str] = set()
        self._first_limited: dict[str, int] = {}
        # Optional test-only scripting: trigger text -> OpenAI tool call
        # ``{"name": str, "arguments": str | dict, "id"?: str}`` or a list of
        # such calls emitted together. Tool calls are emitted once, never after
        # a tool result is already in the transcript.
        self.tool_calls: dict[str, dict[str, Any] | list[dict[str, Any]]] = {}
        self.requests: list[dict] = []
        # Gate 6 observability: record the response actually emitted for each
        # request (including a streamed partial followed by an error). This is
        # additive evidence; request scripting and behavior are unchanged.
        self.responses: list[dict] = []
        self.slow_delay = slow_delay
        self._server: _FakeServer | None = None
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self.url: str = ""

    def _record(self, request: dict, headers: dict[str, str]) -> int:
        with self._lock:
            sequence = len(self.requests) + 1
            self.requests.append(
                {
                    "sequence": sequence,
                    "model": request.get("model"),
                    "messages": request.get("messages", []),
                    "tools": request.get("tools", []),
                    "headers": headers,
                }
            )
            return sequence

    def _record_response(
        self,
        sequence: int,
        model: str,
        behavior: str,
        status: int,
        **extra: Any,
    ) -> None:
        with self._lock:
            self.responses.append(
                {
                    "sequence": sequence,
                    "model": model,
                    "behavior": behavior,
                    "status": status,
                    **extra,
                }
            )

    def behavior_for(self, request: dict) -> str:
        """Return the scripted behavior for one request.

        The per-token first-request limit is intentionally scoped to requests
        whose last message is the user prompt. Later parent requests contain
        the same prompt tokens inside tool-call arguments and must not be
        rate-limited by this script.
        """
        messages = request.get("messages", [])
        if (
            self.first_request_rate_limit
            and isinstance(messages, list)
            and messages
            and isinstance(messages[-1], dict)
            and messages[-1].get("role") == "user"
        ):
            text = messages[-1].get("content")
            if isinstance(text, str):
                pass
            elif isinstance(text, list):
                text = "\n".join(
                    part["text"]
                    for part in text
                    if isinstance(part, dict) and isinstance(part.get("text"), str)
                )
            else:
                text = ""
            for token in self.first_request_rate_limit:
                if token not in text:
                    continue
                with self._lock:
                    count = self._first_limited.get(token, 0) + 1
                    self._first_limited[token] = count
                if count == 1:
                    return "rate_limit"
        return self.behaviors.get(str(request.get("model")), "ok")

    def text_for(self, request: dict) -> str:
        return "FAKE_OK"

    def tool_calls_for(self, request: dict) -> list[dict[str, Any]]:
        if not self.tool_calls:
            return []
        messages = request.get("messages", [])
        if not messages or messages[-1].get("role") != "user":
            return []
        # Only the final user prompt may trigger tool calls. Scanning the whole
        # transcript would re-emit a call when a background-child completion
        # notification arrives as a later user message.
        body = _message_text(messages[-1])
        for trigger, script in self.tool_calls.items():
            if trigger not in body:
                continue
            if isinstance(script, dict):
                return [script] if "name" in script else []
            if isinstance(script, list):
                return [
                    call
                    for call in script
                    if isinstance(call, dict) and "name" in call
                ]
        return []

    def tool_call_for(self, request: dict) -> dict[str, Any] | None:
        calls = self.tool_calls_for(request)
        return calls[0] if calls else None

    def start(self) -> None:
        if self._server is not None:
            raise RuntimeError("FakeProvider is already started")
        server = _FakeServer(("127.0.0.1", 0), self)
        thread = threading.Thread(
            target=server.serve_forever, name="fake-provider", daemon=True
        )
        thread.start()
        self._server = server
        self._thread = thread
        host, port = server.server_address[:2]
        self.url = f"http://{host}:{port}"

    def shutdown(self) -> None:
        server, thread = self._server, self._thread
        self._server = None
        self._thread = None
        if server is not None:
            server.shutdown()
            server.server_close()
        if thread is not None:
            thread.join(timeout=5)
            if thread.is_alive():
                raise RuntimeError("fake provider thread did not stop within 5s")

    def __enter__(self) -> "FakeProvider":
        self.start()
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.shutdown()
