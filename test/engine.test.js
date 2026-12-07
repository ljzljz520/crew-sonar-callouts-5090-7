import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSession, applyTick, applyMoveMic, applyTide, applySettle,
  applySetHints, exportReplay, replayTrip, hash, validateScenario,
} from '../engine.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const act1 = JSON.parse(fs.readFileSync(path.join(here, '..', 'scenarios', 'act1.json'), 'utf8'));

function runToEnd(contract, overrides = {}) {
  const scenario = JSON.parse(JSON.stringify(act1));
  scenario.contract = contract;
  Object.assign(scenario, overrides);
  const s = createSession(scenario, 'test-trip');
  for (let t = 0; t < 25; t += 1) {
    if (s.finished) break;
    applyTick(s);
  }
  applyTide(s);
  applySettle(s);
  return s;
}

test('歌手按键稳定落到两条独唱槽', () => {
  const s = createSession(JSON.parse(JSON.stringify(act1)), 't');
  const slots = new Set(Object.values(snapshotSlots(s)));
  assert.equal(slots.size, 2);
  const again = createSession(JSON.parse(JSON.stringify(act1)), 't2');
  assert.deepEqual(snapshotSlots(s), snapshotSlots(again));
});

function snapshotSlots(s) {
  return Object.fromEntries(s.partitionOfSinger);
}

test('挪动副话筒会中断在途尾句并在重投后补收', () => {
  const s = runToEnd('availability');
  const misses = s.events.filter((e) => e.kind === 'tail_miss');
  assert.ok(misses.length >= 1);
  assert.equal(s.settlement.totals.missing, 0);
  assert.ok(s.settlement.totals.committed > s.settlement.totals.produced);
  assert.equal(s.settlement.verdict, 'pass');
});

test('粗纹片约定容忍重投重复，来历可证约定拒绝重复刻片', () => {
  const rough = runToEnd('availability');
  const traced = runToEnd('provenance');
  assert.equal(rough.settlement.verdict, 'pass');
  assert.equal(traced.settlement.verdict, 'fail');
  assert.ok(traced.settlement.totals.duplicateCommits >= 1);
  assert.ok(traced.settlement.reasons.some((r) => r.includes('重复')));
});

test('没有再平衡的安静航程在两种约定下都通过', () => {
  const quiet = JSON.parse(JSON.stringify(act1));
  quiet.script = quiet.script.filter((l) => !l.planMove);
  for (const contract of ['availability', 'provenance']) {
    const scenario = JSON.parse(JSON.stringify(quiet));
    scenario.contract = contract;
    const s = createSession(scenario, 'quiet');
    for (let t = 0; t < 25; t += 1) { if (s.finished) break; applyTick(s); }
    applySettle(s);
    assert.equal(s.settlement.verdict, 'pass', `${contract} 应通过`);
    assert.equal(s.settlement.totals.duplicateCommits, 0);
  }
});

test('换潮轮换主听筒且岸台分声部清点偏移', () => {
  const s = createSession(JSON.parse(JSON.stringify(act1)), 'tide');
  const before = s.partitions.map((p) => p.leader);
  applyTide(s);
  const after = s.partitions.map((p) => p.leader);
  assert.notDeepEqual(before, after);
  assert.ok(s.partitions.every((p) => p.leaderEpoch === 1));
  const row = s.reconciliations[0].rows[0];
  assert.ok(['leo', 'hwm', 'committedOffset'].every((k) => Number.isInteger(row[k])));
});

test('关闭辅助提示后声呐只显示硬通告，协作舱可核验', () => {
  const s = createSession(JSON.parse(JSON.stringify(act1)), 'hints');
  applySetHints(s, false);
  applyTick(s);
  const visible = s.events.filter((e) => e.visible);
  assert.ok(visible.every((e) => !e.hint));
  assert.ok(s.events.some((e) => e.hint && !e.visible));
  applySetHints(s, true);
  assert.ok(s.events.every((e) => e.visible));
});

test('动作回放逐字节复现结算与摘要', () => {
  const s = runToEnd('provenance');
  const recorded = exportReplay(s);
  const digest = hash(recorded);
  const re = replayTrip(recorded);
  assert.equal(hash(exportReplay(re)), digest);
  assert.deepEqual(re.settlement.totals, s.settlement.totals);
});

test('手动挪机与提示开关在第 0 潮刻也能完整回放', () => {
  const scenario = JSON.parse(JSON.stringify(act1));
  scenario.script = scenario.script.filter((l) => !l.planMove);
  const s = createSession(scenario, 'manual');
  applySetHints(s, false);
  applyMoveMic(s, 'M2', 0);
  for (let t = 0; t < 12; t += 1) applyTick(s);
  applySettle(s);
  const recorded = exportReplay(s);
  const re = replayTrip(recorded);
  assert.equal(hash(exportReplay(re)), hash(recorded));
  assert.equal(re.groupGeneration, s.groupGeneration);
  assert.equal(re.hintsEnabled, false);
  assert.deepEqual(re.settlement.totals, s.settlement.totals);
});

test('剧本校验：只许两条槽、两个反射副本、合法话筒角色', () => {
  const bad = JSON.parse(JSON.stringify(act1));
  bad.partitions = [{ id: 0, replicas: ['a', 'b'] }];
  assert.ok(validateScenario(bad).some((e) => e.includes('两条独唱槽')));
  const bad2 = JSON.parse(JSON.stringify(act1));
  bad2.mics[0].role = 'tertiary';
  assert.ok(validateScenario(bad2).length > 0);
  assert.equal(validateScenario(act1).length, 0);
});
