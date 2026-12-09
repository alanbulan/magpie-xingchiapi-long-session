"""Isolated Codex app-server client for native compaction regression tests.

Adapted from xiangyu5230/magpie-chat-turn-limit at
5095041417df624a078b5dbb6ecd01b9824537cb, test/codex_protocol_probe.py.
MIT License

Copyright (c) 2026 xiangyu5230

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
"""
import collections
import json
import os
import pathlib
import queue
import subprocess
import tempfile
import threading
import time

class AppServer:
    def __init__(self, base_url, model="gpt-5", provider="probe", env_key=None, child_env=None):
        self.temp = tempfile.TemporaryDirectory(prefix="codex-appserver-probe-")
        self.root = pathlib.Path(self.temp.name)
        self.cwd = self.root / "empty-workspace"
        self.cwd.mkdir()
        isolated_home = self.root / "isolated-codex-home"
        isolated_home.mkdir()
        # This changes only the launched child's actual Codex config location.
        # It never overwrites the invoking process's environment or user config.
        env = os.environ.copy()
        env.update(child_env or {})
        env["CODEX_HOME"] = str(isolated_home)
        config = {
            "model": model,
            "model_provider": provider,
            "model_context_window": 128000,
            "model_auto_compact_token_limit": 100000,
            "model_post_turn_compact_threshold_percent": 0,
            "model_reasoning_effort": "low",
            "model_reasoning_summary": "none",
            "approval_policy": "never",
            "sandbox_mode": "read-only",
            "web_search": "disabled",
            "include_apps_instructions": False,
            "include_collaboration_mode_instructions": False,
            "include_permissions_instructions": False,
            "suppress_unstable_features_warning": True,
            f"model_providers.{provider}.name": "Isolated turn limit test",
            f"model_providers.{provider}.base_url": base_url,
            f"model_providers.{provider}.wire_api": "responses",
            f"model_providers.{provider}.requires_openai_auth": False,
            f"model_providers.{provider}.request_max_retries": 0,
            f"model_providers.{provider}.stream_max_retries": 0,
        }
        if env_key:
            config[f"model_providers.{provider}.env_key"] = env_key
        for feature in (
            "shell_tool", "unified_exec", "apply_patch_freeform", "view_image",
            "image_generation", "multi_agent", "multi_agent_v2", "js_repl",
            "apps", "connectors", "plugins", "remote_plugin", "memories",
            "memory_tool", "code_mode", "code_mode_host", "browser_use",
            "computer_use", "in_app_browser", "goals", "skill_search",
            "remote_models", "api_key_model_discovery", "responses_websockets",
            "responses_websockets_v2", "restored_history_prewarm", "async_compaction",
            "statsig_gates", "daemon_auto_start", "hooks", "codex_hooks",
            "shell_snapshot", "workspace_dependencies", "tool_suggest",
            "default_mode_request_user_input", "collaboration_modes",
            "request_permissions", "request_permissions_tool",
        ):
            config[f"features.{feature}"] = False
        config["features.skip_host_skill_discovery"] = True
        args = ["codex", "app-server", "--stdio"]
        for key, value in config.items():
            args.extend(["-c", key + "=" + json.dumps(value, ensure_ascii=False)])
        self.process = subprocess.Popen(
            args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", bufsize=1,
            cwd=str(self.cwd), env=env,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        self.incoming = queue.Queue()
        self.pending = collections.deque()
        self.stderr_tail = collections.deque(maxlen=30)
        self.next_id = 1
        self.model = model
        self.provider = provider
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def _read_stdout(self):
        for line in self.process.stdout:
            try:
                self.incoming.put(json.loads(line))
            except ValueError:
                pass
        self.incoming.put({"_eof": True})

    def _read_stderr(self):
        for line in self.process.stderr:
            self.stderr_tail.append(line.rstrip())

    def send(self, message):
        self.process.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
        self.process.stdin.flush()

    def _next(self, timeout):
        try:
            message = self.incoming.get(timeout=max(timeout, 0.01))
        except queue.Empty as exc:
            raise TimeoutError("app-server message timeout") from exc
        if message.get("_eof"):
            raise RuntimeError("app-server exited: " + "\n".join(self.stderr_tail))
        if "method" in message and "id" in message:
            # A model call must not invoke a client-owned tool or approval flow.
            self.send({"id": message["id"], "error": {"code": -32601, "message": "Tools unavailable in test"}})
        return message

    def rpc(self, method, params, timeout=60):
        request_id = self.next_id
        self.next_id += 1
        self.send({"id": request_id, "method": method, "params": params})
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            message = self._next(end - time.monotonic())
            if message.get("id") == request_id and "method" not in message:
                if "error" in message:
                    raise RuntimeError(f"{method}: {message['error']}")
                return message.get("result")
            self.pending.append(message)
        raise TimeoutError(method)

    def start(self, instructions="Follow the latest user request. Reply tersely. Do not call tools. When asked to compact, preserve the remembered marker."):
        initialized = self.rpc("initialize", {
            "clientInfo": {"name": "codex_turn_limit_probe", "version": "1.0"},
            "capabilities": {"experimentalApi": True},
        })
        self.send({"method": "initialized", "params": {}})
        started = self.rpc("thread/start", {
            "model": self.model, "modelProvider": self.provider,
            "cwd": str(self.cwd), "ephemeral": True,
            "baseInstructions": instructions, "developerInstructions": "",
            "sandbox": "read-only", "approvalPolicy": "never",
            "dynamicTools": [], "environments": [], "selectedCapabilityRoots": [],
        })
        self.thread_id = started["thread"]["id"]
        return initialized, started

    def wait_turn(self, turn_id=None, timeout=180):
        end = time.monotonic() + timeout
        events = []
        while time.monotonic() < end:
            message = self.pending.popleft() if self.pending else self._next(end - time.monotonic())
            events.append(message)
            if message.get("method") == "turn/completed":
                params = message.get("params", {})
                turn = params.get("turn", {})
                if params.get("threadId") == self.thread_id and (turn_id is None or turn.get("id") == turn_id):
                    return turn, events
        raise TimeoutError("turn/completed")

    def turn(self, text, timeout=180):
        result = self.rpc("turn/start", {
            "threadId": self.thread_id,
            "input": [{"type": "text", "text": text}],
            "effort": "low", "summary": "none", "environments": [],
        })
        return self.wait_turn(result["turn"]["id"], timeout)

    def compact(self, timeout=180):
        self.rpc("thread/compact/start", {"threadId": self.thread_id})
        return self.wait_turn(timeout=timeout)

    def close(self):
        try:
            self.process.stdin.close()
            self.process.wait(timeout=10)
        except (BrokenPipeError, subprocess.TimeoutExpired):
            self.process.terminate()
            self.process.wait(timeout=10)
        try:
            self.temp.cleanup()
        except PermissionError:
            pass
