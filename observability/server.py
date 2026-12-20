"""Isolated raw-source collector and projection-only HTTP server."""
import json
import companion
import sqlite3
import pricing
import math
import os
import re
import shutil
import sys
import tempfile
import time
from collections import defaultdict
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

STATE = Path(os.environ.get('OBS_STATE', '/state'))
AUDIT = Path(os.environ.get('OBS_AUDIT', '/audit'))
WEB = Path(__file__).parent / 'web'
PROJECTION = Path(os.environ.get('OBS_PROJECTION', '/projection'))
MAX_TAIL = 2 * 1024 * 1024
MAX_ROWS = 180
MAX_PROJECTION = 256 * 1024
MAX_AGE = 40
WINDOWS = {1, 6, 24, 72}
TOOLS = frozenset('publish_status find_ore lookup append_plan attack shoot break_area break_block click_slot close_window craft deposit door drop_item eat equip execute_plan flee furnace gather go_through_door go_to harvest_approved_wheat harvest_wheat lead_animal save_recipe run_recipe delete_recipe work_board mine_tunnel light_area guard inspect_block interact_block interact_entity inventory look manage_work message_status move observe_world open_container place place_line post_chat read_chat read_dms read_plan record_work return_to_surface select_hotbar send_dm session_history sleep smelt standby stop_action use_item view_window wait wake withdraw workspace_list workspace_read workspace_write'.split())
STATUSES = frozenset('budget cancel complete error hit interrupt player_stop standby wait'.split())
FAILURES = frozenset('action_failed approach_failed cancellation drop_ahead missing_support no_path no_progress no_stand_spot not_found not_visible_or_range occupied_target placement_unconfirmed stuck timeout unknown'.split())
MODELS = frozenset(('gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'))
LANES = frozenset(('plan', 'act'))
RELAY_EVENTS = frozenset(('completed', 'relay_error', 'response_error', 'upstream_error', 'payload_rejected'))
MOMENT_KINDS = frozenset('job_done own_done stop home danger progress'.split())
MOMENT_FILE = re.compile(r'^\d{13}-[a-z_]{1,16}\.jpg$')
BOT_NAME = re.compile(r'^[A-Za-z0-9_]{1,16}$')
ITEM_ID = re.compile(r'^[a-z0-9_]{1,64}$')
BOARD = Path(os.environ.get('OBS_BOARD', '/board/board.sqlite'))
BOARD_STATUSES = ('open', 'claimed', 'done', 'cancelled')
MAX_BOTS = 4
MAX_BOARD_ROWS = 30
MAX_MOMENTS = 60
MAX_SHOT = 1024 * 1024
HEALTH_KEYS = ('statusAgeSeconds', 'activeCycle', 'paused', 'blocked', 'health', 'food', 'goalPresent', 'pendingCount',
               'goalKind', 'checkInsToday', 'standingTargets', 'homeSet')
ACTIVITY_KEYS = ('start', 'actions', 'actionFailures', 'cycles', 'modelCalls')
REPLY_TOOLS = frozenset(('send_dm', 'post_chat'))
REPLY_WINDOW = 900
CONSOLE_SENDERS = frozenset(('rcon', 'server'))
SAFE_ERROR_CLASSES = frozenset(('TimeoutError', 'ValueError', 'ConnectionError', 'OSError', 'BrokenPipeError', 'ConnectionResetError', 'RemoteDisconnected', 'HTTPException'))


def iso(value):
    if not isinstance(value, str) or len(value) > 40:
        return None
    try:
        stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return stamp.timestamp() if stamp.tzinfo else None
    except ValueError:
        return None


def number(value, ceiling):
    return value if type(value) in (int, float) and math.isfinite(value) and 0 <= value <= ceiling else None


def choice(value, allowed):
    return value if isinstance(value, str) and value in allowed else None


# Per-collection cache: each source is read and parsed once per pass, not once per window and bot.
_CACHE = None


def tail(path):
    if _CACHE is None:
        return _read_tail(path)
    key = ('tail', str(path))
    if key not in _CACHE:
        _CACHE[key] = list(_read_tail(path))
    return iter(_CACHE[key])


def _read_tail(path):
    """Only complete lines within bounded trailing bytes; tolerate rotation and partial writes."""
    try:
        with path.open('rb') as stream:
            stream.seek(0, 2)
            size = stream.tell()
            stream.seek(max(0, size - MAX_TAIL))
            data = stream.read(MAX_TAIL)
        if size > MAX_TAIL:
            data = data.partition(b'\n')[2]
        if not data.endswith(b'\n'):
            data = data.rpartition(b'\n')[0]
        for line in data.splitlines():
            if len(line) > 16384:
                continue
            try:
                record = json.loads(line)
                if isinstance(record, dict):
                    yield record
            except (UnicodeError, ValueError):
                continue
    except OSError:
        return


def safe_record(raw, source) -> dict | None:
    stamp = iso(raw.get('time'))
    if stamp is None:
        return None
    event = raw.get('event')
    if source == 'bot':
        if event == 'tool':
            tool = choice(raw.get('tool'), TOOLS)
            if tool is None or type(raw.get('success')) is not bool:
                return None
            return dict(time=stamp, kind='tool', name=tool, success=raw['success'],
                        durationMs=number(raw.get('timeMs'), 3600000),
                        failure=choice(raw.get('failureCode'), FAILURES) if not raw['success'] else None)
        if event == 'cycle':
            status = choice(raw.get('status'), STATUSES)
            if status is None:
                return None
            return dict(time=stamp, kind='cycle', name=status, success=status != 'error',
                        durationMs=number(raw.get('timeMs'), 3600000),
                        toolCalls=number(raw.get('toolCalls'), 10000))
        if event == 'presence' and raw.get('source') == 'client_tab_list':
            state = choice(raw.get('state'), {'unknown', 'observed'})
            count = number(raw.get('humans'), 1000) if state == 'observed' else None
            if state is None or state == 'observed' and (count is None or type(count) is not int):
                return None
            return dict(time=stamp, kind='presence', name=state, humans=count,
                        source='client_tab_list', success=True)
        return None
    if event not in RELAY_EVENTS:
        return None
    if event == 'completed':
        seconds = number(raw.get('seconds'), 3600)
        usage = raw.get('usage') if isinstance(raw.get('usage'), dict) else {}
        return dict(time=stamp, kind='model', name=choice(raw.get('model'), MODELS) or 'unknown',
                    lane=choice(raw.get('lane'), LANES) or 'unknown', success=True,
                    durationMs=round(seconds * 1000) if seconds is not None else None,
                    usage={k: number(usage.get(k), 100000000) for k in ('input_tokens', 'output_tokens', 'total_tokens', 'cached_tokens')})
    return dict(time=stamp, kind='relay', name=event, success=False,
                failure=choice(raw.get('class'), SAFE_ERROR_CLASSES) or
                        ('HTTP error' if event == 'upstream_error' else 'unknown'))


