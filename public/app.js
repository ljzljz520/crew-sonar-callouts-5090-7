const $ = (sel) => document.querySelector(sel);

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.details ? `${data.error}\n- ${data.details.join('\n- ')}` : (data.error || `请求失败 ${res.status}`));
    err.data = data;
    throw err;
  }
  return data;
}

let current = null;
let scenarioCache = null;
let autoTimer = null;

const CONTRACT_LABEL = {
  availability: '粗纹片 · 至少一次',
  provenance: '来历片 · 来历可证',
};

/* ---------- 渲染 ---------- */

function render(s) {
  current = s;
  if (!s) return;
  $('#tripBadge').textContent = s.tripId;
  $('#tripBadge').className = `badge ${s.finished ? 'done' : 'live'}`;
  $('#tickBadge').textContent = `潮刻 ${s.tick}`;
  $('#genBadge').textContent = `消费组世代 ${s.groupGeneration}`;
  $('#hintToggle').checked = s.hintsEnabled;
  $('#contractSelect').value = s.contract;
  $('#settleBtn').disabled = s.finished;
  $('#tickBtn').disabled = s.finished;
  $('#tideBtn').disabled = s.finished;
  renderStage(s);
  renderSonar(s);
  renderCrew(s);
  renderReconcile(s);
}

function renderStage(s) {
  $('#singerLine').textContent = s.singers
    .map((x) => `${x.label} → 槽 ${s.partitionOfSinger[x.id]}`).join('　');
  s.partitions.forEach((p) => {
    const reef = $(`#reef${p.id}`);
    reef.innerHTML = `主听筒 <b>${p.leader}</b> · 反射 ${p.replicas.join('/')} · epoch ${p.leaderEpoch} · 高水位 ${p.hwm}/${p.leo}`;
    const box = $(`#records${p.id}`);
    box.innerHTML = '';
    p.records.forEach((r, offset) => {
      const div = document.createElement('div');
      div.className = `record ${offset >= p.hwm ? 'pending' : ''}`;
      div.innerHTML = `<span class="off">#${offset}</span>
        <span class="lyric" title="${r.lyric}">${r.singerLabel}·${r.seq} ${r.lyric}</span>
        ${r.ackTick !== null ? '<span class="ack">双礁确认</span>' : '<span class="tag">待反射</span>'}`;
      box.appendChild(div);
    });
  });

  document.querySelectorAll('.mic').forEach((n) => n.remove());
  const stage = $('#stage');
  s.mics.forEach((m) => {
    const node = document.createElement('div');
    node.className = `mic ${m.role}`;
    node.dataset.micId = m.id;
    const leftPct = m.assignedPartition === 0 ? 6 : 50;
    node.style.left = `${leftPct}%`;
    node.style.bottom = '34px';
    const work = s.inflight.find((f) => f.micId === m.id && f.status === 'processing');
    const uncertain = s.inflight.find((f) => f.micId === m.id && f.status === 'uncertain');
    let workLine = '空闲，可落针';
    let miss = false;
    if (work) {
      const phrase = s.partitions[work.partition].records[work.offset];
      workLine = `收句中 ${phrase ? phrase.lyric : ''}（${work.processingTicks}/${work.neededTicks}）——此时挪机位将漏尾句`;
      miss = true;
    } else if (uncertain) {
      workLine = '残纹待落针确认…';
    }
    node.innerHTML = `<div class="role">${m.role === 'primary' ? '主话筒（固定）' : '副话筒（可拖）'}</div>
      <div>${m.label}</div>
      <div class="gen">机位槽 ${m.assignedPartition} · 世代 ${m.generation}</div>
      <div class="work ${miss ? 'miss' : ''}">${workLine}</div>`;
    if (m.role === 'secondary') {
      node.draggable = true;
      node.addEventListener('dragstart', (e) => {
        node.classList.add('dragging');
        e.dataTransfer.setData('text/plain', m.id);
      });
      node.addEventListener('dragend', () => node.classList.remove('dragging'));
    }
    stage.appendChild(node);
  });

  document.querySelectorAll('.slot').forEach((slot) => {
    slot.ondragover = (e) => { e.preventDefault(); slot.classList.add('drag-over'); };
    slot.ondragleave = () => slot.classList.remove('drag-over');
    slot.ondrop = async (e) => {
      e.preventDefault();
      slot.classList.remove('drag-over');
      const micId = e.dataTransfer.getData('text/plain');
      const target = Number(slot.dataset.partition);
      try {
        const next = await api('/api/mic/move', { method: 'POST', body: { micId, targetPartition: target } });
        render(next);
      } catch (err) { alert(err.message); }
    };
  });
}

