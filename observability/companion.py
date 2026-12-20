"""Bounded family-facing evidence. No raw goals, chat, plans, absolute coordinates or tool text."""
import hashlib
import json
import math
from datetime import datetime

MAP_RANGE = 100000

ITEMS = frozenset('bread cooked_chicken cooked_beef cooked_porkchop cooked_mutton cooked_rabbit cooked_cod cooked_salmon baked_potato carrot potato apple beetroot mushroom_stew rabbit_stew beetroot_soup pumpkin_pie wheat beef chicken porkchop mutton rabbit cod salmon wheat_seeds bone bone_meal coal charcoal iron_ingot copper_ingot cobblestone dirt stone oak_log birch_log spruce_log cherry_log oak_planks birch_planks stick torch string leather stone_pickaxe stone_sword stone_axe wooden_hoe wooden_pickaxe wooden_axe iron_pickaxe iron_sword shield fishing_rod'.split())
READY = frozenset('bread cooked_chicken cooked_beef cooked_porkchop cooked_mutton cooked_rabbit cooked_cod cooked_salmon baked_potato carrot apple beetroot mushroom_stew rabbit_stew beetroot_soup pumpkin_pie'.split())
KINDS = frozenset('stored taken smelted crafted ate defeated replanted own_done reported_done'.split())
OUTCOMES = frozenset('reached observed cancellation timeout no_progress no_path no_stand_spot stuck drop_ahead action_failed unknown'.split())
STATES = frozenset('working waiting blocked standby'.split())
EXECUTION = frozenset('paused blocked acting thinking waiting standby model_error navigation_issue between_steps unknown'.split())


def num(n, limit=1e12):
    return type(n) in (int, float) and math.isfinite(n) and 0 <= n <= limit


def stamp(s):
    try:
        return datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp() if isinstance(s, str) and len(s) <= 40 else None
    except ValueError:
        return None


def near(p):
    return max(abs(p['x']),abs(p['z']))<=MAP_RANGE


def point(p):
    return isinstance(p, dict) and all(type(p.get(k)) in (int, float) and math.isfinite(p[k]) and abs(p[k]) < 30000000 for k in ('x','y','z'))


def items(raw):
    return [dict(item=n, count=c) for n,c in sorted(raw.items()) if n in ITEMS and type(c) is int and 0 <= c <= 100000] if isinstance(raw, dict) else []


def empty():
    return dict(job=None, execution=None, reserves=dict(carried=None, stores=[], storedFood=None, carriedFood=None, asOf=None), progress=[], map=dict(homeKnown=False, points=[], stores=[], current=None))


def project(state, memory, runtime, records, now):
    out = empty()
    goal = memory.get('goal')
    key = hashlib.sha256(json.dumps([goal.get('id'),goal.get('text'),goal.get('own') is True] if isinstance(goal,dict) else None, separators=(',',':'),ensure_ascii=False).encode()).hexdigest()
    note = state.get('note')
    if isinstance(note,dict) and note.get('goalKey') == key and all(isinstance(note.get(k),str) and 0 < len(note[k]) <= n for k,n in (('summary',160),('reason',240),('nextStep',160))) and note.get('state') in STATES and num(note.get('at'), (now+60)*1000):
        reconsider = stamp(note.get('reconsiderAt'))
        out['job'] = dict(at=note['at']/1000, summary=note['summary'], reason=note['reason'], nextStep=note['nextStep'], state=note['state'], reconsiderAt=reconsider if num(reconsider,now+7*86400) else None, stale=now-note['at']/1000>3600)
    failures = [r for r in records if r['kind']=='tool' and not r['success'] and r.get('failure') != 'cancellation']
    failure = failures[0] if failures else None
    cycles = [r for r in records if r['kind']=='cycle']
    cycle = cycles[0] if cycles else None
    wake=runtime.get('nextWakeAt')
    wake=wake/1000 if num(wake,(now+7*86400)*1000) else None
    action=runtime.get('action')
    action=action if action in {'go_to','go_through_door','move','gather','craft','smelt','eat','sleep','attack','shoot','flee','deposit','withdraw','harvest_approved_wheat','harvest_wheat','lead_animal','interact_entity','break_block','break_area','place','place_line'} else None
    mode='between_steps'
    if runtime.get('paused') or memory.get('paused'): mode='paused'
    elif runtime.get('blocked'): mode='blocked'
    elif runtime.get('activeCycle'): mode='acting' if action else 'thinking'
    elif cycle and cycle['name']=='error' and now-cycle['time']<300: mode='model_error'
    elif wake and wake>now: mode='waiting'
    elif not goal: mode='standby'
    elif failure and failure.get('failure') in {'no_path','no_progress','no_stand_spot','stuck','drop_ahead'} and now-failure['time']<120: mode='navigation_issue'
    out['execution']=dict(state=mode,action=action,nextWakeAt=wake,lastFailure=dict(at=failure['time'],tool=failure['name'],code=failure.get('failure') or 'unknown', laterSuccess=any(r['kind']=='tool' and r['name']==failure['name'] and r['success'] and r['time']>failure['time'] for r in records)) if failure else None)
    carried=state.get('carried')
    if isinstance(carried,dict) and num(carried.get('at'),(now+60)*1000):
        out['reserves']['carried']=dict(at=carried['at']/1000,items=items(carried.get('items')))
        out['reserves']['carriedFood']=sum(i['count'] for i in out['reserves']['carried']['items'] if i['item'] in READY)
    raw_stores=state.get('stores') if isinstance(state.get('stores'),list) else []
    for s in raw_stores[-16:]:
        if not isinstance(s,dict) or not num(s.get('at'),(now+60)*1000) or not point(s.get('position')): continue
        name=f"Store {len(out['reserves']['stores'])+1}"
        out['reserves']['stores'].append(dict(id=name,at=s['at']/1000,items=items(s.get('items')),ambiguous=s.get('ambiguous') is not False))
    stores=out['reserves']['stores']
    if stores:
        out['reserves']['asOf']=min(s['at'] for s in stores)
        if not any(s['ambiguous'] for s in stores): out['reserves']['storedFood']=sum(i['count'] for s in stores for i in s['items'] if i['item'] in READY)
    for r in state.get('events',[]) if isinstance(state.get('events'),list) else []:
        if isinstance(r,dict) and r.get('kind') in KINDS and num(r.get('at'),(now+60)*1000) and (r.get('item') is None or r.get('item') in ITEMS) and (r.get('count') is None or type(r['count']) is int and num(r['count'],100000)):
            out['progress'].append(dict(at=r['at']/1000,kind=r['kind'],item=r.get('item'),count=r.get('count')))
    out['progress']=out['progress'][-120:]
    home=memory.get('home')
    if point(home):
        m=out['map'];m['homeKnown']=True
        def relative(p): return dict(x=round(p['x']-home['x']),z=round(p['z']-home['z']))
        for r in state.get('routes',[]) if isinstance(state.get('routes'),list) else []:
            if isinstance(r,dict) and point(r) and num(r.get('at'),(now+60)*1000) and r.get('outcome') in OUTCOMES:
                p=relative(r)
                if near(p): m['points'].append(dict(**p,at=r['at']/1000,outcome=r['outcome']))
        m['points']=m['points'][-240:]
        # The web schema rejects anything beyond the map range, which would blank every panel; leave it off the map.
        if point(runtime.get('position')) and near(relative(runtime['position'])): m['current']=relative(runtime['position'])
        for s, raw in zip(stores,[s for s in raw_stores[-16:] if isinstance(s,dict) and num(s.get('at'),(now+60)*1000) and point(s.get('position'))]):
            if near(relative(raw['position'])): m['stores'].append(dict(id=s['id'],**relative(raw['position'])))
    return out


