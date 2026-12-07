import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createSession, applyTick, applyMoveMic, applyTide, applySettle,
  applySetHints, snapshot, exportReplay, replayTrip, hash, validateScenario,
} from './engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const SCENARIO_DIR = path.join(__dirname, 'scenarios');
const AUDIT_DIR = path.join(__dirname, 'audit');
const PORT = Number(process.env.PORT || 4173);

fs.mkdirSync(AUDIT_DIR, { recursive: true });

let state = null;

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) reject(new Error('请求体过大'));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

function requireSession(res) {
  if (!state) {
    json(res, 409, { error: '还没有开船：请先从第一幕开新一趟船' });
    return null;
  }
  return state;
}

function newTripId() {
  return `trip-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
}

function writeAuditManifest(s, scenario) {
  const replay = exportReplay(s);
  const digest = hash(replay);
  const manifest = {
    manifestVersion: 1,
    tripId: s.tripId,
    createdAt: new Date().toISOString(),
    act: s.act.act,
    contract: s.contract,
    scenarioFile: 'scenarios/act1.json',
    scenarioSha256: hash(scenario),
    finalTick: s.tick,
    totals: s.settlement ? s.settlement.totals : null,
    verdict: s.settlement ? s.settlement.verdict : null,
    actionCount: s.actions.length,
    replay,
    digest,
  };
  const file = path.join(AUDIT_DIR, `${s.tripId}.json`);
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  return { file: path.relative(__dirname, file), digest, manifest };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const route = `${req.method} ${url.pathname}`;
  try {
    if (route === 'GET /api/state') {
      return json(res, 200, state ? snapshot(state) : { state: null });
    }

    if (route === 'GET /api/scenario') {
      const scenario = JSON.parse(fs.readFileSync(path.join(SCENARIO_DIR, 'act1.json'), 'utf8'));
      return json(res, 200, scenario);
    }

    if (route === 'PUT /api/scenario') {
      const body = await readBody(req);
      const errors = validateScenario(body);
      if (errors.length) return json(res, 400, { error: '剧本不合格', details: errors });
      fs.writeFileSync(path.join(SCENARIO_DIR, 'act1.json'), JSON.stringify(body, null, 2));
      return json(res, 200, { ok: true, scenarioSha256: hash(body) });
    }

    if (route === 'POST /api/trip') {
      const body = await readBody(req);
      const scenario = body && body.scenario
        ? body.scenario
        : JSON.parse(fs.readFileSync(path.join(SCENARIO_DIR, 'act1.json'), 'utf8'));
      const errors = validateScenario(scenario);
      if (errors.length) return json(res, 400, { error: '剧本不合格', details: errors });
      state = createSession(scenario, newTripId());
      return json(res, 201, snapshot(state));
    }

    if (route === 'POST /api/tick') {
      const s = requireSession(res);
      if (!s) return;
      return json(res, 200, applyTick(s));
    }

    if (route === 'POST /api/mic/move') {
      const s = requireSession(res);
      if (!s) return;
      const body = await readBody(req);
      return json(res, 200, applyMoveMic(s, body.micId, Number(body.targetPartition)));
    }

    if (route === 'POST /api/tide') {
      const s = requireSession(res);
      if (!s) return;
      return json(res, 200, applyTide(s));
    }

    if (route === 'POST /api/hints') {
      const s = requireSession(res);
      if (!s) return;
      const body = await readBody(req);
      return json(res, 200, applySetHints(s, Boolean(body.enabled)));
    }

    if (route === 'POST /api/settle') {
      const s = requireSession(res);
      if (!s) return;
      const snap = applySettle(s);
      const scenario = JSON.parse(fs.readFileSync(path.join(SCENARIO_DIR, 'act1.json'), 'utf8'));
      const audit = writeAuditManifest(s, scenario);
      return json(res, 200, { ...snap, audit });
    }

    if (route === 'GET /api/audit') {
      const files = fs.readdirSync(AUDIT_DIR)
        .filter((f) => f.endsWith('.json'))
        .map((f) => {
          const m = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, f), 'utf8'));
          return {
            tripId: m.tripId, createdAt: m.createdAt, act: m.act, contract: m.contract,
            verdict: m.verdict, digest: m.digest, scenarioSha256: m.scenarioSha256, file: f,
          };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json(res, 200, { audits: files });
    }

    if (url.pathname.startsWith('/api/audit/') && req.method === 'GET') {
      const name = path.basename(url.pathname.slice('/api/audit/'.length));
      const file = path.join(AUDIT_DIR, name);
      if (!file.startsWith(AUDIT_DIR) || !fs.existsSync(file)) return json(res, 404, { error: '对照件不存在' });
      return json(res, 200, JSON.parse(fs.readFileSync(file, 'utf8')));
    }

    if (route === 'POST /api/audit/verify') {
      const body = await readBody(req);
      const file = path.join(AUDIT_DIR, `${body.tripId}.json`);
      if (!fs.existsSync(file)) return json(res, 404, { error: '对照件不存在' });
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      const recomputed = hash(manifest.replay);
      const digestOk = recomputed === manifest.digest;
      const replayed = replayTrip(manifest.replay);
      const replayDigest = hash(exportReplay(replayed));
      const scenario = JSON.parse(fs.readFileSync(path.join(SCENARIO_DIR, 'act1.json'), 'utf8'));
      const currentScenarioHash = hash(scenario);
      const scenarioMatchesStored = currentScenarioHash === manifest.scenarioSha256;
      return json(res, 200, {
        tripId: manifest.tripId,
        digestOk,
        replayOk: replayDigest === manifest.digest,
        replayVerdict: replayed.settlement ? replayed.settlement.verdict : null,
        replayTotals: replayed.settlement ? replayed.settlement.totals : null,
        storedScenarioSha256: manifest.scenarioSha256,
        currentScenarioSha256: currentScenarioHash,
        scenarioMatchesStored: currentScenarioHash === manifest.scenarioSha256,
        materialsNote: scenarioMatchesStored
          ? '当前第一幕与该趟船所用材料完全一致'
          : '第一幕已被修改：该趟船的材料以对照件内 replay.act/script 为准',
      });
    }

    if (req.method === 'GET') {
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
      if (file.startsWith(PUBLIC_DIR) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
        res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
        return fs.createReadStream(file).pipe(res);
      }
    }
    return json(res, 404, { error: '没有这条航路' });
  } catch (err) {
    return json(res, 400, { error: err.message });
  }
});

server.listen(PORT, () => {
  console.log(`雾岛上的采样唱片 · 图形入口已开在 http://localhost:${PORT}`);
});
