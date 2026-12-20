"""Synthetic SDK-shaped context and loopback regression tests for server-side routing."""
import contextlib
import http.client
import io
import json
import threading
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import broker
from test_broker import synthetic_access, write_credential

LANES = {
    'plan': {'model': 'gpt-6.1-sol', 'reasoning': 'medium', 'max_output_tokens': 4096},
    'act': {'model': 'gpt-6.1-sol', 'reasoning': 'low', 'max_output_tokens': 2048},
}
GOAL = {'role': 'user', 'content': [{'type': 'input_text', 'text': 'Build a house'}]}
OBS = {'role': 'user', 'content': [{'type': 'input_text', 'text': 'Current observation (fresh for this decision):\nDaytime.'}]}

def output(call_id='one', text='{"ok":true}'):
    return {'type': 'function_call_output', 'call_id': call_id,
            'output': [{'type': 'input_text', 'text': text}]}

def request(items, tools=None):
    return {'model': 'gpt-6.1-sol', 'stream': True, 'input': items,
            'tools': [{'type': 'function', 'name': t} for t in (tools or ['inventory'])]}

class RouterTests(unittest.TestCase):
    def setUp(self):
        self.router = broker.AdaptiveRouter()

    def selected(self, items):
        lane = self.router.select(items)
        self.router.completed(lane, items)
        return lane

    def test_sdk_observation_after_successful_function_output_does_not_mask_act(self):
        self.assertEqual(self.selected([GOAL, OBS]), 'plan')
        self.assertEqual(self.selected([GOAL, output(), OBS]), 'act')
        self.assertEqual(self.selected([GOAL, output('two'), OBS]), 'act')

    def test_changed_real_goal_not_observation_and_private_alert_replans(self):
        self.selected([GOAL, OBS]); self.selected([GOAL, output(), OBS])
        changed = {'role': 'user', 'content': [{'type': 'input_text', 'text': 'Build a bridge'}]}
        self.assertEqual(self.selected([GOAL, changed, OBS]), 'plan')
        self.assertEqual(self.selected([GOAL, changed, output('two'), OBS]), 'act')
        self.assertEqual(self.selected([GOAL, changed, output('three', 'NEW PRIVATE MESSAGE (also in read_dms): someone: "hello"'), OBS]), 'plan')

    def test_failure_and_periodic_replanning(self):
        self.selected([GOAL, OBS])
        self.assertEqual(self.selected([GOAL, output('one'), OBS]), 'act')
        failed = output('two', '{"content":[{"type":"text","text":"blocked"}],"isError":true}')
        self.assertEqual(self.selected([GOAL, failed, OBS]), 'plan')
        self.assertEqual(self.selected([GOAL, output('three'), OBS]), 'act')
        self.assertEqual(self.selected([GOAL, output('four'), OBS]), 'act')
        self.assertEqual(self.selected([GOAL, output('five'), OBS]), 'act')
        self.assertEqual(self.selected([GOAL, output('six'), OBS]), 'act')
        self.assertEqual(self.selected([GOAL, output('seven'), OBS]), 'plan')

    def test_poll_output_with_alert_replans_instead_of_spinning(self):
        self.selected([GOAL, OBS]); self.selected([GOAL, output('poll1', '{"unread":0}'), OBS])
        self.assertEqual(self.selected([GOAL, output('poll2', '{"unread":1} NEW PRIVATE MESSAGES (also in read_dms): hi'), OBS]), 'plan')

    def test_earlier_tool_failure_or_alert_in_same_sdk_batch_is_not_hidden_by_last_success(self):
        self.selected([GOAL, OBS])
        self.assertEqual(self.selected([GOAL, output('one', '{"error":"blocked"}'), output('two'), OBS]), 'plan')
        self.assertEqual(self.selected([GOAL, output('three', 'NEW PRIVATE MESSAGE (also in read_dms): hi'), output('four'), OBS]), 'plan')

    def test_restart_and_no_fresh_output_choose_plan(self):
        self.selected([GOAL, OBS])
        self.assertEqual(self.selected([GOAL, output('one'), OBS]), 'act')
        self.assertEqual(self.selected([GOAL, output('one'), OBS]), 'plan')
        self.assertEqual(broker.AdaptiveRouter().select([GOAL, output('one'), OBS]), 'plan')

    def test_only_exact_known_wrapper_is_ignored(self):
        self.selected([GOAL, OBS])
        real = {'role': 'user', 'content': [{'type': 'input_text', 'text': 'Current observation is different: please build a tower'}]}
        self.assertEqual(self.selected([GOAL, real]), 'plan')

    def test_same_text_in_new_user_turn_is_still_a_new_goal(self):
        self.selected([GOAL, OBS])
        self.assertEqual(self.selected([GOAL, output('one'), dict(GOAL), OBS]), 'plan')

