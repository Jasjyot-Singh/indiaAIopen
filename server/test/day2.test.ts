import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeLlm, bowl, connectWs, signup, startTestServer, type TestServer } from './helpers.js';
import { numbersIn } from '../src/ai/ask.js';
import { digitsIn } from '../src/ai/facts.js';
import type { PushSubscriptionJson } from '../src/push/service.js';

/** Bowl until the current innings ends (SIM_OVERS=2 in tests). */
async function bowlToInningsEnd(t: TestServer) {
  const out = [];
  for (let i = 0; i < 60; i++) {
    const b = (await bowl(t, 1))[0];
    out.push(b);
    if (b.events.includes('innings_end')) return out;
  }
  throw new Error('innings never ended');
}

describe('While You Were Away: GET /api/matches/:id/catchup', () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
  });
  afterAll(async () => {
    await t.close();
  });

  it('recaps exactly the missed balls, with exact totals', async () => {
    await bowl(t, 3);
    const missed = await bowl(t, 9);
    const res = await t.http.get('/api/matches/demo/catchup?since=3');
    expect(res.status).toBe(200);
    const c = res.body;
    expect(c.since).toBe(3);
    expect(c.toSeq).toBe(12);
    expect(c.ballsMissed).toBe(9);
    expect(c.stats.runs).toBe(missed.reduce((t, b) => t + b.runs, 0));
    expect(c.stats.wickets).toBe(missed.filter((b) => b.wicket).length);
    expect(c.stats.sixes).toBe(missed.filter((b) => b.runsBat === 6).length);
    expect(c.scoreThen.legalBalls).toBeLessThan(c.scoreNow.legalBalls);
    expect(c.bullets.at(-1)).toMatch(/^Now: /);
    expect(c.headline).toEqual(expect.any(String));
    expect(c.source).toBe('template');
    for (const m of c.moments) expect(m.seq).toBeGreaterThan(3);
  });

  it('is empty when the fan is up to date (or ahead)', async () => {
    for (const since of [12, 500]) {
      const res = await t.http.get(`/api/matches/demo/catchup?since=${since}`);
      expect(res.status).toBe(200);
      expect(res.body.ballsMissed).toBe(0);
      expect(res.body.headline).toBe('You are all caught up.');
    }
  });

  it('validates since', async () => {
    expect((await t.http.get('/api/matches/demo/catchup')).status).toBe(400);
    expect((await t.http.get('/api/matches/demo/catchup?since=-1')).status).toBe(400);
    expect((await t.http.get('/api/matches/demo/catchup?since=abc')).status).toBe(400);
    expect((await t.http.get('/api/matches/demo/catchup?since=1.5')).status).toBe(400);
    expect((await t.http.get('/api/matches/nope/catchup?since=0')).status).toBe(404);
  });
});

describe('While You Were Away: across the innings break', () => {
  it('says what the chase needs, and that the chase began', async () => {
    const t = await startTestServer();
    try {
      await bowl(t, 3);
      const balls = await bowlToInningsEnd(t);
      expect(balls.at(-1)!.innings).toBe(1);
      await bowl(t, 2);
      const res = await t.http.get('/api/matches/demo/catchup?since=3');
      const end = balls.at(-1)!.score;
      const text = res.body.bullets.join(' ');
      expect(text).toContain(`finishing on ${end.runs}/${end.wickets}`);
      expect(text).toContain(`need ${end.runs + 1} to win`);
      expect(text).toContain('The chase began');
      expect(res.body.moments.some((m: any) => m.kind === 'innings_end')).toBe(true);
    } finally {
      await t.close();
    }
  });
});

describe('While You Were Away: AI headline', () => {
  it('uses a grounded AI headline and rejects one with invented numbers', async () => {
    let line = '';
    const llm = new FakeLlm((o) => (o.purpose === 'summary' ? line : 'ok'));
    const t = await startTestServer({ llm });
    try {
      const balls = await bowl(t, 14);
      const runs = balls.reduce((s, b) => s + b.runs, 0);
      line = `${runs} runs flowed while you grabbed a chai`;
      const ok = await t.http.get('/api/matches/demo/catchup?since=0');
      expect(ok.body.source).toBe('ai');
      expect(ok.body.headline).toBe(line);

      line = 'A record 987 runs while you were away';
      const bad = await t.http.get('/api/matches/demo/catchup?since=1');
      expect(bad.body.source).toBe('template');
      expect(bad.body.headline).not.toContain('987');
    } finally {
      await t.close();
    }
  });
});

