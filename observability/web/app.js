const $ = id => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';
const fmt = n => n === null || n === undefined ? 'Unknown' : new Intl.NumberFormat().format(n);
const when = stamp => new Date(stamp * 1000).toLocaleString(undefined, {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit'});
const hour = stamp => new Date(stamp * 1000).toLocaleString(undefined, {weekday:'short', hour:'2-digit', minute:'2-digit'});
const duration = ms => ms === null || ms === undefined ? '' : `${Math.round(ms).toLocaleString()} ms`;
const ago = stamp => {
  const s = Math.max(0, Date.now() / 1000 - stamp);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const span = seconds => {
  if (seconds === null || seconds === undefined) return 'Unknown';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  const h = Math.floor(seconds / 3600), m = Math.round((seconds % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
};
const seconds = ms => ms === null || ms === undefined ? 'Unknown' : `${(ms / 1000).toFixed(1)}s`;
// Friendly model names: the dashboard is read by family members, not just operators.
const modelName = (name, lane) => `${String(name).replace(/^gpt-[\d.]+-/, '').replace(/^./, c => c.toUpperCase())} · ${lane}`;
const MOMENTS = {
  job_done: 'Finished a family job', own_done: 'Finished its own job', home: 'Set home here',
  stop: 'Stopped by a player', danger: 'In trouble', progress: 'Work in progress',
};
let snapshot, filter = 'all', team = null, currentBot = null, latestMoments = [];
let activePage = 'overview', momentLimit = 6;
try { currentBot = localStorage.getItem('pantry.bot'); } catch (_) { /* Storage is optional. */ }
const botLabel = () => currentBot || 'PantryBot';
const botQuery = () => currentBot ? `&bot=${encodeURIComponent(currentBot)}` : '';
const shotPath = file => currentBot && team?.bots?.[0]?.name !== currentBot ? `/shots/${encodeURIComponent(currentBot)}/${file}` : `/shots/${file}`;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function svg(tag, attrs) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

// Headline: one plain sentence a family member can read at a glance.
function describe(h) {
  if (h.statusAgeSeconds === null) return ['Offline or unknown', 'No recent status from the bot.', 'offline'];
  if (h.statusAgeSeconds > 120) return ['Not responding', `Last status ${fmt(h.statusAgeSeconds)} seconds ago.`, 'offline'];
  if (h.paused) return ['Paused by a player', 'Waiting to be told to resume or given new work.', 'paused'];
  if (h.blocked) return ['Stuck on something', 'A blocker is recorded; it may ask for help.', 'paused'];
  if (h.goalKind === 'family') return ['Working on a family job', h.activeCycle ? 'Busy right now.' : 'Between steps.', 'working'];
  if (h.goalKind === 'own') return ['Preparing for your return', 'On a job it chose itself while nobody needed it.', 'working'];
  return ['Resting at standby', 'No job right now. It checks in now and then for useful work.', 'idle'];
}
function meter(id, value) {
  $(id).textContent = value === null || value === undefined ? '—' : `${fmt(value)} / 20`;
  const bar = $(`${id}-bar`);
  if (bar && bar.style) bar.style.width = `${value === null || value === undefined ? 0 : Math.max(0, Math.min(100, value * 5))}%`;
}

function drawTimeline() {
  const root = $('timeline'); root.replaceChildren();
  if (!snapshot) return;
  const records = snapshot.timeline.filter(r => filter === 'all' || r.kind === filter || filter === 'failure' && !r.success);
  if (!records.length) { root.append(element('p', 'empty', 'No observed events in this view.')); return; }
  for (const r of records) {
    const row = element('div', 'row');
    const symbol = r.success ? (r.kind === 'model' ? '◈' : '●') : '×';
    row.append(element('span', `symbol ${r.success ? r.kind : 'bad'}`, symbol));
    const middle = element('div', 'row-main');
    middle.append(element('strong', r.kind === 'model' ? 'model-name' : '', r.kind === 'tool' ? r.name.replaceAll('_',' ') : r.kind === 'model' ? modelName(r.name, r.lane) : r.kind === 'cycle' ? `Cycle · ${r.name.replaceAll('_',' ')}` : `Relay · ${r.name.replaceAll('_',' ')}`));
    const meta = [r.kind === 'tool' ? 'ACTION' : r.kind.toUpperCase(), !r.success ? r.failure || 'failed' : '', duration(r.durationMs)].filter(Boolean).join(' · ');
    middle.append(element('small', '', meta)); row.append(middle);
    row.append(element('time', '', when(r.time))); root.append(row);
  }
}

// One single-series column chart per measure: never two scales on one axis.
function drawChart(rootId, buckets, key, series, noun) {
  const root = $(rootId); root.replaceChildren();
  if (!buckets || !buckets.length) { root.append(element('p', 'empty', 'No activity data in this window.')); return; }
  // Size the drawing to its container so tick labels stay legible on phones.
  const W = Math.max(300, Math.min(640, root.clientWidth || 640)), H = 190, left = 34, right = 8, top = 12, bottom = 26;
  const plotW = W - left - right, plotH = H - top - bottom;
  const max = Math.max(1, ...buckets.map(b => b[key]));
  const band = plotW / buckets.length, barW = Math.max(2, Math.min(24, band - 2));
  const chart = svg('svg', {viewBox: `0 0 ${W} ${H}`, class: 'bars', role: 'img', 'aria-label': `${noun} per hour, peak ${max}`});
  for (const v of [0, max]) {
    const y = top + plotH - (v / max) * plotH;
    chart.append(svg('line', {x1: left, x2: W - right, y1: y, y2: y, class: v ? 'grid' : 'axis'}));
    const label = svg('text', {x: left - 6, y: y + 4, class: 'tick', 'text-anchor': 'end'}); label.textContent = fmt(v); chart.append(label);
  }
  const tip = element('div', 'tip'); tip.hidden = true;
  const show = (b, x) => {
    tip.replaceChildren(element('strong', '', `${fmt(b[key])} ${noun}`), element('span', '', hour(b.start)));
    if (key === 'actions' && b.actionFailures) tip.append(element('span', 'tip-bad', `${fmt(b.actionFailures)} failed`));
    tip.hidden = false;
    if (tip.style) tip.style.left = `${Math.min(86, Math.max(4, (x / W) * 100))}%`;
  };
  buckets.forEach((b, i) => {
    const x = left + i * band + (band - barW) / 2, h = (b[key] / max) * plotH, y = top + plotH - h;
    const r = Math.min(4, barW / 2, h);
    const group = svg('g', {class: 'bar', tabindex: 0, role: 'img', 'aria-label': `${hour(b.start)}: ${b[key]} ${noun}`});
    group.append(svg('rect', {x: left + i * band, y: top, width: band, height: plotH, class: 'hit'}));
    if (h > 0) group.append(svg('path', {class: `col ${series}`, d: `M${x},${top + plotH}V${y + r}Q${x},${y} ${x + r},${y}H${x + barW - r}Q${x + barW},${y} ${x + barW},${y + r}V${top + plotH}Z`}));
    for (const ev of ['pointerenter', 'focus']) group.addEventListener(ev, () => show(b, x + barW / 2));
    for (const ev of ['pointerleave', 'blur']) group.addEventListener(ev, () => { tip.hidden = true; });
    chart.append(group);
  });
  for (const i of W < 480 ? [0, buckets.length - 1] : [0, Math.floor((buckets.length - 1) / 2), buckets.length - 1]) {
    const label = svg('text', {x: left + i * band + band / 2, y: H - 8, class: 'tick', 'text-anchor': i === 0 ? 'start' : i === buckets.length - 1 ? 'end' : 'middle'});
    label.textContent = hour(buckets[i].start); chart.append(label);
  }
  // Table view: every value reachable without hovering.
  const details = element('details', 'table-view');
  details.append(element('summary', '', 'Show as table'));
  const table = element('table'); const head = element('tr');
  head.append(element('th', '', 'Hour starting'), element('th', '', noun));
  table.append(head);
  for (const b of [...buckets].reverse()) { const tr = element('tr'); tr.append(element('td', '', hour(b.start)), element('td', '', fmt(b[key]))); table.append(tr); }
  details.append(table);
  root.append(chart, tip, details);
}

function drawMoments(data) {
  const gallery = $('gallery'); gallery.replaceChildren();
  latestMoments = data && Array.isArray(data.moments) ? data.moments : [];
  if (snapshot) drawDigest(snapshot);
  $('more-moments').hidden=latestMoments.length<=momentLimit;
  $('moments-count').textContent = latestMoments.length ? `Latest ${latestMoments.length}` : 'None yet';
  if (!latestMoments.length) {
    gallery.append(element('p', 'empty', `No screenshots yet. ${botLabel()} takes one when it finishes a job, sets home, gets stopped, is in trouble, or every 20 minutes while working, if screenshots are turned on for it.`));
    return;
  }
  for (const m of latestMoments.slice(0,momentLimit)) {
    const caption = MOMENTS[m.kind] || 'Moment';
    const card = element('button', `shot ${m.kind}`);
    card.setAttribute('aria-label', `${caption}, ${when(m.at)}. Open larger.`);
    const img = element('img'); img.src = shotPath(m.file); img.alt = ''; img.loading = 'lazy'; img.width = 320; img.height = 180;
    const label = element('span', 'shot-label');
    label.append(element('strong', '', caption), element('small', '', ago(m.at)));
    card.append(img, label);
    card.addEventListener('click', () => {
      $('viewer-img').src = shotPath(m.file); $('viewer-img').alt = caption;
      $('viewer-caption').textContent = `${caption} · ${when(m.at)}`;
      $('viewer').showModal();
    });
    gallery.append(card);
  }
}

const EXECUTION = {paused:'Paused by a player',blocked:'Execution blocked',acting:'Taking an action',thinking:'Choosing the next step',waiting:'Waiting intentionally',standby:'At standby',model_error:'Model call failed',navigation_issue:'Navigation needs recovery',between_steps:'Between steps',unknown:'Unknown'};
const OUTCOME = {stored:'Stored',taken:'Withdrew',smelted:'Smelted or cooked',crafted:'Crafted',ate:'Ate',defeated:'Combat target defeated',replanted:'Harvested and replanted wheat',own_done:'Reported an own-initiative job complete',reported_done:'Reported a family job complete'};
const labelItem = n => n.replaceAll('_',' ');
let digestMode = 'visit', selectedRoute = null;
let lastVisit = null;
try { const n=Number(localStorage.getItem('pantry.lastVisit')); if(Number.isFinite(n)&&n>0&&n<=Date.now()/1000)lastVisit=n; } catch (_) { /* Storage is optional. */ }
// Mark the visit when the page is left, not loaded: phones reload discarded tabs, which would otherwise empty the digest.
const markVisit=()=>{ try { localStorage.setItem('pantry.lastVisit',String(Date.now()/1000)); } catch (_) { /* Storage is optional. */ } };
globalThis.addEventListener?.('pagehide',markVisit);
document.addEventListener('visibilitychange',()=>{ if(document.visibilityState==='hidden')markVisit(); });

function drawCompanion(data) {
  const c=data.companion;
  const j=c?.job, e=c?.execution, r=c?.reserves;
  $('job-summary').textContent=j?.summary || 'Waiting for a published update';
  $('job-reason').textContent=j?.reason || `No current status note. ${botLabel()} writes these notes for the family; chat messages are not shown here.`;
  $('job-next').textContent=j?.nextStep || 'Unknown';
  $('job-reconsider').textContent=j?.reconsiderAt ? when(j.reconsiderAt) : 'Not stated';
  const oldNote=j && (j.stale || data.generatedAt-j.at>900);
  $('job-stamp').textContent=j ? `${oldNote?'May be out of date · ':''}Published ${ago(j.at)} · model-written intention, not completion evidence` : 'The bot publishes a short update when its approach or blocker changes.';
  $('job-stamp').className=oldNote?'note stale-note':'note';
  const fresh=data.health.statusAgeSeconds!==null && data.health.statusAgeSeconds<=120;
  $('execution-title').textContent=fresh ? EXECUTION[e?.state] || 'Unknown' : 'Offline or unknown';
  $('execution-detail').textContent=e?.action ? `Current action: ${labelItem(e.action)}.` : e?.state==='waiting' ? 'No game action is running. A wake is scheduled.' : e?.state==='thinking' ? 'The model is considering its next action.' : e?.state==='model_error' ? 'The latest cycle failed. A scheduled retry is not an intentional rest.' : 'No current game action reported.';
  $('next-wake').textContent=e?.nextWakeAt ? `${when(e.nextWakeAt)}${e.nextWakeAt<data.generatedAt?' · due / pending':''}` : 'Not scheduled';
  $('last-problem').textContent=e?.lastFailure ? `${labelItem(e.lastFailure.tool)} · ${labelItem(e.lastFailure.code)} · ${ago(e.lastFailure.at)}${e.lastFailure.laterSuccess?' · a later attempt succeeded':''}` : 'None in the selected window';
  $('stored-food').textContent=fmt(r?.storedFood);$('carried-food').textContent=fmt(r?.carriedFood);
  const stores=r?.stores || [];
  $('reserve-age').textContent=stores.length ? `Oldest container check ${ago(r.asOf)}. Carried inventory ${r.carried?ago(r.carried.at):'unknown'}.${stores.some(s=>s.ambiguous)?' Some container identities are uncertain; stored totals are withheld.':''}` : `No observed containers yet. Carried inventory ${r?.carried?ago(r.carried.at):'unknown'}.`;
  const tableRoot=$('reserves-table');tableRoot.replaceChildren();
  const names=new Set([...(r?.carried?.items||[]).map(i=>i.item),...stores.flatMap(s=>s.items.map(i=>i.item))]);
  if(!names.size)tableRoot.append(element('p','empty','No item evidence yet. Unknown is not zero.'));
  else {
    const table=element('table'),head=element('tr');for(const h of ['Item','Stored · last seen','Carried · last seen'])head.append(element('th','',h));table.append(head);
    for(const name of [...names].sort()) {
      const tr=element('tr'), sum=stores.reduce((n,s)=>n+(s.items.find(i=>i.item===name)?.count||0),0), carried=r?.carried?.items.find(i=>i.item===name)?.count||0;
      tr.append(element('td','',labelItem(name)),element('td','',stores.length&&!stores.some(s=>s.ambiguous)?fmt(sum):'Unknown'),element('td','',r?.carried?fmt(carried):'Unknown'));table.append(tr);
    }
    tableRoot.append(table);
  }
  const storesRoot=$('stores');storesRoot.replaceChildren();
  for(const s of stores) {
    const d=element('details','store-detail');d.append(element('summary','',`${s.id} · checked ${ago(s.at)}${s.ambiguous?' · identity uncertain':''}`),element('p','note',s.items.length?s.items.map(i=>`${i.count} ${labelItem(i.item)}`).join(', '):'No tracked items observed.'));storesRoot.append(d);
  }
  drawDigest(data);drawRoute(data);
}
function drawDigest(data) {
  const cutoff=data.generatedAt-(data.windowHours||24)*3600;
  const since=digestMode==='visit'&&lastVisit!==null?Math.max(cutoff,lastVisit):cutoff;
  $('digest-visit').setAttribute('aria-pressed',String(digestMode==='visit'));$('digest-window').setAttribute('aria-pressed',String(digestMode==='window'));
  $('digest-period').textContent=`Recorded outcomes since ${when(since)}${digestMode==='visit'&&lastVisit===null?' · first visit: selected window':''}. A completed action does not mean the job is complete.`;
  const root=$('digest');root.replaceChildren();const rows=(data.companion?.progress||[]).filter(r=>r.at>=since).slice().reverse();
  if(!rows.length)root.append(element('p','empty','No recorded outcomes in this period. Older events may fall outside the retained history.'));
  for(const r of rows) {
    const row=element('div','digest-row');let message=OUTCOME[r.kind]||r.kind;
    if(r.kind==='replanted')message+=` · ${fmt(r.count)} wheat collected`;
    else if(r.item)message+=` ${r.count===null?'':fmt(r.count)+' '}${labelItem(r.item)}`;
    row.append(element('strong','',message),element('time','',when(r.at)));
    const nearby=latestMoments.filter(m=>Math.abs(m.at-r.at)<=90).sort((a,b)=>Math.abs(a.at-r.at)-Math.abs(b.at-r.at))[0];
    if(nearby) {
      const button=element('button','digest-shot','Nearby screenshot · not completion evidence');
      const img=element('img');img.src=shotPath(nearby.file);img.alt=MOMENTS[nearby.kind]||'Nearby moment';img.loading='lazy';button.append(img);
      button.addEventListener('click',()=>{ $('viewer-img').src=shotPath(nearby.file);$('viewer-img').alt=img.alt;$('viewer-caption').textContent=`${img.alt} · ${when(nearby.at)}`;$('viewer').showModal(); });row.append(button);
    }
    root.append(row);
  }
}
function drawRoute(data) {
  const root=$('route-map');root.replaceChildren();const m=data.companion?.map, cutoff=data.generatedAt-(data.windowHours||24)*3600;
  const points=(m?.points||[]).filter(p=>p.at>=cutoff);
  $('route-count').textContent=`${points.length} samples`;
  const scrub=$('route-scrub');scrub.max=String(Math.max(0,points.length-1));scrub.disabled=!points.length;
  const index=selectedRoute===null?Math.max(0,points.length-1):Math.min(selectedRoute,Math.max(0,points.length-1));scrub.value=String(index);
  const chosen=points[index];
  $('route-selection').textContent=chosen?`${when(chosen.at)} · ${chosen.x} east, ${chosen.z} south of home · ${labelItem(chosen.outcome)}`:'No movement samples in this window.';
  const trRoot=$('route-table');trRoot.replaceChildren();const table=element('table'),head=element('tr');for(const h of ['Time','East of home','South of home','Outcome'])head.append(element('th','',h));table.append(head);
  for(const p of points.slice().reverse()){const tr=element('tr');for(const v of [when(p.at),p.x,p.z,labelItem(p.outcome)])tr.append(element('td','',String(v)));table.append(tr);}trRoot.append(table);
  if(!m?.homeKnown){root.append(element('p','empty','Home has not been observed. Relative locations are unknown.'));return;}
  const coords=[{x:0,z:0},...points,...(m.stores||[]),...(m.current?[m.current]:[])];
  const minX=Math.min(...coords.map(p=>p.x))-8,maxX=Math.max(...coords.map(p=>p.x))+8,minZ=Math.min(...coords.map(p=>p.z))-8,maxZ=Math.max(...coords.map(p=>p.z))+8;
  const W=Math.max(300,Math.min(720,root.clientWidth||720)),H=W<480?300:340,pad=30,scale=Math.min((W-2*pad)/(maxX-minX),(H-2*pad)/(maxZ-minZ));
  const X=x=>W/2+(x-(minX+maxX)/2)*scale,Z=z=>H/2+(z-(minZ+maxZ)/2)*scale;
  const chart=svg('svg',{viewBox:`0 0 ${W} ${H}`,class:'route-svg',role:'img','aria-label':'Observed movement relative to home. Empty background is unknown terrain.'});
  chart.append(svg('rect',{x:0,y:0,width:W,height:H,class:'unknown-terrain'}));
  const north=svg('text',{x:14,y:22,class:'tick'});north.textContent='N ↑ · E →';chart.append(north);
  for(let i=1;i<points.length;i++)if(points[i].at-points[i-1].at<=120)chart.append(svg('line',{x1:X(points[i-1].x),y1:Z(points[i-1].z),x2:X(points[i].x),y2:Z(points[i].z),class:'route-link'}));
  const home=svg('text',{x:X(0)+7,y:Z(0)-8,class:'map-label'});home.textContent='Home';chart.append(svg('circle',{cx:X(0),cy:Z(0),r:6,class:'map-home'}),home);
  for(const s of m.stores||[]){const marker=svg('rect',{x:X(s.x)-3,y:Z(s.z)-3,width:6,height:6,class:'map-store',tabindex:0,role:'img','aria-label':`${s.id}: ${s.x} east, ${s.z} south of home`});const title=svg('title',{});title.textContent=`${s.id}: ${s.x} east, ${s.z} south`;marker.append(title);chart.append(marker);}
  points.forEach((p,i)=>{
    const good=['observed','reached'].includes(p.outcome),interrupted=p.outcome==='cancellation',node=svg('circle',{cx:X(p.x),cy:Z(p.z),r:i===index?6:3,class:`map-point ${good?'good':interrupted?'interrupted':'failed'}${i===index?' selected':''}`,tabindex:0,role:'button','aria-label':`${when(p.at)}: ${p.x} east, ${p.z} south, ${p.outcome}`});
    const choose=()=>{selectedRoute=i;drawRoute(data);};node.addEventListener('click',choose);node.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();choose();}});chart.append(node);
  });
  if(m.current)chart.append(svg('circle',{cx:X(m.current.x),cy:Z(m.current.z),r:9,class:'map-current'}));
  root.append(chart,element('p','note','Green: movement samples · red: failed movement · gray: interrupted · gold: observed stores · blue ring: current position.'));
}
$('digest-visit').addEventListener('click',()=>{digestMode='visit';if(snapshot)drawDigest(snapshot);});
$('digest-window').addEventListener('click',()=>{digestMode='window';if(snapshot)drawDigest(snapshot);});
$('route-scrub').addEventListener('input',()=>{selectedRoute=Number($('route-scrub').value);if(snapshot)drawRoute(snapshot);});

function money(n) {
  if (n === null || n === undefined) return 'Unknown';
  if (n > 0 && n < 0.0001) return '< US$0.0001';
  return new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:4}).format(n).replace('$','US$');
}
function costCoverage(c) {
  if (!c || !c.pricedCalls && !c.unpricedCalls) return 'No priceable receipts observed.';
  return `${fmt(c.pricedCalls)} priced receipts · ${fmt(c.unpricedCalls)} unpriced${c.unpricedCalls?(c.pricedCalls?' · partial estimate':' · estimate unavailable'):''}`;
}
function drawCost(c, truncated) {
  $('token-cost').textContent=money(c?.estimatedUsd);
  $('cost-coverage').textContent=costCoverage(c)+(truncated?' · bounded log coverage, older receipts may be absent':'');
  $('cost-basis').textContent=c?`USD per million tokens · rates checked ${c.ratesChecked}.`:'Rates unavailable.';
  const root=$('cost-rates');root.replaceChildren();
  if(!c)return;
  const table=element('table'),head=element('tr');for(const name of ['Model','Input','Cached input','Output'])head.append(element('th','',name));table.append(head);
  for(const [name,rates] of Object.entries(c.rates)) {const row=element('tr');row.append(element('td','',name));for(const rate of rates)row.append(element('td','',money(rate)));table.append(row);}root.append(table);
}

