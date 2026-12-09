"""Installed Codex -> installed MagPie -> local fixture, with isolated config.

Run: python3 test/native-compaction.py
The fixture checks the actual requests and returns a fixed summary. This proves
the client compaction lifecycle, not the quality of a real model's summary.
"""
import collections
import http.client
import http.server
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time

from support.codex_client import AppServer

ROOT = Path(__file__).resolve().parents[1]
MODEL = 'gpt-6.1-sol'
MARKER = 'XINGCHI_NATIVE_MEMORY_6149'


def run_scenario(name, item_limit=10000, takeover=False, upstream_limit=False):
    boundary = 3 if upstream_limit else item_limit // 2 if item_limit < 95 else 95
    rows, errors, notifications = [], [], []
    tail = collections.deque(maxlen=30)
    with tempfile.TemporaryDirectory(prefix='xingchi-native-') as directory:
        root = Path(directory)
        config = root / 'config'
        env = {k: v for k, v in os.environ.items() if not k.startswith('MAGPIE_')}
        env.update(XDG_CONFIG_HOME=str(config), XDG_CACHE_HOME=str(root / 'cache'),
                   XDG_STATE_HOME=str(root / 'state'), MAGPIE_NO_ACCOUNTS='1', DO_NOT_TRACK='1',
                   MAGPIE_BUN=shutil.which('bun'))
        counter_dir = config / 'magpie/plugin-state/magpie-xingchiapi-long-session'
        gateway = client = None

        def cli(*args):
            result = subprocess.run(['magpie', *map(str, args)], env=env, cwd=root,
                                    capture_output=True, text=True, timeout=30)
            if result.returncode:
                raise RuntimeError('MagPie test setup: ' + (result.stdout + result.stderr)[-3000:])
            return result.stdout

        def counters():
            return sorted(window['attempts'] for file in counter_dir.glob('*.json')
                          for window in json.loads(file.read_text())['windows'].values())

        def install():
            cli('plugin', 'add', ROOT)
            cli('plugin', 'options', ROOT, json.dumps({'codexCompaction': 'usage-signal',
                'modelItemLimit': item_limit, 'imageCompression': False, 'gatewayTimeoutMs': 30000}))

        def stop_gateway():
            nonlocal gateway
            if gateway and gateway.poll() is None:
                gateway.terminate()
                gateway.wait(timeout=10)
            gateway = None

        def start_gateway():
            nonlocal gateway
            gateway = subprocess.Popen(['magpie', 'serve'], env=env, cwd=root, stdout=subprocess.PIPE,
                                       stderr=subprocess.STDOUT, text=True)
            def read():
                for line in gateway.stdout:
                    tail.append(line.rstrip())
            threading.Thread(target=read, daemon=True).start()
            for _ in range(100):
                if gateway.poll() is not None:
                    raise RuntimeError('Test gateway exited: ' + '\n'.join(tail))
                connection = http.client.HTTPConnection('127.0.0.1', gateway_port, timeout=.3)
                try:
                    connection.request('GET', '/v1/models')
                    reply = connection.getresponse(); reply.read()
                    if reply.status == 200:
                        return
                except OSError:
                    pass
                finally:
                    connection.close()
                time.sleep(.1)
            raise TimeoutError('Test gateway startup')

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                payload = json.dumps({'object': 'list', 'data': [{'id': MODEL, 'object': 'model'}]}).encode()
                self.send_response(200); self.send_header('Content-Type', 'application/json')
                self.end_headers(); self.wfile.write(payload)

            def do_POST(self):
                try:
                    body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                    assert '__xingchi_session_v1' not in body and '__xingchi_image_candidates_v1' not in body
                    metadata = body.get('client_metadata', {})
                    turn = metadata.get('x-codex-turn-metadata', {})
                    if isinstance(turn, str):
                        turn = json.loads(turn)
                    inputs = body.get('input', [])
                    compact = turn.get('request_kind') == 'compaction' or self.path.endswith('/compact') or \
                        'CONTEXT CHECKPOINT COMPACTION' in json.dumps(inputs[-1:])
                    number = len(rows) + 1
                    assert number <= boundary + 5, 'Unexpected compaction loop'
                    rows.append({'number': number, 'compaction': compact, 'window': metadata.get('x-codex-window-id'),
                        'session': metadata.get('session_id'), 'inputItems': len(inputs), 'counter': counters(),
                        'marker': MARKER in json.dumps(body)})
                    if upstream_limit and number == boundary:
                        data = json.dumps({'error': {'type': 'invalid_request_error', 'code': 'session_turn_limit_exceeded',
                            'message': 'session_turn_limit_exceeded: local fixture limit'}}).encode()
                        self.send_response(400); self.send_header('Content-Type', 'application/json')
                        self.send_header('Content-Length', str(len(data))); self.end_headers(); self.wfile.write(data)
                        return
                    text = f'Remember {MARKER}. Continue the task.' if compact else MARKER if number > boundary else 'OK'
                    if number > boundary and not rows[-1]['marker']:
                        text = 'MARKER_MISSING'
                    texts = [text] if compact else ['Fixture progress.', text]
                    output, events = [], []
                    rid = f'resp_{number}'
                    events.append({'type': 'response.created', 'response': {'id': rid, 'object': 'response', 'model': MODEL, 'status': 'in_progress'}})
                    for index, value in enumerate(texts):
                        item = {'id': f'msg_{number}_{index}', 'type': 'message', 'role': 'assistant', 'status': 'completed',
                            'phase': 'final_answer' if index == len(texts) - 1 else 'commentary',
                            'content': [{'type': 'output_text', 'text': value, 'annotations': []}]}
                        output.append(item)
                        events.extend([
                            {'type': 'response.output_item.added', 'output_index': index, 'item': {**item, 'status': 'in_progress', 'content': []}},
                            {'type': 'response.output_text.delta', 'item_id': item['id'], 'output_index': index, 'content_index': 0, 'delta': value},
                            {'type': 'response.output_item.done', 'output_index': index, 'item': item},
                        ])
                    events.append({'type': 'response.completed', 'response': {'id': rid, 'object': 'response', 'status': 'completed',
                        'model': MODEL, 'error': None, 'output': output,
                        'usage': {'input_tokens': 10000, 'output_tokens': 5, 'total_tokens': 10005}}})
                    data = ''.join(f'event: {event["type"]}\ndata: {json.dumps(event)}\n\n' for event in events).encode()
                    self.send_response(200); self.send_header('Content-Type', 'text/event-stream')
                    self.send_header('Content-Length', str(len(data))); self.end_headers(); self.wfile.write(data)
                except Exception as error:
                    errors.append(str(error)); self.send_error(500, 'Local fixture failed')

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            assert str(config / 'magpie') in cli('data'), 'Config is not isolated'
            cli('plugin', 'preset', 'all')
            if not takeover:
                install()
            cli('provider', 'add', 'xingchiapi', 'id=xingchiapi', f'responses=http://127.0.0.1:{server.server_port}/v1',
                'key=offline-fixture-only', f'models={MODEL}', 'list=off', 'errors=pass', 'patience=off', 'socket=off', 'codex=as-sent')
            with socket.socket() as reservation:
                reservation.bind(('127.0.0.1', 0)); gateway_port = reservation.getsockname()[1]
            env['MAGPIE_ADDR'] = f'127.0.0.1:{gateway_port}'
            start_gateway()
            client = AppServer(f'http://127.0.0.1:{gateway_port}/v1', model=f'xingchiapi/{MODEL}', child_env=env)
            client.start()
            for number in range(1, boundary + (2 if upstream_limit else 3)):
                if takeover and number == boundary:
                    stop_gateway(); install(); start_gateway()
                # Restart after the first request to exercise disk recovery.
                if not takeover and number == 2:
                    stop_gateway(); start_gateway()
                prompt = f'Remember {MARKER}. Reply OK.' if number == 1 else 'Reply with the marker.' if number > boundary else 'Reply OK.'
                turn, events = client.turn(prompt, timeout=45)
                if upstream_limit and number == boundary:
                    assert turn['status'] == 'failed', 'The upstream error must reach the client'
                    assert 'session_turn_limit_exceeded' in json.dumps(turn.get('error')), turn.get('error')
                    compacted, compact_events = client.compact(timeout=45)
                    assert compacted['status'] == 'completed', compacted.get('error')
                    notifications.extend(compact_events)
                    turn, events = client.turn('Reply with the marker.', timeout=45)
                assert turn['status'] == 'completed', turn.get('error')
                notifications.extend(events)
                if number > boundary:
                    texts = [event.get('params', {}).get('item', {}).get('text', '') for event in events if event.get('method') == 'item/completed']
                    assert MARKER in '\n'.join(texts), 'Memory marker did not survive compaction'
                if number in (1, boundary, boundary + 2):
                    print(json.dumps({'scenario': name, 'turn': number, 'upstreamRequests': len(rows)}), flush=True)
            assert not errors, errors
            compactions = [row for row in rows if row['compaction']]
            assert len(compactions) == 1 and compactions[0]['number'] == boundary + 1, rows
            assert len(rows) == boundary + 3
            assert rows[boundary - 1]['counter'] == [boundary], rows[boundary - 1]
            assert compactions[0]['counter'] == [boundary]
            assert rows[-2]['counter'] == [1, boundary] and rows[-1]['counter'] == [2, boundary]
            assert len({row['session'] for row in rows}) == 1
            assert rows[-1]['window'] != rows[0]['window']
            if not upstream_limit:
                assert rows[-1]['inputItems'] < rows[boundary - 1]['inputItems']
            assert any(event.get('method') == 'thread/compacted' or
                event.get('params', {}).get('item', {}).get('type') == 'contextCompaction' for event in notifications)
            return {'scenario': name, 'passed': True, 'ordinaryBeforeCompaction': boundary,
                'nativeCompactions': len(compactions), 'manualCompactionAfterUpstreamError': upstream_limit,
                'resumedRequests': 2, 'counterAfter': rows[-1]['counter'],
                'inputItemsBefore': rows[boundary - 1]['inputItems'], 'inputItemsAfter': rows[-1]['inputItems']}
        except BaseException:
            print('Gateway diagnostic tail:\n' + '\n'.join(tail), flush=True)
            raise
        finally:
            if client:
                client.close()
            stop_gateway()
            server.shutdown(); server.server_close()


if __name__ == '__main__':
    results = [run_scenario('95-requests'), run_scenario('history-takeover', takeover=True),
               run_scenario('model-items', item_limit=10), run_scenario('upstream-limit', upstream_limit=True)]
    print(json.dumps({'passed': True, 'results': results}, indent=2))
