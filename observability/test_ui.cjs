const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// Minimal DOM: enough for draw() to build rows, SVG charts and the gallery without a browser.
function load(storage = new Map()) {
    storage.getItem ??= key => storage.get(key) ?? null;
    storage.setItem ??= (key, value) => storage.set(key, String(value));
    const nodes = new Map();
    const element = tag => {
        const node = {
            tag, textContent: '', className: '', children: [], attrs: {}, style: {}, hidden: false,
            append(...kids) { node.children.push(...kids); },
            replaceChildren(...kids) { node.children = kids; },
            addEventListener() {},
            setAttribute(k, v) { node.attrs[k] = v; },
        };
        return node;
    };
    const document = {
        getElementById(id) { if (!nodes.has(id)) nodes.set(id, element('div')); return nodes.get(id); },
        createElement: element,
        createElementNS: (_ns, tag) => element(tag),
        querySelectorAll: () => [],
        visibilityState: 'visible',
        listeners: {},
        addEventListener(type, fn) { document.listeners[type] = fn; },
    };
    const context = vm.createContext({ document, localStorage: storage, Intl, Date, Math, setInterval() {}, fetch: () => Promise.reject(new Error('test has no network')) });
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'web/app.js'), 'utf8'), context);
    const find = (node, predicate, out = []) => {
        if (predicate(node)) out.push(node);
        for (const kid of node.children ?? []) find(kid, predicate, out);
        return out;
    };
    return { nodes, context, find, document };
}

const unknownData = () => ({
    generatedAt: 100,
    health: { statusAgeSeconds: null, health: null, food: null, goalPresent: null, pendingCount: null, goalKind: null, checkInsToday: null, standingTargets: null, homeSet: null },
    summary: { actions: null, modelCalls: null, cycles: null, relayFailures: null, actionFailures: null, cycleFailures: null },
    presence: { humans: null, ageSeconds: null, intervals: [], onlineSeconds: null, observedSeconds: null }, models: {}, activity: [], timeline: [], coverage: { truncated: false },
    insights: {
        replies: { messages: null, answered: null, unanswered: null, waiting: null, medianSeconds: null, p90Seconds: null },
        thinking: { calls: null, p50Ms: null, p90Ms: null, cacheRatio: null },
        safety: { deaths: null, hurt: null, lastDeathAt: null },
    },
});

test('insights show reply speed, thinking speed, safety and family time, and unknown is not zero', () => {
    const { nodes, context, find } = load();
    const data = unknownData();
    context.data = data;
    vm.runInContext('draw(data)', context);
    for (const id of ['reply-median', 'deaths', 'online-time']) assert.equal(nodes.get(id).textContent, 'Unknown', id);
    data.insights = {
        replies: { messages: 5, answered: 4, unanswered: 1, waiting: 0, medianSeconds: 6.2, p90Seconds: 48 },
        thinking: { calls: 30, p50Ms: 2100, p90Ms: 3400, cacheRatio: 0.62 },
        safety: { deaths: 1, hurt: 3, lastDeathAt: 90 },
    };
    Object.assign(data.presence, { onlineSeconds: 5400, observedSeconds: 21600, humans: 2, intervals: [{ start: 10, end: 5410, humans: 2, source: 'client_tab_list' }] });
    data.timeline = [{ time: 50, kind: 'model', name: 'gpt-6.1-terra', lane: 'act', success: true, durationMs: 2000, usage: {} }];
    vm.runInContext('draw(data)', context);
    assert.equal(nodes.get('reply-median').textContent, '6s');
    assert.match(nodes.get('reply-detail').textContent, /4 of 5 answered · slowest 1 in 10: 48s · 1 unanswered/);
    assert.equal(nodes.get('think-median').textContent, '2.1s');
    assert.match(nodes.get('think-detail').textContent, /3.4s · 62% cached/);
    assert.equal(nodes.get('deaths').textContent, '1 death');
    assert.equal(nodes.get('deaths').className, 'warn');
    assert.equal(nodes.get('online-time').textContent, '1 h 30 min');
    assert.match(nodes.get('presence-summary').textContent, /1 h 30 min of 6 h observed/);
    assert.ok(find(nodes.get('timeline'), n => n.textContent === 'Terra · act').length, 'friendly model name');
    data.insights.replies = { messages: 2, answered: 0, unanswered: 1, waiting: 1, medianSeconds: null, p90Seconds: null };
    vm.runInContext('draw(data)', context);
    assert.equal(nodes.get('reply-median').textContent, 'None answered yet');
    data.insights.replies = { messages: 0, answered: 0, unanswered: 0, waiting: 0, medianSeconds: null, p90Seconds: null };
    data.insights.safety.deaths = 0;
    vm.runInContext('draw(data)', context);
    assert.equal(nodes.get('reply-median').textContent, 'No messages');
    assert.equal(nodes.get('deaths').textContent, 'No deaths');
});