function draw(data) {
  snapshot = data;
  document.querySelectorAll('[data-view]').forEach(node=>{node.className=node.className.replaceAll(' loading-data','');});
  const h = data.health, s = data.summary;
  drawCost(data.cost, data.coverage.truncated);
  $('fresh').textContent = `Updated ${ago(data.generatedAt)}`;
  for (const id of ['hero','digest','job-summary','reserves-table','route-map','timeline','gallery']) $(id).className=$(id).className.replaceAll(' loading-data','');
  const problem=data.companion?.execution?.lastFailure;
  const warning=h.statusAgeSeconds===null||h.statusAgeSeconds>120?'No recent bot status. Values may be out of date.':h.paused?'Paused by a player. Waiting for new work or a request to resume.':h.blocked?'This bot has reported a blocker and may need help.':problem&&!problem.laterSuccess&&['model_error','navigation_issue','blocked'].includes(data.companion?.execution?.state)?'Needs attention: '+labelItem(problem.code):'';
  $('attention').textContent=warning;$('attention').hidden=!warning;
  if(data.coverage.source==='unknown') $('fresh').textContent='Bot data unavailable';
  $('fresh').className = h.statusAgeSeconds === null || h.statusAgeSeconds > 120 ? 'fresh stale' : 'fresh';
  let [headline, subline, mood] = describe(h);
  const execution=data.companion?.execution;
  if(h.statusAgeSeconds!==null && h.statusAgeSeconds<=120 && !h.paused && execution && ['waiting','model_error','navigation_issue'].includes(execution.state)) {headline=EXECUTION[execution.state];subline=execution.nextWakeAt?`Next wake ${when(execution.nextWakeAt)}.`:'Checking the next recovery step.';mood=execution.state==='waiting'?'idle':'paused';}
  $('headline').textContent = headline; $('subline').textContent = subline;
  $('portrait').className = `portrait ${mood}`;
  meter('health', h.health); meter('food', h.food);
  $('state-age').textContent = `${h.standingTargets === null || h.standingTargets === undefined ? '' : `${fmt(h.standingTargets)} stock target${h.standingTargets === 1 ? '' : 's'} · `}${h.statusAgeSeconds === null ? 'no status timestamp' : `status ${fmt(h.statusAgeSeconds)}s old`}`;
  $('humans').textContent = fmt(data.presence.humans);
  $('presence-age').textContent = data.presence.ageSeconds === null ? 'Client tab list · no sample' : `Client tab list · ${fmt(data.presence.ageSeconds)}s old`;
  $('goal').textContent = h.goalPresent === null || h.goalPresent === undefined ? 'Unknown' : h.goalKind === 'own' ? 'Own job' : h.goalPresent ? 'Family job' : 'None';
  $('queued').textContent = h.pendingCount === null || h.pendingCount === undefined ? 'Goal text stays private' : `${fmt(h.pendingCount)} more queued · goal text private`;
  $('checkins').textContent = fmt(h.checkInsToday);
  $('home').textContent = h.homeSet === null || h.homeSet === undefined ? 'Unknown' : h.homeSet ? 'Home set' : 'No home';
  $('actions').textContent = fmt(s.actions); $('calls').textContent = s.modelCalls > 0 ? fmt(s.modelCalls) : 'Unknown';
  $('cycles').textContent = fmt(s.cycles); $('relay-failures').textContent = s.relayFailures === 0 ? 'None seen' : fmt(s.relayFailures);
  $('action-failures').textContent = `${fmt(s.actionFailures)} failed`;
  $('cycle-failures').textContent = `${fmt(s.cycleFailures)} errors`;
  drawChart('chart-actions', data.activity, 'actions', 'actions', 'actions');
  drawChart('chart-calls', data.activity, 'modelCalls', 'calls', 'model calls');
  const models = $('models'); models.replaceChildren();
  const entries = Object.entries(data.models).sort((a,b) => b[1].calls-a[1].calls);
  if (!entries.length) models.append(element('p','empty','No model receipts yet. Enable the optional relay audit sink to begin collecting.'));
  for (const [name, m] of entries) {
    const block = element('div','model-block');
    const head = element('div','model-head'); head.append(element('strong','',name),element('span','',`${fmt(m.calls)} calls`)); block.append(head);
    const usage = element('div','usage');
    for (const key of ['input','output','total','cached']) {
      const value = m.known[key] ? `${fmt(m[key])}${m.known[key] < m.calls ? ` (${m.known[key]}/${m.calls} known)` : ''}` : 'Unknown';
      const item = element('div','metric'); item.append(element('span','',key === 'cached' ? 'CACHE' : key.toUpperCase()),element('strong','',value)); usage.append(item);
    }
    block.append(usage);
    const cost=data.cost?.byModel?.[name];
    block.append(element('strong','model-cost',`${money(cost?.estimatedUsd)} API equivalent`));
    block.append(element('small','model-latency',costCoverage(cost)));
    block.append(element('small','model-latency',`Mean latency: ${m.latencyKnown ? `${(m.latencyMs / m.latencyKnown / 1000).toFixed(1)}s${m.latencyKnown < m.calls ? ` (${m.latencyKnown}/${m.calls} known)` : ''}` : 'Unknown'}`));
    if (m.known.input && m.known.cached && m.input) block.append(element('small','model-latency',`Prompt cache: ${Math.round(100 * m.cached / m.input)}% of input reused`));
    models.append(block);
  }
  $('coverage').textContent = data.coverage.truncated ? 'At least one source exceeds its bounded tail: older events may be absent from this window. Totals cover only read records.' : 'Totals cover available records in the selected window, not lifetime history.';
  const presence = $('presence'); presence.replaceChildren();
  const pr = data.presence;
  $('presence-summary').textContent = pr.observedSeconds === null || pr.observedSeconds === undefined ? 'No tab-list samples in this window; presence unknown.' : `Family online for ${span(pr.onlineSeconds)} of ${span(pr.observedSeconds)} observed.`;
  if (!pr.intervals.length) presence.append(element('p','empty', pr.observedSeconds ? 'Nobody from the family was online in this window.' : 'No verified tab-list samples in this window. Presence unknown.'));
  for (const interval of [...data.presence.intervals].reverse()) {
    const item = element('div','presence-row');
    item.append(element('strong','',`${interval.humans} human${interval.humans === 1 ? '' : 's'}`));
    item.append(element('span','',`${when(interval.start)} – ${when(interval.end)}`));
    presence.append(item);
  }
  drawInsights(data);
  drawTimeline();
  drawCompanion(data);
}