function renderSonar(s) {
  const box = $('#sonar');
  box.innerHTML = '';
  const events = s.events.filter((e) => e.visible).slice(-80).reverse();
  const hiddenCount = s.events.filter((e) => !e.visible).length;
  $('#sonarMeta').textContent = s.hintsEnabled
    ? `辅助提示开启 · 显示最近 ${events.length} 条`
    : `辅助提示已关闭 · ${hiddenCount} 条提示被过滤，仅硬通告可见`;
  events.forEach((e) => {
    const div = document.createElement('div');
    div.className = `event kind-${e.kind}`;
    div.innerHTML = `<span class="t">T${e.tick}</span>${e.text}${e.hint ? '<span class="tag">辅助</span>' : ''}`;
    box.appendChild(div);
  });
}

function renderCrew(s) {
  const rows = [];
  const totalProduced = s.partitions.reduce((n, p) => n + p.records.length, 0);
  const unique = s.committed.filter((c) => !c.duplicate).length;
  const waiting = s.inflight.length;
  const hintEvents = s.events.filter((e) => e.hint);
  const hidden = hintEvents.filter((e) => !e.visible).length;

  rows.push(checkRow('两位歌手都入录',
    totalProduced > 0 && unique >= totalProduced,
    `已刻 ${unique} / 共唱 ${totalProduced}`));
  rows.push(checkRow('每句来历可证（序号链 + 双礁确认 + 无重复）',
    s.contract === 'provenance'
      ? s.settlement?.verdict === 'pass'
      : null,
    s.contract === 'provenance'
      ? `重复刻片 ${s.committed.filter((c) => c.duplicate).length} · 待确认残纹 ${waiting}`
      : '当前为粗纹片约定，不要求来历可证'));
  rows.push(checkRow('尾句漏收与重投有留痕',
    s.events.some((e) => e.kind === 'tail_miss'),
    `tail_miss 事件 ${s.events.filter((e) => e.kind === 'tail_miss').length} 条`,
    true));
  rows.push(checkRow('真实歌位隐藏（只按槽/偏移编号）',
    s.partitions.every((p) => p.records.every((r) => r.id !== undefined)),
    '唱片行只含槽号、偏移、歌手序号，无物理礁位'));
  rows.push(checkRow('声呐辅助提示开关生效',
    s.hintsEnabled ? hidden === 0 : hidden > 0,
    s.hintsEnabled ? '提示全部可见' : `已过滤 ${hidden} 条辅助提示`));
  rows.push(checkRow('交片结算完成',
    Boolean(s.settlement),
    s.settlement ? `结论：${s.settlement.verdict === 'pass' ? '符合' : '不符合'}约定` : '尚未结算',
    true));

  $('#crewTable').innerHTML = rows.join('');

  const vb = $('#verdictBox');
  if (s.settlement) {
    vb.innerHTML = `<div class="verdict ${s.settlement.verdict}">
      <b>${s.settlement.verdict === 'pass' ? '交片通过' : '交片退回'}</b>
      （${CONTRACT_LABEL[s.contract]}）<br>
      <span class="muted">${s.settlement.reasons.join('；')}</span>
    </div>`;
  } else {
    vb.innerHTML = '<div class="muted">本趟船尚未交片结算。</div>';
  }

  const micName = Object.fromEntries(s.mics.map((m) => [m.id, m.label]));
  $('#committedTable').innerHTML = s.committed.length
    ? s.committed.map((c) => `<tr>
        <td>${micName[c.micId] || c.micId}</td>
        <td class="num">槽${c.partition} / #${c.offset}</td>
        <td>${c.singerId}·第${c.seq}句</td>
        <td>${c.lyric}</td>
        <td>${c.duplicate ? '<span class="check-bad">幂等去重</span>' : c.uncertain ? '残纹补刻' : '正常刻片'}</td>
      </tr>`).join('')
    : '<tr><td colspan="5" class="muted">还没有刻进唱片的回句。</td></tr>';
}