describe('G2: AI innings summary with 3 highlights', () => {
  it('writes one summary per innings, stores it, and pushes it over WS (template when the AI is off)', async () => {
    const t = await startTestServer();
    try {
      const ws = await connectWs(t.url, 'matchId=demo');
      const balls = await bowlToInningsEnd(t);
      await t.orchestrator.drain();
      const msg = await ws.waitFor((m) => m.type === 'innings_summary');
      ws.close();
      const s = msg.summary;
      expect(s).toEqual(expect.objectContaining({ cycle: 1, innings: 1, source: 'template' }));
      expect(s.highlights).toHaveLength(3);
      const end = balls.at(-1)!.score;
      expect(s.score).toEqual({ runs: end.runs, wickets: end.wickets, overs: end.overs });
      expect(s.summary).toContain(`need ${end.runs + 1} to win`);

      const list = await t.http.get('/api/matches/demo/summaries');
      expect(list.body.summaries).toEqual([s]);
      const detail = await t.http.get('/api/matches/demo');
      expect(detail.body.summaries).toEqual([s]);

      // Second innings: the summary carries the result.
      await bowlToInningsEnd(t);
      await t.orchestrator.drain();
      const both = (await t.http.get('/api/matches/demo/summaries?cycle=1')).body.summaries;
      expect(both.map((x: any) => x.innings)).toEqual([2, 1]);
      expect(both[0].summary).toMatch(/won by/);
    } finally {
      await t.close();
    }
  });

  it('keeps AI phrasing only when every number is grounded in the innings facts', async () => {
    let mode: 'good' | 'bad' = 'good';
    const llm = new FakeLlm((o) => {
      if (o.purpose !== 'summary') return 'ok';
      const { FACTS } = JSON.parse(o.user) as { FACTS: string[] };
      const total = FACTS[0].match(/(\d+)\/(\d+)/)!;
      return mode === 'good'
        ? JSON.stringify({ summary: `A brisk effort ended on ${total[0]}, setting up a real contest.`, highlights: ['Top order fired early.', 'Bowlers fought back late.', 'Boundaries came in bursts.'] })
        : JSON.stringify({ summary: 'They hit 77 sixes in a record 1999 run blitz, a historic night.', highlights: ['a', 'b', 'c'] });
    });
    const t = await startTestServer({ llm });
    try {
      // The AI is only used while fans are watching.
      await t.store.setPresence('presence:demo', 'x', 1, 60_000);
      await bowlToInningsEnd(t);
      await t.orchestrator.drain();
      let s = (await t.http.get('/api/matches/demo/summaries')).body.summaries[0];
      expect(s.source).toBe('ai');
      expect(s.highlights).toHaveLength(3);
      const allowed = new Set(digitsIn(JSON.stringify(s.score)));
      for (const n of numbersIn(s.summary)) expect(allowed.has(n)).toBe(true);

      mode = 'bad';
      await bowlToInningsEnd(t);
      await t.orchestrator.drain();
      s = (await t.http.get('/api/matches/demo/summaries')).body.summaries[0];
      expect(s.innings).toBe(2);
      expect(s.source).toBe('template');
      expect(s.summary).not.toMatch(/1999|77 sixes/);
    } finally {
      await t.close();
    }
  });
});

