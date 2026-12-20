"""Ephemeral, authenticated, model-locked Codex relay. No refresh credentials."""
import base64
import copy
import hmac
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
from typing import cast
import ssl
import time
from datetime import datetime, timezone

MODEL = 'gpt-6-luna'
SUPPORTED_MODELS = frozenset({MODEL, 'gpt-6.1-sol', 'gpt-6.1-terra'})
UPSTREAM_HOST = 'chatgpt.com'
UPSTREAM_PATH = '/backend-api/codex/responses'
MAX_BODY = 4 * 1024 * 1024  # Long resident sessions exceed 1 MB before compaction.
MAX_RESPONSE = 8 * 1024 * 1024
MAX_REQUESTS = 100
TRIAL_TTL = 1200


def write_observability(receipt):
    """Best-effort sanitized receipt; independent of the gameplay response path."""
    if os.environ.get('OBS_AUDIT_ENABLED') != '1':
        return
    try:
        event = receipt.get('event')
        if event not in {'completed', 'relay_error', 'response_error', 'upstream_error', 'payload_rejected'}:
            return
        record = {'time': datetime.now(timezone.utc).isoformat(), 'event': event}
        if event == 'completed':
            if receipt.get('model') not in SUPPORTED_MODELS:
                return
            record['model'] = receipt['model']
            if receipt.get('lane') in {'plan', 'act'}:
                record['lane'] = receipt['lane']
            if type(receipt.get('seconds')) in (int, float) and 0 <= receipt['seconds'] <= 3600:
                record['seconds'] = receipt['seconds']
            usage = receipt.get('usage')
            record['usage'] = {k: v for k, v in (usage.items() if isinstance(usage, dict) else ())
                               if k in {'input_tokens', 'output_tokens', 'total_tokens', 'cached_tokens'}
                               and type(v) is int and 0 <= v <= 100000000}
        elif event == 'relay_error' and receipt.get('class') in {
                'TimeoutError', 'ValueError', 'ConnectionError', 'OSError',
                'BrokenPipeError', 'ConnectionResetError', 'RemoteDisconnected', 'HTTPException'}:
            record['class'] = receipt['class']
        path = Path('/audit/relay.jsonl')
        data = (json.dumps(record, separators=(',', ':')) + '\n').encode()
        if path.exists() and path.stat().st_size + len(data) > 2 * 1024 * 1024:
            path.replace(path.with_name('relay.1.jsonl'))
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'ab') as stream:
            stream.write(data)
    except (OSError, ValueError, TypeError):
        pass  # Observability failure must not affect a model response or gameplay.
ALLOWED_TOOLS = {
    'observe_world', 'inventory', 'stop_action', 'move', 'look', 'read_chat', 'post_chat', 'wait',
    'go_to', 'return_to_surface', 'gather', 'break_block', 'craft', 'equip', 'session_history',
}
RESIDENT_TOOLS = {
    'observe_world', 'look', 'inspect_block', 'craft', 'furnace', 'smelt',
    'message_status', 'send_dm', 'read_dms', 'read_chat', 'post_chat',
    'read_plan', 'append_plan', 'gather', 'break_block', 'break_area',
    'stop_action', 'go_to', 'move', 'return_to_surface', 'door',
    'go_through_door', 'flee', 'inventory', 'interact_block',
    'interact_entity', 'equip', 'eat', 'use_item', 'select_hotbar',
    'drop_item', 'sleep', 'wake', 'view_window', 'click_slot',
    'close_window', 'open_container', 'deposit', 'withdraw', 'place',
    'place_line', 'wait', 'standby', 'session_history', 'record_work',
    'manage_work', 'harvest_wheat', 'lead_animal', 'save_recipe', 'run_recipe', 'delete_recipe', 'work_board', 'mine_tunnel', 'find_ore', 'lookup', 'light_area', 'guard', 'attack', 'shoot', 'workspace_read',
    'workspace_write', 'workspace_list', 'execute_plan', 'publish_status',
}
ACT_TOOLS = frozenset({
    'observe_world', 'inventory', 'look', 'inspect_block', 'gather', 'break_block',
    'craft', 'equip', 'go_to', 'move', 'stop_action', 'place', 'wait',
})


