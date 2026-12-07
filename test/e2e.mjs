const BASE = 'http://localhost:4173';

async function call(path, opts = {}) {
  const res = await fetch(BASE + path, {
    headers: { 'content-type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${path} -> ${data.error}`);
  return data;
}

async function runTrip(contract) {
  const scenario = await call('/api/scenario');
  scenario.contract = contract;
  let s = await call('/api/trip', { method: 'POST', body: { scenario } });
  await call('/api/hints', { method: 'POST', body: { enabled: false } });
  for (let t = 0; t < 14; t += 1) {
    if (s.finished) break;
    s = await call('/api/tick', { method: 'POST' });
  }
  const hiddenHints = s.events.filter((e) => e.hint && !e.visible).length;
  if (!hiddenHints) throw new Error('提示关闭后仍能看到辅助通告');
  await call('/api/hints', { method: 'POST', body: { enabled: true } });
  s = await call('/api/tide', { method: 'POST' });
  const settled = await call('/api/settle', { method: 'POST' });
  const verify = await call('/api/audit/verify', { method: 'POST', body: { tripId: settled.tripId } });
  return { settled, verify, hiddenHints };
}

const rough = await runTrip('availability');
console.log('粗纹片:', rough.settled.settlement.verdict, JSON.stringify(rough.settled.settlement.totals));
console.log('  复核:', JSON.stringify({
  digestOk: rough.verify.digestOk,
  replayOk: rough.verify.replayOk,
  scenarioMatches: rough.verify.scenarioMatchesStored,
}));
if (rough.settled.settlement.verdict !== 'pass' || !rough.verify.replayOk) process.exit(1);

const traced = await runTrip('provenance');
console.log('来历片:', traced.settled.settlement.verdict, JSON.stringify(traced.settled.settlement.totals));
console.log('  复核:', JSON.stringify({
  digestOk: traced.verify.digestOk,
  replayOk: traced.verify.replayOk,
  scenarioMatches: traced.verify.scenarioMatchesStored,
}));
if (traced.settled.settlement.verdict !== 'fail' || !traced.verify.replayOk) process.exit(1);

const audits = await call('/api/audit');
console.log('对照件数量:', audits.audits.length);

const bad = await call('/api/scenario');
bad.partitions = [{ id: 0, replicas: ['x', 'y'] }];
const r = await fetch(BASE + '/api/scenario', {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(bad),
});
if (r.status !== 400) throw new Error('坏剧本应被拒绝');
console.log('坏剧本拒绝: HTTP 400 ✓');
console.log('端到端全部通过');