describe('Bonus: wicket push notifications', () => {
  const sub = (n: number): PushSubscriptionJson => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });

  it('reports itself disabled without VAPID keys, and refuses subscriptions with 503', async () => {
    const t = await startTestServer();
    try {
      expect((await t.http.get('/api/push/config')).body).toEqual({ enabled: false, publicKey: null });
      expect((await t.http.post('/api/matches/demo/push/subscribe').send({ subscription: sub(1) })).status).toBe(503);
    } finally {
      await t.close();
    }
  });

  it('sends one push per wicket to every subscriber and drops dead subscriptions', async () => {
    const sent: Array<{ endpoint: string; payload: any }> = [];
    const pushSender = async (s: PushSubscriptionJson, payload: string) => {
      if (s.endpoint.endsWith('/gone')) throw Object.assign(new Error('gone'), { statusCode: 410 });
      sent.push({ endpoint: s.endpoint, payload: JSON.parse(payload) });
    };
    const t = await startTestServer({ pushSender });
    try {
      const fan = await signup(t);
      expect((await t.http.post('/api/matches/demo/push/subscribe').set('authorization', `Bearer ${fan.token}`).send({ subscription: sub(1) })).status).toBe(201);
      expect((await t.http.post('/api/matches/demo/push/subscribe').send({ subscription: sub(2) })).status).toBe(201);
      // Re-subscribing the same endpoint is idempotent.
      expect((await t.http.post('/api/matches/demo/push/subscribe').send({ subscription: sub(2) })).status).toBe(201);
      await t.http.post('/api/matches/demo/push/subscribe').send({ subscription: { ...sub(3), endpoint: 'https://fcm.googleapis.com/fcm/send/gone' } });

      for (const bad of [{}, { subscription: { endpoint: 'http://insecure.example.com', keys: sub(1).keys } }, { subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: {} } },
        // only real push services: never an internal or arbitrary address (SSRF)
        ...['https://10.0.0.1/x', 'https://localhost/x', 'https://169.254.169.254/latest', 'https://fcm.googleapis.com.evil.dev/x', 'https://fcm.googleapis.com:8443/x', 'https://u:p@fcm.googleapis.com/x', 'https://push.example.com/x'].map((endpoint) => ({ subscription: { endpoint, keys: sub(1).keys } }))]) {
        expect((await t.http.post('/api/matches/demo/push/subscribe').send(bad)).status).toBe(400);
      }
      // A row stored before the allowlist existed is checked again at send time: never contacted, then deleted.
      await t.db.query(`INSERT INTO push_subscriptions (endpoint, match_id, p256dh, auth) VALUES ('https://10.0.0.1/old', 'demo', $1, $2)`, [sub(1).keys.p256dh, sub(1).keys.auth]);

      let wicket;
      for (let i = 0; i < 200 && !wicket; i++) {
        const b = (await bowl(t, 1))[0];
        if (b.wicket) wicket = b;
      }
      expect(wicket).toBeDefined();
      await t.orchestrator.drain();
      const forWicket = sent.filter((s) => s.payload.seq === wicket!.seq);
      expect(forWicket.map((s) => s.endpoint).sort()).toEqual([sub(1).endpoint, sub(2).endpoint]);
      expect(forWicket[0].payload.title).toMatch(/^WICKET! /);
      expect(forWicket[0].payload.title).toContain(wicket!.wicket!.playerOut);
      const { rows } = await t.db.query('SELECT endpoint FROM push_subscriptions ORDER BY endpoint');
      expect(rows.map((r) => r.endpoint)).toEqual([sub(1).endpoint, sub(2).endpoint]);

      expect((await t.http.post('/api/matches/demo/push/unsubscribe').send({ endpoint: sub(2).endpoint })).body).toEqual({ removed: true });
      expect((await t.http.post('/api/matches/demo/push/unsubscribe').send({ endpoint: sub(2).endpoint })).body).toEqual({ removed: false });
    } finally {
      await t.close();
    }
  });
});

describe('Web client served from the same origin', () => {
  let t: TestServer;
  beforeAll(async () => {
    const dist = mkdtempSync(join(tmpdir(), 'kb-web-'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>Krikbuzz</title>');
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'assets', 'app-abc123.js'), 'console.log(1)');
    t = await startTestServer({ config: { WEB_DIST: dist } });
  });
  afterAll(async () => {
    await t.close();
  });

  it('serves index.html for app routes, with no-cache', async () => {
    for (const path of ['/', '/match/demo', '/ask']) {
      const res = await t.http.get(path);
      expect(res.status, path).toBe(200);
      expect(res.text).toContain('<title>Krikbuzz</title>');
      expect(res.headers['cache-control']).toBe('no-cache');
    }
  });

  it('serves hashed assets as immutable', async () => {
    const res = await t.http.get('/assets/app-abc123.js');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('immutable');
  });

  it('keeps API 404s as JSON and the health contract exact', async () => {
    const res = await t.http.get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error).toBeDefined();
    expect((await t.http.get('/api/health')).body).toEqual({ status: 'ok' });
  });

  it('sends a CSP that allows same-origin WebSockets', async () => {
    const csp = (await t.http.get('/')).headers['content-security-policy'];
    expect(csp).toContain("connect-src 'self' ws: wss:");
    expect(csp).toContain("script-src 'self'");
    // the only frame allowed is the official match clip, from YouTube's no-cookie player
    expect(csp).toContain('frame-src https://www.youtube-nocookie.com');
  });
});