def validate_lanes(lanes):
    if not isinstance(lanes, dict) or set(lanes) != {'plan', 'act'}:
        raise ValueError('Explicit plan and act lanes required')
    result = {}
    for name, item in lanes.items():
        if not isinstance(item, dict) or set(item) != {'model', 'reasoning', 'max_output_tokens'}:
            raise ValueError('Invalid lane configuration')
        model, effort, cap = item['model'], item['reasoning'], item['max_output_tokens']
        if model not in SUPPORTED_MODELS or effort not in {'minimal', 'low', 'medium'}:
            raise ValueError('Unsupported OpenAI model or reasoning')
        if model == MODEL and effort != 'low':
            raise ValueError('Luna only supports configured low reasoning')
        if type(cap) is not int or not 256 <= cap <= (1024 if model == MODEL else 4096):
            raise ValueError('Invalid lane output cap')
        result[name] = dict(item)
    return result


SUMMARY_OUTPUT_TOKENS = 4096
ADAPTIVE_ACTORS = {'gpt-6.1-sol': (('gpt-6.1-sol', 'low'), ('gpt-6.1-terra', 'low')),
                   'gpt-6.1-terra': (('gpt-6.1-terra', 'low'), ('gpt-6.1-terra', 'medium'))}
OBSERVATION_PREFIX = 'Current observation (fresh for this decision):\n'

def text_parts(item):
    content = item.get('content')
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(part.get('text', '') for part in content if isinstance(part, dict) and isinstance(part.get('text'), str))
    return ''

def output_text(item):
    value = item.get('output')
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return '\n'.join(part.get('text', '') for part in value if isinstance(part, dict) and isinstance(part.get('text'), str))
    return ''

def failed_output(text):
    try:
        value = json.loads(text)
    except ValueError:
        return False
    return isinstance(value, dict) and (value.get('isError') is True or
                                        isinstance(value.get('error'), str) or
                                        value.get('success') is False)

class AdaptiveRouter:
    """Route reasoning within one locked SDK session; not a tool-restricted actor."""
    def __init__(self, max_acts=4):
        self.goal = None
        self.output_id = None
        self.acts = 0
        self.last_lane = None
        self.max_acts = max_acts

    def inspect(self, items):
        if not isinstance(items, list):
            raise ValueError('Invalid adaptive input')
        goal = None
        latest = None
        for index, item in enumerate(items):
            if not isinstance(item, dict):
                raise ValueError('Invalid adaptive input item')
            if item.get('role') == 'user':
                content = item.get('content')
                if (isinstance(content, list) and len(content) == 1 and
                    isinstance(content[0], dict) and content[0].get('type') == 'input_text' and
                    isinstance(content[0].get('text'), str) and
                    content[0]['text'].startswith(OBSERVATION_PREFIX)):
                    continue
                goal = (index, text_parts(item))
            if item.get('type') == 'function_call_output':
                latest = item
        return goal, latest

    def select(self, items):
        goal, latest = self.inspect(items)
        if self.last_lane is None or goal != self.goal or self.acts >= self.max_acts:
            return 'plan'
        if latest is None or not isinstance(latest.get('call_id'), str):
            return 'plan'
        if latest['call_id'] == self.output_id:
            return 'plan'
        outputs = [item for item in items if isinstance(item, dict) and item.get('type') == 'function_call_output']
        prior = next((i for i in range(len(outputs) - 1, -1, -1)
                      if outputs[i].get('call_id') == self.output_id), -1)
        for item in outputs[prior + 1:]:
            result = output_text(item)
            parts = item.get('output')
            if (item.get('isError') is True or 'NEW PRIVATE MESSAGE' in result or
                failed_output(result) or
                (isinstance(parts, list) and any(
                    failed_output(part.get('text', '')) for part in parts if isinstance(part, dict)))):
                return 'plan'
        return 'act'

    def invalidate(self):
        self.acts = 0
        self.last_lane = None

    def completed(self, lane, items):
        goal, latest = self.inspect(items)
        if goal != self.goal or lane == 'plan':
            self.acts = 0
        else:
            self.acts += 1
        self.goal = goal
        self.output_id = latest.get('call_id') if latest else None
        self.last_lane = lane