test('unknown receipt/failure totals are never rendered as none observed', () => {
    const { nodes, context } = load();
    const data = unknownData();
    context.data = data;
    vm.runInContext('draw(data)', context);
    assert.equal(nodes.get('relay-failures').textContent, 'Unknown');
    assert.equal(nodes.get('calls').textContent, 'Unknown');
    assert.equal(nodes.get('headline').textContent, 'Offline or unknown');
    assert.equal(nodes.get('checkins').textContent, 'Unknown');
    data.summary.relayFailures = 0;
    vm.runInContext('draw(data)', context);
    assert.equal(nodes.get('relay-failures').textContent, 'None seen');
});

test('headline names the kind of work without goal text; charts draw one series with a table view', () => {
    const { nodes, context, find } = load();
    const data = unknownData();
    Object.assign(data.health, { statusAgeSeconds: 3, health: 18, food: 12, goalPresent: true, pendingCount: 0, goalKind: 'own', checkInsToday: 7, standingTargets: 2, homeSet: true, activeCycle: true });
    data.activity = [0, 1, 2].map(i => ({ start: 3600 * i, actions: i * 3, actionFailures: i, cycles: i, modelCalls: i * 2 }));
    context.data = data;
    vm.runInContext('draw(data)', context);
    assert.equal(nodes.get('headline').textContent, 'Preparing for your return');
    assert.equal(nodes.get('health-bar').style.width, '90%');
    assert.equal(nodes.get('home').textContent, 'Home set');
    assert.match(nodes.get('state-age').textContent, /^2 stock targets · status 3s old$/);
    const chart = nodes.get('chart-actions');
    assert.equal(find(chart, n => n.tag === 'path').length, 2, 'zero-height hours draw no column');
    assert.equal(find(chart, n => n.tag === 'tr').length, 4, 'header plus one row per hour');
    assert.ok(find(chart, n => n.tag === 'g').every(g => /actions$/.test(g.attrs['aria-label'])));
});

test('gallery renders only same-origin shot paths with captions and an empty state', () => {
    const { nodes, context, find } = load();
    context.moments = { generatedAt: 1, moments: [] };
    vm.runInContext('drawMoments(moments)', context);
    assert.match(nodes.get('gallery').children[0].textContent, /No screenshots yet/);
    context.moments = { generatedAt: 1, moments: [{ file: '1700000000000-job_done.jpg', at: 1700000000, kind: 'job_done' }] };
    vm.runInContext('drawMoments(moments)', context);
    const img = find(nodes.get('gallery'), n => n.tag === 'img')[0];
    assert.equal(img.src, '/shots/1700000000000-job_done.jpg');
    assert.ok(find(nodes.get('gallery'), n => n.textContent === 'Finished a family job').length);
});