function drawInsights(data) {
  const i = data.insights || {}, r = i.replies || {}, t = i.thinking || {}, safe = i.safety || {}, pr = data.presence;
  const known = v => v !== null && v !== undefined;
  $('reply-median').textContent = known(r.medianSeconds) ? span(r.medianSeconds) : r.messages === 0 ? 'No messages' : r.messages ? 'None answered yet' : 'Unknown';
  $('reply-detail').textContent = r.messages === null || r.messages === undefined ? 'Typical time to answer a message' :
    r.messages === 0 ? 'No family messages in this window' :
    `${fmt(r.answered)} of ${fmt(r.messages)} answered${known(r.p90Seconds) ? ` · slowest 1 in 10: ${span(r.p90Seconds)}` : ''}${r.unanswered ? ` · ${fmt(r.unanswered)} unanswered` : ''}${r.waiting ? ` · ${fmt(r.waiting)} waiting` : ''}`;
  $('reply-median').className = r.medianSeconds > 30 ? 'warn' : '';
  $('think-median').textContent = seconds(t.p50Ms);
  $('think-detail').textContent = t.calls ? `Slowest 1 in 10: ${seconds(t.p90Ms)}${known(t.cacheRatio) ? ` · ${Math.round(t.cacheRatio * 100)}% cached` : ''}` : t.calls === 0 ? 'No model calls in this window' : 'Typical model response';
  $('deaths').textContent = safe.deaths === null || safe.deaths === undefined ? 'Unknown' : safe.deaths === 0 ? 'No deaths' : `${fmt(safe.deaths)} death${safe.deaths === 1 ? '' : 's'}`;
  $('deaths').className = safe.deaths ? 'warn' : '';
  $('safety-detail').textContent = safe.hurt === null || safe.hurt === undefined ? 'Deaths in this window' : `Hurt ${fmt(safe.hurt)} time${safe.hurt === 1 ? '' : 's'}${safe.lastDeathAt ? ` · last death ${ago(safe.lastDeathAt)}` : ''}`;
  $('online-time').textContent = !known(pr.onlineSeconds) ? 'Unknown' : pr.onlineSeconds ? span(pr.onlineSeconds) : 'Nobody';
  $('online-detail').textContent = pr.humans ? `${fmt(pr.humans)} online now` : 'Time with family in the game';
}

