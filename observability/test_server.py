import json
import io
import os
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch

import server


class ObservatoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.state = self.root / 'state'
        self.audit = self.root / 'audit'
        self.state.mkdir(); self.audit.mkdir()
        self.projection = self.root / 'projection'
        self.projection.mkdir()
        self.patches = (patch.object(server, 'STATE', self.state), patch.object(server, 'AUDIT', self.audit),
                        patch.object(server, 'PROJECTION', self.projection))
        for p in self.patches:
            p.start(); self.addCleanup(p.stop)
        self.now = datetime(2026, 10, 31, 10, tzinfo=timezone.utc).timestamp()
        self.at = '2026-10-31T09:59:30Z'

    def lines(self, path, *records):
        path.write_text(''.join(json.dumps(record) + '\n' for record in records))

    def test_deferred_work_counts_without_disclosing_private_goal_or_reason(self):
        self.live_sources(memory=dict(goal=None, pending=[dict(text='PRIVATE_QUEUED')],
                                      deferred=[dict(text='PRIVATE_DEFERRED', reason='PRIVATE_REASON')]))
        result = server.project(24, self.now)
        self.assertEqual(result['health']['pendingCount'], 2)
        self.assertNotIn('PRIVATE_', json.dumps(result))

    def test_missing_optional_receipts_do_not_hide_valid_bot_state(self):
        self.lines(self.state / 'runtime-status.json', dict(at=self.at, health=20, food=20, paused=False))
        self.lines(self.state / 'work-memory.json', dict(goal=None, pending=[]))
        self.lines(self.state / 'telemetry.jsonl', dict(event='tool', time=self.at, tool='inventory', success=True, timeMs=1))
        result = cast(dict[str, Any], server.project(24, self.now))
        self.assertEqual(result['health']['health'], 20)
        self.assertEqual(result['summary']['actions'], 1)
        self.assertEqual(result['models'], {})
        self.assertEqual(result['coverage']['source'], 'observed')

    def test_explicit_no_goal_and_subsecond_status_write_race_are_known(self):
        stamp = datetime.fromtimestamp(self.now + 0.1, timezone.utc).isoformat()
        self.lines(self.state / 'runtime-status.json', dict(at=stamp, health=20, food=20, paused=False))
        self.lines(self.state / 'work-memory.json', dict(goal=None, pending=[]))
        self.lines(self.state / 'telemetry.jsonl')
        result = server.snapshot(now=self.now)
        self.assertEqual(result['health']['statusAgeSeconds'], 0)
        self.assertIs(result['health']['goalPresent'], False)

    def test_stale_runtime_status_never_looks_like_observed_live_state(self):
        stamp = datetime.fromtimestamp(self.now - 600, timezone.utc).isoformat()
        self.lines(self.state / 'runtime-status.json', dict(at=stamp, health=13, paused=False))
        self.lines(self.state / 'work-memory.json', dict(goal=None, pending=[]))
        self.lines(self.state / 'telemetry.jsonl')
        result = cast(dict[str, Any], server.project(24, self.now))
        self.assertEqual(result['coverage']['source'], 'unknown')
        self.assertIsNone(result['health']['health'])
        self.assertIsNone(result['health']['paused'])
        self.assertIsNone(result['summary']['actions'])

    def test_fractional_relay_seconds_produce_a_valid_served_projection(self):
        self.lines(self.state / 'runtime-status.json', dict(at=self.at, health=20, food=20, paused=False))
        self.lines(self.state / 'work-memory.json', dict(goal=None, pending=[]))
        self.lines(self.state / 'telemetry.jsonl')
        self.lines(self.audit / 'relay.jsonl', dict(event='completed', time=self.at, model='gpt-6.1-terra', lane='act', seconds=2.779, usage={'input_tokens': 100, 'output_tokens': 10, 'total_tokens': 110, 'cached_tokens': 0}))
        result = server.project(24, self.now)
        self.assertTrue(server.valid_projection(result, 24, self.now))

    def test_presence_heartbeats_do_not_displace_action_history(self):
        self.lines(self.state / 'runtime-status.json', dict(at=self.at, health=20, food=20, paused=False))
        self.lines(self.state / 'work-memory.json', dict(goal=None, pending=[]))
        records = [dict(event='tool', time=datetime.fromtimestamp(self.now - 500, timezone.utc).isoformat(), tool='place', success=True, timeMs=3)]
        records += [dict(event='presence', source='client_tab_list', time=datetime.fromtimestamp(self.now - 200 + i, timezone.utc).isoformat(), state='observed', humans=0) for i in range(200)]
        self.lines(self.state / 'telemetry.jsonl', *records)
        result = server.snapshot(now=self.now)
        self.assertTrue(any(r.get('name') == 'place' for r in result['timeline']))
        self.assertEqual(result['presence']['humans'], 0)

    def test_private_fields_never_cross_projection(self):
        secret = 'PRIVATE_DM_PASSWORD_PROMPT_ARGS_RESULT'
        self.lines(self.state / 'telemetry.jsonl',
                   dict(event='tool', time=self.at, tool='send_dm', success=False, timeMs=34,
                        failureCode='timeout', args=secret, result=secret, from_=secret),
                   dict(event='cycle', time=self.at, status='error', toolCalls=2, errorMessage=secret),
                   dict(event='tool', time=self.at, tool=secret, success=True))
        self.lines(self.audit / 'relay.jsonl',
                   dict(event='completed', time=self.at, model='gpt-6.1-sol', lane='plan', seconds=2.5,
                        usage={'input_tokens': 100, 'cached_tokens': 60, 'output_tokens': 20,
                               'total_tokens': 120, 'secret': secret}, prompt=secret),
                   dict(event='relay_error', time=self.at, **{'class': secret, 'message': secret}))
        self.lines(self.state / 'work-memory.json', dict(goal={'text': secret, 'id': 1}, pending=[{'text': secret}]))
        self.lines(self.state / 'runtime-status.json', dict(at=self.at, health=18, food=15,
                                                            action=secret, paused=False))
        result = server.snapshot(now=self.now)
        self.assertNotIn(secret, json.dumps(result))
        self.assertEqual(result['summary']['actions'], 1)
        self.assertEqual(result['summary']['actionFailures'], 1)
        self.assertEqual(result['models']['gpt-6.1-sol / plan']['cached'], 60)
        self.assertEqual(result['health']['goalPresent'], True)
        self.assertEqual(next(r for r in result['timeline'] if r['kind'] == 'relay')['failure'], 'unknown')

    def test_unknown_missing_usage_is_not_zero_and_preview_not_total(self):
        self.lines(self.audit / 'relay.jsonl',
                   *(dict(event='completed', time=self.at, model='gpt-6.1-terra', lane='act', seconds=1,
                           usage={'total_tokens': 10} if i % 2 else {}) for i in range(200)))
        result = server.snapshot(now=self.now)
        self.assertEqual(len(result['timeline']), 180)
        self.assertEqual(result['summary']['modelCalls'], 200)
        bucket = result['models']['gpt-6.1-terra / act']
        self.assertEqual(bucket['known']['total'], 100)
        self.assertEqual(bucket['known']['input'], 0)
        self.assertEqual(bucket['total'], 1000)

    def test_insights_measure_replies_thinking_and_safety_without_names(self):
        def t(second): return datetime.fromtimestamp(self.now - second, timezone.utc).isoformat()
        self.live_sources()
        self.lines(self.state / 'telemetry.jsonl',
                   dict(event='message_received', time=t(3000), **{'from': 'PRIVATE_KID'}, chars=10),
                   dict(event='tool', time=t(2998), tool='send_dm', success=True, timeMs=3, args=json.dumps({'to': 'SOMEONE_ELSE', 'text': 'x'})),
                   dict(event='tool', time=t(2996), tool='send_dm', success=True, timeMs=3, args=json.dumps({'to': 'private_kid', 'text': 'x'})),
                   dict(event='message_received', time=t(2000), **{'from': 'PRIVATE_KID'}, chars=10),
                   dict(event='tool', time=t(1990), tool='send_dm', success=False, timeMs=3, failureCode='unknown'),
                   dict(event='tool', time=t(1960), tool='post_chat', success=True, timeMs=3),
                   dict(event='message_received', time=t(1500), **{'from': 'RCON'}, chars=10),
                   dict(event='message_received', time=t(1200), **{'from': 'PRIVATE_KID'}, chars=10),
                   dict(event='message_received', time=t(60), **{'from': 'PRIVATE_KID'}, chars=10),
                   dict(event='hurt', time=t(500), by='PRIVATE_KID', kind='player', health=19),
                   dict(event='death', time=t(400)),
                   dict(event='tool', time=t(5), tool='inventory', success=True, timeMs=1))
        self.lines(self.audit / 'relay.jsonl',
                   *(dict(event='completed', time=t(100 + i), model='gpt-6.1-terra', lane='act', seconds=s,
                          usage=dict(input_tokens=1000, cached_tokens=800, output_tokens=10, total_tokens=1010))
                     for i, s in enumerate([1, 2, 3, 4, 10])))
        result = server.project(24, self.now)
        self.assertTrue(server.valid_projection(json.loads(json.dumps(result)), 24, self.now))
        replies = result['insights']['replies']
        self.assertEqual((replies['messages'], replies['answered'], replies['unanswered'], replies['waiting']), (4, 2, 1, 1))
        self.assertEqual((replies['medianSeconds'], replies['p90Seconds']), (4, 40))
        thinking = result['insights']['thinking']
        self.assertEqual((thinking['calls'], thinking['p50Ms'], thinking['p90Ms'], thinking['cacheRatio']), (5, 3000, 10000, 0.8))
        self.assertEqual((result['insights']['safety']['deaths'], result['insights']['safety']['hurt']), (1, 1))
        self.assertNotIn('PRIVATE_', json.dumps(result))

    def test_insights_are_unknown_not_zero_without_sources(self):
        result = server.project(24, self.now)
        self.assertEqual(result['insights'], server.empty_insights())
        self.assertTrue(server.valid_projection(json.loads(json.dumps(result)), 24, self.now))
        forged = json.loads(json.dumps(result)); forged['insights']['safety']['deaths'] = 0
        self.assertFalse(server.valid_projection(forged, 24, self.now))

    def test_presence_unknown_initial_and_bounded_observed_intervals(self):
        def sample(second, state, humans):
            return dict(event='presence', source='client_tab_list', state=state, humans=humans,
                        time=datetime.fromtimestamp(self.now - second, timezone.utc).isoformat(),
                        username='PRIVATE_PLAYER_NAME')
        self.lines(self.state / 'telemetry.jsonl', sample(200, 'unknown', None), sample(120, 'observed', 0),
                   sample(60, 'observed', 0), sample(30, 'observed', 1), sample(10, 'unknown', None))
        result = server.snapshot(now=self.now)
        self.assertIsNone(result['presence']['humans'])
        self.assertEqual([(v['humans'], v['end'] - v['start']) for v in result['presence']['intervals']], [(1, 20)])
        self.assertEqual((result['presence']['onlineSeconds'], result['presence']['observedSeconds']), (20, 110))
        self.assertNotIn('PRIVATE_PLAYER_NAME', json.dumps(result))

    def test_missing_files_invalid_lines_and_tail_boundary(self):
        self.assertIsNone(server.snapshot(now=self.now)['presence']['humans'])
        path = self.state / 'telemetry.jsonl'
        path.write_bytes(b'x' * (server.MAX_TAIL + 10) + b'\n{"event":"tool","tool":"wait","success":true,"time":"2026-10-31T09:59:30Z"}\npartial')
        result = server.snapshot(now=self.now)
        self.assertEqual(result['summary']['actions'], 1)
        self.assertTrue(result['coverage']['truncated'])
        self.assertEqual(result['summary']['modelCalls'], 0)

    def web_get(self, path):
        handler = object.__new__(server.Handler)
        handler.path = path
        handler.wfile = io.BytesIO()
        status = []
        with patch.object(handler, 'send_response', side_effect=lambda code, message=None: status.append(code)), \
             patch.object(handler, 'send_header'), patch.object(handler, 'end_headers'), \
             patch.object(server.time, 'time', return_value=self.now):
            handler.do_GET()
        return status[0], handler.wfile.getvalue()

    def test_canary_only_projection_mount_web_and_all_windows(self):
        secret = 'PRIVATE_DM_PASSWORD_PROMPT_ARGS_RESULT_KEY'
        self.lines(self.state / 'telemetry.jsonl',
                   dict(event='tool', time=self.at, tool='send_dm', success=True,
                        args={'private_key': secret}, result=secret))
        self.lines(self.audit / 'relay.jsonl',
                   dict(event='completed', time=self.at, model='gpt-6.1-sol', lane='plan',
                        usage={'input_tokens': 3}, prompt=secret, private_key=secret))
        self.lines(self.state / 'work-memory.json', dict(goal={'text': secret}, pending=[{'text': secret}]))
        self.lines(self.state / 'runtime-status.json', dict(at=self.at, health=20, action=secret))
        server.collect_once(now=self.now)
        self.assertEqual(sorted(p.name for p in self.projection.iterdir()),
                         ['1.json', '24.json', '6.json', '72.json', 'household-1.json', 'household-24.json',
                          'household-6.json', 'household-72.json', 'moments.json', 'shots', 'voice.json'])
        for path in self.projection.glob('household-*.json'):
            self.assertNotIn(secret.encode(), path.read_bytes())
        for path in self.projection.glob('[0-9]*.json'):
            self.assertLessEqual(path.stat().st_size, server.MAX_PROJECTION)
            self.assertNotIn(secret.encode(), path.read_bytes())
            self.assertEqual(json.loads(path.read_bytes())['coverage']['source'], 'observed')
        # Simulate web's only mount: remove raw sources; enforce no collector call.
        with patch.object(server, 'STATE', self.root / 'absent'), patch.object(server, 'AUDIT', self.root / 'absent'), \
             patch.object(server, 'snapshot', side_effect=AssertionError('web read raw source')):
            for hours in sorted(server.WINDOWS):
                code, body = self.web_get(f'/api/snapshot?hours={hours}')
                self.assertEqual(code, 200)
                self.assertEqual(json.loads(body)['summary']['actions'], 1)
                self.assertNotIn(secret.encode(), body)
            self.assertEqual(self.web_get('/')[0], 200)
            self.assertEqual(self.web_get('/app.js')[0], 200)
            self.assertEqual(self.web_get('/style.css')[0], 200)
            self.assertEqual(self.web_get('/state/work-memory.json')[0], 404)
            self.assertEqual(self.web_get('/api/snapshot?hours=25')[0], 400)
            self.assertEqual(self.web_get('/api/snapshot?hours=24&extra=1')[0], 400)

    def test_corrupt_stale_missing_and_unavailable_are_explicitly_unknown(self):
        self.assertEqual(json.loads(self.web_get('/api/snapshot?hours=24')[1])['coverage']['source'], 'unknown')
        server.collect_once(now=self.now)
        missing = json.loads((self.projection / '24.json').read_bytes())
        self.assertEqual(missing['coverage']['reason'], 'source_unavailable')
        self.assertIsNone(missing['summary']['actions'])
        examples = [b'{', b' ' * (server.MAX_PROJECTION + 1)]
        forged = cast(dict[str, Any], server.unknown(24, self.now, 'collector_error'))
        forged['private_key'] = 'CANARY'
        examples.append(json.dumps(forged).encode())
        forged = server.unknown(24, self.now, 'collector_error')
        forged['timeline'] = [dict(time=self.now, kind='tool', name='send_dm', success=True,
                                   durationMs=None, failure=None, text='PRIVATE_DM')]
        examples.append(json.dumps(forged).encode())
        for body in examples:
            (self.projection / '24.json').write_bytes(body)
            result = json.loads(self.web_get('/api/snapshot?hours=24')[1])
            self.assertEqual(result['coverage']['source'], 'unknown')
            self.assertIsNone(result['summary']['actions'])
            self.assertNotIn(b'PRIVATE_DM', json.dumps(result).encode())
        (self.projection / '24.json').write_bytes(server.encode(server.unknown(24, self.now - server.MAX_AGE - 1)))
        result = json.loads(self.web_get('/api/snapshot?hours=24')[1])
        self.assertEqual(result['coverage']['source'], 'unknown')
        self.assertEqual(result['coverage']['reason'], 'source_unavailable')
        self.assertEqual(result['generatedAt'], self.now)

    def test_invalid_source_status_and_projection_overflow_fail_closed(self):
        self.lines(self.state / 'telemetry.jsonl')
        self.lines(self.audit / 'relay.jsonl')
        (self.state / 'runtime-status.json').write_text('{bad')
        self.lines(self.state / 'work-memory.json', {})
        server.collect_once(now=self.now)
        self.assertEqual(json.loads((self.projection / '1.json').read_bytes())['coverage']['source'], 'unknown')
        self.lines(self.state / 'runtime-status.json', dict(at=self.at, health=20))
        (self.state / 'telemetry.jsonl').write_bytes(b'{broken}\n')
        server.collect_once(now=self.now)
        self.assertEqual(json.loads((self.projection / '1.json').read_bytes())['coverage']['reason'], 'source_unavailable')
        with patch.object(server, 'project', return_value={'private_key': 'CANARY'}):
            server.collect_once(now=self.now)
        for path in self.projection.glob('[0-9]*.json'):
            self.assertLessEqual(path.stat().st_size, server.MAX_PROJECTION)
            self.assertNotIn(b'CANARY', path.read_bytes())
            self.assertEqual(json.loads(path.read_bytes())['coverage']['source'], 'unknown')

    def test_atomic_source_rename_is_seen_on_next_collection(self):
        self.lines(self.state / 'telemetry.jsonl')
        self.lines(self.audit / 'relay.jsonl')
        self.lines(self.state / 'runtime-status.json', dict(at=self.at, health=8))
        self.lines(self.state / 'work-memory.json', dict(goal={'text': 'PRIVATE_GOAL'}, pending=[]))
        server.collect_once(now=self.now)
        self.assertEqual(json.loads((self.projection / '24.json').read_bytes())['health']['health'], 8)
        replacement = self.state / '.status-new'
        self.lines(replacement, dict(at=self.at, health=17))
        os.replace(replacement, self.state / 'runtime-status.json')
        server.collect_once(now=self.now)
        self.assertEqual(json.loads((self.projection / '24.json').read_bytes())['health']['health'], 17)

    def live_sources(self, *telemetry, memory=None):
        self.lines(self.state / 'runtime-status.json', dict(at=self.at, health=20, food=20, paused=False))
        self.lines(self.state / 'work-memory.json', memory or dict(goal=None, pending=[]))
        self.lines(self.state / 'telemetry.jsonl', *telemetry)

    def test_every_cycle_outcome_counts_and_an_oversized_diagnostic_row_hides_nothing(self):
        cycles = [dict(event='cycle', time=self.at, status=s, toolCalls=1)
                  for s in ('complete', 'budget', 'interrupt', 'player_stop', 'standby', 'error', 'made_up')]
        self.live_sources(*cycles, dict(event='native_movement_kick', time=self.at, samples=['x' * 400] * 60))
        result = cast(dict[str, Any], server.project(24, self.now))
        self.assertEqual(result['coverage']['source'], 'observed')
        self.assertEqual(result['summary']['cycles'], 6)
        self.assertEqual(result['summary']['cycleFailures'], 1)
        self.assertTrue(server.valid_projection(result, 24, self.now))

    def test_hourly_activity_and_private_safe_work_shape(self):
        hour_ago = datetime.fromtimestamp(self.now - 7200, timezone.utc).isoformat()
        memory = dict(goal={'text': 'PRIVATE_GOAL', 'id': 0, 'from': 'PantryBot', 'own': True}, pending=[],
                      helperWakes=[int(self.now * 1000) - 1000, int(self.now * 1000) - 90000000],
                      standing=[{'text': 'PRIVATE_TARGET', 'from': 'Alex'}], home={'x': 1, 'y': 2, 'z': 3})
        self.live_sources(dict(event='tool', time=self.at, tool='gather', success=False, timeMs=5, failureCode='timeout'),
                          dict(event='tool', time=hour_ago, tool='gather', success=True, timeMs=5), memory=memory)
        self.lines(self.audit / 'relay.jsonl', dict(event='completed', time=self.at, model='gpt-6.1-sol', lane='plan', seconds=1, usage={}))
        result = cast(dict[str, Any], server.project(6, self.now))
        self.assertTrue(server.valid_projection(result, 6, self.now))
        latest = next(b for b in result['activity'] if b['start'] == (self.now - 30) // 3600 * 3600)
        self.assertEqual((latest['actions'], latest['actionFailures'], latest['modelCalls']), (1, 1, 1))
        self.assertEqual(sum(b['actions'] for b in result['activity']), 2)
        h = result['health']
        self.assertEqual((h['goalKind'], h['checkInsToday'], h['standingTargets'], h['homeSet']), ('own', 1, 1, True))
        text = json.dumps(result)
        for private in ('PRIVATE_GOAL', 'PRIVATE_TARGET', 'Alex', '"x"'):
            self.assertNotIn(private, text)

    def test_player_stop_in_work_memory_shows_as_paused(self):
        self.live_sources(memory=dict(goal=None, pending=[], paused=True))
        self.assertIs(server.snapshot(now=self.now)['health']['paused'], True)
        self.live_sources(memory=dict(goal=None, pending=[], paused=False))
        self.assertIs(server.snapshot(now=self.now)['health']['paused'], False)

    def test_screenshots_are_validated_copied_pruned_and_served_from_projection_only(self):
        shots = self.state / 'screenshots'
        shots.mkdir()
        stamp = int(self.now * 1000)
        good = dict(file=f'{stamp}-job_done.jpg', at=stamp, kind='job_done')
        (shots / good['file']).write_bytes(b'\xff\xd8\xff' + b'jpeg')
        (shots / f'{stamp - 5}-home.jpg').write_bytes(b'<svg onload=alert(1)>')
        (shots / 'secret.jpg').write_bytes(b'\xff\xd8\xffPRIVATE')
        entries = [good, dict(file=f'{stamp - 5}-home.jpg', at=stamp - 5, kind='home'),
                   dict(file='../work-memory.json', at=stamp, kind='home'),
                   dict(file=f'{stamp}-selfie.jpg', at=stamp, kind='selfie'),
                   dict(file=f'{stamp - 9}-stop.jpg', at=stamp, kind='stop')]
        (shots / 'index.json').write_text(json.dumps(entries))
        server.collect_once(now=self.now)
        self.assertEqual(sorted(p.name for p in (self.projection / 'shots').iterdir()), [good['file']])
        with patch.object(server, 'STATE', self.root / 'absent'):
            code, body = self.web_get('/api/moments')
            self.assertEqual(code, 200)
            self.assertEqual(json.loads(body)['moments'], [dict(file=good['file'], at=stamp / 1000, kind='job_done')])
            self.assertEqual(self.web_get(f"/shots/{good['file']}"), (200, b'\xff\xd8\xffjpeg'))
            for bad in ('/shots/secret.jpg', '/shots/..%2F1.json', f'/shots/{stamp - 5}-home.jpg', f"/shots/{good['file']}?x=1"):
                self.assertEqual(self.web_get(bad)[0], 404, bad)
            self.assertEqual(self.web_get('/avatar.svg')[0], 200)
        (shots / 'index.json').write_text('[]')
        server.collect_once(now=self.now)
        self.assertEqual(list((self.projection / 'shots').iterdir()), [], 'pruned once dropped from the index')
        (self.projection / 'moments.json').write_text(json.dumps(dict(generatedAt=1, moments=[dict(file='../x', at=1, kind='home')])))
        self.assertEqual(json.loads(self.web_get('/api/moments')[1]), dict(generatedAt=None, moments=[]))

    def test_cost_covers_all_receipts_in_the_window_not_only_the_timeline_preview(self):
        self.live_sources()
        self.lines(self.audit / 'relay.jsonl', *(dict(event='completed',time=self.at,model='gpt-6.1-sol',lane='plan',usage=dict(input_tokens=10000,cached_tokens=8000,output_tokens=1000)) for i in range(200)))
        d=server.project(6,self.now)
        self.assertEqual(d['cost']['pricedCalls'],200)
        self.assertAlmostEqual(d['cost']['estimatedUsd'],2.96)
        self.assertEqual(len(d['timeline']),180)
        self.assertTrue(server.valid_projection(d,6,self.now))
        self.lines(self.audit / 'relay.jsonl',dict(event='completed',time=self.at,model='gpt-6.1-sol',lane='plan',usage=dict(input_tokens=5,output_tokens=1)))
        d=server.project(6,self.now)
        self.assertIsNone(d['cost']['estimatedUsd'])
        self.assertEqual(d['cost']['unpricedCalls'],1)
        self.assertTrue(server.valid_projection(d,6,self.now))


    def test_two_bots_get_their_own_views_and_a_household_with_a_private_work_board(self):
        import sqlite3
        quarry_state, quarry_audit = self.root / 'quarry', self.root / 'quarry-audit'
        quarry_state.mkdir(); quarry_audit.mkdir()
        for state, health, tool in ((self.state, 20, 'inventory'), (quarry_state, 14, 'break_block')):
            self.lines(state / 'runtime-status.json', dict(at=self.at, health=health, food=18, paused=False))
            self.lines(state / 'work-memory.json', dict(goal=dict(text='PRIVATE_GOAL', own=True), pending=[]))
            self.lines(state / 'telemetry.jsonl', dict(event='tool', time=self.at, tool=tool, success=True, timeMs=5))
        board = self.root / 'board.sqlite'
        db = sqlite3.connect(board)
        db.execute("""CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT, item TEXT, count INTEGER, x INTEGER, y INTEGER,
                      z INTEGER, for_bot TEXT, posted_by TEXT, posted_at INTEGER, status TEXT, owner TEXT, lease_until INTEGER,
                      done_by TEXT, done_at INTEGER, note TEXT)""")
        ms = int(self.now * 1000)
        db.executemany('INSERT INTO items VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [
            (1, 'PRIVATE_TITLE iron for AlexCraft', 'iron_ingot', 22, 314, 160, -321, 'QuarryBot', 'PantryBot', ms - 60000,
             'claimed', 'QuarryBot', ms + 600000, None, None, None),
            (2, 'PRIVATE_TITLE bread', 'bread', 16, None, None, None, None, 'QuarryBot', ms - 30000,
             'done', 'PantryBot', None, 'PantryBot', ms - 1000, 'PRIVATE_NOTE'),
            (3, 'expired claim', 'coal', 8, None, None, None, None, 'PantryBot', ms - 20000,
             'claimed', 'QuarryBot', ms - 1, None, None, None),
            # Odd rows are skipped, never allowed to blank the whole team view.
            (4, 'no poster', 'coal', 1, None, None, None, None, None, ms - 10000, 'open', None, None, None, None, None),
            (5, 'from the future', 'coal', 1, None, None, None, None, 'PantryBot', ms + 3600000, 'open', None, None, None, None, None)])
        db.commit(); db.close()
        bots = json.dumps([dict(name='PantryBot', state=str(self.state), audit=str(self.audit)),
                           dict(name='QuarryBot', state=str(quarry_state), audit=str(quarry_audit))])
        with patch.dict(os.environ, {'OBS_BOTS': bots}), patch.object(server, 'BOARD', board):
            server.collect_once(now=self.now)
            quarry = json.loads((self.projection / 'bots' / 'QuarryBot' / '24.json').read_bytes())
            self.assertEqual(quarry['health']['health'], 14)
            team = json.loads((self.projection / 'household-24.json').read_bytes())
            self.assertEqual([b['name'] for b in team['bots']], ['PantryBot', 'QuarryBot'])
            self.assertEqual([b['actions'] for b in team['bots']], [1, 1])
            self.assertEqual(team['board']['handoffs'], 1)
            self.assertEqual((team['board']['claimed'], team['board']['done']), (1, 1))
            self.assertEqual(sorted(i['id'] for i in team['board']['items']), [1, 2, 3])
            items = {i['id']: i for i in team['board']['items']}
            self.assertEqual((items[1]['item'], items[1]['count'], items[1]['owner'], items[1]['status']), ('iron_ingot', 22, 'QuarryBot', 'claimed'))
            self.assertEqual((items[2]['doneBy'], items[2]['postedBy']), ('PantryBot', 'QuarryBot'))
            self.assertEqual((items[3]['status'], items[3]['owner']), ('open', None), 'an expired lease reads as open')
            for path in self.projection.rglob('*.json'):
                self.assertNotIn(b'PRIVATE_', path.read_bytes())
            with patch.object(server, 'snapshot', side_effect=AssertionError('web read raw source')):
                code, body = self.web_get('/api/snapshot?hours=24&bot=QuarryBot')
                self.assertEqual((code, json.loads(body)['health']['health']), (200, 14))
                code, body = self.web_get('/api/household?hours=24')
                self.assertEqual((code, len(json.loads(body)['board']['items'])), (200, 3))
                self.assertEqual(self.web_get('/api/snapshot?hours=24&bot=Herobrine')[0], 400)
                self.assertEqual(self.web_get('/api/household?hours=24&bot=QuarryBot')[0], 400)
                self.assertEqual(json.loads(self.web_get('/api/moments?bot=QuarryBot')[1])['moments'], [])
            forged = dict(team, bots=[dict(team['bots'][0], name='Intruder')])
            self.assertFalse(server.valid_household(forged, 24, self.now))
            forged = dict(team, board=dict(team['board'], items=[dict(items[1], item='PRIVATE text')]))
            self.assertFalse(server.valid_household(forged, 24, self.now))


    def test_bad_optional_voice_status_does_not_interrupt_bot_projection(self):
        self.lines(self.state / 'runtime-status.json', dict(at=self.at, health=20, food=20, paused=False))
        self.lines(self.state / 'work-memory.json', dict(goal=None, pending=[]))
        self.lines(self.state / 'telemetry.jsonl', dict(event='tool', time=self.at, tool='inventory', success=True))
        voice = self.root / 'voice.json'
        voice.write_text(json.dumps(dict(at=10**400, mumble=True, agent=True, muted=False,
            speaking=False, deaf=False, listen='channel', replyMode='whisper', lastRequestAt=None)))
        with patch.dict(os.environ, {'OBS_VOICE_STATUS':str(voice)}):
            server.collect_once(now=self.now)
        self.assertIsNone(json.loads((self.projection / 'voice.json').read_text()))
        result = json.loads((self.projection / '24.json').read_text())
        self.assertEqual(result['coverage']['source'], 'observed')
        self.assertEqual(result['health']['health'], 20)

    def test_crash_residue_in_a_log_is_skipped_not_fatal(self):
        self.lines(self.state / 'runtime-status.json', dict(at=self.at, health=20, food=20, paused=False))
        self.lines(self.state / 'work-memory.json', dict(goal=None, pending=[]))
        good = json.dumps(dict(event='tool', time=self.at, tool='inventory', success=True, timeMs=1)).encode()
        residue = b'\x00' * 300 + b'","event":"presence","source":"client_tab_list"}'
        (self.state / 'telemetry.jsonl').write_bytes(good + b'\n' + residue + b'\n' + good + b'\n')
        result = server.project(24, self.now)
        self.assertEqual(result['coverage']['source'], 'observed')
        self.assertEqual(result['summary']['actions'], 2)


class VoiceProjectionTests(unittest.TestCase):
    def test_voice_projection_rejects_private_fields_stale_and_invalid_types(self):
        import tempfile
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'voice.json'
            status = dict(at=100, mumble=True, agent=True, muted=False, speaking=False,
                          deaf=False, listen='channel', replyMode='whisper', lastRequestAt=95)
            path.write_text(json.dumps(status))
            self.assertEqual(server.voice_status(path, 110), status)
            self.assertIsNone(server.voice_status(path, 131))
            for extra in ({'transcript':'PRIVATE'}, {'mumble':1}, {'lastRequestAt':float('nan')}, {'listen':'private text'}, {'at':10**400}, {'lastRequestAt':10**400}):
                path.write_text(json.dumps({**status, **extra}))
                self.assertIsNone(server.voice_status(path, 110))
            path.write_text('x'*4097)
            self.assertIsNone(server.voice_status(path, 110))


if __name__ == '__main__':
    unittest.main()
