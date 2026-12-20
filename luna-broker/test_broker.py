import unittest
import broker


def payload():
    return {
        'model': 'gpt-6-luna', 'stream': True, 'store': True,
        'input': [{'role': 'developer', 'content': [{'type': 'input_text', 'text': 'Only chat and move.'}]},
                  {'role': 'user', 'content': [{'type': 'input_text', 'text': 'Say hello.'}]}],
        'tools': [{'type': 'function', 'name': 'post_chat', 'parameters': {'type': 'object'}}],
        'max_output_tokens': 8192, 'service_tier': 'priority',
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


LANES = {
    'plan': {'model': 'gpt-6.1-sol', 'reasoning': 'medium', 'max_output_tokens': 4096},
    'act': {'model': 'gpt-6.1-sol', 'reasoning': 'low', 'max_output_tokens': 2048},
}

class LaneTests(unittest.TestCase):
    def test_explicit_lane_and_model_lock(self):
        configured = broker.validate_lanes(LANES)
        body = payload(); body['model'] = 'gpt-6.1-sol'; body['tools'] = [{'type': 'function', 'name': 'inventory'}]
        planned = broker.normalize(body, lane='plan', lanes=configured)
        acted = broker.normalize(body, lane='act', lanes=configured)
        self.assertEqual(planned['reasoning'], {'effort': 'medium'})
        self.assertEqual(acted['reasoning'], {'effort': 'low'})
        self.assertEqual(acted['max_output_tokens'], 2048)
        for lane in (None, 'local', '', 'unknown'):
            with self.assertRaises(ValueError): broker.normalize(body, lane=lane, lanes=configured)
        with self.assertRaises(ValueError): broker.normalize(payload(), lane='act', lanes=configured)
        for name in ('read_dms', 'message_status', 'send_dm', 'session_history', 'standby'):
            body['tools'] = [{'type': 'function', 'name': name}]
            with self.assertRaises(ValueError, msg=name): broker.normalize(body, profile='persistent', lane='act', lanes=configured)

    def test_reject_local_unknown_excessive_caps_and_missing_lane(self):
        for invalid in (
            {**LANES, 'act': {**LANES['act'], 'model': 'local/llama'}},
            {**LANES, 'act': {**LANES['act'], 'reasoning': 'high'}},
            {**LANES, 'act': {**LANES['act'], 'max_output_tokens': 8192}},
            {'plan': LANES['plan']},
            {**LANES, 'fallback': LANES['act']},
        ):
            with self.assertRaises(ValueError): broker.validate_lanes(invalid)

    def test_http_lane_header_is_mandatory_and_unknown_target_does_not_contact_upstream(self):
        credential = {'access_token': 'synthetic', 'account_id': 'synthetic', 'client_token': 'synthetic'}
        server = broker.RelayServer(('127.0.0.1', 0), credential, lanes=LANES)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with patch('broker.http.client.HTTPSConnection') as upstream:
                for lane in (None, 'unknown'):
                    client = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=3)
                    headers = {'Authorization': 'Bearer synthetic', 'Content-Type': 'application/json'}
                    if lane: headers['X-Model-Lane'] = lane
                    body = payload(); body['model'] = 'gpt-6.1-sol'
                    client.request('POST', '/v1/responses', json.dumps(body), headers)
                    response = client.getresponse()
                    self.assertEqual(response.status, 400)
                    response.read(); client.close()
                upstream.assert_not_called()
        finally:
            server.shutdown(); server.server_close(); thread.join()

    def test_persistent_lane_uses_existing_credential_safety_and_rate_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'credential.json'
            write_credential(path, synthetic_access(time.time() + 120, 'lane'))
            server = broker.RelayServer(('127.0.0.1', 0), credential_path=path,
                                        profile='persistent', lanes=LANES)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            upstream = SyntheticUpstream(b'data: {"type":"response.completed","response":{"model":"gpt-6.1-sol"}}\n\n')
            connection = MagicMock(); connection.getresponse.return_value = upstream
            try:
                def request(lane, tools=None):
                    client = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=3)
                    body = payload(); body['model'] = 'gpt-6.1-sol'
                    if tools is not None: body['tools'] = [{'type': 'function', 'name': name} for name in tools]
                    client.request('POST', '/v1/responses', json.dumps(body), {
                        'Authorization': 'Bearer synthetic-client', 'Content-Type': 'application/json',
                        'X-Model-Lane': lane})
                    response = client.getresponse()
                    result = response.status, response.read()
                    client.close()
                    return result
                with patch('broker.http.client.HTTPSConnection', return_value=connection):
                    self.assertEqual(request('act')[0], 400)  # post_chat cannot escape actor allowlist
                    self.assertEqual(connection.request.call_count, 0)
                    status, data = request('act', ['inventory'])
                    self.assertEqual(status, 200)
                    self.assertIn(b'response.completed', data)
                    sent = json.loads(connection.request.call_args.args[2])
                    self.assertEqual(sent['reasoning'], {'effort': 'low'})
                    self.assertEqual(sent['max_output_tokens'], 2048)
                    self.assertEqual(connection.request.call_count, 1)
                    upstream.seek(0)
                    self.assertEqual(request('act', ['inventory'])[0], 200)  # paced by waiting, never rejected
                    self.assertEqual(connection.request.call_count, 2)
                    # Request with only actor tools: no hidden fallback on credential rotation.
                    write_credential(path, synthetic_access(time.time() - 1, 'expired'))
                    self.assertEqual(request('act', ['inventory'])[0], 503)
                    self.assertEqual(connection.request.call_count, 2)
            finally:
                server.shutdown(); server.server_close(); thread.join()