const BOARD_STATUS = {open: 'Open', claimed: 'Claimed', done: 'Done', cancelled: 'Cancelled'};
function setBotName() {
  const name = botLabel();
  $('bot-title').textContent = name;
  $('portrait').alt = name;
  $('moments-eyebrow').textContent = `THROUGH ${name.toUpperCase()}'S EYES`;
  $('hero').setAttribute('aria-label', `${name} right now`);
  $('insights').setAttribute('aria-label', `How ${name} is doing in this window`);
}
function chooseBot(name) {
  currentBot = name;
  try { localStorage.setItem('pantry.bot', name); } catch (_) { /* Storage is optional. */ }
  if (team) drawTeam(team);
  snapshot=null;latestMoments=[];selectedRoute=null;momentLimit=6;
  document.querySelectorAll('[data-view]').forEach(node=>{if(!node.className.includes('voice-panel'))node.className+=' loading-data';});
  for (const id of ['hero','digest','job-summary','reserves-table','route-map','timeline','gallery']) { $(id).className += ' loading-data'; }
  $('attention').hidden=true;$('attention').textContent='';
  $('fresh').textContent=`Loading ${name} status…`;$('fresh').className='fresh';
  $('headline').textContent='Loading status…';$('job-summary').textContent='Loading task…';
  $('gallery').replaceChildren();$('digest').replaceChildren();
  setBotName(); refresh();
}
// Household: every bot at a glance (also the bot switcher), combined cost and the shared work board.
function drawTeam(data) {
  team = data;
  const bots = data.bots || [];
  if (bots.length && !bots.some(b => b.name === currentBot)) currentBot = bots[0].name;
  const picker=$('bot-picker');
  if(picker.dataset?.names!==bots.map(b=>b.name).join(',')) {
    picker.replaceChildren(...bots.map(b=>{const option=element('option','',b.name);option.value=b.name;return option;}));
    if(picker.dataset)picker.dataset.names=bots.map(b=>b.name).join(',');
  }
  picker.value=currentBot;
  const root = $('team'); root.replaceChildren();
  if (!bots.length) root.append(element('p', 'empty', 'No bot status available. Unknown is not zero.'));
  for (const b of bots) {
    const [state, , mood] = describe({statusAgeSeconds: b.statusAgeSeconds, paused: b.paused, goalKind: b.goalKind, activeCycle: false});
    const card = element('button', `team-card ${mood}`);
    card.setAttribute('aria-pressed', String(b.name === currentBot));
    card.append(element('strong', '', b.name), element('span', 'team-state', state),
      element('small', '', `Health ${b.health === null ? '—' : fmt(b.health)} · food ${b.food === null ? '—' : fmt(b.food)}`),
      element('small', '', b.statusAgeSeconds===null?'No recent status':`Status ${fmt(b.statusAgeSeconds)}s old`));
    card.addEventListener('click', () => chooseBot(b.name));
    root.append(card);
  }
  const c = data.cost || {};
  $('team-cost').textContent = `${bots.length} household bots`;
  const board = data.board || {}, rows = board.items || [];
  $('board-summary').textContent = board.source === 'none' ? 'No shared board' : board.source !== 'observed' ? 'Unknown' :
    `${fmt(board.open)} open · ${fmt(board.claimed)} claimed · ${fmt(board.done)} done · ${fmt(board.handoffs)} handed between bots`;
  const tableRoot = $('board'); tableRoot.replaceChildren();
  if (!rows.length) { tableRoot.append(element('p', 'empty', board.source === 'observed' ? 'No jobs posted yet.' : 'Board unavailable.')); return; }
  const table = element('table'), head = element('tr');
  for (const h of ['#', 'Item', 'Posted by', 'Status', 'Posted']) head.append(element('th', '', h));
  table.append(head);
  for (const r of rows) {
    const tr = element('tr');
    const status = r.status === 'claimed' ? (r.owner ? `Claimed by ${r.owner}` : 'Claimed') : r.status === 'done' ? (r.doneBy ? `Done by ${r.doneBy}${r.doneBy !== r.postedBy ? ' · handoff' : ''}` : 'Done') : BOARD_STATUS[r.status] || r.status;
    tr.append(element('td', '', `#${r.id}`), element('td', '', r.item ? `${r.count === null ? '' : `${fmt(r.count)} `}${labelItem(r.item)}` : 'Unspecified'),
      element('td', '', r.postedBy), element('td', `board-${r.status}`, status), element('td', '', ago(r.postedAt)));
    table.append(tr);
  }
  tableRoot.append(table);
}