class BoundaryTests(unittest.TestCase):
    def test_adaptive_requires_exact_same_sol_lane_configuration(self):
        credential = {'access_token': 'synthetic', 'account_id': 'synthetic', 'client_token': 'synthetic'}
        for model, lanes in [('gpt-6-luna', LANES), ('gpt-6.1-sol', None),
                             ('gpt-6.1-sol', {**LANES, 'act': {**LANES['act'], 'model': 'gpt-6-luna'}}),
                             ('gpt-6.1-sol', {**LANES, 'act': {**LANES['act'], 'max_output_tokens': 1024}})]:
            with self.subTest(model=model, lanes=lanes), self.assertRaises(ValueError):
                broker.RelayServer(('127.0.0.1', 0), credential, model=model, lanes=lanes, adaptive=True)

    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        path = Path(self.scratch.name) / 'credential.json'
        write_credential(path, synthetic_access(time.time() + 120, 'adaptive'))
        self.server = broker.RelayServer(('127.0.0.1', 0), credential_path=path,
                                         profile='persistent', model='gpt-6.1-sol',
                                         lanes=LANES, adaptive=True)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.connection = MagicMock()
        self.connection.getresponse.side_effect = lambda: Upstream()
        self.mock = patch('broker.http.client.HTTPSConnection', return_value=self.connection)
        self.mock.start()

    def tearDown(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join(); self.mock.stop(); self.scratch.cleanup()

    def call(self, body, lane=None):
        client = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        headers = {'Authorization': 'Bearer synthetic-client', 'Content-Type': 'application/json'}
        if lane is not None: headers['X-Model-Lane'] = lane
        client.request('POST', '/v1/responses', json.dumps(body), headers)
        result = client.getresponse(); status, data = result.status, result.read(); client.close()
        return status, data

    def test_full_resident_toolset_and_same_model_low_act(self):
        tools = sorted(broker.RESIDENT_TOOLS)
        self.assertIn('record_work', tools)
        self.assertEqual(self.call(request([GOAL, OBS], tools))[0], 200)
        planned = json.loads(self.connection.request.call_args.args[2]); self.assertEqual(planned['reasoning'], {'effort': 'medium'})
        self.server.next_request_at = 0
        self.assertEqual(self.call(request([GOAL, output(), OBS], tools))[0], 200)
        acted = json.loads(self.connection.request.call_args.args[2]); self.assertEqual(acted['reasoning'], {'effort': 'low'})
        self.assertEqual(acted['model'], planned['model']); self.assertEqual(acted['max_output_tokens'], 2048)
        self.assertEqual(len(acted['tools']), len(tools))

    def test_terra_act_keeps_sol_client_and_planner_with_no_error_fallback(self):
        self.server.lanes = {**LANES, 'act': {**LANES['act'], 'model': 'gpt-6.1-terra'}}
        self.connection.getresponse.side_effect = lambda: Upstream(json.loads(self.connection.request.call_args.args[2])['model'])
        self.assertEqual(self.call(request([GOAL, OBS]))[0], 200)
        self.assertEqual(json.loads(self.connection.request.call_args.args[2])['model'], 'gpt-6.1-sol')
        self.server.next_request_at = 0
        self.assertEqual(self.call(request([GOAL, output(), OBS], sorted(broker.RESIDENT_TOOLS)))[0], 200)
        acted = json.loads(self.connection.request.call_args.args[2])
        self.assertEqual(acted['model'], 'gpt-6.1-terra')
        self.assertEqual(acted['reasoning'], {'effort': 'low'})
        self.assertEqual(acted['max_output_tokens'], 2048)
        self.assertEqual(len(acted['tools']), len(broker.RESIDENT_TOOLS))
        self.server.next_request_at = 0
        self.assertEqual(self.call({**request([GOAL, output('two'), OBS]), 'model': 'gpt-6.1-terra'})[0], 400)
        before = self.connection.request.call_count
        self.connection.getresponse.side_effect = lambda: type('Rejected', (), {'status': 503})()
        self.assertEqual(self.call(request([GOAL, output('three'), OBS]))[0], 502)
        self.assertEqual(self.connection.request.call_count, before + 1)

    def test_mixed_lanes_admitted_only_for_fixed_sol_plan_and_terra_low_act(self):
        credential = {'access_token': 'synthetic', 'account_id': 'synthetic', 'client_token': 'synthetic'}
        mixed = {**LANES, 'act': {**LANES['act'], 'model': 'gpt-6.1-terra'}}
        with broker.RelayServer(('127.0.0.1', 0), credential, model='gpt-6.1-sol', lanes=mixed, adaptive=True):
            pass
        for lanes in [{**mixed, 'plan': {**mixed['plan'], 'model': 'gpt-6.1-terra'}},
                      {**mixed, 'act': {**mixed['act'], 'reasoning': 'medium'}}]:
            with self.assertRaises(ValueError):
                broker.RelayServer(('127.0.0.1', 0), credential, model='gpt-6.1-sol', lanes=lanes, adaptive=True)

    def test_terra_planning_admitted_only_with_terra_actions(self):
        credential = {'access_token': 'synthetic', 'account_id': 'synthetic', 'client_token': 'synthetic'}
        terra = {'plan': {**LANES['plan'], 'model': 'gpt-6.1-terra'}, 'act': {**LANES['act'], 'model': 'gpt-6.1-terra'}}
        same = {**terra, 'act': {**terra['act'], 'reasoning': 'medium'}}
        for admitted in (terra, same):
            with broker.RelayServer(('127.0.0.1', 0), credential, model='gpt-6.1-terra', lanes=admitted, adaptive=True):
                pass
        for model, lanes in [('gpt-6.1-terra', {**terra, 'act': {**terra['act'], 'model': 'gpt-6.1-sol'}}),
                             ('gpt-6.1-terra', {**same, 'act': {**same['act'], 'max_output_tokens': 4096}}),
                             ('gpt-6.1-sol', {**LANES, 'act': {**LANES['act'], 'model': 'gpt-6.1-terra', 'reasoning': 'medium'}}),
                             ('gpt-6.1-terra', {**terra, 'plan': {**terra['plan'], 'reasoning': 'low'}}),
                             ('gpt-6.1-sol', terra)]:
            with self.subTest(model=model, lanes=lanes), self.assertRaises(ValueError):
                broker.RelayServer(('127.0.0.1', 0), credential, model=model, lanes=lanes, adaptive=True)

    def test_toolless_summary_uses_act_lane_without_moving_the_router(self):
        self.assertEqual(self.call(request([GOAL, OBS]))[0], 200)
        self.server.next_request_at = 0
        summary = {'model': 'gpt-6.1-sol', 'stream': True,
                   'input': [{'role': 'user', 'content': [{'type': 'input_text', 'text': 'Summarise this'}]}]}
        self.assertEqual(self.call(summary)[0], 200)
        sent = json.loads(self.connection.request.call_args.args[2])
        self.assertEqual(sent['reasoning'], {'effort': 'low'}); self.assertEqual(sent['max_output_tokens'], 4096)
        self.server.next_request_at = 0
        # The loop continues from its own last step: a successful output after the plan is still an act.
        self.assertEqual(self.call(request([GOAL, output(), OBS]))[0], 200)
        self.assertEqual(json.loads(self.connection.request.call_args.args[2])['reasoning'], {'effort': 'low'})
        self.assertEqual(self.server.router.goal[1], broker.AdaptiveRouter().inspect([GOAL])[0][1])

    def test_header_model_and_tool_auth_rejected_before_upstream(self):
        for body, lane in [(request([GOAL]), 'act'), (request([GOAL]), ''),
                           (request([GOAL], ['shell']), None),
                           ({**request([GOAL]), 'model': 'gpt-6-luna'}, None)]:
            self.assertEqual(self.call(body, lane)[0], 400)
        self.connection.request.assert_not_called()

    def test_rejected_and_failed_upstream_do_not_advance_router(self):
        self.assertEqual(self.call(request([GOAL]), 'act')[0], 400)
        self.assertEqual(self.call(request([GOAL]))[0], 200)
        self.server.next_request_at = 0
        self.assertEqual(self.call(request([GOAL, output(), OBS]))[0], 200)
        self.assertEqual(json.loads(self.connection.request.call_args.args[2])['reasoning'], {'effort': 'low'})
        self.server.next_request_at = 0
        self.connection.getresponse.side_effect = lambda: type('Rejected', (), {'status': 503})()
        self.assertEqual(self.call(request([GOAL, output('two'), OBS]))[0], 502)
        self.server.next_request_at = 0
        self.connection.getresponse.side_effect = lambda: Upstream()
        self.assertEqual(self.call(request([GOAL, output('three'), OBS]))[0], 200)
        self.assertEqual(json.loads(self.connection.request.call_args.args[2])['reasoning'], {'effort': 'medium'})

    def test_logs_contain_no_goal_or_tool_content(self):
        captured = io.StringIO()
        private = {'role': 'user', 'content': [{'type': 'input_text', 'text': 'PRIVATE_GOAL_DO_NOT_LOG'}]}
        with contextlib.redirect_stdout(captured):
            self.assertEqual(self.call(request([private]))[0], 200)
        self.assertNotIn('PRIVATE_GOAL_DO_NOT_LOG', captured.getvalue())
        self.assertIn('"lane": "plan"', captured.getvalue())

class Upstream(io.BytesIO):
    status = 200
    def __init__(self, model='gpt-6.1-sol'):
        super().__init__(('data: ' + json.dumps({'type': 'response.completed', 'response': {'model': model, 'usage': {'output_tokens': 3}}}) + '\n\n').encode())

if __name__ == '__main__': unittest.main()