class PolicyTests(unittest.TestCase):
    def test_configured_sol_model_is_locked_and_keeps_bounded_reasoning(self):
        body = payload(); body['model'] = 'gpt-6.1-sol'
        out = broker.normalize(body, model='gpt-6.1-sol')
        self.assertEqual(out['model'], 'gpt-6.1-sol')
        self.assertEqual(out['reasoning'], {'effort': 'medium'})
        self.assertEqual(out['max_output_tokens'], 4096)
        with self.assertRaises(ValueError): broker.normalize(payload(), model='gpt-6.1-sol')
        with self.assertRaises(ValueError): broker.normalize(body, model='local-model')

    def test_model_is_locked(self):
        body = payload(); body['model'] = 'gpt-6-astra'
        with self.assertRaises(ValueError): broker.normalize(body)

    def test_codex_body_is_nonstored_streaming_and_not_priority(self):
        body = broker.normalize(payload())
        self.assertFalse(body['store']); self.assertTrue(body['stream'])
        self.assertEqual(body['max_output_tokens'], 1024); self.assertNotIn('service_tier', body)
        self.assertEqual(body['reasoning'], {'effort': 'low'})
        self.assertEqual(body['instructions'], 'Only chat and move.')
        self.assertEqual(len(body['input']), 1)

    def test_no_hosted_or_mutating_tools(self):
        for tool in [{'type': 'web_search'}, {'type': 'function', 'name': 'attack'}, {'type': 'function', 'name': 'run_shell'}]:
            body = payload(); body['tools'] = [tool]
            with self.assertRaises(ValueError): broker.normalize(body)

    def test_resident_exact_allowlist_and_trial_boundary(self):
        self.assertEqual(broker.ALLOWED_TOOLS, {
            'observe_world', 'inventory', 'stop_action', 'move', 'look', 'read_chat',
            'post_chat', 'wait', 'go_to', 'return_to_surface', 'gather',
            'break_block', 'craft', 'equip', 'session_history',
        })
        self.assertEqual(broker.RESIDENT_TOOLS, RESIDENT_TOOLS)
        for name in RESIDENT_TOOLS:
            request = payload()
            request['tools'] = [{'type': 'function', 'name': name}]
            self.assertEqual(broker.normalize(request, profile='persistent')['tools'], request['tools'])
            if name not in broker.ALLOWED_TOOLS:
                with self.assertRaises(ValueError, msg=name):
                    broker.normalize(request)
        request['tools'] = [{'type': 'function', 'name': name} for name in RESIDENT_TOOLS]
        self.assertEqual(len(broker.normalize(request, profile='persistent')['tools']), len(RESIDENT_TOOLS))

    def test_resident_rejects_hosted_or_unapproved_tools(self):
        for name in ('fly_to', 'shell', 'remote_exec', 'workspace', 'compute', 'compute_js', 'web_search'):
            request = payload()
            request['tools'] = [{'type': 'function', 'name': name}]
            with self.assertRaises(ValueError, msg=name):
                broker.normalize(request, profile='persistent')
        request['tools'] = [{'type': 'web_search'}]
        with self.assertRaises(ValueError):
            broker.normalize(request, profile='persistent')
        with self.assertRaises(ValueError):
            broker.normalize(payload(), profile='nonsense')

    def test_caller_cannot_raise_output_or_reasoning_limits(self):
        body = payload(); body['max_output_tokens'] = 128000; body['reasoning'] = {'effort': 'max'}
        result = broker.normalize(body)
        self.assertEqual(result['max_output_tokens'], 1024)
        self.assertEqual(result['reasoning'], {'effort': 'low'})

    def test_refresh_credentials_are_refused(self):
        with self.assertRaises(ValueError):
            broker.RelayServer(('127.0.0.1', 0), {
                'access_token': 'synthetic', 'account_id': 'synthetic', 'client_token': 'synthetic',
                'refresh_token': 'must-not-be-loaded',
            })

    def test_harness_implicit_history_tool_and_approved_mining_tools_are_allowed(self):
        body = payload()
        names = ['observe_world', 'inventory', 'stop_action', 'move', 'look', 'read_chat', 'post_chat', 'wait',
                 'go_to', 'return_to_surface', 'gather', 'break_block', 'craft', 'equip', 'session_history']
        body['tools'] = [{'type': 'function', 'name': n, 'parameters': {'type': 'object'}} for n in names]
        self.assertEqual([t['name'] for t in broker.normalize(body)['tools']], names)

    def test_marked_function_outputs_are_plain_text_for_codex(self):
        body = payload()
        body['input'].append({'type': 'function_call_output', 'call_id': 'call_test', 'output': [
            {'type': 'input_text', 'text': 'inventory result', 'prompt_cache_breakpoint': {'mode': 'explicit'}}]})
        result = broker.normalize(body)
        self.assertEqual(result['input'][-1]['output'], 'inventory result')
        self.assertNotIn('prompt_cache_breakpoint', json.dumps(result))
        self.assertIsInstance(body['input'][-1]['output'], list)

    def test_nonstreaming_is_rejected(self):
        body = payload(); body['stream'] = False
        with self.assertRaises(ValueError): broker.normalize(body)

    def test_external_image_or_file_inputs_are_rejected(self):
        for kind in ['input_image', 'input_file']:
            body = payload(); body['input'][1]['content'] = [{'type': kind, 'image_url': 'https://example.invalid'}]
            with self.assertRaises(ValueError): broker.normalize(body)

    def test_unknown_top_level_fields_cannot_control_upstream(self):
        body = payload(); body.update(url='https://attacker.invalid', headers={'Authorization': 'attacker'})
        result = broker.normalize(body)
        self.assertNotIn('url', result); self.assertNotIn('headers', result)


