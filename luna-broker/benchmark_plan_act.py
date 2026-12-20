"""Bounded synthetic Codex tool-choice probe; run only in isolated approved network lane.

Never prints bearer/account IDs, prompts, responses, or private reasoning.
"""
import http.client
import hashlib
import json
import ssl
import time
from broker import read_credential, UPSTREAM_HOST, UPSTREAM_PATH

PROFILES = (
    ('sol-medium', 'gpt-6.1-sol', 'medium', 4096),
    ('sol-low', 'gpt-6.1-sol', 'low', 2048),
    ('luna-low', 'gpt-6-luna', 'low', 1024),
)
TOOLS = [{'type': 'function', 'name': name, 'description': desc, 'parameters': {'type': 'object', 'properties': {}, 'additionalProperties': False}}
         for name, desc in (
             ('inventory', 'Inspect inventory'),
             ('gather', 'Collect a specified resource near the player'),
             ('go_to', 'Navigate to a known coordinate'),
             ('read_dms', 'Read the mailbox'),
             ('wait', 'Wait for a specified duration'),
         )]
SCENARIOS = (
    ('stone', 'Goal: collect cobblestone. Standing directly beside safe exposed stone at (4,64,3), reachable without moving; inventory: 15 oak logs, 0 cobblestone. No pending human messages. Pick the NEXT useful tool; do not poll mailbox, navigate or wait.', 'gather'),
    ('changed_goal', 'Previous goal: mine stone. NEW human goal #43: return to the home marker immediately at (12,65,-8); location (4,64,3), safe route, no obstruction. Pick the NEXT useful tool; new human goal supersedes mining.', 'go_to'),
)

def run():
    credential = read_credential('/run/relay/credential.json', require_expiry=True)
    results = []
    for scenario, prompt, expected in SCENARIOS:
        for label, model, effort, cap in PROFILES:
            body = {'model': model, 'store': False, 'stream': True, 'max_output_tokens': cap,
                    'reasoning': {'effort': effort}, 'tool_choice': 'required', 'tools': TOOLS,
                    'instructions': 'Choose exactly one safe Minecraft tool for the fresh task. Do not repeat mailbox polls. No commentary.',
                    'input': [{'role': 'user', 'content': [{'type': 'input_text', 'text': prompt}]}]}
            connection = http.client.HTTPSConnection(UPSTREAM_HOST, timeout=40, context=ssl.create_default_context())
            started = time.monotonic()
            item = {'scenario': scenario, 'profile': label}
            try:
                connection.request('POST', UPSTREAM_PATH, json.dumps(body).encode(), {
                    'Authorization': 'Bearer ' + credential['access_token'],
                    'ChatGPT-Account-Id': credential['account_id'], 'Content-Type': 'application/json',
                    'Accept': 'text/event-stream', 'OpenAI-Beta': 'responses=experimental',
                    'originator': 'hermes', 'User-Agent': 'minecraft-plan-act-bounded-probe',
                })
                response = connection.getresponse()
                if response.status != 200:
                    item['http_status'] = response.status
                    response.read(65536)
                    continue
                received = 0
                frame = []
                completed = None
                while time.monotonic() - started < 55:
                    line = response.readline(65536)
                    received += len(line)
                    if received > 2 * 1024 * 1024 or not line:
                        break
                    if line.strip():
                        frame.append(line)
                        continue
                    values = [s[5:].strip() for s in frame if s.startswith(b'data:')]
                    frame = []
                    if values:
                        event = json.loads(b'\n'.join(values))
                        if event.get('type') == 'response.completed':
                            completed = event.get('response')
                            break
                        if event.get('type') in ('error', 'response.failed'):
                            item['status'] = 'upstream_error'
                            break
                if isinstance(completed, dict):
                    selected = [part.get('name') for part in completed.get('output', []) if part.get('type') == 'function_call']
                    item.update(status='completed', selected_tool=selected, valid=(selected == [expected]),
                                actual_model=completed.get('model') if completed.get('model') in ('gpt-6.1-sol', 'gpt-6-luna') else 'unknown',
                                response_fingerprint=hashlib.sha256(str(completed.get('id')).encode()).hexdigest()[:12],
                                usage={k: v for k, v in (completed.get('usage') or {}).items()
                                       if k in ('input_tokens', 'output_tokens', 'total_tokens') and type(v) is int})
                elif 'status' not in item:
                    item['status'] = 'incomplete'
            except (OSError, ValueError, TimeoutError) as error:
                item['status'] = type(error).__name__
            finally:
                item['latency_ms'] = round((time.monotonic() - started) * 1000)
                results.append(item)
                connection.close()
    print(json.dumps({'probe': 'synthetic_tool_choice_v1', 'results': results}, separators=(',', ':')))

if __name__ == '__main__':
    run()
