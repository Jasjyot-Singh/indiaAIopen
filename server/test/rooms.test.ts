import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectWs, signup, sleep, startTestServer, type TestServer, type WsClient } from './helpers.js';

/** Lobbies (public / invite-only), their privacy, and the social socket: typing and call signalling. */
describe('lobbies', () => {
  let t: TestServer;
  beforeAll(async () => { t = await startTestServer({ seed: 3, config: { SIM_AUTOSTART: 'false' } }); });
  afterAll(async () => { await t.close(); });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  it('creates public and invite-only lobbies; invite-only ones stay hidden and need the invite code', async () => {
    const owner = await signup(t, 'Owner');
    const other = await signup(t, 'Other');
    const pub = await t.http.post('/api/matches/demo/rooms').set(auth(owner.token)).send({ name: 'Kohli fans', visibility: 'public' });
    expect(pub.status).toBe(201);
    expect(pub.body.room).toMatchObject({ name: 'Kohli fans', visibility: 'public', isOwner: true, isMember: true, memberCount: 1 });
    const priv = await t.http.post('/api/matches/demo/rooms').set(auth(owner.token)).send({ name: 'Friends only', visibility: 'invite' });
    const inviteCode = priv.body.room.inviteCode as string;
    expect(inviteCode).toMatch(/^[A-Z0-9]{6,}$/);

    // The other fan sees the public lobby (without its code) and not the invite-only one.
    const list = (await t.http.get('/api/matches/demo/rooms').set(auth(other.token))).body;
    expect(list.open.map((r: any) => r.name)).toEqual(['Kohli fans']);
    expect(list.open[0].inviteCode).toBeUndefined();
    expect(list.mine).toEqual([]);
    // Anonymous visitors see public lobbies too.
    expect((await t.http.get('/api/matches/demo/rooms')).body.open).toHaveLength(1);

    // The invite-only lobby's id is not enough; its invite code is.
    expect((await t.http.post('/api/rooms/join').set(auth(other.token)).send({ code: priv.body.room.id })).status).toBe(404);
    expect((await t.http.get(`/api/rooms/${priv.body.room.id}/messages`).set(auth(other.token))).status).toBe(403);
    const joined = await t.http.post('/api/rooms/join').set(auth(other.token)).send({ code: inviteCode.toLowerCase() });
    expect(joined.status).toBe(200);
    expect(joined.body.room).toMatchObject({ name: 'Friends only', isMember: true, memberCount: 2 });
    // Public lobbies join by id.
    expect((await t.http.post('/api/rooms/join').set(auth(other.token)).send({ code: pub.body.room.id })).body.room.isMember).toBe(true);
  });

  it('keeps lobby messages to members, moderates and rate limits them like the stadium chat', async () => {
    const owner = await signup(t, 'Host');
    const outsider = await signup(t, 'Outsider');
    const room = (await t.http.post('/api/matches/demo/rooms').set(auth(owner.token)).send({ name: 'Watch party', visibility: 'invite' })).body.room;
    expect((await t.http.post(`/api/rooms/${room.id}/messages`).set(auth(outsider.token)).send({ text: 'let me in' })).status).toBe(403);
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await t.http.post(`/api/rooms/${room.id}/messages`).set(auth(owner.token)).send({ text: `msg ${i}` })).status);
    expect(codes).toEqual([201, 201, 201, 201, 201, 429]);
    const hist = (await t.http.get(`/api/rooms/${room.id}/messages`).set(auth(owner.token))).body.messages;
    expect(hist.map((m: any) => m.text)).toEqual(['msg 0', 'msg 1', 'msg 2', 'msg 3', 'msg 4']);
    expect(hist[0]).toMatchObject({ name: 'Host' });
    // Leaving removes access.
    await t.http.post(`/api/rooms/${room.id}/leave`).set(auth(owner.token));
    expect((await t.http.get(`/api/rooms/${room.id}/messages`).set(auth(owner.token))).status).toBe(403);
  });

  it('validates lobby input and caps lobbies per fan', async () => {
    const fan = await signup(t);
    expect((await t.http.post('/api/matches/demo/rooms').set(auth(fan.token)).send({ name: '', visibility: 'public' })).status).toBe(400);
    expect((await t.http.post('/api/matches/demo/rooms').set(auth(fan.token)).send({ name: 'x', visibility: 'secret' })).status).toBe(400);
    expect((await t.http.post('/api/matches/demo/rooms').send({ name: 'x', visibility: 'public' })).status).toBe(401);
    expect((await t.http.post('/api/matches/nope/rooms').set(auth(fan.token)).send({ name: 'x', visibility: 'public' })).status).toBe(404);
    for (let i = 0; i < 5; i++) expect((await t.http.post('/api/matches/demo/rooms').set(auth(fan.token)).send({ name: `L${i}`, visibility: 'public' })).status).toBe(201);
    expect((await t.http.post('/api/matches/demo/rooms').set(auth(fan.token)).send({ name: 'L6', visibility: 'public' })).status).toBe(409);
    expect((await t.http.post('/api/rooms/join').set(auth(fan.token)).send({ code: '../../x' })).status).toBe(404);
  });

  describe('social socket', () => {
    const social = async (token?: string) => {
      const c = await connectWs(t.url, 'matchId=demo', '/ws/social');
      const hello = await c.waitFor((m) => m.type === 'social_hello');
      if (token) {
        c.ws.send(JSON.stringify({ type: 'auth', token }));
        await c.waitFor((m) => m.type === 'auth_ok');
      }
      return Object.assign(c, { peerId: hello.peerId as string, send: (m: unknown) => c.ws.send(JSON.stringify(m)) });
    };
    const clients: WsClient[] = [];
    afterAll(() => clients.forEach((c) => c.close()));

    it('needs a valid token and membership; delivers lobby messages and typing to members only', async () => {
      const a = await signup(t, 'Asha');
      const b = await signup(t, 'Bilal');
      const c = await signup(t, 'Chris');
      const room = (await t.http.post('/api/matches/demo/rooms').set(auth(a.token)).send({ name: 'Squad', visibility: 'invite' })).body.room;
      await t.http.post('/api/rooms/join').set(auth(b.token)).send({ code: room.inviteCode });

      const anon = await social();
      clients.push(anon);
      anon.send({ type: 'join', room: 'stadium' });
      expect((await anon.waitFor((m) => m.type === 'error')).code).toBe('unauthorized');
      anon.send({ type: 'auth', token: 'garbage' });
      expect((await anon.waitFor((m) => m.code === 'invalid_token')).type).toBe('error');

      const sa = await social(a.token);
      const sb = await social(b.token);
      const sc = await social(c.token);
      clients.push(sa, sb, sc);
      sc.send({ type: 'join', room: room.id });
      expect((await sc.waitFor((m) => m.type === 'error')).code).toBe('forbidden');
      for (const s of [sa, sb]) {
        s.send({ type: 'join', room: room.id });
        await s.waitFor((m) => m.type === 'joined' && m.room === room.id);
      }

      sa.send({ type: 'typing', room: room.id });
      expect(await sb.waitFor((m) => m.type === 'typing')).toMatchObject({ room: room.id, name: 'Asha' });
      await t.http.post(`/api/rooms/${room.id}/messages`).set(auth(b.token)).send({ text: 'Kohli is on fire' });
      expect((await sa.waitFor((m) => m.type === 'chat')).message).toMatchObject({ text: 'Kohli is on fire', name: 'Bilal' });
      await sleep(200);
      expect(sc.messages.some((m) => m.type === 'chat' || m.type === 'typing')).toBe(false);
    });

    it('relays call signals only to their addressee and caps calls', async () => {
      const fans = await Promise.all(Array.from({ length: 7 }, (_, i) => signup(t, `Caller ${i}`)));
      const socks = await Promise.all(fans.map((f) => social(f.token)));
      clients.push(...socks);
      for (const s of socks) {
        s.send({ type: 'join', room: 'stadium' });
        await s.waitFor((m) => m.type === 'joined');
      }
      const [s0, s1, s2] = socks;
      s0.send({ type: 'call_join', room: 'stadium' });
      await s0.waitFor((m) => m.type === 'call_ok');
      s1.send({ type: 'call_join', room: 'stadium' });
      // The member already in the call hears the newcomer join...
      expect(await s0.waitFor((m) => m.type === 'rtc' && m.kind === 'join')).toMatchObject({ from: s1.peerId, name: 'Caller 1' });
      // ...and everyone in the channel sees the roster.
      expect((await s2.waitFor((m) => m.type === 'call_roster' && m.members.length === 2)).members.map((x: any) => x.name).sort()).toEqual(['Caller 0', 'Caller 1']);

      s1.send({ type: 'signal', room: 'stadium', to: s0.peerId, data: { sdp: 'offer' } });
      expect(await s0.waitFor((m) => m.type === 'rtc' && m.kind === 'signal')).toMatchObject({ from: s1.peerId, to: s0.peerId, data: { sdp: 'offer' } });
      // Someone not in the call cannot signal, and nobody else receives the signal.
      s2.send({ type: 'signal', room: 'stadium', to: s0.peerId, data: { sdp: 'nope' } });
      await sleep(200);
      expect(s0.messages.filter((m) => m.kind === 'signal')).toHaveLength(1);
      expect(s2.messages.some((m) => m.kind === 'signal')).toBe(false);

      for (const s of socks.slice(2, 6)) {
        s.send({ type: 'call_join', room: 'stadium' });
        await s.waitFor((m) => m.type === 'call_ok');
      }
      socks[6].send({ type: 'call_join', room: 'stadium' });
      expect((await socks[6].waitFor((m) => m.type === 'error')).code).toBe('call_full');

      // Leaving (or disconnecting) tells the others.
      s1.close();
      expect(await s0.waitFor((m) => m.type === 'rtc' && m.kind === 'leave')).toMatchObject({ from: s1.peerId });
    });

    it('leaves the contract socket untouched', async () => {
      const w = await connectWs(t.url, 'matchId=demo');
      clients.push(w);
      expect((await w.waitFor((m) => m.type === 'hello')).matchId).toBe('demo');
    });
  });
});
