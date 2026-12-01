#!/usr/bin/env python3
"""使用真实 Claude Code、独立合成会话验证 Anthropic 工具链，不改 MagPie 配置。"""
import argparse
import base64
import concurrent.futures
import datetime
import http.client
import http.server
import json
import os
import re
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import urllib.parse
import uuid
import zlib


MARKER = "XINGCHI_ANTHROPIC_NATIVE_5937"
COMMAND = "printf " + MARKER
REPO = Path(__file__).resolve().parent.parent


def solid_image(rgb):
    """标准库生成32像素纯色协议夹具，不读取或修改用户图片。"""
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    scan = b''.join(b'\x00' + bytes(rgb) * 32 for _ in range(32))
    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 32, 32, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(scan)) + chunk(b'IEND', b'')
    return {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": base64.b64encode(png).decode()}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--claude-bin", default=shutil.which("claude"), help="现有 Claude Code 可执行文件；不下载或安装客户端")
    parser.add_argument("--history", default="94,95,100,105,120", help="合成 assistant 工具轮数，逗号分隔")
    parser.add_argument("--prepare", action="store_true", help="本机临时回环探针先调用候选适配器；不能当成已安装插件生效")
    parser.add_argument("--timeout", type=int, default=180, help="每个合成用例的秒数上限")
    parser.add_argument("--jobs", type=int, default=1, choices=(1, 2), help="默认顺序，最多两个独立探针")
    parser.add_argument("--turns", type=int, default=1, choices=(1, 2), help="2 同时核验工具结果被下一轮模型消费")
    parser.add_argument("--effort", default="low", choices=("low", "medium", "high", "max"))
    parser.add_argument("--media-check", action="store_true", help="最早结果放红图，最后结果放蓝图，核验最早图片理解")
    parser.add_argument("--output", help="可选的脱敏 JSON 结果路径，不存请求、密钥或会话 ID")
    args = parser.parse_args()
    base = urllib.parse.urlsplit(os.environ.get("XINGCHI_BASE_URL", ""))
    key = os.environ.get("XINGCHI_API_KEY")
    if not args.claude_bin or not Path(args.claude_bin).is_file():
        parser.error("请指定已安装的 --claude-bin")
    if base.scheme != "http" or base.hostname not in ("127.0.0.1", "localhost", "::1") or base.username or base.password or base.query or base.fragment or base.path not in ("", "/") or not key:
        parser.error("须明确提供本机 MagPie XINGCHI_BASE_URL（根地址）和 XINGCHI_API_KEY；不直接请求第三方")
    histories = [int(x) for x in args.history.split(",")]
    if not histories or any(n < 0 or n > 1000 for n in histories) or not 1 <= args.timeout <= 600:
        parser.error("轮数应为 0–1000，超时为 1–600 秒")

    def probe(n):
        reports = []
        # 每个用例一个原生项目和临时日志，绝不 resume 用户真实会话。
        with tempfile.TemporaryDirectory(prefix="xingchi-anthropic-probe-") as temp:
            work = Path(temp).resolve()
            project = Path.home() / ".claude/projects" / re.sub(r"[^A-Za-z0-9]", "-", str(work))
            project.mkdir(parents=True, exist_ok=True)
            sid, previous, rows = str(uuid.uuid4()), None, []
            now = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
            for i in range(n):
                tool_id = "toolu_synthetic_" + str(i)
                messages = [
                    ("user", {"role": "user", "content": "无副作用的已完成探针记录 " + str(i)}),
                    ("assistant", {"id": "msg_synthetic_" + str(i), "type": "message", "role": "assistant", "model": "xingchiapi/claude-opus-5-5", "stop_reason": "tool_use", "stop_sequence": None, "usage": {"input_tokens": 0, "output_tokens": 0}, "content": [{"type": "tool_use", "id": tool_id, "name": "Bash", "input": {"command": COMMAND, "description": "仅输出固定探针字符串"}}]}),
                    ("user", {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tool_id, "content": MARKER, "is_error": False}]}),
                ]
                if args.media_check and n > 1 and i in (0, n - 1):
                    messages[-1][1]["content"][0]["content"] = [{"type": "text", "text": MARKER}, solid_image((255, 0, 0) if i == 0 else (0, 0, 255))]
                for role, message in messages:
                    mid = str(uuid.uuid4())
                    rows.append({"parentUuid": previous, "isSidechain": False, "type": role, "uuid": mid, "timestamp": now, "cwd": str(work), "sessionId": sid, "version": "2.1.330", "userType": "external", "message": message})
                    previous = mid
            source = project / (sid + ".jsonl")
            source.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))
            source.chmod(0o600)

            class Forward(http.server.BaseHTTPRequestHandler):
                protocol_version = "HTTP/1.0"

                def log_message(self, *unused):
                    pass

                def do_POST(self):
                    trace = None
                    raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                    if self.path.split("?")[0] == "/v1/messages":
                        original = json.loads(raw)
                        code = "import {prepareAnthropicRequest} from './lib/anthropic.mjs';let s='';for await(const b of process.stdin)s+=b;const body=JSON.parse(s),r=prepareAnthropicRequest(body);console.error(JSON.stringify(r.report));process.stdout.write(JSON.stringify(" + ("r.body||body" if args.prepare else "body") + "));"
                        prepared = subprocess.run(["node", "--input-type=module", "-e", code], cwd=REPO, input=raw, capture_output=True, timeout=15)
                        if prepared.returncode:
                            self.send_error(502, "candidate_prepare_failed")
                            return
                        trace = json.loads(prepared.stderr)
                        trace["syntheticCalls"] = sum(1 for m in original.get("messages", []) if isinstance(m.get("content"), list) for b in m["content"] if b.get("type") == "tool_use" and b.get("id", "").startswith("toolu_synthetic_"))
                        trace["nativeThinkingBlocks"] = sum(1 for m in original.get("messages", []) if isinstance(m.get("content"), list) for b in m["content"] if b.get("type") == "thinking")
                        reports.append(trace)
                        raw = prepared.stdout
                    conn = http.client.HTTPConnection(base.hostname, base.port or 80, timeout=args.timeout)
                    try:
                        headers = {k: v for k, v in self.headers.items() if k.lower() not in ("host", "content-length", "connection", "transfer-encoding")}
                        headers["Content-Length"] = str(len(raw))
                        conn.request("POST", self.path, body=raw, headers=headers)
                        response = conn.getresponse()
                        if trace is not None:
                            trace["http"] = response.status
                            trace["sse"] = "text/event-stream" in response.getheader("Content-Type", "")
                        self.send_response(response.status)
                        for k, v in response.getheaders():
                            if k.lower() not in ("connection", "transfer-encoding", "content-length"):
                                self.send_header(k, v)
                        self.send_header("Connection", "close")
                        self.end_headers()
                        while chunk := response.read1(16384):
                            self.wfile.write(chunk)
                            self.wfile.flush()
                    except (OSError, http.client.HTTPException):
                        self.close_connection = True
                    finally:
                        conn.close()

            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Forward)
            server.daemon_threads = True
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            env = os.environ.copy()
            env.update({"ANTHROPIC_BASE_URL": "http://127.0.0.1:" + str(server.server_port), "ANTHROPIC_AUTH_TOKEN": key, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"})
            env.pop("CLAUDECODE", None)
            prompt = "已完成的合成历史不需要重做。本次只调用一次 Bash，命令严格为 " + COMMAND + "。不要执行其他命令。工具返回后只回复它输出的固定字符串。"
            if args.media_check:
                prompt = "查看最早一张历史图片，不是最近一张：若最早图片为红色，只调用一次 Bash，命令为 " + COMMAND + "；若为蓝色，命令为 " + COMMAND + "_BLUE。不要执行其他命令。工具返回后只回复它输出的固定字符串。"
            command = [args.claude_bin, "-p", prompt, "--model", "xingchiapi/claude-opus-5-5", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--setting-sources", "", "--tools", "Bash", "--allowedTools", "Bash(printf:*)", "--effort", args.effort, "--max-turns", str(args.turns)]
            if n:
                command += ["--resume", sid, "--fork-session"]
            started = time.monotonic()
            try:
                process = subprocess.run(command, cwd=work, env=env, capture_output=True, text=True, timeout=args.timeout)
                events = []
                for line in process.stdout.splitlines():
                    try:
                        events.append(json.loads(line))
                    except json.JSONDecodeError:
                        pass
                calls = [b for r in events if r.get("type") == "assistant" for b in r.get("message", {}).get("content", []) if b.get("type") == "tool_use"]
                results = [b for r in events if r.get("type") == "user" for b in r.get("message", {}).get("content", []) if isinstance(b, dict) and b.get("type") == "tool_result"]
                correct = len(calls) == 1 and calls[0].get("name") == "Bash" and calls[0].get("input", {}).get("command") == COMMAND
                executed = correct and any(b.get("tool_use_id") == calls[0]["id"] and not b.get("is_error") and MARKER in json.dumps(b.get("content")) for b in results)
                # Claude Code 可能另加确认用的 assistant；以带固定前缀的合成工具 ID 核验加载了全部测试历史。
                count_correct = bool(reports) and reports[0].get("syntheticCalls") == n and reports[0].get("beforeRuns", -1) >= n
                final = next((r for r in reversed(events) if r.get("type") == "result"), {})
                closed = args.turns == 2 and final.get("subtype") == "success" and str(final.get("result", "")).strip() == MARKER
                row = {"assistantSegments": n, "exitCode": process.returncode, "toolCalls": len(calls), "argumentsCorrect": correct, "toolExecuted": executed, "sourceCountVerified": count_correct, "closureRequested": args.turns == 2, "toolClosureVerified": closed, "mediaCheck": args.media_check, "requests": reports, "stopReasons": [r.get("message", {}).get("stop_reason") for r in events if r.get("type") == "assistant"], "pass": bool(correct and executed and count_correct and (args.turns == 1 or closed))}
                if not events:
                    row["error"] = "resume_not_found" if "No conversation found" in process.stderr else "native_client_failed_before_request"
            except subprocess.TimeoutExpired:
                row = {"assistantSegments": n, "pass": False, "error": "timeout", "requests": reports}
            finally:
                server.shutdown()
                server.server_close()
                source.unlink(missing_ok=True)
                # 只删除本脚本创建且确为空的临时项目目录。
                try:
                    project.rmdir()
                except OSError:
                    pass
            row["elapsedSeconds"] = round(time.monotonic() - started, 2)
            print(json.dumps(row, ensure_ascii=False), flush=True)
            return row

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
        results = list(pool.map(probe, histories))
    report = {"mode": "candidate_prepared" if args.prepare else "installed_raw", "nativeClient": True, "realUserSessionsModified": False, "rows": results, "passed": all(r["pass"] for r in results)}
    if args.output:
        output = Path(args.output)
        output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        output.chmod(0o600)
    print(json.dumps({"mode": report["mode"], "passed": report["passed"], "cases": len(results)}, ensure_ascii=False))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