def read_json(path):
    try:
        if path.stat().st_size > 1024 * 1024:
            return {}
        data = json.loads(path.read_bytes())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def snapshot(hours=24, now=None, state=None, audit=None):
    now = time.time() if now is None else now
    state = STATE if state is None else state
    audit = AUDIT if audit is None else audit
    cutoff = now - hours * 3600
    records = []
    observed_routes = []
    # Aggregate-only signals: sender names, message text and damage sources never leave this function.
    messages, replies, deaths, hurts = [], [], [], []
    for source, paths in (('bot', (state / 'telemetry.jsonl',)),
                          ('relay', (audit / 'relay.1.jsonl', audit / 'relay.jsonl'))):
        for path in paths:
            for raw in tail(path):
                if source == 'bot' and raw.get('event') == 'observation' and companion.point(raw.get('position')):
                    at = iso(raw.get('time'))
                    if at is not None and cutoff <= at <= now+60:
                        observed_routes.append(dict(x=raw['position']['x'], y=raw['position']['y'], z=raw['position']['z'], at=at*1000, outcome='observed'))
                record = safe_record(raw, source)
                if record and cutoff <= record['time'] <= now + 60:
                    records.append(record)
                if source == 'bot' and raw.get('event') in ('message_received', 'death', 'hurt'):
                    at = iso(raw.get('time'))
                    if at is not None and cutoff <= at <= now + 60:
                        if raw['event'] == 'death':
                            deaths.append(at)
                        elif raw['event'] == 'hurt':
                            hurts.append(at)
                        elif isinstance(raw.get('from'), str) and raw['from'].lower() not in CONSOLE_SENDERS:
                            messages.append((at, raw['from'].lower()))
                if record and record['kind'] == 'tool' and record['success'] and record['name'] in REPLY_TOOLS and cutoff <= record['time'] <= now + 60:
                    # A DM answers only its recipient; public chat answers anyone. Names stay in this function.
                    replies.append((record['time'], reply_recipient(raw) if record['name'] == 'send_dm' else None))
    records.sort(key=lambda r: r['time'], reverse=True)
    # Aggregate the bounded source window, not the limited timeline preview.
    models = defaultdict(lambda: dict(calls=0, input=0, output=0, total=0, cached=0,
                                      known=dict(input=0, output=0, total=0, cached=0), latencyMs=0, latencyKnown=0))
    summary = dict(actions=0, actionFailures=0, cycles=0, cycleFailures=0, modelCalls=0, relayFailures=0)
    samples = sorted((r for r in records if r['kind'] == 'presence'), key=lambda r: r['time'])
    intervals = []
    online = observed = 0
    for i, sample in enumerate(samples):
        end = min(now, sample['time'] + 90, samples[i + 1]['time'] if i + 1 < len(samples) else now)
        if sample['name'] != 'observed' or end <= sample['time']:
            continue
        observed += end - sample['time']
        if not sample['humans']:
            continue  # Only family visits are listed; empty stretches count toward observed time.
        online += end - sample['time']
        if intervals and intervals[-1]['end'] == sample['time'] and intervals[-1]['humans'] == sample['humans']:
            intervals[-1]['end'] = end
        else:
            intervals.append(dict(start=sample['time'], end=end, humans=sample['humans'], source='client_tab_list'))
    last = samples[-1] if samples else None
    presence = dict(source='client_tab_list', humans=last['humans'] if last and last['name'] == 'observed' and now - last['time'] <= 90 else None,
                    ageSeconds=round(now - last['time']) if last else None, intervals=intervals[-24:],
                    # No samples means unknown, not "nobody online".
                    onlineSeconds=round(online) if observed else None, observedSeconds=round(observed) if observed else None)
    hours_start = math.floor(cutoff / 3600) * 3600
    activity = {hours_start + 3600 * i: dict(start=hours_start + 3600 * i, actions=0, actionFailures=0, cycles=0, modelCalls=0)
                for i in range(hours + 1) if hours_start + 3600 * i <= now}
    for r in records:
        bucket = activity.get(math.floor(r['time'] / 3600) * 3600)
        if bucket is not None and r['kind'] in ('tool', 'cycle', 'model'):
            bucket[{'tool': 'actions', 'cycle': 'cycles', 'model': 'modelCalls'}[r['kind']]] += 1
            bucket['actionFailures'] += r['kind'] == 'tool' and not r['success']
        if r['kind'] == 'tool':
            summary['actions'] += 1
            summary['actionFailures'] += not r['success']
        elif r['kind'] == 'cycle':
            summary['cycles'] += 1
            summary['cycleFailures'] += not r['success']
        elif r['kind'] == 'relay':
            summary['relayFailures'] += 1
        elif r['kind'] == 'model':
            summary['modelCalls'] += 1
            bucket = models[r['name'] + ' / ' + r['lane']]
            bucket['calls'] += 1
            if r['durationMs'] is not None:
                bucket['latencyMs'] += r['durationMs']
                bucket['latencyKnown'] += 1
            for key in ('input', 'output', 'total', 'cached'):
                value = r['usage'][key + '_tokens'] if key != 'cached' else r['usage']['cached_tokens']
                if value is not None:
                    bucket[key] += value
                    bucket['known'][key] += 1
    status = read_json(state / 'runtime-status.json')
    memory = read_json(state / 'work-memory.json')
    status_stamp = iso(status.get('at'))
    age = now - status_stamp if status_stamp is not None else None
    if age is not None and -5 <= age < 0:
        age = 0  # Status may be atomically updated after collection began.
    goal = memory.get('goal')
    goal_known = 'goal' in memory and (goal is None or isinstance(goal, dict))
    health = dict(statusAgeSeconds=round(age) if age is not None and age >= 0 else None,
                  activeCycle=status.get('activeCycle') if type(status.get('activeCycle')) is bool else None,
                  # A player STOP lives in work memory; the runtime flag only covers internal session pauses.
                  paused=(status['paused'] or memory.get('paused') is True) if type(status.get('paused')) is bool else None,
                  blocked=status.get('blocked') if type(status.get('blocked')) is bool else None,
                  health=number(status.get('health'), 20), food=number(status.get('food'), 20),
                  goalPresent=bool(goal) if goal_known else None,
                  pendingCount=min(len(memory['pending']) + len(memory.get('deferred', [])), 10000) if isinstance(memory.get('pending'), list) and isinstance(memory.get('deferred', []), list) else None,
                  # Kind only: goal text, requesters, home coordinates and targets stay private.
                  goalKind=(('own' if goal.get('own') is True else 'family') if goal else None) if goal_known else None,
                  checkInsToday=sum(1 for t in memory['helperWakes'] if type(t) is int and now * 1000 - 86400000 < t <= now * 1000 + 60000)
                  if isinstance(memory.get('helperWakes'), list) else None,
                  standingTargets=min(len(memory['standing']), 8) if isinstance(memory.get('standing'), list) else None,
                  homeSet=isinstance(memory.get('home'), dict) if 'home' in memory else None)
    dashboard_state = read_json(state / 'dashboard.json')
    routes = dashboard_state.get('routes', [])
    routes = routes if isinstance(routes, list) else []
    combined = sorted([r for r in observed_routes + routes if isinstance(r,dict) and companion.point(r) and companion.num(r.get('at'),(now+60)*1000)], key=lambda r:r['at'])
    sampled = []
    for r in combined:
        if not sampled or r.get('outcome') != 'observed' or math.hypot(r['x']-sampled[-1]['x'],r['z']-sampled[-1]['z']) >= 4 or r['at']-sampled[-1]['at']>120000:
            sampled.append(r)
    dashboard_state['routes'] = sampled[-240:]
    insights = dict(replies=reply_speed(messages, replies, now), thinking=thinking_speed(records),
                    safety=dict(deaths=len(deaths), hurt=len(hurts), lastDeathAt=max(deaths) if deaths else None))
    return dict(windowHours=hours, generatedAt=now, summary=summary, models=dict(models), cost=pricing.estimate(records), presence=presence,
                insights=insights,
                activity=sorted(activity.values(), key=lambda b: b['start'])[-73:],
                companion=companion.project(dashboard_state, memory, status, records, now),
                timeline=[r for r in records if r['kind'] != 'presence'][:MAX_ROWS], health=health,
                coverage={'botTailBytes': MAX_TAIL, 'relayTailBytesPerFile': MAX_TAIL,
                          'truncated': any((p.stat().st_size > MAX_TAIL) for p in
                                           (state / 'telemetry.jsonl', audit / 'relay.1.jsonl', audit / 'relay.jsonl') if p.exists()),
                          'join': 'No shared model/action ID; timelines are independent. Token costs are API-equivalent estimates.'})


