/** CFD flow/playback store. */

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

/**
 * Испытательная поза трубы — жёсткий трансформ модели поверх assembly-геометрии
 * (поворот вокруг центра габарита + сдвиг, мм). Отдельна от печатного
 * placement.yaml: раскладка для печати и ориентация для аэродинамического теста
 * — разные вещи.
 */
export interface TunnelPose {
  move: [number, number, number];
  rotate: [number, number, number];
}

/** Настройки рендера объёмного потока (чисто визуальные, на расчёт не влияют). */
export interface FlowViz {
  /** Число струй/семян (плотность линий). */
  density: number;
  /** Множитель скорости анимации (не физическая скорость входа). */
  speed: number;
  /** Длина светящегося следа вдоль струи. */
  trail: number;
  /** Множитель размера мягких объёмных сгустков. */
  puff: number;
  /** Множитель яркости. */
  glow: number;
}

export const DEFAULT_FLOW_VIZ: FlowViz = { density: 1100, speed: 1, trail: 1, puff: 1, glow: 1 };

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

export interface ParticleFrame3D {
  t: number;
  points: [number, number, number][];
}

export interface FlowVolume {
  nx: number; ny: number; nz: number;
  dx: number;
  origin: [number, number, number];
  u: number[]; v: number[]; w: number[];
  p?: number[];
  solid: number[];
}

interface FlowState {
  notice: FlowNotice | null;
  playback: FlowPlayback | null;
  particles3d: ParticleFrame3D[] | null;
  volume: FlowVolume | null;
  t: number;
  playing: boolean;
  loading: boolean;
  /** Идёт серверный расчёт CFD: на это время блокируем правки placement. */
  simRunning: boolean;
  error: string | null;
  tunnel: TunnelConfig;
  tunnelPose: TunnelPose;
  viz: FlowViz;
  announce: (n: FlowNotice) => void;
  setTunnel: (t: Partial<TunnelConfig>) => void;
  setTunnelPose: (p: Partial<TunnelPose> | TunnelPose) => void;
  setViz: (p: Partial<FlowViz>) => void;
  setSimRunning: (v: boolean) => void;
  open: () => Promise<void>;
  loadParticles3d: (url: string) => Promise<void>;
  loadVolume: (url: string) => Promise<void>;
  clearVolume: () => void;
  close: () => void;
  dismiss: () => void;
  seek: (t: number) => void;
  setPlaying: (v: boolean) => void;
}

export const useFlow = create<FlowState>((set, get) => ({
  notice: null,
  playback: null,
  particles3d: null,
  volume: null,
  t: 0,
  playing: false,
  loading: false,
  simRunning: false,
  error: null,
  tunnel: { length: 600, width: 200, height: 200, inletMps: 10 },
  tunnelPose: { move: [0, 0, 0], rotate: [0, 0, 0] },
  viz: { ...DEFAULT_FLOW_VIZ },
  announce: (notice) => set({ notice, error: null }),
  setTunnel: (t) => set((s) => ({ tunnel: { ...s.tunnel, ...t } })),
  setViz: (p) => set((s) => ({ viz: { ...s.viz, ...p } })),
  setTunnelPose: (p) => set((s) => ({
    tunnelPose: {
      move: (p as Partial<TunnelPose>).move ?? s.tunnelPose.move,
      rotate: (p as Partial<TunnelPose>).rotate ?? s.tunnelPose.rotate,
    },
  })),
  setSimRunning: (simRunning) => set({ simRunning }),
  open: async () => {
    const notice = get().notice;
    if (!notice) return;
    set({ loading: true, error: null });
    try {
      const { token } = await endpoint();
      const r = await fetch(notice.url, { headers: { "X-Datum-Token": token } });
      if (!r.ok) throw new Error(`Не удалось загрузить playback (${r.status})`);
      const raw = (await r.json()) as any;
      if (raw.kind === "cfd3d" && Array.isArray(raw.frames)) {
        set({ particles3d: raw.frames as ParticleFrame3D[], playback: null, t: 0, playing: true, loading: false, notice: null });
        return;
      }
      if (raw.kind !== "cfd" || !Array.isArray(raw.frames) || raw.frames.length === 0) {
        throw new Error("Playback имеет неизвестный формат.");
      }
      set({ playback: raw as FlowPlayback, t: 0, playing: true, loading: false, notice: null });
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : String(e) });
    }
  },
  loadParticles3d: async (url: string) => {
    set({ loading: true, error: null });
    try {
      const { token } = await endpoint();
      const r = await fetch(url, { headers: { "X-Datum-Token": token } });
      if (!r.ok) throw new Error(`Не удалось загрузить 3D playback (${r.status})`);
      const raw = (await r.json()) as any;
      const frames = Array.isArray(raw.frames) ? raw.frames.filter((f: any) => f && Array.isArray(f.points)) : [];
      if (!frames.length) throw new Error(`3D playback пуст (kind=${String(raw?.kind ?? "?")}, frames=${Array.isArray(raw?.frames) ? raw.frames.length : "not-array"}).`);
      console.info("[CFD] particles loaded", { kind: raw.kind, frames: frames.length, points: frames[0]?.points?.length ?? 0 });
      set({ particles3d: frames as ParticleFrame3D[], playback: null, loading: false, error: null, playing: true, t: 0 });
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  },
  loadVolume: async (url: string) => {
    try {
      const { token } = await endpoint();
      const r = await fetch(url, { headers: { "X-Datum-Token": token } });
      if (!r.ok) throw new Error(`Не удалось загрузить volume (${r.status})`);
      const raw = (await r.json()) as any;
      if (!raw || !Array.isArray(raw.u) || !Array.isArray(raw.v) || !Array.isArray(raw.w)) throw new Error("volume format invalid");
      const solidN = Array.isArray(raw.solid) ? raw.solid.length : 0;
      console.info("[CFD] volume loaded", { nx: raw.nx, ny: raw.ny, nz: raw.nz, dx: raw.dx, origin: raw.origin, cells: raw.u.length, solid: solidN });
      set({ volume: raw as FlowVolume, particles3d: null, error: null });
    } catch (e) {
      console.error("[CFD] volume load error", e);
      set({ error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  },
  clearVolume: () => set({ volume: null, particles3d: null }),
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