const sectionUpdates = {};
function sectionStatus(id, at, failed=false) {
  if(at) sectionUpdates[id]=at;
  const stamp=sectionUpdates[id];
  $(id).textContent=failed?`Connection lost · ${stamp?'showing data from '+when(stamp):'no data yet'}`:stamp?`Updated ${ago(stamp)}`:'Waiting for data';
  $(id).className=failed?'note stale-section':'note';
}
function showPage(page) {
  activePage=page;
  document.querySelectorAll('[data-view]').forEach(node=>{node.hidden=node.dataset.view!==page;});
  document.querySelectorAll('[data-page]').forEach(node=>node.setAttribute('aria-pressed',String(node.dataset.page===page)));
  if(snapshot) {drawChart('chart-actions',snapshot.activity,'actions','actions','actions');drawChart('chart-calls',snapshot.activity,'modelCalls','calls','model calls');if(page==='activity')drawRoute(snapshot);}
}
function drawVoice(data) {
  const v=data.status;
  $('voice-fresh').textContent=v?`Checked ${ago(v.at)}`:'Voice status unavailable';
  if(!v) { $('voice-state').textContent='No recent voice health signal. Use Minecraft chat if voice is not answering.';$('voice-request').textContent='';return; }
  $('voice-state').textContent=`Mumble ${v.mumble?'connected':'disconnected'} · Bot ${v.agent?'connected':'disconnected'} · ${v.deaf?'Listening budget exhausted':v.muted?'Muted':v.speaking?'Speaking':'Ready'} · listens to ${v.listen} · replies by ${v.replyMode==='whisper'?'private whisper':'channel'}`;
  $('voice-request').textContent=`${v.lastRequestAt?'Last addressed request '+ago(v.lastRequestAt):'No addressed request recorded since voice restarted'}. Voice is provided by PantryBot. Transcripts stay private.`;
}
let request = 0;
async function refresh() {
  const mine=++request, hours=$('window').value, bot=currentBot;
  const read=async url=>{const response=await fetch(url,{cache:'no-store',...(typeof AbortSignal!=='undefined'?{signal:AbortSignal.timeout(10000)}:{})});if(!response.ok)throw new Error(`HTTP ${response.status}`);return response.json();};
  // Independent sources cannot hold up one another. All painters check selection generation.
  await Promise.allSettled([
    (async()=>{try {const data=await read(`/api/household?hours=${hours}`);if(mine!==request)return;drawTeam(data);if(bot && currentBot!==bot){chooseBot(currentBot);return;}setBotName();sectionStatus('team-fresh',data.generatedAt,!data.bots.length);}catch(_){if(mine===request)sectionStatus('team-fresh',null,true);}})(),
    (async()=>{try {const data=await read(`/api/snapshot?hours=${hours}${bot?`&bot=${encodeURIComponent(bot)}`:''}`);if(mine!==request)return;draw(data);}catch(_){if(mine===request){$('fresh').textContent='Connection lost · showing previous data';$('fresh').className='fresh stale';}}})(),
    (async()=>{try {const data=await read(`/api/moments${bot?`?bot=${encodeURIComponent(bot)}`:''}`);if(mine!==request)return;drawMoments(data);sectionStatus('moments-fresh',data.generatedAt);}catch(_){if(mine===request)sectionStatus('moments-fresh',null,true);}})(),
    (async()=>{try {const data=await read('/api/voice');if(mine===request)drawVoice(data);}catch(_){if(mine===request)drawVoice({status:null});}})(),
  ]);
}
$('window').addEventListener('change',refresh);
$('viewer-close').addEventListener('click', () => $('viewer').close());
document.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => {
  filter = button.dataset.filter;
  document.querySelectorAll('[data-filter]').forEach(b => b.setAttribute('aria-pressed',String(b === button)));
  drawTimeline();
}));
refresh(); setInterval(refresh,15000);

document.querySelectorAll('[data-page]').forEach(button=>button.addEventListener('click',()=>showPage(button.dataset.page)));

$('bot-picker').addEventListener('change',e=>chooseBot(e.target.value));
$('more-moments').addEventListener('click',()=>{momentLimit+=12;drawMoments({moments:latestMoments});});