def percentile(values, q):
    """Nearest-rank percentile: the smallest observed value with at least q of the data at or below it."""
    ordered = sorted(values)
    return ordered[max(0, math.ceil(q * len(ordered)) - 1)] if ordered else None


def reply_recipient(raw):
    try:
        to = json.loads(raw.get('args') or '{}').get('to')
    except (TypeError, ValueError, AttributeError):
        return ''
    return to.lower() if isinstance(to, str) else ''


def reply_speed(messages, replies, now):
    """Seconds from a family message to the bot's next DM to that player or public chat; unanswered after REPLY_WINDOW."""
    replies = sorted(replies, key=lambda r: r[0])
    delays, unanswered, waiting = [], 0, 0
    for at, sender in sorted(messages):
        reply = next((r for r, to in replies if at <= r <= at + REPLY_WINDOW and to in (None, sender)), None)
        if reply is not None:
            delays.append(reply - at)
        elif now - at < REPLY_WINDOW:
            waiting += 1
        else:
            unanswered += 1
    rounded = lambda v: None if v is None else round(v, 1)
    return dict(messages=len(messages), answered=len(delays), unanswered=unanswered, waiting=waiting,
                medianSeconds=rounded(percentile(delays, 0.5)), p90Seconds=rounded(percentile(delays, 0.9)))


def thinking_speed(records):
    models = [r for r in records if r['kind'] == 'model']
    times = [r['durationMs'] for r in models if r['durationMs'] is not None]
    pairs = [(r['usage']['input_tokens'], r['usage']['cached_tokens']) for r in models
             if r['usage']['input_tokens'] is not None and r['usage']['cached_tokens'] is not None]
    total = sum(i for i, _ in pairs)
    return dict(calls=len(models), p50Ms=percentile(times, 0.5), p90Ms=percentile(times, 0.9),
                cacheRatio=round(min(1, sum(c for _, c in pairs) / total), 3) if total else None)


def empty_insights():
    return dict(replies=dict(messages=None, answered=None, unanswered=None, waiting=None, medianSeconds=None, p90Seconds=None),
                thinking=dict(calls=None, p50Ms=None, p90Ms=None, cacheRatio=None),
                safety=dict(deaths=None, hurt=None, lastDeathAt=None))


