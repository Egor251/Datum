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
  const [solver, setSolver] = useState<'viewport3d'|'lbm3d'|'xlb3d'|'auto'|'lbm2d'|'potential2d'|'synthetic'>('lbm3d');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const playback = useFlow((s) => s.playback);
  const announce = useFlow((s) => s.announce);
  const tunnel = useFlow((s) => s.tunnel);
  const setTunnel = useFlow((s) => s.setTunnel);
  const simRunning = useFlow((s) => s.simRunning);

  const selected = useDoc((s) => s.selected);
  const parts = useDoc((s) => s.parts);
  const build = useDoc((s) => s.build);
  const bed = useDoc((s) => s.bed);
  const windTunnelMode = useUi((s) => s.windTunnelMode);
  const viewMode = useUi((s) => s.viewMode);
  const [move, setMove] = useState<[number, number, number]>([0, 0, 0]);
  const [rotate, setRotate] = useState<[number, number, number]>([0, 0, 0]);

  useEffect(() => {
    if (!selected) return;
    const pl = build[selected]?.placement;
    if (pl?.move && Array.isArray(pl.move) && pl.move.length === 3) setMove([+pl.move[0] || 0, +pl.move[1] || 0, +pl.move[2] || 0]);
    if (pl?.rotate && Array.isArray(pl.rotate) && pl.rotate.length === 3) setRotate([+pl.rotate[0] || 0, +pl.rotate[1] || 0, +pl.rotate[2] || 0]);
  }, [selected, build]);

  async function run() {
    if (solver === "viewport3d") {
      useFlow.getState().clearVolume();
      useUi.getState().setWindTunnelMode(true);
      setMsg("3D поток включён в viewport (preview). Для реального 3D расчёта выбери LBM 3D.");
      return;
    }
    setBusy(true);
    useFlow.getState().setSimRunning(true);
    setMsg(null);
    try {
      const pose = useUi.getState().viewMode === "assembly" ? "assembly" : "print";
      console.info("[CFD] start", { solver, part: selected, frames, pose, tunnel });
      const res = await runOp<any>("cfd_sim", {
        part: selected ?? undefined,
        pose,
        solver,
        frames, gamma, alpha, nu,
        tunnel_length_mm: tunnel.length,
        tunnel_width_mm: tunnel.width,
        tunnel_height_mm: tunnel.height,
        inlet_mps: tunnel.inletMps,
      });
      const result = res.result ?? {};
      if (result?.error) throw new Error(String(result.error));
      const url = result?.playback?.url;
      console.info("[CFD] result", { solver, mode: result?.mode, kind: result?.playback?.kind, url, frames: result?.frames, field: result?.field?.url });
      if (typeof url === "string" && url) {
        if (result?.playback?.kind === "cfd3d" || result?.solver === "lbm3d" || result?.mode === "lbm3d-navier-stokes") {
          // Primary visualisation is the colour volumetric flow (streamlines +
          // soft packets); tracer frames are only a fallback if the field blob
          // is missing or fails to load.
          let visual = "volume";
          if (result?.field?.url) {
            try {
              await useFlow.getState().loadVolume(result.field.url);
            } catch (volErr) {
              console.error("[CFD] volume fallback to particles", volErr);
              await useFlow.getState().loadParticles3d(url);
              visual = "particles";
            }
          } else {
            await useFlow.getState().loadParticles3d(url);
            visual = "particles";
          }
          useUi.getState().setWindTunnelMode(true);
          const loaded = useFlow.getState();
          console.info("[CFD] loaded", { visual, frames: loaded.particles3d?.length ?? 0, volume: loaded.volume ? [loaded.volume.nx, loaded.volume.ny, loaded.volume.nz] : null });
          setMsg((result?.report ?? "3D LBM расчёт готов.") + (visual === "volume"
            ? " Загружено объёмное поле: цветные струи и объёмные сгустки по скорости."
            : " Поле не загрузилось — показаны трассерные частицы."));
        } else {
          useFlow.getState().clearVolume();
          announce({ url, frames: Number(result.frames ?? frames) });
          setMsg(result?.report ?? `Симуляция готова: ${result.frames ?? frames} кадров.`);
        }
      } else {
        setMsg(result?.report ?? "Симуляция завершена, но playback URL не найден.");
      }
    } catch (e) {
      console.error("[CFD] error", e);
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      // Снимаем блокировку placement только после полного завершения, включая
      // загрузку поля: иначе жест в конце расчёта попадёт в тот же пакет и
      // перезапишет поворот.
      useFlow.getState().setSimRunning(false);
    }
  }

  async function applyTransform() {
    if (!selected) { setMsg("Выбери деталь в сцене/списке."); return; }
    setBusy(true);
    setMsg(null);
    try {
      const res = await runOp<any>("part_place", { part: selected, move, rotate });
      if (res?.result?.error) throw new Error(String(res.result.error));
      const pl = res?.result?.placement;
      if (pl && Array.isArray(pl.move)) setMove(pl.move.map(Number) as [number, number, number]);
      if (pl && Array.isArray(pl.rotate)) setRotate(pl.rotate.map(Number) as [number, number, number]);
      console.info("[CFD] placement applied", { part: selected, placement: pl, viewMode });
      await useDoc.getState().rebuild();
      await useDoc.getState().refreshAll();
      setMsg(`Положение детали "${selected}" обновлено.`);
    } catch (e) {
      console.error("[CFD] error", e);
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  function centerInTunnel() {
    if (!selected) { setMsg("Выбери деталь в сцене/списке."); return; }
    if (viewMode === "assembly") {
      setMsg("Сейчас вид «Сборка»: placement не применяется. Переключись на вид «Печать» и повтори центрирование.");
      return;
    }
    const bb = parts[selected]?.bbox;
    if (!Array.isArray(bb) || bb.length !== 6) { setMsg("Габарит детали ещё не готов — дождись окончания сборки."); return; }
    const cx = (bb[0] + bb[3]) / 2, cy = (bb[1] + bb[4]) / 2, cz = (bb[2] + bb[5]) / 2;
    // Tunnel box is centred on the bed (x, y) and stands on Z = 0..height.
    const target = [bed[0] / 2, bed[1] / 2, tunnel.height * 0.5];
    const next: [number, number, number] = [
      +(move[0] + target[0] - cx).toFixed(3),
      +(move[1] + target[1] - cy).toFixed(3),
      +(move[2] + target[2] - cz).toFixed(3),
    ];
    setMove(next);
    console.info("[CFD] center in tunnel", { part: selected, bbox: bb, target, move: next });
    setMsg(`Сдвиг выставлен к центру туннеля (${target.map((v) => v.toFixed(1)).join(", ")} мм): ${next.join(", ")}. Нажми «Применить к детали».`);
  }

  return (
    <div className="pad" style={{ display: "flex", flexDirection: "column", gap: 14, fontSize: 12 }}>
      <div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <Wind size={15} />
          <strong>Аэротруба / поток</strong>
          <span className="sub" style={{ marginLeft: "auto" }}>{windTunnelMode ? "режим включён" : "режим выключен"}</span>
          <button className={windTunnelMode ? "primary" : ""} onClick={() => {
            const next = !windTunnelMode;
            const st = useUi.getState();
            st.setWindTunnelMode(next);
            if (next) st.showDock("flow");
          }}>
            {windTunnelMode ? "Выключить" : "Включить режим"}
          </button>
        </div>
        <div className="sub">
          Реальный 3D расчёт по геометрии модели в объёме аэротрубы: встроенный Rust LBM D3Q19
          или XLB (JAX/Warp). Результат — цветные объёмные струи (цвет по скорости) прямо в 3D-виде.
          LBM 2D / Potential / Synthetic — упрощённые preview. Для drag: Move/Rotate (M/R).
        </div>
      </div>

      <div style={{ display: "grid", gap: 8 }}>
        <div className="sub"><strong>Туннель</strong></div>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Длина (мм)</span><input type="number" value={tunnel.length} onChange={(e) => setTunnel({ length: num(e.target.value, 600) })} /></label>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Ширина (мм)</span><input type="number" value={tunnel.width} onChange={(e) => setTunnel({ width: num(e.target.value, 200) })} /></label>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Высота (мм)</span><input type="number" value={tunnel.height} onChange={(e) => setTunnel({ height: num(e.target.value, 200) })} /></label>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Вход (м/с)</span><input type="number" step="0.1" value={tunnel.inletMps} onChange={(e) => setTunnel({ inletMps: num(e.target.value, 10) })} /></label>
        <div className="sub">Размеры и скорость применяются к следующему расчёту; после расчёта синяя рамка строится по реальной сетке поля, поэтому рамка и объёмный поток всегда совпадают.</div>
      </div>

      <div style={{ display: "grid", gap: 8, borderTop: "1px solid var(--line)", paddingTop: 10 }}>
        <div className="sub"><strong>Поток / preview</strong></div>
                <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span style={{ width: 110 }}>Солвер</span>
          <select value={solver} onChange={(e) => setSolver(e.target.value as any)} style={{ flex: 1 }}>
            <option value="viewport3d">3D частицы (viewport, быстрый preview)</option>
            <option value="lbm3d">LBM 3D (Navier-Stokes, Rust, быстро)</option>
            <option value="xlb3d">XLB 3D (JAX/Warp LBM, Apache-2.0)</option>
            <option value="auto">Auto (LBM2D / synthetic)</option>
            <option value="lbm2d">LBM 2D (сечение детали)</option>
            <option value="potential2d">Potential 2D (сечение, preview)</option>
            <option value="synthetic">Synthetic vortex (без геометрии)</option>
          </select>
        </label>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Кадры</span><input type="number" min={4} max={120} value={frames} onChange={(e) => setFrames(num(e.target.value, 24))} /></label>
        {solver !== "lbm3d" && (
          <>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Gamma</span><input type="number" step="0.1" value={gamma} onChange={(e) => setGamma(num(e.target.value, 2))} /></label>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Alpha</span><input type="number" step="0.1" value={alpha} onChange={(e) => setAlpha(num(e.target.value, 0.5))} /></label>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Nu</span><input type="number" step="0.01" value={nu} onChange={(e) => setNu(num(e.target.value, 0.02))} /></label>
          </>
        )}
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button className="primary" disabled={busy} onClick={() => void run()}>
            <Play size={14} style={{ marginRight: 6 }} />
            {busy ? "Считаю..." : "Запустить расчёт"}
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
        {simRunning && (
          <div className="sub" style={{ color: "var(--accent, #3d9bff)" }}>
            Идёт расчёт: вращение и перемещение детали временно заблокированы, чтобы прогон не сбил положение.
          </div>
        )}
        <div style={{ display: "grid", gap: 6 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span style={{ width: 110 }}>Сдвиг X/Y/Z</span>
            <input style={{ width: 72 }} type="number" value={move[0]} onChange={(e) => setMove([num(e.target.value), move[1], move[2]])} />
            <input style={{ width: 72 }} type="number" value={move[1]} onChange={(e) => setMove([move[0], num(e.target.value), move[2]])} />
            <input style={{ width: 72 }} type="number" value={move[2]} onChange={(e) => setMove([move[0], move[1], num(e.target.value)])} />
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span style={{ width: 110 }}>Поворот X/Y/Z</span>
            <input style={{ width: 72 }} type="number" value={rotate[0]} onChange={(e) => setRotate([num(e.target.value), rotate[1], rotate[2]])} />
            <input style={{ width: 72 }} type="number" value={rotate[1]} onChange={(e) => setRotate([rotate[0], num(e.target.value), rotate[2]])} />
            <input style={{ width: 72 }} type="number" value={rotate[2]} onChange={(e) => setRotate([rotate[0], rotate[1], num(e.target.value)])} />
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button disabled={busy || !selected} onClick={() => void applyTransform()}>Применить к детали</button>
          <button disabled={busy || !selected} onClick={centerInTunnel}>Центрировать в туннеле</button>
        </div>
      </div>

      {msg && <div className="sub" style={{ whiteSpace: "pre-wrap" }}>{msg}</div>}
    </div>
  );
}
