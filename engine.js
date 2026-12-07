import crypto from 'node:crypto';

export const CONTRACTS = {
  availability: 'availability',
  provenance: 'provenance',
};

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function hash(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function validateScenario(scenario) {
  const errors = [];
  if (!scenario || typeof scenario !== 'object') return ['剧本必须是对象'];
  if (!scenario.act || typeof scenario.act.act !== 'string') errors.push('act.act 缺失');
  if (!Array.isArray(scenario.singers) || scenario.singers.length === 0) errors.push('至少需要一位歌手');
  if (!Array.isArray(scenario.partitions) || scenario.partitions.length !== 2) {
    errors.push('本岛只开两条独唱槽（partitions 必须是 2 项）');
  }
  if (scenario.partitions) {
    scenario.partitions.forEach((p, i) => {
      if (!p || p.id !== i) errors.push(`分区 ${i} 的 id 应为 ${i}`);
      if (!p || !Array.isArray(p.replicas) || p.replicas.length !== 2) {
        errors.push(`分区 ${i} 的礁壁必须给出两个反射副本`);
      }
    });
  }
  if (!CONTRACTS[scenario.contract]) errors.push('交片约定必须是 availability 或 provenance');
  if (!Array.isArray(scenario.script)) errors.push('script 必须是数组');
  const singerIds = new Set((scenario.singers || []).map((s) => s && s.id));
  if (scenario.script) {
    scenario.script.forEach((line, i) => {
      if (!line || !Number.isInteger(line.at) || line.at < 0) {
        errors.push(`剧本第 ${i + 1} 句的 at 必须是非负整数`);
        return;
      }
      if (line.singerId !== undefined) {
        if (!singerIds.has(line.singerId)) errors.push(`剧本第 ${i + 1} 句的歌手不存在`);
        if (!line.lyric || typeof line.lyric !== 'string') errors.push(`剧本第 ${i + 1} 句缺少唱词`);
      }
      if (line.planMove !== undefined) {
        const parts = String(line.planMove).split(':');
        if (!['primary', 'secondary'].includes(parts[0]) || !['0', '1'].includes(parts[1])) {
          errors.push(`剧本第 ${i + 1} 句的 planMove 形如 secondary:0 / primary:1`);
        }
      }
    });
  }
  if (!Array.isArray(scenario.mics) || scenario.mics.length !== 2) errors.push('船上要有主、副两枚话筒');
  if (scenario.mics) {
    const roles = new Set(scenario.mics.map((m) => m && m.role));
    if (!roles.has('primary') || !roles.has('secondary')) errors.push('话筒角色必须包含 primary 与 secondary');
    scenario.mics.forEach((m, i) => {
      if (!m || !Number.isInteger(m.assignedPartition) || m.assignedPartition < 0 || m.assignedPartition > 1) {
        errors.push(`话筒 ${i} 的 assignedPartition 只能是 0 或 1`);
      }
    });
  }
  return errors;
}

export function createSession(scenario, tripId) {
  const errors = validateScenario(scenario);
  if (errors.length) {
    const err = new Error(`剧本不合格：\n- ${errors.join('\n- ')}`);
    err.validationErrors = errors;
    throw err;
  }
  const partitions = scenario.partitions.map((p, index) => ({
    id: index,
    leader: p.replicas[0],
    replicas: p.replicas.slice(),
    followerLag: p.followerLag ?? 1,
    records: [],
    hwm: 0,
    leaderEpoch: 0,
  }));
  const partitionOfSinger = new Map();
  scenario.singers.forEach((s) => {
    partitionOfSinger.set(s.id, hash(`singer:${s.id}`).charCodeAt(0) % 2);
  });
  const mics = scenario.mics.map((m) => ({
    id: m.id,
    role: m.role,
    label: m.label,
    assignedPartition: m.assignedPartition,
    generation: 0,
  }));
  return {
    tripId,
    act: {
      ...scenario.act,
      _script: scenario.script,
      _singers: scenario.singers,
      _partitions: scenario.partitions,
      _mics: scenario.mics,
      _hintsEnabled: scenario.hintsEnabled !== false,
    },
    contract: scenario.contract,
    singers: scenario.singers.map((s) => ({ ...s })),
    partitions,
    partitionOfSinger,
    mics,
    groupGeneration: 0,
    positions: new Map(),
    abortedOffsets: new Map(),
    tick: 0,
    nextPhraseId: 1,
    seqBySinger: new Map(),
    seenPhraseIds: new Set(),
    inflight: [],
    committed: [],
    events: [],
    hintsEnabled: scenario.hintsEnabled !== false,
    actions: [],
    tidalRotations: 0,
    reconciliations: [],
    settlement: null,
    finished: false,
    digest: null,
  };
}

function announce(state, kind, text, hint = false, detail = {}) {
  const ev = { id: state.events.length + 1, tick: state.tick, kind, text, hint, detail };
  state.events.push(ev);
  if (hint && !state.hintsEnabled) ev.visible = false;
  else ev.visible = true;
  return ev;
}

function partitioner(state, singerId) {
  return state.partitionOfSinger.get(singerId);
}

function appendPhrase(state, singerId, lyric, source) {
  const singer = state.singers.find((s) => s.id === singerId);
  const partitionId = partitioner(state, singerId);
  const part = state.partitions[partitionId];
  const seq = (state.seqBySinger.get(singerId) || 0) + 1;
  state.seqBySinger.set(singerId, seq);
  const phrase = {
    id: state.nextPhraseId++,
    singerId,
    singerLabel: singer.label,
    seq,
    lyric,
    partition: partitionId,
    bornTick: state.tick,
    ackTick: null,
  };
  part.records.push(phrase);
  announce(
    state,
    'produce',
    `${singer.label} 在 ${state.tick} 潮刻对独唱槽 ${partitionId} 唱出第 ${seq} 句《${lyric}》`,
    true,
    { phraseId: phrase.id, partition: partitionId, source }
  );
  return phrase;
}

function flushUncertain(state) {
  const pending = state.inflight.filter((f) => f.status === 'uncertain');
  for (const f of pending) {
    const part = state.partitions[f.partition];
    const phrase = part.records[f.offset];
    const record = {
      micId: f.micId,
      partition: f.partition,
      offset: f.offset,
      phraseId: phrase.id,
      singerId: phrase.singerId,
      seq: phrase.seq,
      lyric: phrase.lyric,
      committedTick: state.tick,
      generation: f.generation,
      uncertain: true,
      duplicate: false,
    };
    state.committed.push(record);
    const key = positionKey(f.micId, f.partition);
    state.positions.set(key, f.offset + 1);
    state.abortedOffsets.get(key)?.delete(f.offset);
    state.inflight = state.inflight.filter((x) => x !== f);
    announce(
      state,
      'confirm',
      `${state.mics.find((m) => m.id === f.micId).label} 落针确认残纹：句 ${phrase.id}《${phrase.lyric}》正式刻入粗纹片`,
      false,
      { micId: f.micId, phraseId: phrase.id, offset: f.offset }
    );
  }
}

function positionKey(micId, partitionId) {
  return `${micId}:${partitionId}`;
}

function pollForMic(state, mic) {
  const part = state.partitions[mic.assignedPartition];
  const key = positionKey(mic.id, part.id);
  const position = state.positions.get(key) || 0;
  if (position >= part.hwm) return null;
  const phrase = part.records[position];
  if (!phrase) return null;
  const flight = {
    micId: mic.id,
    partition: part.id,
    offset: position,
    phraseId: phrase.id,
    startedTick: state.tick,
    processingTicks: 0,
    neededTicks: 2,
    generation: state.groupGeneration,
    status: 'processing',
  };
  state.inflight.push(flight);
  announce(
    state,
    'poll',
    `${mic.label} 对准槽 ${part.id} 偏移 ${position}，落针试听话句 ${phrase.id}《${phrase.lyric}》`,
    false,
    { micId: mic.id, offset: position, phraseId: phrase.id }
  );
  return flight;
}

function abortInflight(state, reason, moveDetail) {
  const changed = [];
  state.inflight.forEach((f) => {
    if (f.status === 'processing') {
      f.status = 'aborted';
      changed.push(f);
      const key = positionKey(f.micId, f.partition);
      const set = state.abortedOffsets.get(key) || new Set();
      set.add(f.offset);
      state.abortedOffsets.set(key, set);
      state.positions.set(key, Math.min(state.positions.get(key) || 0, f.offset));
      const phrase = state.partitions[f.partition].records[f.offset];
      announce(
        state,
        'tail_miss',
        `机位变动（${reason}），${phrase ? `尾句《${phrase.lyric}》` : `偏移 ${f.offset} 的尾句`}未及唱完即漏收，将由礁壁重投`,
        true,
        { micId: f.micId, offset: f.offset, phraseId: f.phraseId, ...moveDetail }
      );
    }
  });
  state.inflight = state.inflight.filter((f) => f.status === 'processing');
  return changed;
}

function commitFlight(state, f) {
  const part = state.partitions[f.partition];
  const phrase = part.records[f.offset];
  const duplicate = state.contract === CONTRACTS.provenance && state.seenPhraseIds.has(phrase.id);
  const record = {
    micId: f.micId,
    partition: f.partition,
    offset: f.offset,
    phraseId: phrase.id,
    singerId: phrase.singerId,
    seq: phrase.seq,
    lyric: phrase.lyric,
    committedTick: state.tick,
    generation: f.generation,
    uncertain: false,
    duplicate,
  };
  if (state.contract === CONTRACTS.provenance) state.seenPhraseIds.add(phrase.id);
  state.committed.push(record);
  const key = positionKey(f.micId, f.partition);
  state.positions.set(key, f.offset + 1);
  state.abortedOffsets.get(key)?.delete(f.offset);
  state.inflight = state.inflight.filter((x) => x !== f);
  announce(
    state,
    'commit',
    `${state.mics.find((m) => m.id === f.micId).label} 刻片入库：槽 ${f.partition} 偏移 ${f.offset} 句 ${phrase.id}《${phrase.lyric}》${duplicate ? '（幂等去重，不重复计数）' : ''}`,
    false,
    { phraseId: phrase.id, offset: f.offset, duplicate }
  );
}

function advanceReplication(state) {
  state.partitions.forEach((part) => {
    const oldHwm = part.hwm;
    part.hwm = Math.min(part.records.length, part.hwm + part.followerLag);
    if (part.hwm > oldHwm) {
      announce(
        state,
        'hwm',
        `槽 ${part.id} 反射副本追平到高水位 ${part.hwm}（礁壁延迟 ${part.followerLag} 潮刻）`,
        true,
        { partition: part.id, hwm: part.hwm }
      );
    }
    if (part.records.length && part.hwm === part.records.length) {
      const pending = part.records.filter((r) => r.ackTick === null);
      pending.forEach((r) => { r.ackTick = state.tick; });
      if (pending.length) {
        announce(
          state,
          'acks',
          `槽 ${part.id} 两处礁壁都已收稳 ${pending.map((r) => `句${r.id}`).join('、')}，来历可证`,
          true,
          { partition: part.id, phraseIds: pending.map((r) => r.id) }
        );
      }
    }
  });
}

function tickProduce(state) {
  const lines = state.actions
    .filter((a) => a.type === 'produce' && a.at === state.tick)
    .map((a) => a.payload);
  const scriptLines = (state.act._script || []).filter((l) => l.at === state.tick);
  for (const line of scriptLines) {
    if (line.singerId) appendPhrase(state, line.singerId, line.lyric, 'script');
  }
  for (const line of lines) {
    appendPhrase(state, line.singerId, line.lyric, 'manual');
  }
}

function runPlannedMoves(state) {
  const planned = (state.act._script || []).filter((l) => l.at === state.tick && l.planMove);
  planned.forEach((l) => {
    const [role, targetText] = String(l.planMove).split(':');
    const mic = state.mics.find((m) => m.role === role);
    if (mic) applyMoveMic(state, mic.id, Number(targetText), true);
  });
}

export function applyTick(state) {
  if (state.finished) throw new Error('本趟船已交片结算，不能再走潮刻');
  state.tick += 1;
  tickProduce(state);
  advanceReplication(state);

  for (const mic of state.mics) {
    const busy = state.inflight.some((f) => f.micId === mic.id && f.status === 'processing');
    if (!busy) {
      flushUncertain(state);
      pollForMic(state, mic);
    }
  }
  for (const f of state.inflight.filter((x) => x.status === 'processing')) {
    f.processingTicks += 1;
    if (f.processingTicks >= f.neededTicks) {
      if (state.contract === CONTRACTS.availability) {
        f.status = 'uncertain';
        const phrase = state.partitions[f.partition].records[f.offset];
        announce(
          state,
          'uncertain',
          `${state.mics.find((m) => m.id === f.micId).label} 已收稳句 ${phrase.id}《${phrase.lyric}》，粗纹片先留残纹待落针确认`,
          false,
          { micId: f.micId, phraseId: phrase.id, offset: f.offset }
        );
      } else {
        commitFlight(state, f);
      }
    }
  }
  runPlannedMoves(state);
  return snapshot(state);
}

export function applyMoveMic(state, micId, targetPartition, planned = false) {
  const mic = state.mics.find((m) => m.id === micId);
  if (!mic) throw new Error('没有这枚话筒');
  if (!Number.isInteger(targetPartition) || targetPartition < 0 || targetPartition >= state.partitions.length) {
    throw new Error('机位只能落在两条独唱槽上（0 或 1）');
  }
  const aborted = abortInflight(state, planned ? '剧本调度' : '录音师挪动副话筒', {
    micId, from: mic.assignedPartition, to: targetPartition,
  });
  state.groupGeneration += 1;
  mic.generation = state.groupGeneration;
  const old = mic.assignedPartition;
  mic.assignedPartition = targetPartition;
  // 计划内挪机不进动作日志：回放时由剧本 script.planMove 经 runPlannedMoves 重新驱动
  if (!planned) {
    state.actions.push({ type: 'moveMic', at: state.tick, payload: { micId, targetPartition } });
  }
  announce(
    state,
    'rebalance',
    `消费组进入第 ${state.groupGeneration} 世代：${mic.label} 机位 ${old} → ${targetPartition}${aborted.length ? `，漏收 ${aborted.length} 条在途尾句` : ''}`,
    true,
    { micId, from: old, to: targetPartition, generation: state.groupGeneration, aborted: aborted.length }
  );
  return snapshot(state);
}

function reconcilePartition(state, part) {
  const mic = state.mics.find((m) => m.assignedPartition === part.id);
  const committedOffsets = state.committed
    .filter((c) => c.partition === part.id)
    .map((c) => c.offset);
  const uncertainOffsets = state.inflight
    .filter((f) => f.partition === part.id && f.status === 'uncertain')
    .map((f) => f.offset);
  const maxCommitted = committedOffsets.length ? Math.max(...committedOffsets) + 1 : 0;
  const uncommitted = [];
  for (let off = maxCommitted; off < part.hwm; off += 1) uncommitted.push(off);
  return {
    partition: part.id,
    leader: part.leader,
    leaderEpoch: part.leaderEpoch,
    leo: part.records.length,
    hwm: part.hwm,
    micId: mic ? mic.id : null,
    micLabel: mic ? mic.label : '无机位',
    committedOffset: maxCommitted,
    uncertainOffsets,
    uncommittedOffsets: uncommitted,
    tailPhrases: uncommitted.map((off) => {
      const r = part.records[off];
      return r ? { offset: off, phraseId: r.id, lyric: r.lyric, singer: r.singerLabel } : null;
    }),
  };
}

export function applyTide(state) {
  if (state.finished) throw new Error('本趟船已交片结算，不能再换潮');
  state.tidalRotations += 1;
  state.partitions.forEach((part) => {
    const [a, b] = part.replicas;
    part.replicas = [b, a];
    part.leader = b;
    part.leaderEpoch += 1;
    announce(
      state,
      'leader_switch',
      `换潮：录音师转动岸侧听筒，槽 ${part.id} 主听筒切到 ${part.leader}，leader epoch → ${part.leaderEpoch}；真实歌位仍只按偏移编号`,
      true,
      { partition: part.id, leader: part.leader, epoch: part.leaderEpoch }
    );
  });
  advanceReplication(state);
  const rows = state.partitions.map((p) => reconcilePartition(state, p));
  state.reconciliations.push({ atTick: state.tick, rotation: state.tidalRotations, rows });
  announce(state, 'reconcile', `岸台第 ${state.tidalRotations} 次分声部清点完成`, false, { rows });
  if (!state.actions.some((a) => a.type === 'tide' && a.at === state.tick)) {
    state.actions.push({ type: 'tide', at: state.tick, payload: { rotation: state.tidalRotations } });
  }
  return snapshot(state);
}

export function applySettle(state) {
  if (state.finished) return snapshot(state);
  const rows = state.partitions.map((p) => reconcilePartition(state, p));
  state.reconciliations.push({ atTick: state.tick, rotation: state.tidalRotations, rows });

  const producedPhrases = state.partitions.flatMap((p) => p.records);
  const allAcked = producedPhrases.every((r) => r.ackTick !== null);
  const uniqueCommitted = state.committed.filter((c) => !c.duplicate);
  const duplicateCommits = state.committed.filter((c) => c.duplicate);
  const uncertain = state.inflight.filter((f) => f.status === 'uncertain');
  const uncertainPhraseIds = new Set(uncertain.map((f) => state.partitions[f.partition].records[f.offset].id));
  const recordedPhraseIds = new Set(uniqueCommitted.map((c) => c.phraseId));
  uncertainPhraseIds.forEach((id) => recordedPhraseIds.add(id));
  const missing = producedPhrases.filter((r) => !recordedPhraseIds.has(r.id));

  const provenanceOk = [];
  state.singers.forEach((s) => {
    const produced = producedPhrases.filter((r) => r.singerId === s.id).sort((a, b) => a.seq - b.seq);
    const recorded = uniqueCommitted
      .filter((c) => c.singerId === s.id)
      .sort((a, b) => a.seq - b.seq);
    const seqMatch = produced.length === recorded.length &&
      produced.every((r, i) => r.seq === recorded[i].seq && r.id === recorded[i].phraseId);
    provenanceOk.push({
      singerId: s.id,
      singerLabel: s.label,
      produced: produced.length,
      recorded: recorded.length,
      seqChained: seqMatch,
    });
  });

  let verdict;
  let reasons = [];
  if (state.contract === CONTRACTS.availability) {
    const pass = missing.length === 0;
    verdict = pass ? 'pass' : 'fail';
    reasons = pass
      ? ['两位歌手的句子都已入录（允许粗纹残纹与重投重复）']
      : [`仍有 ${missing.length} 句未入录`];
    if (uncertain.length) reasons.push(`粗纹片留存 ${uncertain.length} 条残纹（至少一次语义可容忍）`);
  } else {
    const noDup = duplicateCommits.length === 0 && uncertain.length === 0;
    const chainOk = provenanceOk.every((p) => p.seqChained);
    const pass = missing.length === 0 && noDup && chainOk && allAcked;
    verdict = pass ? 'pass' : 'fail';
    if (missing.length) reasons.push(`有 ${missing.length} 句来历断档未入录`);
    if (!noDup) reasons.push(`存在重复/残纹刻片 ${duplicateCommits.length + uncertain.length} 条，违背每句唯一`);
    if (!chainOk) reasons.push('歌手序号链对不上，无法逐句证来历');
    if (!allAcked) reasons.push('尚有句子未得到两处礁壁共同确认');
    if (pass) reasons.push('每句均带歌手序号、双副本确认且无重复刻片');
  }

  state.settlement = {
    atTick: state.tick,
    contract: state.contract,
    rows,
    totals: {
      produced: producedPhrases.length,
      committed: state.committed.length,
      uniqueCommitted: uniqueCommitted.length,
      duplicateCommits: duplicateCommits.length,
      uncertain: uncertain.length,
      missing: missing.length,
      tailMisses: state.events.filter((e) => e.kind === 'tail_miss').length,
      leaderSwitches: state.tidalRotations,
    },
    provenance: provenanceOk,
    verdict,
    reasons,
  };
  state.finished = true;
  state.actions.push({ type: 'settle', at: state.tick, payload: {} });
  announce(
    state,
    'settle',
    `交片结算：${verdict === 'pass' ? '符合交片约定' : '不符合交片约定'}（${state.contract === CONTRACTS.availability ? '偏重双人入录' : '要求每句来历可证'}）`,
    false,
    state.settlement
  );
  state.digest = hash(exportReplay(state));
  return snapshot(state);
}

export function applySetHints(state, enabled) {
  state.hintsEnabled = Boolean(enabled);
  state.events.forEach((e) => {
    e.visible = e.hint ? state.hintsEnabled : true;
  });
  state.actions.push({ type: 'setHints', at: state.tick, payload: { enabled: state.hintsEnabled } });
  announce(state, 'hint_toggle', `声呐辅助提示已${state.hintsEnabled ? '开启' : '关闭'}`, false, { enabled: state.hintsEnabled });
  return snapshot(state);
}

export function exportReplay(state) {
  return {
    tripId: state.tripId,
    act: state.act,
    contract: state.contract,
    script: state.act._script,
    actions: state.actions,
    finalTick: state.tick,
  };
}

function scenarioFromReplay(recorded) {
  return {
    act: recorded.act,
    contract: recorded.contract,
    singers: recorded.act._singers,
    partitions: recorded.act._partitions,
    mics: recorded.act._mics,
    script: recorded.script,
    hintsEnabled: recorded.act._hintsEnabled,
  };
}

export function replayTrip(recorded) {
  const scenario = scenarioFromReplay(recorded);
  const re = createSession(scenario, recorded.tripId);
  const ticks = recorded.finalTick || 0;
  for (const a of recorded.actions.filter((x) => x.at === 0)) {
    if (a.type === 'setHints') applySetHints(re, a.payload.enabled);
    if (a.type === 'moveMic') applyMoveMic(re, a.payload.micId, a.payload.targetPartition);
  }
  re.actions = recorded.actions.filter((a) => a.at === 0).map((a) => ({ ...a }));
  for (let t = 1; t <= ticks; t += 1) {
    re.tick = t;
    const atTick = recorded.actions.filter((a) => a.at === t);
    const pre = atTick.filter((a) => a.type === 'moveMic' || a.type === 'setHints');
    for (const a of pre) {
      if (a.type === 'moveMic') applyMoveMic(re, a.payload.micId, a.payload.targetPartition);
      if (a.type === 'setHints') applySetHints(re, a.payload.enabled);
    }
    re.tick = t - 1;
    applyTick(re);
    re.tick = t;
    const post = atTick.filter((a) => a.type === 'tide' || a.type === 'settle');
    for (const a of post) {
      if (a.type === 'tide') applyTide(re);
      if (a.type === 'settle') applySettle(re);
    }
  }
  return re;
}

function publicPartitions(state) {
  return state.partitions.map((p) => ({
    id: p.id,
    leader: p.leader,
    replicas: p.replicas,
    leaderEpoch: p.leaderEpoch,
    leo: p.records.length,
    hwm: p.hwm,
    followerLag: p.followerLag,
    records: p.records.map((r) => ({
      id: r.id, singerId: r.singerId, singerLabel: r.singerLabel, seq: r.seq,
      lyric: r.lyric, bornTick: r.bornTick, ackTick: r.ackTick,
    })),
  }));
}

export function snapshot(state) {
  return {
    tripId: state.tripId,
    act: state.act,
    contract: state.contract,
    hintsEnabled: state.hintsEnabled,
    tick: state.tick,
    finished: state.finished,
    groupGeneration: state.groupGeneration,
    tidalRotations: state.tidalRotations,
    singers: state.singers,
    partitionOfSinger: Object.fromEntries(state.partitionOfSinger),
    partitions: publicPartitions(state),
    mics: state.mics.map((m) => ({ ...m })),
    inflight: state.inflight.map((f) => ({ ...f })),
    committed: state.committed.map((c) => ({ ...c })),
    events: state.events.map((e) => ({ ...e, visible: e.hint ? state.hintsEnabled : true })),
    reconciliations: state.reconciliations,
    settlement: state.settlement,
    digest: state.digest,
  };
}