def unknown(hours, now, reason='source_unavailable'):
    """A safe, explicitly unknown response, never zero-valued inferred telemetry."""
    return dict(windowHours=hours, generatedAt=now,
                summary={key: None for key in ('actions', 'actionFailures', 'cycles', 'cycleFailures', 'modelCalls', 'relayFailures')},
                models={}, cost=pricing.estimate([]), insights=empty_insights(),
                presence=dict(source='client_tab_list', humans=None, ageSeconds=None, intervals=[], onlineSeconds=None, observedSeconds=None),
                activity=[], timeline=[], companion=companion.empty(), health={key: None for key in HEALTH_KEYS},
                coverage=dict(botTailBytes=MAX_TAIL, relayTailBytesPerFile=MAX_TAIL, truncated=False,
                              join='No shared model/action ID; timelines are independent. Token costs are API-equivalent estimates.',
                              source='unknown', reason=reason))


def sources_available(state=None, audit=None):
    state = STATE if state is None else state
    audit = AUDIT if audit is None else audit
    # Bot sources are required; receipts may be absent before any model request.
    for path in (state / 'telemetry.jsonl', state / 'runtime-status.json',
                 state / 'work-memory.json'):
        try:
            with path.open('rb') as stream:
                stream.read(1)
        except OSError:
            return False
    # Existing JSON readers tolerate corrupt files for standalone analysis, but
    # the collector must not publish a plausible live state from corrupt input.
    for path in (state / 'runtime-status.json', state / 'work-memory.json'):
        if not read_json(path):
            return False
    # Permit an in-flight final line and rotated-file tail boundary, but never
    # publish partial totals from malformed complete log entries.
    for path in (state / 'telemetry.jsonl', audit / 'relay.jsonl', audit / 'relay.1.jsonl'):
        if not path.exists():
            if path.parent == audit:
                continue  # Optional receipts must not hide independently available bot state.
            return False
        if not _complete_lines_valid(path):
            return False
    return True


def _complete_lines_valid(path):
    key = ('valid', str(path))
    if _CACHE is not None and key in _CACHE:
        return _CACHE[key]
    valid = _check_complete_lines(path)
    if _CACHE is not None:
        _CACHE[key] = valid
    return valid


def _check_complete_lines(path):
    try:
        with path.open('rb') as stream:
            stream.seek(0, 2)
            size = stream.tell()
            stream.seek(max(0, size - MAX_TAIL))
            data = stream.read(MAX_TAIL)
        if size > MAX_TAIL:
            if b'\n' not in data:
                return False
            data = data.partition(b'\n')[2]
        if not data.endswith(b'\n'):
            data = data.rpartition(b'\n')[0]
        for line in data.splitlines():
            # A crash or power cut mid-append leaves zero bytes and a broken partial line: skip that
            # residue (tail() skips it too) rather than hiding the bot for good.
            if b'\x00' in line:
                continue
            # Oversized diagnostic rows are skipped by tail(); they must not hide every window.
            if len(line) <= 16384 and type(json.loads(line)) is not dict:
                return False
    except (OSError, UnicodeError, ValueError):
        return False
    return True


def project(hours, now, state=None, audit=None):
    state = STATE if state is None else state
    audit = AUDIT if audit is None else audit
    if not sources_available(state, audit):
        return unknown(hours, now, 'source_unavailable')
    stamp = iso(read_json(state / 'runtime-status.json').get('at'))
    # A status written after this pass began is fresh, not from the future: a slow pass must not hide live bots.
    if stamp is None or not -5 <= now - stamp <= 120:
        return unknown(hours, now, 'source_unavailable')
    result = snapshot(hours, now, state, audit)
    result['coverage'].update(source='observed', reason=None)
    return result


