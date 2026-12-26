import json
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

from main import check_all_services, create_server, parse_services


class _StubHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/ok":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"status":"healthy"}')
            return
        self.send_response(503)
        self.end_headers()

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        pass


class HealthAggregatorTests(unittest.TestCase):
    def test_parse_services_formats(self) -> None:
        defaults = parse_services(None)
        self.assertEqual(defaults["core"], "http://core-service:3000/v1/core/health")
        self.assertEqual(defaults["media"], "http://media-service:8080/v1/media/health")
        self.assertEqual(defaults["hasura"], "http://hasura:8080/healthz")

        explicit = parse_services("a=http://a:3000/ok, b=http://b:8080/healthz")
        self.assertEqual(explicit, {"a": "http://a:3000/ok", "b": "http://b:8080/healthz"})

        legacy = parse_services("svc:9000")
        self.assertEqual(legacy, {"svc": "http://svc:9000/health"})

    def test_live_aggregation_healthy_and_degraded(self) -> None:
        upstream = HTTPServer(("127.0.0.1", 0), _StubHandler)
        up_port = upstream.server_address[1]
        up_thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        up_thread.start()

        try:
            code, body = check_all_services({"svc1": f"http://127.0.0.1:{up_port}/ok"})
            self.assertEqual(code, 200)
            self.assertEqual(body["status"], "healthy")
            self.assertEqual(body["services"][0]["status"], "healthy")

            code, body = check_all_services(
                {
                    "ok_svc": f"http://127.0.0.1:{up_port}/ok",
                    "bad_svc": f"http://127.0.0.1:{up_port}/fail",
                }
            )
            self.assertEqual(code, 503)
            self.assertEqual(body["status"], "degraded")

            agg = create_server("127.0.0.1", 0, {"ok_svc": f"http://127.0.0.1:{up_port}/ok"})
            agg_port = agg.server_address[1]
            agg_thread = threading.Thread(target=agg.serve_forever, daemon=True)
            agg_thread.start()
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{agg_port}/health") as resp:
                    self.assertEqual(resp.status, 200)
                    data = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(data["status"], "healthy")

                with urllib.request.urlopen(f"http://127.0.0.1:{agg_port}/healthz") as resp:
                    self.assertEqual(resp.status, 200)

                head_req = urllib.request.Request(f"http://127.0.0.1:{agg_port}/health", method="HEAD")
                with urllib.request.urlopen(head_req) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(resp.read(), b"")
            finally:
                agg.shutdown()
                agg.server_close()
        finally:
            upstream.shutdown()
            upstream.server_close()

    def test_coalesced_cache_prevents_upstream_probe_storm(self) -> None:
        hits: dict[str, int] = {"count": 0}

        class CountingHandler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                hits["count"] += 1
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"status":"healthy"}')

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                pass

        upstream = HTTPServer(("127.0.0.1", 0), CountingHandler)
        up_port = upstream.server_address[1]
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        agg = create_server("127.0.0.1", 0, {"svc": f"http://127.0.0.1:{up_port}/ok"}, cache_ttl=5.0)
        agg_port = agg.server_address[1]
        threading.Thread(target=agg.serve_forever, daemon=True).start()
        try:
            for _ in range(5):
                with urllib.request.urlopen(f"http://127.0.0.1:{agg_port}/health") as resp:
                    self.assertEqual(resp.status, 200)
            self.assertEqual(hits["count"], 1)
        finally:
            agg.shutdown()
            agg.server_close()
            upstream.shutdown()
            upstream.server_close()

    def test_query_string_nosniff_bounded_drain_and_sanitized_errors(self) -> None:
        class OversizedHandler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                body = b"x" * 100_000
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                pass

        upstream = HTTPServer(("127.0.0.1", 0), OversizedHandler)
        up_port = upstream.server_address[1]
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        agg = create_server("127.0.0.1", 0, {"big": f"http://127.0.0.1:{up_port}/ok"}, cache_ttl=0.0)
        agg_port = agg.server_address[1]
        threading.Thread(target=agg.serve_forever, daemon=True).start()
        try:
            # Query string on /health should not 404, must include nosniff, and handle oversized upstream safely
            req = urllib.request.Request(
                f"http://127.0.0.1:{agg_port}/health?cb=1",
                headers={"Connection": "close"},
            )
            with urllib.request.urlopen(req) as resp:
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff")
                self.assertEqual(resp.headers.get("Connection"), "close")
                data = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(data["status"], "healthy")
                # Internal upstream URLs must never be exposed in public /health responses
                self.assertNotIn("url", data["services"][0])

            # Unreachable port returns sanitized error category (never raw Errno / internal details)
            code, err_body = check_all_services({"down": "http://127.0.0.1:1/health"}, timeout=0.5)
            self.assertEqual(code, 503)
            err_msg = err_body["services"][0].get("error", "")
            self.assertIn(err_msg, ("connection refused", "upstream unreachable", "probe timed out"))
            self.assertNotIn("Errno", err_msg)
        finally:
            agg.shutdown()
            agg.server_close()
            upstream.shutdown()
            upstream.server_close()

    def test_close_prevents_post_shutdown_socket_leaks_and_connect_error_closes(self) -> None:
        from unittest import mock
        from main import (
            _CoalescedHealthCache,  # pyright: ignore[reportPrivateUsage]
            _UpstreamTarget,  # pyright: ignore[reportPrivateUsage]
        )

        class KeepAliveHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_GET(self) -> None:  # noqa: N802
                body = b'{"status":"healthy"}'
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                pass

        upstream = HTTPServer(("127.0.0.1", 0), KeepAliveHandler)
        up_port = upstream.server_address[1]
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        try:
            target = _UpstreamTarget("svc", f"http://127.0.0.1:{up_port}/ok")
            cache = _CoalescedHealthCache((target,), ttl_seconds=0.0)

            # Warm keep-alive connection and verify reused socket updates timeout
            res1 = target.probe(timeout=2.5)
            self.assertEqual(res1["status"], "healthy")
            self.assertIsNotNone(target._conn)  # pyright: ignore[reportPrivateUsage]
            res2 = target.probe(timeout=1.25)
            self.assertEqual(res2["status"], "healthy")
            conn = target._conn  # pyright: ignore[reportPrivateUsage]
            assert conn is not None and conn.sock is not None
            sock_timeout = conn.sock.gettimeout()
            assert isinstance(sock_timeout, float)
            self.assertAlmostEqual(sock_timeout, 1.25)

            # Close cache -> must close target and refuse opening any new socket afterward
            cache.close()
            self.assertIsNone(target._conn)  # pyright: ignore[reportPrivateUsage]

            after_close = target.probe(timeout=1.0)
            self.assertEqual(after_close["status"], "unhealthy")
            self.assertEqual(after_close.get("error"), "shutting down")
            self.assertIsNone(target._conn)  # pyright: ignore[reportPrivateUsage]

            snap = cache.get_snapshot()
            self.assertEqual(snap.status, 503)
            self.assertIsNone(target._conn)  # pyright: ignore[reportPrivateUsage]

            # If setsockopt fails inside _connect(), the newly opened HTTPConnection must be closed
            t_err = _UpstreamTarget("err", f"http://127.0.0.1:{up_port}/ok")
            fake_sock = mock.MagicMock()
            fake_sock.setsockopt.side_effect = OSError("setsockopt failed")
            fake_conn = mock.MagicMock()
            fake_conn.sock = fake_sock
            with mock.patch("main.http.client.HTTPConnection", return_value=fake_conn):
                with self.assertRaises(OSError):
                    t_err._connect(1.0)  # pyright: ignore[reportPrivateUsage]
            fake_conn.close.assert_called_once()
        finally:
            upstream.shutdown()
            upstream.server_close()


if __name__ == "__main__":
    unittest.main()