function checkRow(name, pass, evidence, neutralOk = false) {
  let cls, icon;
  if (pass === null) { cls = 'check-wait'; icon = '— 不适用'; }
  else if (pass) { cls = 'check-ok'; icon = '✓ 通过'; }
  else { cls = neutralOk ? 'check-wait' : 'check-bad'; icon = neutralOk ? '待发生' : '✗ 未达'; }
  return `<tr><td>${name}</td><td class="${cls}">${icon}</td><td class="muted">${evidence}</td></tr>`;
}

function renderReconcile(s) {
  const box = $('#reconcileBox');
  if (!s.reconciliations.length) {
    box.innerHTML = '<div class="muted">还没换过潮。点「换潮（转听筒）」或交片结算后，岸台在此分声部清点。</div>';
    return;
  }
  const latest = s.reconciliations[s.reconciliations.length - 1];
  box.innerHTML = `<p class="muted">最近一次清点：T${latest.atTick}（第 ${latest.rotation} 次换潮）</p>
    <table><thead><tr>
      <th>独唱槽</th><th>主听筒/epoch</th><th>LEO</th><th>高水位</th><th>已提交偏移</th><th>未收尾句</th>
    </tr></thead><tbody>
    ${latest.rows.map((r) => `<tr>
      <td>槽 ${r.partition}</td>
      <td>${r.leader} / ${r.leaderEpoch}</td>
      <td class="num">${r.leo}</td>
      <td class="num">${r.hwm}</td>
      <td class="num">${r.committedOffset}</td>
      <td>${r.tailPhrases.length ? r.tailPhrases.map((t) => t ? `#${t.offset}《${t.lyric}》` : '').join('，') : '<span class="check-ok">无</span>'}
        ${r.uncertainOffsets.length ? `<br><span class="check-wait">残纹偏移：${r.uncertainOffsets.join(', ')}</span>` : ''}
      </td>
    </tr>`).join('')}
    </tbody></table>
    ${s.settlement ? `<h2 style="margin-top:16px">结算总量</h2><table><tbody>
      ${Object.entries(s.settlement.totals).map(([k, v]) => `<tr><td>${k}</td><td class="num">${v}</td></tr>`).join('')}
    </tbody></table>` : ''}`;
}

/* ---------- 操作 ---------- */

async function refreshState() {
  const s = await api('/api/state');
  render(s.state === null ? null : s);
}

$('#newTripBtn').onclick = async () => {
  stopAuto();
  try {
    const s = await api('/api/trip', { method: 'POST', body: {} });
    render(s);
  } catch (err) { alert(err.message); }
};

$('#tickBtn').onclick = async () => {
  try { render(await api('/api/tick', { method: 'POST' })); }
  catch (err) { alert(err.message); }
};

$('#autoBtn').onclick = () => {
  if (autoTimer) return stopAuto();
  $('#autoBtn').textContent = '暂停自动';
  autoTimer = setInterval(async () => {
    if (!current || current.finished) return stopAuto();
    try {
      const s = await api('/api/tick', { method: 'POST' });
      render(s);
      const covered = s.partitions.map((p) => {
        const mic = s.mics.find((m) => m.assignedPartition === p.id);
        if (!mic) return false;
        const consumed = s.committed
          .filter((c) => c.micId === mic.id && c.partition === p.id)
          .reduce((max, c) => Math.max(max, c.offset + 1), 0);
        return consumed >= p.hwm && p.hwm >= p.records.length;
      });
      const drained = covered.every(Boolean) && s.inflight.length === 0 && s.tick > 8;
      if (s.finished || drained) stopAuto();
    } catch (e) { stopAuto(); alert(e.message); }
  }, 700);
};

function stopAuto() {
  if (autoTimer) clearInterval(autoTimer);
  autoTimer = null;
  $('#autoBtn').textContent = '自动播完';
}

$('#tideBtn').onclick = async () => {
  try { render(await api('/api/tide', { method: 'POST' })); }
  catch (err) { alert(err.message); }
};

$('#settleBtn').onclick = async () => {
  stopAuto();
  try {
    const s = await api('/api/settle', { method: 'POST' });
    render(s);
    if (s.audit) alert(`交片完成，对照件已落盘：${s.audit.file}\n摘要：${s.audit.digest.slice(0, 18)}…`);
    loadAudits();
  } catch (err) { alert(err.message); }
};

