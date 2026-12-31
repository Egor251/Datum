/**
 * Реестр UI-слотов плагинов (контракт для внешних UI-бандлов).
 *
 * Плагин может расширять интерфейс в точках:
 *   - `dock.tab`      — вкладка нижней панели (панель React-компонента);
 *   - `toolbar.item`  — кнопка верхней/инструментальной панели;
 *   - `viewport.layer`— слой Three.js во вьюпорте (получает сцену/камеру);
 *   - `settings.page` — страница настроек.
 *
 * Сейчас слоты заполняются штатным кодом приложения; следующий шаг — загрузчик
 * ESM-бандла плагина (`plugin.toml -> [plugin].ui`) с общим React/THREE из
 * host API и вызов `registerPluginSlots(id, api)` в его entry.
 */

import { useEffect, useState } from "react";

export type SlotKind = "dock.tab" | "toolbar.item" | "viewport.layer" | "settings.page";

export interface SlotRegistration {
  /** id плагина-владельца */
  plugin: string;
  kind: SlotKind;
  /** Уникальный id слота внутри плагина */
  id: string;
  /** Подпись для вкладки/кнопки */
  label?: string;
  /** Иконка (имя из lucide-react или data-URI) */
  icon?: string;
  /** Порядок (меньше — левее/выше) */
  order?: number;
  /**
   * Для dock.tab/settings.page — React-компонент; для viewport.layer —
   * фабрика слоя. Хранится как unknown, чтобы реестр не тянул React-типы в ядро.
   */
  render?: unknown;
  /** Произвольные данные расширения. */
  meta?: Record<string, unknown>;
}

type Listener = () => void;

class SlotRegistry {
  private slots = new Map<string, SlotRegistration>();
  private listeners = new Set<Listener>();

  private key(plugin: string, id: string): string {
    return `${plugin}:${id}`;
  }

  register(reg: SlotRegistration): () => void {
    this.slots.set(this.key(reg.plugin, reg.id), reg);
    this.emit();
    return () => this.unregister(reg.plugin, reg.id);
  }

  unregister(plugin: string, id: string): void {
    if (this.slots.delete(this.key(plugin, id))) this.emit();
  }

  byKind(kind: SlotKind): SlotRegistration[] {
    return [...this.slots.values()]
      .filter((s) => s.kind === kind)
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  all(): SlotRegistration[] {
    return [...this.slots.values()];
  }

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private emit(): void {
    for (const l of this.listeners) l();
  }
}

export const slotRegistry = new SlotRegistry();

/** React-подписка на слоты определённого типа. */
export function useSlots(kind: SlotKind): SlotRegistration[] {
  const [items, setItems] = useState<SlotRegistration[]>(() => slotRegistry.byKind(kind));
  useEffect(() => {
    const recompute = () => setItems(slotRegistry.byKind(kind));
    recompute();
    return slotRegistry.subscribe(recompute);
  }, [kind]);
  return items;
}