def valid_projection(data, hours, now):
    """Reject forged, extra, unbounded or untrusted strings at the web boundary."""
    def keys(obj, expected):
        return type(obj) is dict and set(obj) == set(expected)

    def metric(value, limit=1e12):
        return number(value, limit) is not None

    def optional(value, predicate):
        return value is None or predicate(value)

    def timestamp(value):
        return metric(value, now + 60)

    def record(r):
        if not isinstance(r, dict):
            return False
        kind = r.get('kind')
        fields = {
            'tool': ('time', 'kind', 'name', 'success', 'durationMs', 'failure'),
            'cycle': ('time', 'kind', 'name', 'success', 'durationMs', 'toolCalls'),
            'presence': ('time', 'kind', 'name', 'humans', 'source', 'success'),
            'model': ('time', 'kind', 'name', 'lane', 'success', 'durationMs', 'usage'),
            'relay': ('time', 'kind', 'name', 'success', 'failure'),
        }
        if kind not in fields or not keys(r, fields[kind]) or not timestamp(r['time']) or type(r['success']) is not bool:
            return False
        if kind == 'tool':
            return (r['name'] in TOOLS and optional(r['durationMs'], lambda v: metric(v, 3600000))
                    and optional(r['failure'], lambda v: v in FAILURES) and (not r['success'] or r['failure'] is None))
        if kind == 'cycle':
            return (r['name'] in STATUSES and r['success'] == (r['name'] != 'error')
                    and optional(r['durationMs'], lambda v: metric(v, 3600000))
                    and optional(r['toolCalls'], lambda v: metric(v, 10000)))
        if kind == 'presence':
            return (r['source'] == 'client_tab_list' and r['name'] in ('unknown', 'observed')
                    and r['success'] is True and optional(r['humans'], lambda v: type(v) is int and metric(v, 1000))
                    and (r['name'] == 'unknown') == (r['humans'] is None))
        if kind == 'model':
            return (r['name'] in MODELS | {'unknown'} and r['lane'] in LANES | {'unknown'}
                    and r['success'] is True and optional(r['durationMs'], lambda v: metric(v, 3600000))
                    and keys(r['usage'], ('input_tokens', 'output_tokens', 'total_tokens', 'cached_tokens'))
                    and all(optional(v, lambda x: metric(x, 100000000)) for v in r['usage'].values()))
        return (r['name'] in RELAY_EVENTS - {'completed'} and r['success'] is False
                and r['failure'] in SAFE_ERROR_CLASSES | {'HTTP error', 'unknown'})

    if not keys(data, ('windowHours', 'generatedAt', 'summary', 'models', 'presence', 'activity', 'timeline', 'health', 'coverage', 'companion', 'cost', 'insights')):
        return False
    ins = data['insights']
    if not (keys(ins, ('replies', 'thinking', 'safety'))
            and keys(ins['replies'], ('messages', 'answered', 'unanswered', 'waiting', 'medianSeconds', 'p90Seconds'))
            and keys(ins['thinking'], ('calls', 'p50Ms', 'p90Ms', 'cacheRatio'))
            and keys(ins['safety'], ('deaths', 'hurt', 'lastDeathAt'))
            and all(optional(ins['replies'][k], lambda v: type(v) is int and metric(v, 1000000)) for k in ('messages', 'answered', 'unanswered', 'waiting'))
            and all(optional(ins['replies'][k], lambda v: metric(v, REPLY_WINDOW)) for k in ('medianSeconds', 'p90Seconds'))
            and optional(ins['thinking']['calls'], lambda v: type(v) is int and metric(v, 1000000))
            and all(optional(ins['thinking'][k], lambda v: type(v) is int and metric(v, 3600000)) for k in ('p50Ms', 'p90Ms'))
            and optional(ins['thinking']['cacheRatio'], lambda v: metric(v, 1))
            and all(optional(ins['safety'][k], lambda v: type(v) is int and metric(v, 1000000)) for k in ('deaths', 'hurt'))
            and optional(ins['safety']['lastDeathAt'], timestamp)):
        return False
    if not companion.valid(data['companion'], now, TOOLS, FAILURES):
        return False
    if data['windowHours'] != hours or type(data['windowHours']) is not int or not timestamp(data['generatedAt']):
        return False
    if not keys(data['coverage'], ('botTailBytes', 'relayTailBytesPerFile', 'truncated', 'join', 'source', 'reason')):
        return False
    c = data['coverage']
    if (c['botTailBytes'] != MAX_TAIL or c['relayTailBytesPerFile'] != MAX_TAIL
            or type(c['truncated']) is not bool
            or c['join'] != 'No shared model/action ID; timelines are independent. Token costs are API-equivalent estimates.'
            or c['source'] not in ('observed', 'unknown')
            or c['reason'] not in (None, 'source_unavailable', 'projection_too_large', 'collector_error')):
        return False
    s = data['summary']
    if not keys(s, ('actions', 'actionFailures', 'cycles', 'cycleFailures', 'modelCalls', 'relayFailures')):
        return False
    h = data['health']
    if not keys(h, HEALTH_KEYS):
        return False
    a = data['activity']
    if type(a) is not list or len(a) > 73 or not all(
            keys(b, ACTIVITY_KEYS) and timestamp(b['start'])
            and all(type(b[k]) is int and metric(b[k], 1000000) for k in ACTIVITY_KEYS[1:]) for b in a):
        return False
    p = data['presence']
    if not keys(p, ('source', 'humans', 'ageSeconds', 'intervals', 'onlineSeconds', 'observedSeconds')) or p['source'] != 'client_tab_list':
        return False
    if not all(optional(p[k], lambda v: type(v) is int and metric(v, 31 * 86400)) for k in ('onlineSeconds', 'observedSeconds')):
        return False
    if (not optional(p['humans'], lambda v: type(v) is int and metric(v, 1000))
            or not optional(p['ageSeconds'], lambda v: type(v) is int and metric(v))
            or type(p['intervals']) is not list or len(p['intervals']) > 24):
        return False
    for i in p['intervals']:
        if (not keys(i, ('start', 'end', 'humans', 'source')) or i['source'] != 'client_tab_list'
                or not timestamp(i['start']) or not timestamp(i['end']) or i['end'] < i['start']
                or type(i['humans']) is not int or not metric(i['humans'], 1000) or i['humans'] < 1):
            return False
    if type(data['timeline']) is not list or len(data['timeline']) > MAX_ROWS or not all(record(r) for r in data['timeline']):
        return False
    models = data['models']
    if type(models) is not dict or len(models) > 12:
        return False
    for name, m in models.items():
        if not isinstance(name, str) or name not in {f'{model} / {lane}' for model in MODELS | {'unknown'} for lane in LANES | {'unknown'}}:
            return False
        if not keys(m, ('calls', 'input', 'output', 'total', 'cached', 'known', 'latencyMs', 'latencyKnown')):
            return False
        if not keys(m['known'], ('input', 'output', 'total', 'cached')):
            return False
        if not all(type(v) is int and metric(v) for v in list(m['known'].values()) + [m[k] for k in ('calls', 'input', 'output', 'total', 'cached', 'latencyMs', 'latencyKnown')]):
            return False
    if not pricing.valid(data['cost'], models):
        return False
    if c['source'] == 'unknown':
        return (c['reason'] is not None and all(v is None for v in s.values()) and not models
                and data['companion'] == companion.empty() and not data['timeline'] and not a and not p['intervals'] and p['humans'] is None
                and p['ageSeconds'] is None and all(v is None for v in h.values())
                and data['insights'] == empty_insights() and p['onlineSeconds'] is None and p['observedSeconds'] is None)
    return (c['reason'] is None and all(type(v) is int and metric(v) for v in s.values())
            and all(optional(h[k], lambda v: type(v) is bool) for k in ('activeCycle', 'paused', 'blocked', 'goalPresent'))
            and all(optional(h[k], lambda v: metric(v, 20)) for k in ('health', 'food'))
            and optional(h['statusAgeSeconds'], lambda v: type(v) is int and metric(v))
            and optional(h['pendingCount'], lambda v: type(v) is int and metric(v, 10000))
            and optional(h['goalKind'], lambda v: v in ('family', 'own'))
            and optional(h['checkInsToday'], lambda v: type(v) is int and metric(v, 1000))
            and optional(h['standingTargets'], lambda v: type(v) is int and metric(v, 8))
            and optional(h['homeSet'], lambda v: type(v) is bool))


def encode(data):
    body = json.dumps(data, separators=(',', ':'), allow_nan=False).encode('utf-8')
    if len(body) > MAX_PROJECTION:
        raise ValueError('projection too large')
    return body


