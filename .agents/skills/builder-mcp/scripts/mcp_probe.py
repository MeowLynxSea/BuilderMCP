#!/usr/bin/env python3
"""探测本机运行的 Builder MCP：打印场景摘要、可用工具和当前生效的限额。

用法：
    python3 mcp_probe.py                       # 默认 http://127.0.0.1:38741/mcp
    python3 mcp_probe.py --url http://127.0.0.1:9000/mcp
    python3 mcp_probe.py --port 9000
    python3 mcp_probe.py --raw                 # 打印完整的 get_scene 返回

只读：探针只发 initialize / tools/list / get_scene，不会改动场景。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request

DEFAULT_PORT = int(os.environ.get("BUILDER_MCP_PORT", "38741"))
DEFAULT_URL = f"http://127.0.0.1:{DEFAULT_PORT}/mcp"
PROTOCOL_VERSION = "2025-06-18"


class Rpc:
    """一个够用的 Streamable HTTP 客户端：握手、发请求、收 JSON-RPC 响应。"""

    def __init__(self, url: str, timeout: float) -> None:
        self.url = url
        self.timeout = timeout
        self.session: str | None = None
        self.next_id = 0

    def _post(self, payload: dict) -> tuple[str, bytes]:
        request = urllib.request.Request(
            self.url,
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
                **({"Mcp-Session-Id": self.session} if self.session else {}),
            },
        )
        with urllib.request.urlopen(request, timeout=self.timeout) as response:
            if not self.session:
                self.session = response.headers.get("Mcp-Session-Id")
            return response.headers.get("Content-Type", ""), response.read()

    @staticmethod
    def _unwrap(content_type: str, body: bytes) -> dict:
        text = body.decode("utf-8", "replace")
        if "text/event-stream" not in content_type:
            return json.loads(text) if text.strip() else {}
        # SSE：每个事件的数据行是一条 JSON。
        for line in text.splitlines():
            if line.startswith("data:"):
                chunk = line[5:].strip()
                if chunk:
                    return json.loads(chunk)
        return {}

    def request(self, method: str, params: dict | None = None) -> dict:
        self.next_id += 1
        payload = {"jsonrpc": "2.0", "id": self.next_id, "method": method}
        if params is not None:
            payload["params"] = params
        content_type, body = self._post(payload)
        message = self._unwrap(content_type, body)
        if "error" in message:
            raise RuntimeError(f"{method} 失败：{json.dumps(message['error'], ensure_ascii=False)}")
        return message.get("result", {})

    def notify(self, method: str, params: dict | None = None) -> None:
        payload = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        self._post(payload)

    def handshake(self) -> dict:
        result = self.request(
            "initialize",
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "builder-mcp-probe", "version": "1"},
            },
        )
        self.notify("notifications/initialized")
        return result

    def call(self, name: str, arguments: dict | None = None) -> dict:
        result = self.request("tools/call", {"name": name, "arguments": arguments or {}})
        if result.get("isError"):
            raise RuntimeError(f"{name} 返回错误：{self._text(result)}")
        return self._json(result)

    @staticmethod
    def _text(result: dict) -> str:
        for item in result.get("content", []):
            if item.get("type") == "text":
                return item.get("text", "")
        return json.dumps(result, ensure_ascii=False)

    @staticmethod
    def _json(result: dict) -> dict:
        for item in result.get("content", []):
            if item.get("type") == "text":
                try:
                    return json.loads(item.get("text", "{}"))
                except json.JSONDecodeError:
                    return {"text": item.get("text", "")}
        return {}


def limits_of(tools: list[dict]) -> dict:
    """从工具 schema 里挑出上限字段：这些就是当前生效的限额。"""
    picked: dict[str, object] = {}
    for tool in tools:
        schema = tool.get("inputSchema", {})
        for name, spec in schema.get("properties", {}).items():
            for key in ("maxItems", "maximum", "maxLength"):
                if key in spec:
                    picked.setdefault(f"{tool['name']}.{name}.{key}", spec[key])
    return picked


def main() -> int:
    parser = argparse.ArgumentParser(description="探测本机 Builder MCP")
    parser.add_argument("--url", default=DEFAULT_URL, help=f"MCP 地址（默认 {DEFAULT_URL}）")
    parser.add_argument("--port", type=int, help="端口，等于 --url 默认地址的端口")
    parser.add_argument("--timeout", type=float, default=10.0, help="单次请求超时秒数")
    parser.add_argument("--raw", action="store_true", help="打印完整的 get_scene 返回")
    args = parser.parse_args()

    url = args.url
    if args.port:
        url = f"http://127.0.0.1:{args.port}/mcp"

    client = Rpc(url, args.timeout)
    try:
        server = client.handshake()
        tools = client.request("tools/list").get("tools", [])
        scene = client.call("get_scene", {})
    except urllib.error.URLError as error:
        print(f"连不上 {url}：{error}", file=sys.stderr)
        print("桌面应用是否已启动？端口是否被 BUILDER_MCP_PORT 改过？", file=sys.stderr)
        return 2
    except RuntimeError as error:
        print(str(error), file=sys.stderr)
        return 3

    if args.raw:
        print(json.dumps(scene, ensure_ascii=False, indent=2))
        return 0

    summary = {
        "server": server.get("serverInfo", {}),
        "session": bool(client.session),
        "tools": [tool["name"] for tool in tools],
        "limits": limits_of(tools),
        "scene": scene,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