$('#hintToggle').onchange = async (e) => {
  try { render(await api('/api/hints', { method: 'POST', body: { enabled: e.target.checked } })); }
  catch (err) { alert(err.message); }
};

$('#contractSelect').onchange = () => {
  if (current && !current.finished) {
    $('#contractSelect').value = current.contract;
    alert('交片约定在开船时锁定；请保存剧本后开新一趟船。');
  }
};

/* ---------- 标签页 ---------- */
document.querySelectorAll('.tabs button').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tabview').forEach((v) =>
      v.classList.toggle('active', v.id === `tab-${btn.dataset.tab}`));
    if (btn.dataset.tab === 'editor') loadScenario();
    if (btn.dataset.tab === 'audit') loadAudits();
  };
});

/* ---------- 剧本编辑 ---------- */

async function loadScenario() {
  scenarioCache = await api('/api/scenario');
  $('#scenarioEditor').value = JSON.stringify(scenarioCache, null, 2);
  $('#scenarioError').textContent = '';
  $('#scenarioMsg').textContent = '';
}

$('#reloadScenarioBtn').onclick = loadScenario;

$('#saveScenarioBtn').onclick = async () => {
  let parsed;
  try { parsed = JSON.parse($('#scenarioEditor').value); }
  catch (e) { $('#scenarioError').textContent = `JSON 语法错误：${e.message}`; return; }
  try {
    const r = await api('/api/scenario', { method: 'PUT', body: parsed });
    $('#scenarioError').textContent = '';
    $('#scenarioMsg').textContent = `已保存 · 剧本 SHA-256 ${r.scenarioSha256.slice(0, 18)}…，开新船即生效`;
  } catch (err) {
    $('#scenarioError').textContent = err.message;
  }
};

/* ---------- 对照件 ---------- */

async function loadAudits() {
  const r = await api('/api/audit');
  const box = $('#auditList');
  if (!r.audits.length) {
    box.innerHTML = '<div class="muted">尚无交片记录。完成一趟船并交片结算后，这里出现可复核的对照件。</div>';
    return;
  }
  box.innerHTML = r.audits.map((a) => `<div class="audit-item">
    <div class="row">
      <b>${a.tripId}</b>
      <span class="pill ${a.verdict || ''}">${a.verdict === 'pass' ? '通过' : a.verdict === 'fail' ? '退回' : '未结算'}</span>
    </div>
    <div class="muted">${a.act} · ${CONTRACT_LABEL[a.contract] || a.contract} · ${a.createdAt}</div>
    <div class="hash">摘要 ${a.digest}</div>
    <div class="row" style="margin-top:6px">
      <button data-verify="${a.tripId}">回放复核这趟船</button>
      <a href="/api/audit/${a.file}" target="_blank"><button type="button">查看原件</button></a>
    </div>
  </div>`).join('');
  box.querySelectorAll('[data-verify]').forEach((btn) => {
    btn.onclick = async () => {
      const r2 = await api('/api/audit/verify', { method: 'POST', body: { tripId: btn.dataset.verify } });
      const item = (ok) => `<li class="${ok ? 'check-ok' : 'check-bad'}">${ok ? '✓' : '✗'}`;
      $('#auditVerify').innerHTML = `<div class="audit-item">
        <b>复核结果 · ${r2.tripId}</b>
        <ul style="padding-left:18px;line-height:1.8">
          ${item(r2.digestOk)} 对照件自身摘要完整（digestOk）</li>
          ${item(r2.replayOk)} 按记录动作回放，结算摘要逐字节一致（replayOk）</li>
          ${item(r2.scenarioMatchesStored)} 当前第一幕与该趟船所用材料哈希一致</li>
        </ul>
        <div class="muted">回放结算：${r2.replayVerdict} · 总量 ${JSON.stringify(r2.replayTotals)}</div>
        <div class="hash">材料哈希（存）${r2.storedScenarioSha256}<br>材料哈希（今）${r2.currentScenarioSha256}</div>
        <div class="muted">${r2.materialsNote}</div>
      </div>`;
    };
  });
}

$('#refreshAuditBtn').onclick = loadAudits;

/* ---------- 启动 ---------- */
loadScenario();
refreshState();