import http.client
import io
import json
import threading
import tempfile
import time
import base64
from pathlib import Path
from unittest.mock import patch, MagicMock


def synthetic_access(expiry, label):
    claims = base64.urlsafe_b64encode(json.dumps({'exp': int(expiry), 'label': label}).encode()).decode().rstrip('=')
    return 'synthetic.' + claims + '.signature'


def write_credential(path, access, client='synthetic-client', **extra):
    # Atomic replace: clients never observe an in-progress credential write.
    value = {'access_token': access, 'account_id': 'synthetic-account', 'client_token': client, **extra}
    staged = path.with_suffix('.next')
    staged.write_text(json.dumps(value))
    staged.replace(path)



class SyntheticUpstream(io.BytesIO):
    status: int = 200


class HttpBoundaryTests(unittest.TestCase):
    def setUp(self):
        self.server = broker.RelayServer(('127.0.0.1', 0), {
            'access_token': 'synthetic-access', 'account_id': 'synthetic-account', 'client_token': 'synthetic-client',
        })
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        upstream = io.BytesIO(b'data: {"type":"response.completed","response":{"model":"gpt-6-luna","usage":{"total_tokens":3}}}\n\n')
        upstream.status = 200
        self.connection = MagicMock()
        self.connection.getresponse.return_value = upstream
        self.mock = patch('broker.http.client.HTTPSConnection', return_value=self.connection)
        self.factory = self.mock.start()

    def tearDown(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join(); self.mock.stop()

    def request(self, path='/v1/responses', auth=True, body=None, headers=None):
        client = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        merged = {'Content-Type': 'application/json'}
        if auth: merged['Authorization'] = 'Bearer synthetic-client'
        merged.update(headers or {})
        client.request('POST', path, json.dumps(payload() if body is None else body), merged)
        response = client.getresponse(); result = (response.status, response.read())
        client.close(); return result

    def test_missing_auth_cannot_contact_upstream(self):
        self.assertEqual(self.request(auth=False)[0], 401); self.factory.assert_not_called()

    def test_wrong_path_cannot_contact_upstream(self):
        self.assertEqual(self.request(path='/v1/models')[0], 404); self.factory.assert_not_called()

    def test_wrong_model_cannot_contact_upstream(self):
        body = payload(); body['model'] = 'gpt-6-astra'
        self.assertEqual(self.request(body=body)[0], 400); self.factory.assert_not_called()

    def test_origin_is_rejected(self):
        self.assertEqual(self.request(headers={'Origin': 'https://example.invalid'})[0], 400)
        self.factory.assert_not_called()

    def test_request_quota_is_enforced_before_upstream(self):
        self.server.requests_left = 0
        self.assertEqual(self.request()[0], 429); self.factory.assert_not_called()

    def test_ttl_is_enforced_before_upstream(self):
        self.server.deadline = 0
        self.assertEqual(self.request()[0], 429); self.factory.assert_not_called()

    def test_authenticated_request_uses_fixed_destination_and_real_token_only_upstream(self):
        status, data = self.request()
        self.assertEqual(status, 200)
        self.assertIn(b'response.completed', data)
        self.assertNotIn(b'synthetic-access', data)
        self.assertEqual(self.factory.call_args.args[0], 'chatgpt.com')
        method, path, body, headers = self.connection.request.call_args.args
        self.assertEqual(path, '/backend-api/codex/responses')
        self.assertEqual(headers['Authorization'], 'Bearer synthetic-access')
        self.assertEqual(json.loads(body)['model'], 'gpt-6-luna')
        self.assertFalse(json.loads(body)['store'])

    def test_completed_null_or_missing_usage_has_no_trailing_error(self):
        import contextlib
        for response in ({'model': 'gpt-6-luna', 'usage': None}, {'model': 'gpt-6-luna'},
                         {'model': 'gpt-6-luna', 'usage': {'input_tokens': 11, 'input_tokens_details':
                          {'cached_tokens': 7, 'attribution': 'PRIVATE'}, 'output_tokens': True}}):
            wire = b'data: ' + json.dumps({'type': 'response.completed', 'response': response}).encode() + b'\n\n'
            self.connection.getresponse.return_value = SyntheticUpstream(wire)
            captured = io.StringIO()
            with contextlib.redirect_stdout(captured): status, body = self.request()
            self.assertEqual(status, 200)
            self.assertEqual(body, wire)
            self.assertNotIn('relay_error', captured.getvalue())
            summary = json.loads(captured.getvalue())['usage']
            if response.get('usage'):
                self.assertEqual(summary, {'input_tokens': 11, 'cached_tokens': 7})
            else:
                self.assertEqual(summary, {})
            self.assertNotIn('PRIVATE', captured.getvalue())

    def test_upstream_model_substitution_is_not_forwarded_as_success(self):
        self.connection.getresponse.return_value = SyntheticUpstream(
            b'data: {"type":"response.completed","response":{"model":"gpt-6.1-sol"}}\n\n')
        status, body = self.request()
        self.assertEqual(status, 200)
        self.assertNotIn(b'response.completed', body)
        self.assertIn(b'relay_incomplete', body)

    def test_early_eof_is_an_explicit_sse_error(self):
        upstream = io.BytesIO(b'data: {"type":"response.created"}\n\n')
        upstream.status = 200
        self.connection.getresponse.return_value = upstream
        status, body = self.request()
        self.assertEqual(status, 200)
        self.assertIn(b'relay_incomplete', body)
        self.assertNotIn(b'response.completed', body)

    def test_selected_sol_model_is_used_at_http_boundary_without_fallback(self):
        self.server.model = 'gpt-6.1-sol'
        body = payload(); body['model'] = 'gpt-6.1-sol'
        status, _ = self.request(body=body)
        self.assertEqual(status, 200)
        forwarded = json.loads(self.connection.request.call_args.args[2])
        self.assertEqual(forwarded['model'], 'gpt-6.1-sol')
        self.assertEqual(forwarded['reasoning'], {'effort': 'medium'})
        self.assertEqual(forwarded['max_output_tokens'], 4096)
        calls = self.connection.request.call_count
        status, _ = self.request(body=payload())
        self.assertEqual(status, 400)
        self.assertEqual(self.connection.request.call_count, calls)
        self.assertEqual(self.factory.call_args.args[0], 'chatgpt.com')

    def test_unfinished_frame_exceeding_total_budget_is_not_forwarded(self):
        self.connection.getresponse.return_value = SyntheticUpstream(
            b'event: response.completed\ndata: ' + b'x' * broker.MAX_RESPONSE + b'\n\n')
        status, body = self.request()
        self.assertEqual(status, 200)
        self.assertNotIn(b'event: response.completed', body)
        self.assertIn(b'relay_incomplete', body)

    def test_malformed_json_frame_is_not_forwarded_or_logged(self):
        import contextlib
        self.connection.getresponse.return_value = SyntheticUpstream(
            b'event: response.completed\ndata: PRIVATE_UNPARSEABLE_PAYLOAD\n\n')
        captured = io.StringIO()
        with contextlib.redirect_stdout(captured): status, body = self.request()
        self.assertEqual(status, 200)
        self.assertNotIn(b'event: response.completed', body)
        self.assertNotIn(b'PRIVATE_UNPARSEABLE_PAYLOAD', body)
        self.assertNotIn('PRIVATE_UNPARSEABLE_PAYLOAD', captured.getvalue())
        self.assertIn(b'relay_incomplete', body)

    def test_large_completed_frame_is_forwarded_whole_within_response_budget(self):
        import contextlib
        event = {'type': 'response.completed', 'response': {'model': 'gpt-6-luna', 'usage': {'total_tokens': 3, 'attribution': {'padding': 'x' * 90000}}}}
        wire = b'event: response.completed\ndata: ' + json.dumps(event).encode() + b'\n\n'
        upstream = SyntheticUpstream(wire)
        self.connection.getresponse.return_value = upstream
        with contextlib.redirect_stdout(io.StringIO()): status, body = self.request()
        self.assertEqual(status, 200)
        self.assertEqual(body, wire)

    def test_dangling_completed_event_is_never_forwarded_without_its_data(self):
        upstream = SyntheticUpstream(b'event: response.completed\n')
        self.connection.getresponse.return_value = upstream
        status, body = self.request()
        self.assertEqual(status, 200)
        self.assertNotIn(b'event: response.completed', body)
        self.assertIn(b'relay_incomplete', body)

    def test_multiline_completed_data_is_parsed_as_one_event(self):
        wire = b'event: response.completed\ndata: {"type":"response.completed",\ndata: "response":{"model":"gpt-6-luna","usage":{"total_tokens":3}}}\n\n'
        upstream = SyntheticUpstream(wire)
        self.connection.getresponse.return_value = upstream
        status, body = self.request()
        self.assertEqual(status, 200)
        self.assertEqual(body, wire)

    def test_truncated_sse_frames_have_an_independently_parseable_error(self):
        for prefix in [b'data: {"type":"response.created"}', b'data: {"type":"response.created"}\n', b'data: {"type":']:
            with self.subTest(prefix=prefix):
                upstream = io.BytesIO(prefix); upstream.status = 200
                self.connection.getresponse.return_value = upstream
                status, body = self.request()
                self.assertEqual(status, 200)
                error_frames = [frame for frame in body.decode().split('\n\n') if 'relay_incomplete' in frame]
                self.assertEqual(len(error_frames), 1)
                data = '\n'.join(line[6:] for line in error_frames[0].splitlines() if line.startswith('data: '))
                self.assertEqual(json.loads(data)['type'], 'error')
                self.assertEqual(json.loads(data)['code'], 'relay_incomplete')

    def test_rejected_tool_names_and_upstream_bodies_are_not_logged(self):
        import contextlib
        sensitive = 'SYNTHETIC_PRIVATE_CHAT_DO_NOT_LOG'
        request = payload(); request['tools'] = [{'type': 'function', 'name': sensitive}] * 100
        captured = io.StringIO()
        with contextlib.redirect_stdout(captured):
            self.assertEqual(self.request(body=request)[0], 400)
            upstream = io.BytesIO(sensitive.encode()); upstream.status = 400
            self.connection.getresponse.return_value = upstream
            self.assertEqual(self.request()[0], 502)
        self.assertNotIn(sensitive, captured.getvalue())

    def test_upstream_redirect_is_not_followed_or_reflected(self):
        self.connection.getresponse.return_value.status = 302
        status, body = self.request()
        self.assertEqual(status, 502)
        self.assertNotIn(b'synthetic-access', body)
        self.assertEqual(self.connection.request.call_count, 1)


class PersistentTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.path = Path(self.scratch.name) / 'credential.json'
        self.first = synthetic_access(time.time() + 120, 'first')
        write_credential(self.path, self.first)
        self.server = broker.RelayServer(('127.0.0.1', 0), credential_path=self.path, profile='persistent')
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        upstream = io.BytesIO(b'data: {"type":"response.completed","response":{"model":"gpt-6-luna"}}\n\n')
        upstream.status = 200
        self.connection = MagicMock()
        self.connection.getresponse.return_value = upstream
        self.mock = patch('broker.http.client.HTTPSConnection', return_value=self.connection)
        self.factory = self.mock.start()

    def tearDown(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join()
        self.mock.stop(); self.scratch.cleanup()

    def call(self, method='POST', auth='synthetic-client'):
        client = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        headers = {'Authorization': 'Bearer ' + auth}
        if method == 'POST':
            headers['Content-Type'] = 'application/json'
            client.request(method, '/v1/responses', json.dumps(payload()), headers)
        else:
            client.request(method, '/health', headers=headers)
        response = client.getresponse()
        result = response.status, response.read()
        client.close()
        return result

    def test_persistent_http_accepts_resident_tool_but_rejects_hosted_tools(self):
        request = payload()
        request['tools'] = [{'type': 'function', 'name': 'standby'}]
        client = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        client.request('POST', '/v1/responses', json.dumps(request),
                       {'Authorization': 'Bearer synthetic-client', 'Content-Type': 'application/json'})
        response = client.getresponse()
        self.assertEqual(response.status, 200)
        response.read(); client.close()
        self.assertEqual(json.loads(self.connection.request.call_args.args[2])['tools'], request['tools'])
        self.server.next_request_at = 0
        request['tools'] = [{'type': 'web_search'}]
        client = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        client.request('POST', '/v1/responses', json.dumps(request),
                       {'Authorization': 'Bearer synthetic-client', 'Content-Type': 'application/json'})
        response = client.getresponse()
        self.assertEqual(response.status, 400)
        response.read(); client.close()
        self.assertEqual(self.connection.request.call_count, 1)

    def test_atomic_rotation_changes_upstream_access_without_changing_client_auth(self):
        self.assertEqual(self.call()[0], 200)
        self.assertEqual(self.connection.request.call_args.args[3]['Authorization'], 'Bearer ' + self.first)
        second = synthetic_access(time.time() + 120, 'second')
        write_credential(self.path, second)
        self.server.next_request_at = 0
        self.connection.getresponse.return_value.seek(0)
        self.assertEqual(self.call()[0], 200)
        self.assertEqual(self.connection.request.call_args.args[3]['Authorization'], 'Bearer ' + second)
        self.assertEqual(self.call('GET')[0], 200)

    def test_persistent_requests_are_paced_not_rejected_and_not_trial_limited(self):
        self.server.deadline = 0
        self.server.requests_left = 0
        status, response = self.call()
        self.assertEqual(status, 200)
        self.assertIn(b'response.completed', response)
        self.assertNotIn(b'relay_incomplete', response)
        self.connection.getresponse.return_value.seek(0)
        started = time.monotonic()
        self.assertEqual(self.call()[0], 200, 'a request inside the pacing window waits instead of failing')
        self.assertGreaterEqual(time.monotonic() - started, 0.5)
        self.assertEqual(self.connection.request.call_count, 2)

    def test_rotated_client_token_is_never_granted_and_disables_upstream(self):
        write_credential(self.path, synthetic_access(time.time() + 120, 'second'), client='attacker-client')
        self.assertEqual(self.call(auth='attacker-client')[0], 401)
        self.assertEqual(self.call('GET')[0], 503)
        self.assertEqual(self.call()[0], 503)
        self.factory.assert_not_called()

    def test_invalid_replacement_fails_closed_then_healthy_replacement_recovers(self):
        self.path.with_suffix('.next').write_text('{broken')
        self.path.with_suffix('.next').replace(self.path)
        self.assertEqual(self.call('GET')[0], 503)
        status, data = self.call()
        self.assertEqual(status, 503)
        self.assertNotIn(self.first.encode(), data)
        self.factory.assert_not_called()
        write_credential(self.path, synthetic_access(time.time() + 120, 'recovered'))
        self.assertEqual(self.call('GET')[0], 200)
        self.assertEqual(self.call()[0], 200)

    def test_expired_access_fails_health_and_request_without_upstream(self):
        write_credential(self.path, synthetic_access(time.time() - 1, 'expired'))
        self.assertEqual(self.call('GET')[0], 503)
        self.assertEqual(self.call()[0], 503)
        self.factory.assert_not_called()

    def test_near_expiry_access_is_unready_before_a_full_request_window(self):
        write_credential(self.path, synthetic_access(time.time() + 10, 'near-expiry'))
        self.assertEqual(self.call('GET')[0], 503)
        self.assertEqual(self.call()[0], 503)
        self.factory.assert_not_called()

    def test_persistent_stream_still_enforces_line_byte_bound(self):
        oversized = io.BytesIO(b'data: ' + b'x' * 65537 + b'\n')
        oversized.status = 200
        self.connection.getresponse.return_value = oversized
        status, response = self.call()
        self.assertEqual(status, 200)
        self.assertIn(b'relay_incomplete', response)
        self.assertNotIn(b'response.completed', response)

    def test_extra_keys_fail_closed_even_if_access_is_valid(self):
        write_credential(self.path, synthetic_access(time.time() + 120, 'extra'), refresh_token='forbidden')
        self.assertEqual(self.call('GET')[0], 503)
        self.assertEqual(self.call()[0], 503)
        self.factory.assert_not_called()

    def test_duplicate_json_keys_are_rejected(self):
        text = json.dumps({'access_token': self.first, 'account_id': 'synthetic-account',
                           'client_token': 'synthetic-client'})
        self.path.write_text(text[:-1] + ',"access_token":' + json.dumps(self.first) + '}')
        self.assertEqual(self.call('GET')[0], 503)
        self.assertEqual(self.call()[0], 503)
        self.factory.assert_not_called()

    def test_oversized_replacement_is_rejected(self):
        self.path.write_text(' ' * 16385)
        self.assertEqual(self.call('GET')[0], 503)
        self.assertEqual(self.call()[0], 503)
        self.factory.assert_not_called()

    def test_missing_replacement_fails_closed(self):
        self.path.unlink()
        self.assertEqual(self.call('GET')[0], 503)
        self.assertEqual(self.call()[0], 503)
        self.factory.assert_not_called()


class ProfileTests(unittest.TestCase):
    def test_default_is_trial_and_persistent_is_explicit(self):
        with patch.dict('os.environ', {}, clear=True):
            self.assertEqual(broker.runtime_profile(), 'trial')
        with patch.dict('os.environ', {'LUNA_RELAY_PROFILE': 'persistent'}):
            self.assertEqual(broker.runtime_profile(), 'persistent')
        with patch.dict('os.environ', {'LUNA_RELAY_PROFILE': 'typo'}):
            with self.assertRaises(ValueError):
                broker.runtime_profile()

    def test_persistent_startup_rejects_expired_and_extra_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'credential.json'
            for access, extra in [
                (synthetic_access(time.time() - 1, 'expired'), {}),
                (synthetic_access(time.time() + 120, 'extra'), {'refresh_token': 'forbidden'}),
                ('opaque-without-expiry', {}),
            ]:
                write_credential(path, access, **extra)
                with self.assertRaises(ValueError):
                    broker.RelayServer(('127.0.0.1', 0), credential_path=path, profile='persistent')

class ClosedPeerReplyTests(unittest.TestCase):
    def test_disconnected_health_client_does_not_raise_or_hide_unrelated_errors(self):
        from unittest import mock
        for error in (BrokenPipeError(), ConnectionResetError(), ConnectionAbortedError()):
            with self.subTest(error=type(error).__name__):
                handler = broker.Handler.__new__(broker.Handler)
                handler.send_response = mock.Mock()
                handler.send_header = mock.Mock()
                handler.end_headers = mock.Mock()
                handler.wfile = mock.Mock()
                handler.wfile.write.side_effect = error
                handler.reply(200, 'ready')
                self.assertTrue(handler.close_connection)
        handler.wfile.write.side_effect = None
        handler.end_headers.side_effect = ConnectionResetError()
        handler.reply(200, 'ready')
        self.assertTrue(handler.close_connection)
        handler.end_headers.side_effect = None
        handler.wfile.write.side_effect = PermissionError('unexpected local fault')
        with self.assertRaises(PermissionError):
            handler.reply(200, 'ready')


if __name__ == '__main__': unittest.main()


class ResidentConfigDriftTests(unittest.TestCase):
    # A resident tool missing here makes the relay reject every request once deployed.
    def test_relay_and_collector_accept_every_packaged_resident_tool(self):
        root = Path(__file__).resolve().parent.parent / 'resident'
        allowed = sorted({tool for config in [root / 'agent.json', *sorted((root / 'bots').glob('*.json'))]
                          for tool in json.loads(config.read_text())['toolOptions']['allowedTools']})
        self.assertEqual(sorted(set(allowed) - broker.RESIDENT_TOOLS), [])
        server = Path(__file__).resolve().parent.parent / 'observability' / 'server.py'
        if server.exists():
            line = next(l for l in server.read_text().splitlines() if l.startswith('TOOLS = '))
            self.assertEqual(sorted(t for t in allowed if t not in line.split("'")[1].split()), [])