def normalize(body, *, profile='trial', model=MODEL, lane=None, lanes=None, adaptive=False):
    if profile not in {'trial', 'persistent'}:
        raise ValueError('Unknown relay profile')
    selected = None
    client_model = model
    if lanes is not None:
        if lane not in lanes:
            raise ValueError('Unconfigured lane')
        selected = lanes[lane]
        model = selected['model']
    elif lane is not None:
        raise ValueError('Lane not configured')
    allowed = ACT_TOOLS if lane == 'act' and not adaptive else (ALLOWED_TOOLS if profile == 'trial' else RESIDENT_TOOLS)
    expected_client_model = client_model if adaptive else model
    if model not in SUPPORTED_MODELS or not isinstance(body, dict) or body.get('model') != expected_client_model or body.get('stream') is not True:
        raise ValueError('Only the configured OpenAI streaming model is permitted')
    items = copy.deepcopy(body.get('input'))
    if not isinstance(items, list):
        raise ValueError('Input must be a list')
    instructions = []
    messages = []
    for item in items:
        if not isinstance(item, dict):
            raise ValueError('Invalid input item')
        if item.get('type') == 'function_call_output' and isinstance(item.get('output'), list):
            parts = item['output']
            if any(not isinstance(p, dict) or p.get('type') != 'input_text' for p in parts):
                raise ValueError('Only text tool outputs are permitted')
            item['output'] = '\n'.join(p.get('text', '') for p in parts)
        content = item.get('content')
        if isinstance(content, list):
            for part in content:
                if not isinstance(part, dict) or part.get('type') not in {'input_text', 'output_text'}:
                    raise ValueError('Only text inputs are permitted')
                part.pop('prompt_cache_breakpoint', None)
        if item.get('role') in {'developer', 'system'}:
            if isinstance(content, str):
                instructions.append(content)
            elif isinstance(content, list):
                instructions.extend(part.get('text', '') for part in content)
            else:
                raise ValueError('Invalid instructions')
        else:
            messages.append(item)
    tools = body.get('tools', [])
    if not isinstance(tools, list) or len(tools) > len(allowed):
        raise ValueError('Invalid tools')
    names = []
    for tool in tools:
        if not isinstance(tool, dict) or tool.get('type') != 'function' or tool.get('name') not in allowed:
            raise ValueError('Only approved chat/movement function tools are permitted')
        names.append(tool['name'])
    if len(names) != len(set(names)):
        raise ValueError('Duplicate tools')
    out = {
        'model': model, 'store': False, 'stream': True,
        'instructions': '\n\n'.join(instructions) or 'Use only the supplied Minecraft chat and movement tools.',
        'input': messages,
        'max_output_tokens': selected['max_output_tokens'] if selected else (4096 if model == 'gpt-6.1-sol' else 1024),
        'reasoning': {'effort': selected['reasoning'] if selected else ('medium' if model == 'gpt-6.1-sol' else 'low')},
    }
    for key in ['tools', 'text', 'prompt_cache_key', 'include', 'parallel_tool_calls']:
        if key in body:
            out[key] = copy.deepcopy(body[key])
    choice = body.get('tool_choice', 'auto')
    if choice not in ['auto', 'none', 'required']:
        raise ValueError('Unsupported tool choice')
    out['tool_choice'] = choice
    return out


def validate_credential(credential, *, require_expiry=False):
    keys = {'access_token', 'account_id', 'client_token'}
    if not isinstance(credential, dict) or set(credential) != keys or not all(
        isinstance(credential.get(k), str) and credential[k] for k in keys
    ):
        raise ValueError('Incomplete relay credential')
    if require_expiry:
        try:
            token = credential['access_token']
            encoded = token.split('.')[1]
            if len(token.split('.')) != 3 or len(encoded) > 8192:
                raise ValueError('Invalid access token expiry')
            claims = json.loads(base64.urlsafe_b64decode(encoded + '=' * (-len(encoded) % 4)))
            expiry = claims['exp']
            if type(expiry) is not int or expiry <= time.time() + 60:
                raise ValueError('Invalid access token expiry')
        except (IndexError, KeyError, TypeError, ValueError) as error:
            raise ValueError('Invalid access token expiry') from error
    return credential


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate credential key')
        result[key] = value
    return result


def read_credential(path, *, require_expiry=False):
    # Opening the pathname for every request observes atomic rename, not a cached inode.
    # Bound even malformed replacements; never fall back to an earlier token.
    with open(path, 'rb') as source:
        raw = source.read(16385)
    if len(raw) > 16384:
        raise ValueError('Oversized relay credential')
    return validate_credential(json.loads(raw, object_pairs_hook=unique_keys), require_expiry=require_expiry)


