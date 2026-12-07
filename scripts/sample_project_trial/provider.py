#!/usr/bin/env python3
"""Bounded synthetic Ollama metadata fixture for the isolated packaged journey."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import signal
import threading
from collections.abc import Sequence
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MODEL_NAME = "beacon-isolation-synthetic:1"
MODEL_DIGEST = "5f89f1629f842f96d8f8bcf2248d94581e8fcb628f393a74a69e7d89ad2b1c41"
IDENTITY_DIGEST = hashlib.sha256(
    json.dumps(
        {"digest": MODEL_DIGEST, "name": MODEL_NAME},
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
).hexdigest()
EXPECTED_ROUTES = ("tags", "tags", "show", "tags", "tags", "show", "tags")
MAX_BODY_BYTES = 4096
MAX_REQUESTS = 64

TAGS_DOCUMENT = {
    "models": [
        {
            "details": {
                "families": ["synthetic"],
                "family": "synthetic",
                "format": "gguf",
                "parameter_size": "1B",
                "quantization_level": "Q4_0",
            },
            "digest": MODEL_DIGEST,
            "model": MODEL_NAME,
            "modified_at": "2026-09-12T00:00:00Z",
            "name": MODEL_NAME,
            "size": 1,
        }
    ]
}
SHOW_DOCUMENT = {
    "capabilities": ["completion"],
    "modified_at": "2026-09-12T00:00:00Z",
}


class FixtureError(Exception):
    """A closed fixture lifecycle refusal."""


def _strict_object(raw: bytes) -> dict:
    def unique(pairs: list[tuple[str, object]]) -> dict:
        result: dict[str, object] = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate")
            result[key] = value
        return result

    value = json.loads(raw.decode("utf-8"), object_pairs_hook=unique)
    if not isinstance(value, dict):
        raise ValueError("not-object")
    return value


class _Server(ThreadingHTTPServer):
    daemon_threads = False
    allow_reuse_address = False


class MetadataFixture:
    """Own one real loopback HTTP fixture and expose only closed receipts."""

    def __init__(self, run_nonce: str, *, port: int = 11434) -> None:
        if not run_nonce or len(run_nonce.encode("utf-8")) > 128:
            raise FixtureError("fixture_nonce_refused")
        if isinstance(port, bool) or not isinstance(port, int) or not 0 <= port <= 65535:
            raise FixtureError("fixture_port_refused")
        self.run_nonce = run_nonce
        self.port = port
        self.pid = os.getpid()
        self._server: _Server | None = None
        self._thread: threading.Thread | None = None
        self._routes: list[str] = []
        self._total = 0
        self._unexpected = 0
        self._latched: str | None = None
        self._lock = threading.Lock()

    @property
    def endpoint(self) -> str:
        if self._server is None:
            raise FixtureError("fixture_not_ready")
        return f"127.0.0.1:{self._server.server_port}"

    @property
    def thread_alive(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def start(self) -> None:
        if self._server is not None:
            raise FixtureError("fixture_already_started")
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            # StreamRequestHandler applies this to each accepted socket before reads.
            # It bounds blocked I/O, not the outer runner's whole-attempt deadline.
            timeout = 1.0

            def do_GET(self) -> None:
                owner._serve(self, "GET")

            def do_POST(self) -> None:
                owner._serve(self, "POST")

            def send_error(
                self, code: int, message: str | None = None, explain: str | None = None
            ) -> None:
                # stdlib dispatch reaches this hook for every unsupported method.
                # Reuse the closed route refusal, including its request accounting.
                if code == 501:
                    owner._serve(self, self.command)
                    return
                super().send_error(code, message, explain)

            def log_message(self, _format: str, *_args: object) -> None:
                return

        try:
            server = _Server(("127.0.0.1", self.port), Handler)
        except OSError as error:
            raise FixtureError("fixture_bind_failed") from error
        thread = threading.Thread(target=server.serve_forever, name="metadata-fixture", daemon=True)
        self._server = server
        self._thread = thread
        thread.start()
        if not thread.is_alive():
            server.server_close()
            self._server = None
            self._thread = None
            raise FixtureError("fixture_early_exit")

    def readiness_receipt(self) -> dict:
        if self._server is None or not self.thread_alive:
            raise FixtureError("fixture_not_ready")
        return {
            "endpoint": self.endpoint,
            "identityDigest": IDENTITY_DIGEST,
            "pid": self.pid,
            "runNonce": self.run_nonce,
            "status": "ready",
            "version": 1,
        }

    def _latch(self, code: str) -> None:
        self._unexpected += 1
        if self._latched is None:
            self._latched = code

    def _serve(self, handler: BaseHTTPRequestHandler, method: str) -> None:
        with self._lock:
            self._total += 1
            total = self._total
        if total > MAX_REQUESTS:
            self._refuse(handler, 429, "request_limit")
            return

        path = handler.path
        route = "tags" if (method, path) == ("GET", "/api/tags") else None
        if (method, path) == ("POST", "/api/show"):
            route = "show"
        if route is None:
            self._refuse(handler, 404, "unexpected_route")
            return

        length_text = handler.headers.get("Content-Length", "0")
        try:
            length = int(length_text)
        except ValueError:
            self._refuse(handler, 400, "malformed_body")
            return
        if length < 0 or length > MAX_BODY_BYTES:
            self._refuse(handler, 413, "oversized_body")
            return
        try:
            body = handler.rfile.read(length)
        except TimeoutError:
            self._refuse(handler, 408, "request_timeout")
            return
        if route == "tags" and body:
            self._refuse(handler, 400, "malformed_body")
            return
        if route == "show":
            try:
                request = _strict_object(body)
            except (UnicodeError, ValueError, json.JSONDecodeError):
                self._refuse(handler, 400, "malformed_body")
                return
            if set(request) != {"model", "verbose"} or request.get("verbose") is not False:
                self._refuse(handler, 400, "malformed_body")
                return
            if request.get("model") != MODEL_NAME:
                self._refuse(handler, 404, "wrong_identity")
                return

        with self._lock:
            index = len(self._routes)
            if index >= len(EXPECTED_ROUTES) or EXPECTED_ROUTES[index] != route:
                self._latch("unexpected_sequence")
                refusal = True
            else:
                self._routes.append(route)
                refusal = False
        if refusal:
            self._send(handler, 409, {"error": {"code": "unexpected_sequence"}})
            return
        self._send(handler, 200, TAGS_DOCUMENT if route == "tags" else SHOW_DOCUMENT)

    def _refuse(self, handler: BaseHTTPRequestHandler, status: int, code: str) -> None:
        with self._lock:
            self._latch(code)
        self._send(handler, status, {"error": {"code": code}})

    @staticmethod
    def _send(handler: BaseHTTPRequestHandler, status: int, document: dict) -> None:
        body = (json.dumps(document, separators=(",", ":"), sort_keys=True) + "\n").encode()
        handler.send_response(status)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(body)))
        handler.send_header("Connection", "close")
        handler.end_headers()
        if handler.command != "HEAD":
            handler.wfile.write(body)

    def result(self) -> dict:
        with self._lock:
            tags = self._routes.count("tags")
            show = self._routes.count("show")
            complete = self._routes == list(EXPECTED_ROUTES) and self._latched is None
            return {
                "counts": {
                    "show": show,
                    "tags": tags,
                    "total": self._total,
                    "unexpected": self._unexpected,
                },
                "identityDigest": IDENTITY_DIGEST,
                "latched": self._latched,
                "status": "pass" if complete else "fail",
                "version": 1,
            }

    def close(self) -> None:
        if self._server is None:
            return
        self._server.shutdown()
        self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)
        self._server = None
        self._thread = None

    def __enter__(self) -> MetadataFixture:
        self.start()
        return self

    def __exit__(self, _kind: object, _value: object, _traceback: object) -> None:
        self.close()


def main(argv: Sequence[str]) -> int:
    parser = argparse.ArgumentParser(prog="packaged-journey-metadata-fixture")
    parser.add_argument("--run-nonce", required=True)
    parser.add_argument("--port", type=int, default=11434)
    parser.add_argument("--readiness-fd", type=int, required=True)
    parser.add_argument("--status-file", type=Path, required=True)
    arguments = parser.parse_args(list(argv))
    stopped = threading.Event()
    fixture = MetadataFixture(arguments.run_nonce, port=arguments.port)

    def stop(_signal: int, _frame: object) -> None:
        stopped.set()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        fixture.start()
        os.write(
            arguments.readiness_fd,
            (
                json.dumps(fixture.readiness_receipt(), separators=(",", ":"), sort_keys=True)
                + "\n"
            ).encode(),
        )
        while not stopped.wait(0.1):
            if not fixture.thread_alive:
                raise FixtureError("fixture_early_exit")
    except (FixtureError, OSError):
        return 3
    finally:
        fixture.close()
        result = fixture.result()
        arguments.status_file.write_text(
            json.dumps(result, separators=(",", ":"), sort_keys=True) + "\n",
            encoding="utf-8",
        )
    return 0 if result["status"] == "pass" else 3


if __name__ == "__main__":
    raise SystemExit(main(os.sys.argv[1:]))
