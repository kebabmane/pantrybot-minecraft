import math
import unittest
import pricing


def receipt(model='gpt-6.1-sol', lane='plan', incoming=10000, cached=8000, outgoing=1000):
    return dict(kind='model', name=model, lane=lane, usage=dict(input_tokens=incoming,cached_tokens=cached,output_tokens=outgoing,total_tokens=incoming+outgoing))


class PricingTests(unittest.TestCase):
    def test_cached_input_is_not_double_counted_and_reasoning_output_is_not_added_twice(self):
        r=receipt();d=pricing.estimate([r]);self.assertAlmostEqual(d['estimatedUsd'],0.0148)
        r['usage']['total_tokens']=9999999
        self.assertAlmostEqual(pricing.estimate([r])['estimatedUsd'],0.0148)

    def test_rates_per_model_and_zero_usage_are_valid(self):
        self.assertEqual(pricing.charge('gpt-6.1-terra',receipt()['usage']),7400000)
        self.assertEqual(pricing.charge('gpt-6-luna',receipt()['usage']),780000)
        d=pricing.estimate([receipt(incoming=0,cached=0,outgoing=0)])
        self.assertEqual(d['estimatedUsd'],0);self.assertEqual(d['pricedCalls'],1)
        self.assertIsNone(pricing.estimate([])['estimatedUsd'])

    def test_long_context_threshold_prices_the_whole_request_per_receipt(self):
        normal=receipt(incoming=272000,cached=272000,outgoing=10000)
        long=receipt(incoming=272001,cached=272001,outgoing=10000)
        self.assertAlmostEqual(pricing.estimate([normal])['estimatedUsd'],0.1272)
        self.assertAlmostEqual(pricing.estimate([long])['estimatedUsd'],0.2044002)
        self.assertAlmostEqual(pricing.estimate([normal,long])['estimatedUsd'],0.3316002)
        # Two short receipts must not be repriced as one long prompt.
        r=receipt(incoming=200000,cached=0,outgoing=0)
        self.assertAlmostEqual(pricing.estimate([r,r])['estimatedUsd'],0.8)

    def test_missing_cache_unknown_model_and_impossible_counts_stay_unpriced(self):
        rows=[]
        for change in [dict(cached_tokens=None),dict(cached_tokens=10001),dict(input_tokens=True),dict(output_tokens=math.inf),dict(cached_tokens=-1)]:
            r=receipt();r['usage'].update(change);rows.append(r)
        rows.append(receipt(model='unknown'))
        d=pricing.estimate(rows);self.assertIsNone(d['estimatedUsd']);self.assertEqual(d['unpricedCalls'],6)
        rows.append(receipt());d=pricing.estimate(rows);self.assertAlmostEqual(d['estimatedUsd'],0.0148);self.assertEqual(d['pricedCalls'],1)

    def test_projection_rejects_forged_rates_and_inconsistent_subtotals(self):
        import copy
        models={'gpt-6.1-sol / plan':dict(calls=1)}
        d=pricing.estimate([receipt()]);self.assertTrue(pricing.valid(d,models))
        for mutate in [lambda d:d.update(source='https://example.com/private'),lambda d:d.update(estimatedUsd=99),lambda d:d['byModel']['gpt-6.1-sol / plan'].update(pricedCalls=5),lambda d:d.update(chat='private'),lambda d:d['rates'].update({'gpt-6.1-sol':[0,0,0]})]:
            bad=copy.deepcopy(d);mutate(bad);self.assertFalse(pricing.valid(bad,models))
