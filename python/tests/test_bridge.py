import json
import tempfile
import time
import unittest
from pathlib import Path
from urllib.error import URLError

from comunidad_pro_tech_mcp.bridge import DEFAULT_URL, Bridge, fetch_catalog, parse_args
from comunidad_pro_tech_mcp.oauth import (
    clear_stored_auth,
    create_oauth_token_provider,
    generate_pkce,
    load_stored_auth,
    refresh_oauth_token,
    save_stored_auth,
)


class ParseArgsTest(unittest.TestCase):
    def test_defaults_and_env(self) -> None:
        opts = parse_args(
            [],
            {
                "COMUNIDAD_API_TOKEN": "cpt_live_env",
                "COMUNIDAD_API_URL": "https://custom.test/api/mcp/",
                "COMUNIDAD_MCP_MODE": "codemode",
            },
        )
        self.assertEqual(opts.token, "cpt_live_env")
        self.assertEqual(opts.url, "https://custom.test/api/mcp")
        self.assertTrue(opts.codemode)

    def test_cli_overrides_env_and_login_logout(self) -> None:
        opts = parse_args(
            ["--token", "cpt_live_cli", "--url=https://cli.test/api/mcp/", "--codemode", "--info", "--login", "--logout"],
            {"COMUNIDAD_API_TOKEN": "cpt_live_env"},
        )
        self.assertEqual(opts.token, "cpt_live_cli")
        self.assertEqual(opts.url, "https://cli.test/api/mcp")
        self.assertTrue(opts.codemode)
        self.assertTrue(opts.info)
        self.assertTrue(opts.login)
        self.assertTrue(opts.logout)

    def test_default_url(self) -> None:
        opts = parse_args([], {})
        self.assertEqual(opts.url, DEFAULT_URL)


