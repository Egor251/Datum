/** Менеджер плагинов Datum: список, включение, установка, удаление. */

import { create } from "zustand";

import { runOp } from "../transport/client";

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  kind: string;
  path: string;
  source: "bundled" | "user" | string;
  entry: string;
  ui: string | null;
  ops: string[];
  solvers: string[];
  enabled: boolean;
  loaded: boolean;
  error: string | null;
}

interface PluginDirs {
  bundled: string;
  user: string;
  state: string;
}

interface PluginsState {
  plugins: PluginInfo[];
  dirs: PluginDirs | null;
  loading: boolean;
  busyId: string | null;
  error: string | null;
  notice: string | null;
  refresh: () => Promise<void>;
  setEnabled: (id: string, enabled: boolean) => Promise<void>;
  install: (source: string) => Promise<void>;
  uninstall: (id: string) => Promise<void>;
  clearNotice: () => void;
}

export const usePlugins = create<PluginsState>((set, get) => ({
  plugins: [],
  dirs: null,
  loading: false,
  busyId: null,
  error: null,
  notice: null,

  refresh: async () => {
    set({ loading: true, error: null });
    try {
      const res = await runOp<any>("plugin_list", {});
      const r = res.result ?? {};
      if (r.error) throw new Error(String(r.error));
      set({ plugins: Array.isArray(r.plugins) ? r.plugins : [], dirs: r.dirs ?? null, loading: false });
    } catch (e) {
      set({ loading: false, error: e instanceof Error ? e.message : String(e) });
    }
  },

  setEnabled: async (id, enabled) => {
    set({ busyId: id, error: null, notice: null });
    try {
      const res = await runOp<any>("plugin_set_enabled", { plugin: id, enabled });
      const r = res.result ?? {};
      if (r.error) throw new Error(String(r.error));
      set((s) => ({
        plugins: s.plugins.map((p) => (p.id === id ? { ...p, enabled, loaded: r.loaded ?? p.loaded, error: null } : p)),
        notice: r.note || (enabled ? `Плагин «${id}» включён.` : `Плагин «${id}» выключен.`),
        busyId: null,
      }));
    } catch (e) {
      set({ busyId: null, error: e instanceof Error ? e.message : String(e) });
      await get().refresh();
    }
  },

  install: async (source) => {
    const src = source.trim();
    if (!src) return;
    set({ busyId: "install", error: null, notice: null });
    try {
      const res = await runOp<any>("plugin_install", { source: src });
      const r = res.result ?? {};
      if (r.error) throw new Error(String(r.error));
      set({ busyId: null, notice: `Плагин «${r.plugin?.name ?? src}» установлен.` });
      await get().refresh();
    } catch (e) {
      set({ busyId: null, error: e instanceof Error ? e.message : String(e) });
    }
  },

  uninstall: async (id) => {
    set({ busyId: id, error: null, notice: null });
    try {
      const res = await runOp<any>("plugin_uninstall", { plugin: id });
      const r = res.result ?? {};
      if (r.error) throw new Error(String(r.error));
      set({ notice: r.note || `Плагин «${id}» удалён.`, busyId: null });
      await get().refresh();
    } catch (e) {
      set({ busyId: null, error: e instanceof Error ? e.message : String(e) });
    }
  },

  clearNotice: () => set({ notice: null }),
}));