def write_atomic(path, body):
    # mkstemp + replace on the same filesystem; no partial web-visible file.
    fd, name = tempfile.mkstemp(prefix='.tmp-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(body)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def jpeg(path):
    """Bounded JPEG bytes, or None for anything else."""
    try:
        with path.open('rb') as stream:
            body = stream.read(MAX_SHOT + 1)
    except OSError:
        return None
    return body if 3 <= len(body) <= MAX_SHOT and body[:3] == b'\xff\xd8\xff' else None


def valid_moment(m, now):
    return (type(m) is dict and set(m) == {'file', 'at', 'kind'} and m['kind'] in MOMENT_KINDS
            and type(m['at']) is int and now * 1000 - 30 * 86400000 < m['at'] <= now * 1000 + 60000
            and m['file'] == f"{m['at']}-{m['kind']}.jpg")


def collect_moments(now, state=None, out=None):
    """Copy only validated, bounded JPEG screenshots into the projection; the web side never sees state."""
    state = STATE if state is None else state
    out = PROJECTION if out is None else out
    shots = out / 'shots'
    shots.mkdir(parents=True, exist_ok=True)
    source = state / 'screenshots'
    try:
        index = source / 'index.json'
        entries = json.loads(index.read_bytes()) if index.stat().st_size <= 64 * 1024 else []
    except (OSError, ValueError):
        entries = []
    moments = []
    for entry in reversed(entries if isinstance(entries, list) else []):
        if len(moments) >= MAX_MOMENTS:
            break
        if not valid_moment(entry, now):
            continue
        target = shots / entry['file']
        if not target.exists():
            body = jpeg(source / entry['file'])
            if body is None:
                continue
            write_atomic(target, body)
        moments.append(dict(file=entry['file'], at=entry['at'] / 1000, kind=entry['kind']))
    keep = {m['file'] for m in moments}
    for old in shots.glob('*.jpg'):
        if old.name not in keep:
            old.unlink(missing_ok=True)
    write_atomic(out / 'moments.json', json.dumps(dict(generatedAt=now, moments=moments)).encode())


def read_moments(bot=None):
    try:
        folder = bot_dir(bot)
        if folder is None:
            raise ValueError('unknown bot')
        path = folder / 'moments.json'
        if path.stat().st_size > 64 * 1024:
            raise ValueError('oversized')
        data = json.loads(path.read_bytes())
        moments = data['moments']
        if (set(data) != {'generatedAt', 'moments'} or number(data['generatedAt'], 1e12) is None
                or type(moments) is not list or len(moments) > MAX_MOMENTS):
            raise ValueError('invalid')
        for m in moments:
            if (type(m) is not dict or set(m) != {'file', 'at', 'kind'} or m['kind'] not in MOMENT_KINDS
                    or number(m['at'], 1e12) is None or not MOMENT_FILE.match(m['file'])):
                raise ValueError('invalid')
        return data
    except (OSError, ValueError, TypeError, KeyError):
        return dict(generatedAt=None, moments=[])


def bots():
    """Configured bots as (name, state, audit). The first keeps the original projection paths."""
    raw = os.environ.get('OBS_BOTS')
    if raw:
        try:
            listed = [(b['name'], Path(b['state']), Path(b['audit'])) for b in json.loads(raw)
                      if isinstance(b, dict) and isinstance(b.get('name'), str) and BOT_NAME.match(b['name'])]
            if listed:
                return listed[:MAX_BOTS]
        except (ValueError, TypeError, KeyError):
            pass
    return [('PantryBot', STATE, AUDIT)]


def bot_dir(name):
    """Projection folder for a bot; None for an unknown name."""
    names = [b[0] for b in bots()]
    if name is None or name == names[0]:
        return PROJECTION
    return PROJECTION / 'bots' / name if name in names else None


def read_board(names, now):
    """Structured work-board rows only: free-text titles and notes stay private, like goal text."""
    if not BOARD.exists():
        return dict(source='none', items=[], open=None, claimed=None, done=None, handoffs=None)
    known = {n.lower(): n for n in names}
    who = lambda v: known.get(v.lower(), 'other') if isinstance(v, str) else None
    try:
        with tempfile.TemporaryDirectory() as tmp:
            # Read a private copy: the source volume is read-only and live writers hold the WAL.
            for suffix in ('', '-wal'):
                src = Path(str(BOARD) + suffix)
                if src.exists():
                    shutil.copyfile(src, Path(tmp) / ('board.sqlite' + suffix))
            db = sqlite3.connect(Path(tmp) / 'board.sqlite')
            try:
                rows = db.execute('SELECT id, item, count, posted_by, posted_at, status, owner, lease_until, done_by, done_at '
                                  'FROM items ORDER BY id DESC LIMIT ?', (MAX_BOARD_ROWS,)).fetchall()
                totals = dict(db.execute('SELECT status, COUNT(*) FROM items GROUP BY status').fetchall())
                expired = db.execute("SELECT COUNT(*) FROM items WHERE status='claimed' AND lease_until <= ?", (now * 1000,)).fetchone()[0]
                handoffs = db.execute("SELECT COUNT(*) FROM items WHERE status='done' AND lower(done_by) != lower(posted_by)").fetchone()[0]
            finally:
                db.close()
    except (OSError, sqlite3.Error):
        return dict(source='unknown', items=[], open=None, claimed=None, done=None, handoffs=None)
    items = []
    for id_, item, count, posted_by, posted_at, status, owner, lease, done_by, done_at in rows:
        # Skip odd rows rather than failing the whole team view.
        if (status not in BOARD_STATUSES or type(id_) is not int or id_ <= 0 or type(posted_at) is not int
                or not 0 < posted_at <= (now + 60) * 1000 or not isinstance(posted_by, str)):
            continue
        if type(done_at) is not int or not 0 < done_at <= (now + 60) * 1000:
            done_at = None
        live = status == 'claimed' and type(lease) is int and lease > now * 1000
        items.append(dict(id=id_, item=item if isinstance(item, str) and ITEM_ID.match(item) else None,
                          count=count if type(count) is int and 1 <= count <= 4096 else None,
                          postedBy=who(posted_by), postedAt=posted_at / 1000,
                          status='open' if status == 'claimed' and not live else status,
                          owner=who(owner) if live else None,
                          doneBy=who(done_by) if status == 'done' else None,
                          doneAt=done_at / 1000 if status == 'done' and type(done_at) is int else None))
    count = lambda k: int(totals.get(k, 0))
    return dict(source='observed', items=items, open=count('open') + int(expired), claimed=count('claimed') - int(expired),
                done=count('done'), handoffs=int(handoffs))


def household(results, hours, now):
    """Team view across bots: status, effort and cost per bot, combined cost and the shared work board."""
    team = []
    for name, data in results:
        h, s, c = data['health'], data['summary'], data['cost']
        team.append(dict(name=name, statusAgeSeconds=h['statusAgeSeconds'], health=h['health'], food=h['food'],
                         paused=h['paused'], goalKind=h['goalKind'], actions=s['actions'], modelCalls=s['modelCalls'],
                         estimatedUsd=c.get('estimatedUsd')))
    priced = [t['estimatedUsd'] for t in team if t['estimatedUsd'] is not None]
    cost = dict(estimatedUsd=round(sum(priced), 6) if priced else None,
                pricedCalls=sum(d['cost'].get('pricedCalls') or 0 for _, d in results),
                unpricedCalls=sum(d['cost'].get('unpricedCalls') or 0 for _, d in results))
    return dict(windowHours=hours, generatedAt=now, bots=team, cost=cost, board=read_board([n for n, _ in results], now))


def valid_household(data, hours, now):
    def keys(obj, expected):
        return type(obj) is dict and set(obj) == set(expected)
    opt = lambda v, test: v is None or test(v)
    count = lambda v: type(v) is int and 0 <= v <= 1000000
    stamp = lambda v: number(v, now + 60) is not None
    names = [b[0] for b in bots()]
    if not keys(data, ('windowHours', 'generatedAt', 'bots', 'cost', 'board')) or data['windowHours'] != hours or not stamp(data['generatedAt']):
        return False
    if type(data['bots']) is not list or len(data['bots']) > MAX_BOTS:
        return False
    for t in data['bots']:
        if not (keys(t, ('name', 'statusAgeSeconds', 'health', 'food', 'paused', 'goalKind', 'actions', 'modelCalls', 'estimatedUsd'))
                and t['name'] in names and opt(t['statusAgeSeconds'], lambda v: type(v) is int and v >= 0)
                and all(opt(t[k], lambda v: number(v, 20) is not None) for k in ('health', 'food'))
                and opt(t['paused'], lambda v: type(v) is bool) and opt(t['goalKind'], lambda v: v in ('family', 'own'))
                and all(opt(t[k], count) for k in ('actions', 'modelCalls'))
                and opt(t['estimatedUsd'], lambda v: number(v, 1e9) is not None)):
            return False
    c = data['cost']
    if not (keys(c, ('estimatedUsd', 'pricedCalls', 'unpricedCalls')) and opt(c['estimatedUsd'], lambda v: number(v, 1e9) is not None)
            and count(c['pricedCalls']) and count(c['unpricedCalls'])):
        return False
    b = data['board']
    if not keys(b, ('source', 'items', 'open', 'claimed', 'done', 'handoffs')) or b['source'] not in ('observed', 'unknown', 'none'):
        return False
    if type(b['items']) is not list or len(b['items']) > MAX_BOARD_ROWS or not all(opt(b[k], count) for k in ('open', 'claimed', 'done', 'handoffs')):
        return False
    who = lambda v: v in names or v == 'other'
    for i in b['items']:
        if not (keys(i, ('id', 'item', 'count', 'postedBy', 'postedAt', 'status', 'owner', 'doneBy', 'doneAt'))
                and type(i['id']) is int and i['id'] > 0 and opt(i['item'], lambda v: isinstance(v, str) and ITEM_ID.match(v))
                and opt(i['count'], lambda v: type(v) is int and 1 <= v <= 4096) and who(i['postedBy']) and stamp(i['postedAt'])
                and i['status'] in BOARD_STATUSES and opt(i['owner'], who) and opt(i['doneBy'], who) and opt(i['doneAt'], stamp)):
            return False
    return b['source'] == 'observed' or (not b['items'] and all(b[k] is None for k in ('open', 'claimed', 'done', 'handoffs')))


VOICE_KEYS = {'at', 'mumble', 'agent', 'muted', 'speaking', 'deaf', 'listen', 'replyMode', 'lastRequestAt'}

def voice_status(path, now=None):
    """Allow only fresh, typed voice health. Reject unknown fields instead of forwarding them."""
    now = time.time() if now is None else now
    try:
        with Path(path).open('rb') as stream:
            body = stream.read(4097)
        if len(body) > 4096:
            return None
        v = json.loads(body)
        if (type(v) is not dict or set(v) != VOICE_KEYS
                or number(v['at'], now+5) is None or now-v['at'] > 30
                or not all(type(v[k]) is bool for k in ('mumble', 'agent', 'muted', 'speaking', 'deaf'))
                or v['listen'] not in ('whisper', 'channel') or v['replyMode'] not in ('whisper', 'channel')
                or (v['lastRequestAt'] is not None and number(v['lastRequestAt'], v['at']+5) is None)):
            return None
        return v
    except (OSError, ValueError, TypeError, KeyError, OverflowError):
        return None


def collect_once(now=None):
    global _CACHE
    _CACHE = {}
    try:
        _collect(now)
    finally:
        _CACHE = None


def _collect(fixed):
    # Live passes can be slow on a busy host: judge each bot against its own clock reading, not the pass start.
    clock = (lambda: fixed) if fixed is not None else time.time
    now = clock()
    configured = bots()
    voice = voice_status(os.environ.get('OBS_VOICE_STATUS', '/voice-status/health.json'), now)
    write_atomic(PROJECTION / 'voice.json', encode(voice))
    for name, state, audit in configured:
        if fixed is None and state.is_dir() and not sources_available(state, audit):
            # Give a transient read race (rotation, an in-flight write) one second; project() then re-checks.
            for key in [k for k in _CACHE if k[1].startswith((f'{state}/', f'{audit}/'))]:
                del _CACHE[key]
            time.sleep(1)
    for name, state, audit in configured:
        out = bot_dir(name)
        out.mkdir(parents=True, exist_ok=True)
        try:
            collect_moments(now, state, out)
        except (OSError, ValueError, TypeError):
            pass  # Screenshots are optional; they must never block the live projection.
    for hours in sorted(WINDOWS):
        results = []
        for name, state, audit in configured:
            at = clock()
            try:
                result = project(hours, at, state, audit)
                body = encode(result)
                if not valid_projection(result, hours, at):
                    raise ValueError('invalid projection')
            except (OSError, ValueError, TypeError, KeyError, OverflowError):
                result = unknown(hours, at, 'collector_error')
                body = encode(result)
            write_atomic(bot_dir(name) / f'{hours}.json', body)
            results.append((name, result))
        now = clock()
        blank = dict(source='unknown', items=[], open=None, claimed=None, done=None, handoffs=None)
        try:
            team = household(results, hours, now)
            if not valid_household(team, hours, now):
                # Keep the team even if the board is odd: blank only the board.
                team = dict(team, board=blank)
                if not valid_household(team, hours, now):
                    raise ValueError('invalid household')
        except (OSError, ValueError, TypeError, KeyError, OverflowError):
            team = dict(windowHours=hours, generatedAt=now, bots=[], cost=dict(estimatedUsd=None, pricedCalls=0, unpricedCalls=0),
                        board=blank)
        write_atomic(PROJECTION / f'household-{hours}.json', encode(team))


def read_household(hours):
    now = time.time()
    try:
        body = (PROJECTION / f'household-{hours}.json').read_bytes()
        data = json.loads(body) if len(body) <= MAX_PROJECTION else None
        if data is None or not valid_household(data, hours, now) or now - data['generatedAt'] > MAX_AGE:
            raise ValueError('invalid or stale')
        return data
    except (OSError, ValueError, TypeError, KeyError, OverflowError):
        return dict(windowHours=hours, generatedAt=now, bots=[], cost=dict(estimatedUsd=None, pricedCalls=0, unpricedCalls=0),
                    board=dict(source='unknown', items=[], open=None, claimed=None, done=None, handoffs=None))


def read_projection(hours, bot=None):
    now = time.time()
    try:
        folder = bot_dir(bot)
        if folder is None:
            raise ValueError('unknown bot')
        path = folder / f'{hours}.json'
        with path.open('rb') as stream:
            body = stream.read(MAX_PROJECTION + 1)
        if len(body) > MAX_PROJECTION:
            raise ValueError('oversized')
        data = json.loads(body)
        if (not valid_projection(data, hours, now)
                or now - data['generatedAt'] > MAX_AGE):
            raise ValueError('invalid or stale')
        return data
    except (OSError, ValueError, TypeError, KeyError, OverflowError):
        return unknown(hours, now, 'source_unavailable')


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        route = urlsplit(self.path)
        if route.path == '/api/voice' and not route.query:
            data = dict(status=voice_status(PROJECTION / 'voice.json'))
            return self.send(200, encode(data), 'application/json')
        params = parse_qs(route.query)
        bot = params.get('bot', [None])[0]
        names = [b[0] for b in bots()]
        if route.path in ('/api/snapshot', '/api/household', '/api/moments') and bot is not None and bot not in names:
            return self.send(400, b'Unknown bot', 'text/plain')
        if route.path in ('/api/snapshot', '/api/household'):
            try:
                hours = int(params.get('hours', ['24'])[0])
            except ValueError:
                hours = 0
            if hours not in WINDOWS or set(params) - ({'hours', 'bot'} if route.path == '/api/snapshot' else {'hours'}):
                return self.send(400, b'Invalid window', 'text/plain')
            data = read_projection(hours, bot) if route.path == '/api/snapshot' else read_household(hours)
            return self.send(200, encode(data), 'application/json')
        if route.path == '/api/moments' and not set(params) - {'bot'}:
            return self.send(200, json.dumps(read_moments(bot)).encode(), 'application/json')
        if route.path.startswith('/shots/') and not route.query:
            parts = route.path[len('/shots/'):].split('/')
            folder = bot_dir(parts[0]) if len(parts) == 2 else PROJECTION if len(parts) == 1 else None
            name = parts[-1]
            body = jpeg(folder / 'shots' / name) if folder is not None and MOMENT_FILE.match(name) else None
            if body is None:
                return self.send(404, b'Not found', 'text/plain')
            # Shots are immutable by name; let the browser keep them.
            return self.send(200, body, 'image/jpeg', cache='private, max-age=86400, immutable')
        if route.query:
            return self.send(404, b'Not found', 'text/plain')
        files = {'/': ('index.html', 'text/html; charset=utf-8'),
                 '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
                 '/style.css': ('style.css', 'text/css; charset=utf-8'),
                 '/avatar.svg': ('avatar.svg', 'image/svg+xml')}
        if route.path not in files:
            return self.send(404, b'Not found', 'text/plain')
        file, mime = files[route.path]
        return self.send(200, (WEB / file).read_bytes(), mime)

    def do_POST(self):
        self.send(405, b'Method not allowed', 'text/plain')

    def send(self, status, body, mime, cache='no-store'):
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', cache)
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
        self.end_headers()
        self.wfile.write(body)


if __name__ == '__main__':
    if sys.argv[1:] == ['collect']:
        while True:
            try:
                collect_once()
            except OSError:
                # Read-only volume failures are surfaced by stale-file rejection on web.
                pass
            time.sleep(10)
    elif not sys.argv[1:]:
        ThreadingHTTPServer(('0.0.0.0', 8080), Handler).serve_forever()
    else:
        sys.exit('Usage: server.py [collect]')
