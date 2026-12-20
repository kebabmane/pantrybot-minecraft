import copy
import hashlib
import json
import unittest
import companion
import server


class CompanionTests(unittest.TestCase):
    def setUp(self):
        self.now=1793500000
        self.goal=dict(id=93,text='PRIVATE_GOAL',own=False)
        key=hashlib.sha256(json.dumps([93,'PRIVATE_GOAL',False],separators=(',',':')).encode()).hexdigest()
        self.state=dict(note=dict(goalKey=key,at=self.now*1000,summary='Keep useful food',reason='Growing crops',nextStep='Check later',state='waiting',reconsiderAt=''),
                        carried=dict(at=self.now*1000,items=dict(bread=1)),stores=[dict(at=(self.now-10)*1000,position=dict(x=1001,y=120,z=2001),items=dict(cooked_chicken=2),ambiguous=False)],
                        events=[dict(at=self.now*1000,kind='stored',item='cooked_chicken',count=1)],routes=[dict(at=self.now*1000,x=1005,y=120,z=2007,outcome='reached')])
        self.memory=dict(goal=self.goal,home=dict(x=1000,y=120,z=2000))
        self.runtime=dict(activeCycle=False,nextWakeAt=(self.now+600)*1000,position=dict(x=1005,y=120,z=2007))

    def project(self): return companion.project(self.state,self.memory,self.runtime,[],self.now)

    def test_explicit_status_and_observed_stock_and_relative_routes(self):
        d=self.project();self.assertTrue(companion.valid(d,self.now,server.TOOLS,server.FAILURES))
        self.assertEqual(d['reserves']['storedFood'],2);self.assertEqual(d['reserves']['carriedFood'],1)
        self.assertEqual(d['map']['current'],dict(x=5,z=7));self.assertEqual(d['execution']['state'],'waiting')
        for private in ('PRIVATE_GOAL','goalKey','1005','2007'): self.assertNotIn(private,json.dumps(d))

    def test_far_position_or_store_is_left_off_the_map_instead_of_blanking_the_dashboard(self):
        self.runtime['position']=dict(x=151000,y=120,z=2000)
        self.state['stores'].append(dict(at=self.now*1000,position=dict(x=-120000,y=64,z=2000),items=dict(bread=3),ambiguous=False))
        d=self.project();self.assertTrue(companion.valid(d,self.now,server.TOOLS,server.FAILURES))
        self.assertIsNone(d['map']['current']);self.assertEqual([s['id'] for s in d['map']['stores']],['Store 1'])
        self.assertEqual(d['reserves']['storedFood'],2+3)

    def test_revised_goal_hides_obsolete_published_note_and_unknown_is_not_zero(self):
        self.goal['text']='CHANGED';self.assertIsNone(self.project()['job'])
        self.state['stores']=[];self.state['carried']=None
        self.assertIsNone(self.project()['reserves']['storedFood']);self.assertIsNone(self.project()['reserves']['carriedFood'])
        self.state['stores']=[dict(at=self.now*1000,position=dict(x=1,y=2,z=3),items={},ambiguous=False)]
        self.assertEqual(self.project()['reserves']['storedFood'],0)

    def test_ambiguous_double_stores_never_claim_a_total_and_unpublished_notes_stay_private(self):
        self.state['stores'][0]['ambiguous']=True;self.assertIsNone(self.project()['reserves']['storedFood'])
        self.state['note']={'summary':'PRIVATE_UNPUBLISHED'};self.memory['deferred']=[dict(reason='PRIVATE_REASON')]
        self.assertNotIn('PRIVATE_',json.dumps(self.project()))

    def test_forged_fields_or_coordinates_or_outcomes_fail_web_validation(self):
        d=self.project()
        for mutate in [lambda d:d.update(chat='PRIVATE'),lambda d:d['map']['points'][0].update(y=120),lambda d:d['reserves']['stores'][0]['items'].append(dict(item='PRIVATE_ITEM',count=1)),lambda d:d['progress'][0].update(kind='made_up')]:
            bad=copy.deepcopy(d);mutate(bad);self.assertFalse(companion.valid(bad,self.now,server.TOOLS,server.FAILURES))

    def test_pauses_and_execution_state_do_not_follow_the_model_note(self):
        self.runtime['paused']=True;self.assertEqual(self.project()['execution']['state'],'paused')
        self.runtime['paused']=False;self.runtime['activeCycle']=True;self.assertEqual(self.project()['execution']['state'],'thinking')
        self.runtime['action']='PRIVATE_ACTION';self.assertIsNone(self.project()['execution']['action'])

    def test_model_failure_with_retry_is_distinct_from_intentional_wait(self):
        records=[dict(time=self.now-5,kind='cycle',name='error',success=False)]
        d=companion.project(self.state,self.memory,self.runtime,records,self.now)
        self.assertEqual(d['execution']['state'],'model_error')
