"""Standard API-equivalent base token estimates; never subscription billing.

Official model pages checked 2026-11-01:
https://developers.openai.com/api/docs/models/gpt-6.1-sol
https://developers.openai.com/api/docs/models/gpt-6.1-terra
https://developers.openai.com/api/docs/models/gpt-6-luna
Cache reads are a subset of input, reasoning is included in output. Cache-write
counts and actual processing tiers are absent from the receipts, so their fees
are excluded. More than 272,000 input tokens applies long-context rates to the
whole request, not just the excess. Current rates revalue historical receipts.
"""
import math

RATES = {'gpt-6.1-sol': [2.0, 0.10, 10.0], 'gpt-6.1-terra': [1.0, 0.05, 5.0], 'gpt-6-luna': [0.10, 0.01, 0.50]}
CHECKED = '2026-11-01'
SOURCE = 'https://developers.openai.com/api/docs/pricing'
LONG_CONTEXT = 272000
BASIS = 'standard_api_token_equivalent'


def charge(model, usage):
    """Integer nano-USD avoids rounding each receipt. None means unpriceable."""
    if model not in RATES or not isinstance(usage, dict):
        return None
    values = [usage.get(k) for k in ('input_tokens', 'cached_tokens', 'output_tokens')]
    if not all(type(v) is int and 0 <= v <= 100000000 for v in values):
        return None
    incoming, cached, outgoing = values
    if cached > incoming:
        return None
    i, c, o = [round(rate * 1000) for rate in RATES[model]]
    if incoming > LONG_CONTEXT:
        i *= 2
        c *= 2
        o = o * 3 // 2
    return (incoming-cached)*i + cached*c + outgoing*o


def estimate(records):
    groups = {}
    total, priced, unpriced = 0, 0, 0
    for r in records:
        if r.get('kind') != 'model':
            continue
        key = r['name'] + ' / ' + r['lane']
        g = groups.setdefault(key, dict(nano=0, pricedCalls=0, unpricedCalls=0))
        n = charge(r['name'], r.get('usage'))
        if n is None:
            unpriced += 1
            g['unpricedCalls'] += 1
        else:
            total += n
            priced += 1
            g['nano'] += n
            g['pricedCalls'] += 1
    return dict(currency='USD', basis=BASIS, ratesChecked=CHECKED, source=SOURCE,
                rates=RATES, longContextThreshold=LONG_CONTEXT,
                estimatedUsd=total/1e9 if priced else None, pricedCalls=priced, unpricedCalls=unpriced,
                byModel={key: dict(estimatedUsd=g['nano']/1e9 if g['pricedCalls'] else None,
                                  pricedCalls=g['pricedCalls'], unpricedCalls=g['unpricedCalls']) for key,g in groups.items()})


def valid(value, models):
    def keys(v, k): return type(v) is dict and set(v) == set(k.split())
    def subtotal(v):
        return (keys(v, 'estimatedUsd pricedCalls unpricedCalls')
                and all(type(v[k]) is int and 0 <= v[k] <= 1000000 for k in ('pricedCalls','unpricedCalls'))
                and (v['estimatedUsd'] is None if v['pricedCalls'] == 0 else
                     type(v['estimatedUsd']) in (int,float) and math.isfinite(v['estimatedUsd']) and 0 <= v['estimatedUsd'] <= 1e12))
    if not keys(value, 'currency basis ratesChecked source rates longContextThreshold estimatedUsd pricedCalls unpricedCalls byModel'):
        return False
    if (value['currency'] != 'USD' or value['basis'] != BASIS or value['ratesChecked'] != CHECKED
            or value['source'] != SOURCE or value['rates'] != RATES or value['longContextThreshold'] != LONG_CONTEXT):
        return False
    if not subtotal({k:value[k] for k in ('estimatedUsd','pricedCalls','unpricedCalls')}):
        return False
    groups=value['byModel']
    if type(groups) is not dict or set(groups) != set(models) or not all(subtotal(v) for v in groups.values()):
        return False
    if any(groups[k]['pricedCalls']+groups[k]['unpricedCalls'] != models[k]['calls'] for k in groups):
        return False
    if any(sum(v[k] for v in groups.values()) != value[k] for k in ('pricedCalls','unpricedCalls')):
        return False
    return value['estimatedUsd'] is None or math.isclose(value['estimatedUsd'], sum(v['estimatedUsd'] or 0 for v in groups.values()), abs_tol=1e-9)
