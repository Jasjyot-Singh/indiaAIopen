// Social layer for the chat tab: typing indicators, lobby messages and the peer-to-peer
// video call, all over one WebSocket at /ws/social. The server only relays: media goes
// browser-to-browser (WebRTC mesh), so calls are capped at 6 people.
import { tokenStore } from './api';

export type SocialMsg = { type: string; [k: string]: any };
type Listener = (m: SocialMsg) => void;

export interface CallPeer {
  peerId: string;
  name: string;
  userId: string;
  stream: MediaStream | null;
  muted: boolean;
  cam: boolean;
  speaking: boolean;
  status: 'connecting' | 'connected' | 'failed';
}

export class SocialClient {
  private ws: WebSocket | null = null;
  private listeners = new Set<Listener>();
  private rooms = new Set<string>();
  private retry = 0;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private lastTyping = 0;
  peerId = '';
  callRoom: string | null = null;
  connected = false;

  constructor(readonly matchId: string) {
    this.connect();
  }

  private connect() {
    if (this.closed) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws/social?matchId=${encodeURIComponent(this.matchId)}`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.connected = true;
      this.auth();
      for (const r of this.rooms) this.raw({ type: 'join', room: r });
      this.ping = setInterval(() => this.raw({ type: 'ping' }), 25_000);
      this.emit({ type: 'status', connected: true });
    };
    ws.onmessage = (e) => {
      let m: SocialMsg;
      try { m = JSON.parse(String(e.data)); } catch { return; }
      if (m.type === 'social_hello') this.peerId = m.peerId;
      // Rejoin the call only once the server confirms the channel (joins are checked async).
      if (m.type === 'joined' && this.callRoom === m.room) this.raw({ type: 'call_join', room: m.room });
      this.emit(m);
    };
    ws.onclose = () => {
      this.connected = false;
      if (this.ping) clearInterval(this.ping);
      this.emit({ type: 'status', connected: false });
      if (this.closed) return;
      const wait = Math.min(15_000, 500 * 2 ** this.retry++) + Math.random() * 400;
      this.timer = setTimeout(() => this.connect(), wait);
    };
  }

  /** Re-send the token (after sign-in). */
  auth() {
    const token = tokenStore.get();
    if (token) this.raw({ type: 'auth', token });
  }

  private raw(m: SocialMsg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private emit(m: SocialMsg) {
    for (const l of this.listeners) l(m);
  }

  on(l: Listener) {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }

  join(room: string) {
    this.rooms.add(room);
    this.raw({ type: 'join', room });
  }

  leave(room: string) {
    this.rooms.delete(room);
    this.raw({ type: 'leave', room });
  }

  typing(room: string) {
    const now = Date.now();
    if (now - this.lastTyping < 1500) return;
    this.lastTyping = now;
    this.raw({ type: 'typing', room });
  }

  callJoin(room: string) {
    this.callRoom = room;
    this.raw({ type: 'call_join', room });
  }

  callLeave() {
    this.callRoom = null;
    this.raw({ type: 'call_leave' });
  }

  signal(to: string, data: unknown, kind: 'signal' | 'state' = 'signal') {
    if (this.callRoom) this.raw({ type: 'signal', room: this.callRoom, to, kind, data });
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.ping) clearInterval(this.ping);
    this.ws?.close();
  }
}

const ICE: RTCConfiguration = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }] };

/**
 * Mesh call. Whoever is already in the call sends the offer to a newcomer; the newcomer
 * only answers, so two peers never offer to each other at once.
 */
export class MeshCall {
  local: MediaStream | null = null;
  peers = new Map<string, CallPeer>();
  muted = false;
  cam = true;
  localSpeaking = false;
  private pcs = new Map<string, RTCPeerConnection>();
  private pending = new Map<string, RTCIceCandidateInit[]>();
  private off: () => void;
  private audio: AudioContext | null = null;
  private meters = new Map<string, AnalyserNode>();
  private meterTimer: ReturnType<typeof setInterval> | null = null;
  private subs = new Set<() => void>();

  constructor(private social: SocialClient, readonly room: string) {
    this.off = social.on((m) => this.onMsg(m));
  }

  subscribe(fn: () => void) {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }

  private changed() {
    for (const f of this.subs) f();
  }

  /** Ask for camera + mic, falling back to mic only, then join. */
  async start(): Promise<void> {
    try {
      this.local = await navigator.mediaDevices.getUserMedia({ audio: true, video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24 } } });
    } catch {
      this.local = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      this.cam = false;
    }
    this.meter('me', this.local);
    this.meterTimer = setInterval(() => this.tick(), 180);
    this.social.callJoin(this.room);
    this.changed();
  }

  private onMsg(m: SocialMsg) {
    if (m.type !== 'rtc' || m.room !== this.room || m.from === this.social.peerId) return;
    if (m.to && m.to !== this.social.peerId) return;
    if (m.kind === 'join') void this.offerTo(m.from, m.name, m.userId);
    else if (m.kind === 'leave') this.drop(m.from);
    else if (m.kind === 'state') {
      const p = this.peers.get(m.from);
      if (p && m.data) {
        p.muted = !!m.data.muted;
        p.cam = !!m.data.cam;
        this.changed();
      }
    } else if (m.kind === 'signal') void this.onSignal(m.from, m.name, m.userId, m.data);
  }

  private pc(peerId: string, name: string, userId: string): RTCPeerConnection {
    let pc = this.pcs.get(peerId);
    if (pc) return pc;
    pc = new RTCPeerConnection(ICE);
    this.pcs.set(peerId, pc);
    this.peers.set(peerId, { peerId, name, userId, stream: null, muted: false, cam: true, speaking: false, status: 'connecting' });
    for (const t of this.local?.getTracks() ?? []) pc.addTrack(t, this.local!);
    pc.onicecandidate = (e) => {
      if (e.candidate) this.social.signal(peerId, { candidate: e.candidate.toJSON() });
    };
    pc.ontrack = (e) => {
      const p = this.peers.get(peerId);
      if (!p) return;
      p.stream = e.streams[0] ?? new MediaStream([e.track]);
      this.meter(peerId, p.stream);
      this.changed();
    };
    pc.onconnectionstatechange = () => {
      const p = this.peers.get(peerId);
      if (!p) return;
      if (pc!.connectionState === 'connected') {
        p.status = 'connected';
        this.sendState(peerId);
      } else if (pc!.connectionState === 'failed') p.status = 'failed';
      this.changed();
    };
    this.changed();
    return pc;
  }

  private async offerTo(peerId: string, name: string, userId: string) {
    const pc = this.pc(peerId, name, userId);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.social.signal(peerId, { sdp: pc.localDescription });
  }

  private async onSignal(peerId: string, name: string, userId: string, data: any) {
    if (!data) return;
    const pc = this.pc(peerId, name, userId);
    try {
      if (data.sdp) {
        await pc.setRemoteDescription(data.sdp);
        for (const c of this.pending.get(peerId) ?? []) await pc.addIceCandidate(c);
        this.pending.delete(peerId);
        if (data.sdp.type === 'offer') {
          await pc.setLocalDescription(await pc.createAnswer());
          this.social.signal(peerId, { sdp: pc.localDescription });
        }
      } else if (data.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
        else this.pending.set(peerId, [...(this.pending.get(peerId) ?? []), data.candidate]);
      }
    } catch {
      const p = this.peers.get(peerId);
      if (p) p.status = 'failed';
      this.changed();
    }
  }

  private sendState(to?: string) {
    const data = { muted: this.muted, cam: this.cam };
    for (const id of to ? [to] : this.pcs.keys()) this.social.signal(id, data, 'state');
  }

  toggleMute() {
    this.muted = !this.muted;
    for (const t of this.local?.getAudioTracks() ?? []) t.enabled = !this.muted;
    this.sendState();
    this.changed();
  }

  toggleCam() {
    const tracks = this.local?.getVideoTracks() ?? [];
    if (!tracks.length) return;
    this.cam = !this.cam;
    for (const t of tracks) t.enabled = this.cam;
    this.sendState();
    this.changed();
  }

  get hasVideo() {
    return (this.local?.getVideoTracks().length ?? 0) > 0;
  }

  private drop(peerId: string) {
    this.pcs.get(peerId)?.close();
    this.pcs.delete(peerId);
    this.peers.delete(peerId);
    this.pending.delete(peerId);
    this.meters.delete(peerId);
    this.changed();
  }

  // Speaking rings: a tiny analyser per stream, sampled a few times a second.
  private meter(id: string, stream: MediaStream) {
    if (!stream.getAudioTracks().length) return;
    try {
      this.audio ??= new AudioContext();
      const src = this.audio.createMediaStreamSource(stream);
      const an = this.audio.createAnalyser();
      an.fftSize = 256;
      src.connect(an);
      this.meters.set(id, an);
    } catch { /* no audio context: no rings */ }
  }

  private tick() {
    let dirty = false;
    const buf = new Uint8Array(128);
    for (const [id, an] of this.meters) {
      an.getByteFrequencyData(buf);
      const level = buf.reduce((a, b) => a + b, 0) / buf.length;
      const speaking = level > 18 && !(id === 'me' && this.muted);
      if (id === 'me') {
        if (speaking !== this.localSpeaking) { this.localSpeaking = speaking; dirty = true; }
      } else {
        const p = this.peers.get(id);
        if (p && p.speaking !== speaking) { p.speaking = speaking; dirty = true; }
      }
    }
    if (dirty) this.changed();
  }

  hangUp() {
    this.social.callLeave();
    for (const id of [...this.pcs.keys()]) this.drop(id);
    for (const t of this.local?.getTracks() ?? []) t.stop();
    this.local = null;
    if (this.meterTimer) clearInterval(this.meterTimer);
    void this.audio?.close().catch(() => {});
    this.audio = null;
    this.off();
    this.changed();
  }
}