class BridgeTest(unittest.TestCase):
    def test_missing_token_returns_32001(self) -> None:
        bridge = Bridge(token="")
        res = bridge.handle_line(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize"}))
        self.assertEqual(res["id"], 1)
        self.assertEqual(res["error"]["code"], -32001)
        self.assertIn("COMUNIDAD_API_TOKEN", res["error"]["message"])

    def test_ignores_empty_and_notifications(self) -> None:
        bridge = Bridge(token="")
        self.assertIsNone(bridge.handle_line("   "))
        self.assertIsNone(bridge.handle_line(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"})))

    def test_invalid_json_returns_parse_error(self) -> None:
        bridge = Bridge(token="cpt_live_ok")
        res = bridge.handle_line("{bad json")
        self.assertEqual(res["error"]["code"], -32700)
        self.assertIsNone(res["id"])

    def test_session_id_and_codemode_headers(self) -> None:
        calls = []

        def fake_opener(req):
            body = json.loads(req.data.decode("utf-8"))
            headers = {k.lower(): v for k, v in req.header_items()}
            calls.append((req.full_url, headers, body))
            return 200, {"mcp-session-id": "sess-py-1"}, json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": {"ok": True}})

        bridge = Bridge(url="https://app.test/api/mcp", token="cpt_live_py", codemode=True, opener=fake_opener)
        r1 = bridge.handle_line(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize"}))
        self.assertTrue(r1["result"]["ok"])
        self.assertEqual(bridge.session_id, "sess-py-1")
        self.assertEqual(calls[0][1]["authorization"], "Bearer cpt_live_py")
        self.assertEqual(calls[0][1]["x-mcp-mode"], "codemode")
        self.assertNotIn("mcp-session-id", calls[0][1])

        r2 = bridge.handle_line(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}))
        self.assertTrue(r2["result"]["ok"])
        self.assertEqual(calls[1][1]["mcp-session-id"], "sess-py-1")

    def test_retries_once_on_401_with_get_token(self) -> None:
        seen = []

        def fake_opener(req):
            auth = dict(req.header_items()).get("Authorization")
            seen.append(auth)
            if auth == "Bearer cpt_oa_stale":
                return 401, {}, json.dumps({"jsonrpc": "2.0", "id": 9, "error": {"code": -32001, "message": "Expired"}})
            return 200, {}, json.dumps({"jsonrpc": "2.0", "id": 9, "result": {"ok": True}})

        bridge = Bridge(
            url="https://app.test/api/mcp",
            get_token=lambda force: "cpt_oa_fresh" if force else "cpt_oa_stale",
            opener=fake_opener,
        )
        res = bridge.handle_line(json.dumps({"jsonrpc": "2.0", "id": 9, "method": "ping"}))
        self.assertTrue(res["result"]["ok"])
        self.assertEqual(seen, ["Bearer cpt_oa_stale", "Bearer cpt_oa_fresh"])

    def test_network_and_html_errors_wrapped(self) -> None:
        def failing_opener(_req):
            raise URLError("ECONNREFUSED")

        fail_bridge = Bridge(token="cpt_live_py", opener=failing_opener)
        err_res = fail_bridge.handle_line(json.dumps({"jsonrpc": "2.0", "id": 7, "method": "ping"}))
        self.assertEqual(err_res["id"], 7)
        self.assertEqual(err_res["error"]["code"], -32603)
        self.assertIn("ECONNREFUSED", err_res["error"]["message"])

        html_bridge = Bridge(token="cpt_live_py", opener=lambda _req: (502, {}, "<html>502</html>"))
        html_res = html_bridge.handle_line(json.dumps({"jsonrpc": "2.0", "id": 8, "method": "ping"}))
        self.assertEqual(html_res["id"], 8)
        self.assertEqual(html_res["error"]["code"], -32603)
        self.assertIn("HTTP 502", html_res["error"]["message"])


class OAuthTest(unittest.TestCase):
    def test_pkce_generation(self) -> None:
        verifier, challenge = generate_pkce()
        self.assertGreaterEqual(len(verifier), 43)
        self.assertGreaterEqual(len(challenge), 43)
        self.assertNotEqual(verifier, challenge)

    def test_store_refresh_and_clear_on_15d_expiry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store_path = Path(tmp) / "tokens.json"
            url = "https://app.test/api/mcp"
            save_stored_auth(
                url,
                {
                    "clientId": "cli-1",
                    "tokenEndpoint": "https://app.test/oauth/token",
                    "accessToken": "cpt_oa_old",
                    "refreshToken": "ref_1",
                    "expiresAt": time.time() + 3600,
                },
                store_path,
            )
            self.assertEqual(load_stored_auth(url, store_path)["accessToken"], "cpt_oa_old")

            provider = create_oauth_token_provider(
                url,
                store_path=store_path,
                opener=lambda _req: (
                    200,
                    {},
                    json.dumps({"access_token": "cpt_oa_new", "refresh_token": "ref_2", "expires_in": 3600}),
                ),
            )
            self.assertEqual(provider(False), "cpt_oa_old")
            self.assertEqual(provider(True), "cpt_oa_new")
            self.assertEqual(load_stored_auth(url, store_path)["refreshToken"], "ref_2")

            expired = refresh_oauth_token(
                url,
                load_stored_auth(url, store_path),
                opener=lambda _req: (400, {}, json.dumps({"error": "invalid_grant"})),
                store_path=store_path,
            )
            self.assertIsNone(expired)
            self.assertIsNone(load_stored_auth(url, store_path))
            self.assertFalse(clear_stored_auth(url, store_path))


class FetchCatalogTest(unittest.TestCase):
    def test_fetch_catalog(self) -> None:
        info = fetch_catalog(
            "https://app.test/api/mcp",
            opener=lambda _req: (200, {}, json.dumps({"name": "comunidad-pro-tech", "tools": ["condo_me"]})),
        )
        self.assertEqual(info["name"], "comunidad-pro-tech")
        self.assertEqual(info["tools"], ["condo_me"])


if __name__ == "__main__":
    unittest.main()
