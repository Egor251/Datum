import { useEffect, useState } from "react";
import { Move3d, Play, Wind } from "lucide-react";

import { runOp } from "../transport/client";
import { useFlow } from "../store/flow";
import { useDoc } from "../store/doc";
import { useUi } from "../store/ui";

function num(v: string, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function FlowPanel() {
  const [frames, setFrames] = useState(48);
  const [gamma, setGamma] = useState(2.0);
  const [alpha, setAlpha] = useState(0.5);
  const [nu, setNu] = useState(0.02);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const playback = useFlow((s) => s.playback);
  const announce = useFlow((s) => s.announce);

  const selected = useDoc((s) => s.selected);
  const parts = useDoc((s) => s.parts);
  const windTunnelMode = useUi((s) => s.windTunnelMode);
  const { setWindTunnelMode } = useUi.getState();
  const [move, setMove] = useState<[number, number, number]>([0, 0, 0]);
  const [rotate, setRotate] = useState<[number, number, number]>([0, 0, 0]);

  useEffect(() => {
    if (!selected) return;
    const list = Array.isArray(parts) ? parts : Object.values(parts as Record<string, any>);
    const p = list.find((x: any) => x?.name === selected || x?.id === selected);
    const pl = (p as any)?.placement;
    if (pl?.move && Array.isArray(pl.move) && pl.move.length === 3) setMove([+pl.move[0] || 0, +pl.move[1] || 0, +pl.move[2] || 0]);
    if (pl?.rotate && Array.isArray(pl.rotate) && pl.rotate.length === 3) setRotate([+pl.rotate[0] || 0, +pl.rotate[1] || 0, +pl.rotate[2] || 0]);
  }, [selected, parts]);

  async function run() {
    setBusy(true);
    setMsg(null);
    try {
      const res = await runOp<any>("cfd_sim", { frames, gamma, alpha, nu });
      const result = res.result ?? {};
      const url = result?.playback?.url;
      if (typeof url === "string" && url) {
        announce({ url, frames: Number(result.frames ?? frames) });
        setMsg(`Симуляция готова: ${result.frames ?? frames} кадров.`);
      } else {
        setMsg(result?.report ?? "Симуляция завершена, но playback URL не найден.");
      }
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function applyTransform() {
    if (!selected) { setMsg("Выбери деталь в сцене/списке."); return; }
    setBusy(true);
    setMsg(null);
    try {
      await runOp<any>("part_place", { part: selected, move, rotate });
      await useDoc.getState().refreshAll();
      setMsg(`Положение детали "${selected}" обновлено.`);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="pad" style={{ display: "flex", flexDirection: "column", gap: 14, fontSize: 12 }}>
      <div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <Wind size={15} />
          <strong>Аэротруба / поток</strong>
          <span className="sub" style={{ marginLeft: "auto" }}>{windTunnelMode ? "режим включён" : "режим выключен"}</span>
          <button className={windTunnelMode ? "primary" : ""} onClick={() => setWindTunnelMode(!windTunnelMode)}>
            {windTunnelMode ? "Выключить" : "Включить режим"}
          </button>
        </div>
        <div className="sub">
          Экспериментальный режим. Сейчас можно запускать CFD playback и настраивать положение модели.
          Для перетаскивания в viewport используй инструменты Move/Rotate (M/R) на выбранной детали.
          Геометрия туннеля и CFD по реальной модели пока не связаны.
        </div>
      </div>

      <div style={{ display: "grid", gap: 8 }}>
        <div className="sub"><strong>Поток / симуляция</strong></div>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span style={{ width: 90 }}>Кадры</span>
          <input type="number" min={4} max={120} value={frames} onChange={(e) => setFrames(num(e.target.value, 48))} />
        </label>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span style={{ width: 90 }}>Gamma</span>
          <input type="number" step="0.1" value={gamma} onChange={(e) => setGamma(num(e.target.value, 2))} />
        </label>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span style={{ width: 90 }}>Alpha</span>
          <input type="number" step="0.1" value={alpha} onChange={(e) => setAlpha(num(e.target.value, 0.5))} />
        </label>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span style={{ width: 90 }}>Nu</span>
          <input type="number" step="0.01" value={nu} onChange={(e) => setNu(num(e.target.value, 0.02))} />
        </label>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button className="primary" disabled={busy} onClick={() => void run()}>
            <Play size={14} style={{ marginRight: 6 }} />
            {busy ? "Считаю..." : "Запустить поток"}
          </button>
          {playback && <span className="sub">Playback загружен ({playback.frames.length} кадров)</span>}
        </div>
      </div>

      <div style={{ borderTop: "1px solid var(--line)", paddingTop: 10, display: "grid", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Move3d size={15} />
          <strong>Положение модели</strong>
        </div>
        <div className="sub">Выбранная деталь: {selected ?? "не выбрана"}</div>
        <div style={{ display: "grid", gap: 6 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span style={{ width: 90 }}>Сдвиг X/Y/Z</span>
            <input style={{ width: 72 }} type="number" value={move[0]} onChange={(e) => setMove([num(e.target.value), move[1], move[2]])} />
            <input style={{ width: 72 }} type="number" value={move[1]} onChange={(e) => setMove([move[0], num(e.target.value), move[2]])} />
            <input style={{ width: 72 }} type="number" value={move[2]} onChange={(e) => setMove([move[0], move[1], num(e.target.value)])} />
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span style={{ width: 90 }}>Поворот X/Y/Z</span>
            <input style={{ width: 72 }} type="number" value={rotate[0]} onChange={(e) => setRotate([num(e.target.value), rotate[1], rotate[2]])} />
            <input style={{ width: 72 }} type="number" value={rotate[1]} onChange={(e) => setRotate([rotate[0], num(e.target.value), rotate[2]])} />
            <input style={{ width: 72 }} type="number" value={rotate[2]} onChange={(e) => setRotate([rotate[0], rotate[1], num(e.target.value)])} />
          </div>
        </div>
        <div>
          <button disabled={busy || !selected} onClick={() => void applyTransform()}>Применить к детали</button>
        </div>
      </div>

      {msg && <div className="sub" style={{ whiteSpace: "pre-wrap" }}>{msg}</div>}
    </div>
  );
}
