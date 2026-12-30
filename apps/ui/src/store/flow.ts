/** CFD-проигрыватель: покадровая запись поля течения из `cfd_sim`. */

import { create } from "zustand";

import { endpoint } from "../transport/endpoint";

export interface FlowNotice {
  url: string;
  frames: number;
}

export interface TunnelConfig {
  length: number;
  width: number;
  height: number;
  inletMps: number;
}

export interface FlowFrame {
  t: number;
  url: string;
}

export interface FlowPlayback {
  kind: string;
  frames: FlowFrame[];
  dt: number;
  verdict?: string;
  numbers?: Record<string, number>;
  assumes?: string[];
}

interface FlowState {
  notice: FlowNotice | null;
  playback: FlowPlayback | null;
  t: number;
  playing: boolean;
  loading: boolean;
  error: string | null;
  tunnel: TunnelConfig;
  announce: (n: FlowNotice) => void;
  setTunnel: (t: Partial<TunnelConfig>) => void;
  open: () => Promise<void>;
  close: () => void;
  dismiss: () => void;
  seek: (t: number) => void;
  setPlaying: (v: boolean) => void;
}

export const useFlow = create<FlowState>((set, get) => ({
  notice: null,
  playback: null,
  t: 0,
  playing: false,
  loading: false,
  error: null,
  tunnel: { length: 600, width: 200, height: 200, inletMps: 10 },
  announce: (notice) => set({ notice, error: null }),
  setTunnel: (t) => set((s) => ({ tunnel: { ...s.tunnel, ...t } })), 
  open: async () => {
    const notice = get().notice;
    if (!notice) return;
    set({ loading: true, error: null });
    try {
      const { token } = await endpoint();
      const r = await fetch(notice.url, { headers: { "X-Datum-Token": token } });
      if (!r.ok) throw new Error(`сервер ответил ${r.status}`);
      const raw = (await r.json()) as FlowPlayback;
      if (raw.kind !== "cfd" || !Array.isArray(raw.frames) || raw.frames.length === 0) {
        throw new Error("запись не той формы");
      }
      set({ playback: raw, t: 0, playing: true, loading: false, notice: null });
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : String(e) });
    }
  },
  close: () => set({ playback: null, playing: false, t: 0 }),
  dismiss: () => set({ notice: null, error: null }),
  seek: (t) => set({ t }),
  setPlaying: (playing) => set({ playing }),
}));

export const flowDuration = (p: FlowPlayback): number =>
  p.frames.length ? p.frames[p.frames.length - 1].t : 0;

export const frameAt = (p: FlowPlayback, t: number): FlowFrame => {
  const i = Math.max(0, Math.min(p.frames.length - 1, Math.round(t / Math.max(p.dt, 1e-6))));
  return p.frames[i];
};