test('companion distinguishes intent, waiting, unknown stock and action outcomes; map is relative and accessible',()=>{
    const {nodes,context,find}=load();const data=unknownData();data.windowHours=24;data.generatedAt=500;
    Object.assign(data.health,{statusAgeSeconds:3,health:20,food:20,paused:false});
    data.companion={job:{at:490,summary:'Stock useful food',reason:'Growing crops',nextStep:'Check later',reconsiderAt:900,stale:false},execution:{state:'waiting',action:null,nextWakeAt:900,lastFailure:null},reserves:{storedFood:null,carriedFood:0,carried:{at:490,items:[]},stores:[],asOf:null},progress:[{at:480,kind:'stored',item:'cooked_chicken',count:1},{at:490,kind:'taken',item:'cooked_chicken',count:1}],map:{homeKnown:true,current:{x:3,z:4},stores:[],points:[{at:480,x:1,z:2,outcome:'reached'},{at:490,x:3,z:4,outcome:'no_path'}]}};
    context.data=data;vm.runInContext('draw(data)',context);
    assert.equal(nodes.get('headline').textContent,'Waiting intentionally');
    assert.equal(nodes.get('job-summary').textContent,'Stock useful food');
    assert.equal(nodes.get('stored-food').textContent,'Unknown');assert.equal(nodes.get('carried-food').textContent,'0');
    assert.equal(find(nodes.get('digest'),n=>n.tag==='strong').length,2);
    assert.ok(find(nodes.get('digest'),n=>n.textContent==='Withdrew 1 cooked chicken').length);
    assert.equal(nodes.get('route-scrub').max,'1');
    assert.equal(find(nodes.get('route-map'),n=>n.attrs.role==='button').length,2);
    assert.equal(find(nodes.get('route-table'),n=>n.tag==='tr').length,3);
    assert.ok(find(nodes.get('route-map'),n=>n.attrs.class==='map-point failed selected').length);
});

