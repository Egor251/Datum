import { useState } from "react";
import { Play, Wind } from "lucide-react";

import { runOp } from "../transport/client";
import { useFlow } from "../store/flow";

export function FlowPanel() {
  const [frames, setFrames] = useState(48);
  const [gamma, setGamma] = useState(2.0);
  const [alpha, setAlpha] = useState(0.5);
  const [nu, setNu] = useState(0.02);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const playback = useFlow((s) => s.playback);
  const announce = useFlow((s) => s.announce);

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

  return (
    <div className="pad" style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Wind size={15} />
        <strong>Аэротруба / поток</strong>
      </div>
      <div className="sub">
        Экспериментальный режим: генерирует CFD-playback (Burgers vortex) и показывает его в viewport.
        Для полноценной аэротрубы нужны настройки туннеля/модели и связка с геометрией проекта.
      </div>

      <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <span style={{ width: 90 }}>Кадры</span>
        <input type="number" min={4} max={120} value={frames} onChange={(e) => setFrames(Number(e.target.value))} />
      </label>
      <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <span style={{ width: 90 }}>Gamma</span>
        <input type="number" step="0.1" value={gamma} onChange={(e) => setGamma(Number(e.target.value))} />
      </label>
      <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <span style={{ width: 90 }}>Alpha</span>
        <input type="number" step="0.1" value={alpha} onChange={(e) => setAlpha(Number(e.target.value))} />
      </label>
      <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <span style={{ width: 90 }}>Nu</span>
        <input type="number" step="0.01" value={nu} onChange={(e) => setNu(Number(e.target.value))} />
      </label>

      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <button className="primary" disabled={busy} onClick={() => void run()}>
          <Play size={14} style={{ marginRight: 6 }} />
          {busy ? "Считаю..." : "Запустить"}
        </button>
        {playback && <span className="sub">Playback загружен ({playback.frames.length} кадров)</span>}
      </div>

      {msg && <div className="sub" style={{ whiteSpace: "pre-wrap" }}>{msg}</div>}
    </div>
  );
}