def valid(d, now, tools, failures):
    """Strict schema at the projection-only web boundary."""
    def keys(o,ks): return type(o) is dict and set(o)==set(ks.split())
    def ts(n): return num(n,now+60)
    def optional(v,fn): return v is None or fn(v)
    def rows(v,n,fn): return type(v) is list and len(v)<=n and all(fn(r) for r in v)
    def item(r): return keys(r,'item count') and r['item'] in ITEMS and type(r['count']) is int and num(r['count'],100000)
    def xy(r): return all(type(r.get(k)) is int and abs(r[k])<=100000 for k in ('x','z'))
    if not keys(d,'job execution reserves progress map'): return False
    j=d['job']
    if j is not None and not (keys(j,'at summary reason nextStep state reconsiderAt stale') and ts(j['at']) and all(type(j[k]) is str and 0<len(j[k])<=n for k,n in (('summary',160),('reason',240),('nextStep',160))) and j['state'] in STATES and type(j['stale']) is bool and optional(j['reconsiderAt'],lambda n:num(n,now+7*86400))): return False
    e=d['execution']
    if e is not None:
        if not keys(e,'state action nextWakeAt lastFailure') or e['state'] not in EXECUTION or not optional(e['action'],lambda a:a in {'go_to','go_through_door','move','gather','craft','smelt','eat','sleep','attack','shoot','flee','deposit','withdraw','harvest_approved_wheat','harvest_wheat','lead_animal','interact_entity','break_block','break_area','place','place_line'}) or not optional(e['nextWakeAt'],lambda n:num(n,now+7*86400)): return False
        f=e['lastFailure']
        if f is not None and not (keys(f,'at tool code laterSuccess') and ts(f['at']) and type(f['laterSuccess']) is bool and f['tool'] in tools and f['code'] in failures): return False
    r=d['reserves']
    if not keys(r,'carried stores storedFood carriedFood asOf'): return False
    if not optional(r['carried'],lambda c:keys(c,'at items') and ts(c['at']) and rows(c['items'],len(ITEMS),item)): return False
    if not rows(r['stores'],16,lambda s:keys(s,'id at items ambiguous') and s['id'] in {f'Store {i}' for i in range(1,17)} and ts(s['at']) and type(s['ambiguous']) is bool and rows(s['items'],len(ITEMS),item)): return False
    if not all(optional(r[k],lambda n:type(n) is int and num(n,10000000)) for k in ('storedFood','carriedFood')) or not optional(r['asOf'],ts): return False
    if not rows(d['progress'],120,lambda r:keys(r,'at kind item count') and ts(r['at']) and r['kind'] in KINDS and optional(r['item'],lambda n:n in ITEMS) and optional(r['count'],lambda n:type(n) is int and num(n,100000))): return False
    m=d['map']
    return keys(m,'homeKnown points stores current') and type(m['homeKnown']) is bool and optional(m['current'],lambda p:keys(p,'x z') and xy(p)) and rows(m['points'],240,lambda p:keys(p,'x z at outcome') and xy(p) and ts(p['at']) and p['outcome'] in OUTCOMES) and rows(m['stores'],16,lambda s:keys(s,'id x z') and xy(s) and s['id'] in {f'Store {i}' for i in range(1,17)})