class RelayServer(HTTPServer):
    def __init__(self, address, credential=None, *, credential_path=None, profile='trial', model=MODEL, lanes=None, adaptive=False):
        if model not in SUPPORTED_MODELS:
            raise ValueError('Unsupported OpenAI model')
        if type(adaptive) is not bool:
            raise ValueError('Invalid adaptive setting')
        self.model = model
        self.lanes = validate_lanes(lanes) if lanes is not None else None
        # Sol planning may hand low-reasoning actions to Terra. Terra planning keeps Terra actions, at low or the
        # planner's medium reasoning; matching reasoning lets both lanes share one prompt cache.
        if adaptive and (model not in ADAPTIVE_ACTORS or self.lanes is None or
                         self.lanes['plan'] != {'model': model, 'reasoning': 'medium', 'max_output_tokens': 4096} or
                         self.lanes['act'] not in [
                             {'model': actor, 'reasoning': effort, 'max_output_tokens': 2048}
                             for actor, effort in ADAPTIVE_ACTORS[model]]):
            raise ValueError('Adaptive mode requires bounded Sol or Terra planning and Sol or Terra actions')
        self.router = AdaptiveRouter() if adaptive else None
        if profile not in {'trial', 'persistent'}:
            raise ValueError('Unknown relay profile')
        if profile == 'persistent':
            if credential is not None or credential_path is None:
                raise ValueError('Persistent relay requires access-only credential file')
            credential = read_credential(credential_path, require_expiry=True)
        elif credential_path is not None:
            raise ValueError('Trial relay requires startup credential')
        validate_credential(credential)
        self.credential = credential if profile == 'trial' else None
        self.client_token = credential['client_token']
        self.next_request_at = 0
        self.credential_path = credential_path
        self.profile = profile
        self.deadline = time.monotonic() + TRIAL_TTL if profile == 'trial' else None
        self.requests_left = MAX_REQUESTS if profile == 'trial' else None
        super().__init__(address, Handler)
        self.timeout = 1

    def current_credential(self):
        if self.profile == 'persistent':
            credential = read_credential(self.credential_path, require_expiry=True)
            if not hmac.compare_digest(credential['client_token'], self.client_token):
                raise ValueError('Relay client token changed')
            return credential
        return self.credential