test('published strings render as text and stale notes are explicit; dashboard remains read only',()=>{
    const {nodes,context}=load();const data=unknownData();data.companion={job:{at:1,summary:'<script>private world text</script>',reason:'An observation',nextStep:'Recheck',stale:true},map:{homeKnown:false,points:[]},progress:[]};context.data=data;vm.runInContext('draw(data)',context);
    assert.equal(nodes.get('job-summary').textContent,'<script>private world text</script>');
    assert.match(nodes.get('job-stamp').textContent,/May be out of date/);
    const source=fs.readFileSync(path.join(__dirname,'web/app.js'),'utf8');assert.ok(!source.includes('innerHTML'));assert.ok(!/method\s*:\s*['"]POST/.test(source));
});

test('token estimate is explicitly USD API-equivalent, partial coverage and tiny nonzero amounts are visible',()=>{
    const {nodes,context,find}=load();const data=unknownData();context.data=data;vm.runInContext('draw(data)',context);
    assert.equal(nodes.get('token-cost').textContent,'Unknown');
    data.cost={estimatedUsd:0.0148,pricedCalls:1,unpricedCalls:2,ratesChecked:'2026-11-01',rates:{'gpt-6.1-sol':[2,0.1,10]},byModel:{'gpt-6.1-sol / plan':{estimatedUsd:0.0148,pricedCalls:1,unpricedCalls:2}}};
    data.models={'gpt-6.1-sol / plan':{calls:3,known:{},latencyKnown:0}};
    vm.runInContext('draw(data)',context);
    assert.equal(nodes.get('token-cost').textContent,'US$0.0148');
    assert.match(nodes.get('cost-coverage').textContent,/2 unpriced · partial estimate/);
    assert.ok(find(nodes.get('models'),n=>n.textContent==='US$0.0148 API equivalent').length);
    assert.equal(vm.runInContext('money(0.0000001)',context),'< US$0.0001');
    assert.equal(vm.runInContext('money(0)',context),'US$0.00');
});

test('the last visit is recorded when the page is hidden, not when it loads', () => {
    const storage = new Map([['pantry.lastVisit', '1000']]);
    const { document } = load(storage);
    assert.equal(storage.get('pantry.lastVisit'), '1000');
    document.visibilityState = 'hidden';
    document.listeners.visibilitychange();
    assert.ok(Number(storage.get('pantry.lastVisit')) > 1000);
});

test('the team view lists every bot as a switcher, the combined cost and the work board without titles', () => {
    const storage = new Map();
    const { nodes, context, find } = load(storage);
    context.teamData = {
        windowHours: 24, generatedAt: 1000,
        bots: [
            { name: 'PantryBot', statusAgeSeconds: 4, health: 20, food: 18, paused: false, goalKind: 'own', actions: 120, modelCalls: 40, estimatedUsd: 1.5 },
            { name: 'QuarryBot', statusAgeSeconds: 3, health: 12, food: 16, paused: false, goalKind: 'family', actions: 80, modelCalls: 30, estimatedUsd: 1 },
        ],
        cost: { estimatedUsd: 2.5, pricedCalls: 70, unpricedCalls: 0 },
        board: { source: 'observed', open: 1, claimed: 1, done: 1, handoffs: 1, items: [
            { id: 2, item: 'bread', count: 16, postedBy: 'QuarryBot', postedAt: 990, status: 'done', owner: null, doneBy: 'PantryBot', doneAt: 995 },
            { id: 1, item: 'iron_ingot', count: 22, postedBy: 'PantryBot', postedAt: 980, status: 'claimed', owner: 'QuarryBot', doneBy: null, doneAt: null },
        ] },
    };
    vm.runInContext('drawTeam(teamData); setBotName()', context);
    const cards = find(nodes.get('team'), n => n.tag === 'button');
    assert.deepEqual(cards.map(c => c.attrs['aria-pressed']), ['true', 'false'], 'the first bot is shown by default');
    assert.equal(nodes.get('bot-title').textContent, 'PantryBot');
    assert.equal(nodes.get('team-cost').textContent, '2 household bots');
    assert.match(nodes.get('board-summary').textContent, /1 open · 1 claimed · 1 done · 1 handed between bots/);
    assert.ok(find(nodes.get('board'), n => n.textContent === 'Done by PantryBot · handoff').length);
    assert.ok(find(nodes.get('board'), n => n.textContent === '22 iron ingot').length);
    assert.ok(find(nodes.get('board'), n => n.textContent === 'Claimed by QuarryBot').length);
    vm.runInContext("currentBot = 'QuarryBot'; drawTeam(teamData); setBotName()", context);
    assert.equal(nodes.get('bot-title').textContent, 'QuarryBot');
    assert.equal(nodes.get('moments-eyebrow').textContent, "THROUGH QUARRYBOT'S EYES");
    assert.equal(vm.runInContext("shotPath('1700000000000-job_done.jpg')", context), '/shots/QuarryBot/1700000000000-job_done.jpg');
    assert.equal(vm.runInContext("botQuery()", context), '&bot=QuarryBot');
    context.teamData.board = { source: 'none', items: [], open: null, claimed: null, done: null, handoffs: null };
    vm.runInContext('drawTeam(teamData)', context);
    assert.equal(nodes.get('board-summary').textContent, 'No shared board');
});

test('voice status distinguishes unavailable, muted and disconnected without transcripts',()=>{
  const {nodes,context}=load();
  vm.runInContext('drawVoice({status:null})',context);
  assert.match(nodes.get('voice-state').textContent,/No recent voice/);
  context.voice={status:{at:100,mumble:true,agent:false,muted:true,speaking:false,deaf:false,listen:'whisper',replyMode:'whisper',lastRequestAt:90}};
  vm.runInContext('drawVoice(voice)',context);
  assert.match(nodes.get('voice-state').textContent,/Bot disconnected · Muted · listens to whisper/);
});

test('switching bots clears old results and gallery immediately',()=>{
  const {nodes,context}=load();context.data=unknownData();vm.runInContext('draw(data);chooseBot("FarmBot")',context);
  assert.equal(nodes.get('headline').textContent,'Loading status…');
  assert.equal(nodes.get('attention').hidden,true);
  assert.equal(nodes.get('attention').textContent,'');
  assert.equal(nodes.get('fresh').textContent,'Loading FarmBot status…');
  assert.equal(nodes.get('job-summary').textContent,'Loading task…');
  assert.equal(nodes.get('gallery').children.length,0);
  assert.equal(nodes.get('digest').children.length,0);
});

test('a failed section keeps its own last success timestamp',()=>{
  const {nodes,context}=load();vm.runInContext("sectionStatus('team-fresh',100);sectionStatus('team-fresh',null,true)",context);
  assert.match(nodes.get('team-fresh').textContent,/Connection lost · showing data from/);
});