class Handler(BaseHTTPRequestHandler):
    server_version = 'LunaTrialRelay'
    sys_version = ''

    def log_message(self, *_args):
        pass  # Never log headers, request bodies, credentials or account IDs.

    def setup(self):
        super().setup()
        self.connection.settimeout(8)

    def reply(self, status, code):
        body = json.dumps({'error': {'message': code, 'type': 'relay_policy'}}).encode()
        try:
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # A cancelled/expired local health probe has no remaining reply recipient.
            self.close_connection = True

    def authenticated(self):
        expected = 'Bearer ' + self.server.client_token
        return hmac.compare_digest(self.headers.get('Authorization', ''), expected)

    def do_GET(self):
        if not self.authenticated():
            return self.reply(401, 'unauthorized')
        if self.path != '/health':
            return self.reply(404, 'not_found')
        try:
            self.server.current_credential()
        except (OSError, ValueError, TypeError):
            return self.reply(503, 'credential_unavailable')
        return self.reply(200, 'ready')

    def do_POST(self):
        if not self.authenticated():
            return self.reply(401, 'unauthorized')
        if self.path != '/v1/responses':
            return self.reply(404, 'not_found')
        if self.headers.get('Origin') or self.headers.get('Transfer-Encoding'):
            return self.reply(400, 'unsupported_request')
        if self.server.profile == 'trial' and (time.monotonic() >= self.server.deadline or self.server.requests_left <= 0):
            return self.reply(429, 'trial_limit_reached')
        try:
            credential = self.server.current_credential()
        except (OSError, ValueError, TypeError):
            return self.reply(503, 'credential_unavailable')
        try:
            length = int(self.headers.get('Content-Length', '-1'))
            if not 0 < length <= MAX_BODY:
                return self.reply(413, 'invalid_body_size')
            raw = self.rfile.read(length)
            if len(raw) != length:
                return self.reply(400, 'incomplete_body')
            relay = cast(RelayServer, self.server)
            raw_body = json.loads(raw)
            if not isinstance(raw_body, dict):
                raise ValueError('Invalid payload object')
            if relay.router is not None:
                # The native SDK never changes its model or headers within a tool loop.
                # No caller may override the server's adaptive choice.
                if 'X-Model-Lane' in self.headers:
                    raise ValueError('Adaptive lane header forbidden')
                # A request without tools is a standalone summary, not a step of the tool loop: give it the
                # fast lane and leave the loop's routing state untouched.
                lane = relay.router.select(raw_body.get('input')) if raw_body.get('tools') else 'act'
            else:
                lane = self.headers.get('X-Model-Lane')
            body = normalize(raw_body, profile=relay.profile, model=relay.model,
                             lane=lane, lanes=relay.lanes, adaptive=relay.router is not None)
            if relay.router is not None and not raw_body.get('tools'):
                # A structured summary plus its reasoning can outgrow the act lane's turn-sized cap.
                body['max_output_tokens'] = SUMMARY_OUTPUT_TOKENS
        except (ValueError, TypeError, RecursionError, TimeoutError) as error:
            print(json.dumps({'event': 'payload_rejected', 'class': type(error).__name__, 'code': 'invalid_payload'}), flush=True)
            write_observability({'event': 'payload_rejected'})
            return self.reply(400, 'invalid_payload')
        if self.server.profile == 'trial':
            self.server.requests_left -= 1
        else:
            # Pace upstream at one request per second by waiting, not rejecting: a 429 costs the bot a
            # failed cycle and a back-off. The server handles one request at a time, so the wait is bounded.
            now = time.monotonic()
            if now < self.server.next_request_at:
                time.sleep(min(1.0, self.server.next_request_at - now))
            self.server.next_request_at = time.monotonic() + 1
        started = time.monotonic()
        connection = http.client.HTTPSConnection(UPSTREAM_HOST, timeout=45, context=ssl.create_default_context())
        sent_headers = False
        completed = False
        try:
            headers = {
                'Authorization': 'Bearer ' + credential['access_token'],
                'ChatGPT-Account-Id': credential['account_id'],
                'Content-Type': 'application/json', 'Accept': 'text/event-stream',
                'OpenAI-Beta': 'responses=experimental', 'originator': 'hermes',
                'User-Agent': 'hermes-minecraft-luna-trial',
            }
            connection.request('POST', UPSTREAM_PATH, json.dumps(body).encode(), headers)
            remaining = started + 60 - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('request_deadline')
            if connection.sock is not None:
                connection.sock.settimeout(max(0.001, min(45, remaining)))
            upstream = connection.getresponse()
            if time.monotonic() >= started + 60:
                raise TimeoutError('request_deadline')
            if upstream.status != 200:
                # Do not follow redirects or reflect upstream bodies to the caller.
                if relay.router is not None:
                    relay.router.invalidate()
                print(json.dumps({'event': 'upstream_error', 'status': upstream.status}), flush=True)
                write_observability({'event': 'upstream_error'})
                return self.reply(502, 'codex_request_rejected')
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Connection', 'close')
            self.end_headers()
            sent_headers = True
            received = 0
            response_deadline = started + 60
            if self.server.profile == 'trial':
                response_deadline = min(self.server.deadline, response_deadline)
            frame = bytearray()
            while time.monotonic() < response_deadline:
                remaining = response_deadline - time.monotonic()
                active_socket = connection.sock or getattr(getattr(getattr(upstream, 'fp', None), 'raw', None), '_sock', None)
                if active_socket is not None:
                    active_socket.settimeout(max(0.001, min(45, remaining)))
                line = upstream.readline(MAX_RESPONSE - received + 1)
                if not line:
                    break
                received += len(line)
                if received > MAX_RESPONSE:
                    raise ValueError('response_limit')
                if not line.endswith(b'\n'):
                    raise ValueError('truncated_sse_line')
                frame.extend(line)
                if line.rstrip(b'\r\n'):
                    continue
                # Forward only complete frames. A completed event can be larger
                # than 64 KiB when Codex includes input-attribution metadata.
                lines = bytes(frame).splitlines()
                values = []
                for field in lines:
                    if field.startswith(b'data:'):
                        value = field[5:]
                        values.append(value[1:] if value.startswith(b' ') else value)
                event = None
                if values:
                    try:
                        event = json.loads(b'\n'.join(values))
                    except ValueError:
                        raise ValueError('invalid_sse_event') from None
                    if not isinstance(event, dict):
                        raise ValueError('invalid_sse_event')
                elif any(field.startswith(b'event:') for field in lines):
                    raise ValueError('empty_sse_event')
                if event and event.get('type') == 'response.completed':
                    if not isinstance(event.get('response'), dict) or event['response'].get('model') != body['model']:
                        raise ValueError('upstream_model_mismatch')
                self.wfile.write(frame)
                self.wfile.flush()
                frame.clear()
                if event and event.get('type') == 'response.completed':
                    completed = True
                    if relay.router is not None and raw_body.get('tools'):
                        relay.router.completed(lane, raw_body['input'])
                    response = event.get('response', {})
                    usage = response.get('usage')
                    usage = usage if isinstance(usage, dict) else {}
                    summary = {key: usage[key] for key in ('input_tokens', 'output_tokens', 'total_tokens')
                               if type(usage.get(key)) is int}
                    input_details = usage.get('input_tokens_details')
                    if isinstance(input_details, dict) and type(input_details.get('cached_tokens')) is int:
                        summary['cached_tokens'] = input_details['cached_tokens']
                    receipt = {'event': 'completed', 'model': body['model'],
                               **({'lane': lane} if relay.router is not None else {}),
                               'seconds': round(time.monotonic() - started, 3), 'usage': summary}
                    print(json.dumps(receipt), flush=True)
                    write_observability(receipt)
                    break
                elif event and event.get('type') in {'error', 'response.failed'}:
                    print(json.dumps({'event': 'response_error', 'type': event['type']}), flush=True)
                    write_observability({'event': 'response_error'})
            if not completed:
                raise ValueError('incomplete_stream')
        except Exception as error:
            if relay.router is not None and raw_body.get('tools'):
                relay.router.invalidate()
            print(json.dumps({'event': 'relay_error', 'class': type(error).__name__}), flush=True)
            write_observability({'event': 'relay_error', 'class': type(error).__name__})
            if not sent_headers:
                self.reply(502, 'upstream_unavailable')
            else:
                try:
                    self.wfile.write(b'\n\nevent: error\ndata: {"type":"error","code":"relay_incomplete","message":"Relay did not receive a completed response."}\n\n')
                    self.wfile.flush()
                except OSError:
                    pass
        finally:
            connection.close()
            self.close_connection = True


def runtime_profile():
    profile = os.environ.get('LUNA_RELAY_PROFILE', 'trial')
    if profile not in {'trial', 'persistent'}:
        raise ValueError('Unknown relay profile')
    return profile


def main():
    profile = runtime_profile()
    model = os.environ.get('MINECRAFT_OPENAI_MODEL', MODEL)
    if model not in SUPPORTED_MODELS:
        raise ValueError('Unsupported OpenAI model')
    raw_lanes = os.environ.get('MINECRAFT_OPENAI_LANES')
    lanes = validate_lanes(json.loads(raw_lanes, object_pairs_hook=unique_keys)) if raw_lanes is not None else None
    flag = os.environ.get('MINECRAFT_OPENAI_ADAPTIVE', 'false')
    if flag not in {'true', 'false'}:
        raise ValueError('Invalid adaptive setting')
    adaptive = flag == 'true'
    path = Path('/run/relay/credential.json')
    if profile == 'persistent':
        server = RelayServer(('0.0.0.0', 8080), credential_path=path, profile=profile, model=model, lanes=lanes, adaptive=adaptive)
        print(json.dumps({'event': 'ready', 'model': model, 'profile': profile}), flush=True)
        try:
            server.serve_forever(poll_interval=1)
        finally:
            server.server_close()
        return
    credential = read_credential(path)
    server = RelayServer(('0.0.0.0', 8080), credential, model=model, lanes=lanes, adaptive=adaptive)
    print(json.dumps({'event': 'ready', 'model': model, 'max_requests': MAX_REQUESTS, 'ttl_seconds': TRIAL_TTL}), flush=True)
    try:
        while time.monotonic() < server.deadline:
            server.handle_request()
    finally:
        server.server_close()
        credential.clear()


if __name__ == '__main__':
    main()
