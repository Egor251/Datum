import { useEffect, useState } from "react";
import { Move3d, Play, Wind } from "lucide-react";

import { runOp } from "../transport/client";
import { useFlow, DEFAULT_FLOW_VIZ } from "../store/flow";
import { useDoc } from "../store/doc";
import { useUi } from "../store/ui";

function num(v: string, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

type SolverId = "lbm3d" | "xlb3d";

export function FlowPanel() {
  const [frames, setFrames] = useState(48);
  const [solver, setSolver] = useState<SolverId>("lbm3d");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [prog, setProg] = useState<{ percent?: number; message?: string; phase?: string; step?: number; steps?: number } | null>(null);
  const playback = useFlow((s) => s.playback);
  const tunnel = useFlow((s) => s.tunnel);
  const setTunnel = useFlow((s) => s.setTunnel);
  const tunnelPose = useFlow((s) => s.tunnelPose);
  const setTunnelPose = useFlow((s) => s.setTunnelPose);
  const simRunning = useFlow((s) => s.simRunning);
  const viz = useFlow((s) => s.viz);
  const setViz = useFlow((s) => s.setViz);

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
    // В assembly режим Move/Rotate — это испытательная поза трубы.
    if (viewMode === "assembly") {
      setMove([...tunnelPose.move]);
      setRotate([...tunnelPose.rotate]);
      return;
    }
    const pl = build[selected]?.placement;
    if (pl?.move && Array.isArray(pl.move) && pl.move.length === 3) setMove([+pl.move[0] || 0, +pl.move[1] || 0, +pl.move[2] || 0]);
    if (pl?.rotate && Array.isArray(pl.rotate) && pl.rotate.length === 3) setRotate([+pl.rotate[0] || 0, +pl.rotate[1] || 0, +pl.rotate[2] || 0]);
  }, [selected, build, viewMode, tunnelPose]);

  // Живой прогресс решателя: бэкенд пишет .datum/cfd/progress.json, а лёгкая
  // операция cfd_progress его читает. Опрашиваем только пока идёт расчёт.
  useEffect(() => {
    if (!simRunning) { setProg(null); return; }
    let alive = true;
    const tick = async () => {
      try {
        const r = await runOp<any>("cfd_progress", {});
        if (alive && r?.result && !r.result.error) setProg(r.result);
      } catch {
        /* опрос прогресса не должен мешать расчёту */
      }
    };
    void tick();
    const id = window.setInterval(() => void tick(), 700);
    return () => { alive = false; window.clearInterval(id); };
  }, [simRunning]);

  async function run() {
    setBusy(true);
    useFlow.getState().setSimRunning(true);
    setMsg(null);
    try {
      const pose = useUi.getState().viewMode === "assembly" ? "assembly" : "print";
      console.info("[CFD] start", { solver, part: selected, frames, pose, tunnel, tunnelPose: pose === "assembly" ? tunnelPose : undefined });
      const res = await runOp<any>("cfd_sim", {
        part: selected ?? undefined,
        pose,
        solver,
        frames,
        tunnel_length_mm: tunnel.length,
        tunnel_width_mm: tunnel.width,
        tunnel_height_mm: tunnel.height,
        inlet_mps: tunnel.inletMps,
        // В assembly испытание идёт на геометрии сборки + отдельная поза трубы.
        pose_move: pose === "assembly" ? tunnelPose.move : undefined,
        pose_rotate: pose === "assembly" ? tunnelPose.rotate : undefined,
      });
      const result = res.result ?? {};
      if (result?.error) throw new Error(String(result.error));
      const url = result?.playback?.url;
      console.info("[CFD] result", { solver, mode: result?.mode, kind: result?.playback?.kind, url, frames: result?.frames, field: result?.field?.url });
      if (typeof url !== "string" || !url) {
        setMsg(result?.report ?? "Расчёт завершён, но playback URL не найден.");
        return;
      }
      // Primary visualisation is the colour volumetric flow (streamlines +
      // soft packets); tracer frames are only a fallback if the field blob is
      // missing or fails to load.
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
    // Assembly: это поза аэродинамического испытания, она не пишется в
    // placement.yaml печатной раскладки и применяется к CFD на стороне сервера.
    if (viewMode === "assembly") {
      setTunnelPose({ move: [...move] as [number, number, number], rotate: [...rotate] as [number, number, number] });
      setMsg("Испытательная поза трубы обновлена: она будет применена к assembly-геометрии при расчёте.");
      return;
    }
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
    const bb = parts[selected]?.bbox;
    if (!Array.isArray(bb) || bb.length !== 6) { setMsg("Габарит детали ещё не готов — дождись окончания сборки."); return; }
    const cx = (bb[0] + bb[3]) / 2, cy = (bb[1] + bb[4]) / 2, cz = (bb[2] + bb[5]) / 2;
    // Tunnel box is centred on the bed (x, y) and stands on Z = 0..height.
    const target = [bed[0] / 2, bed[1] / 2, tunnel.height * 0.5];
    let next: [number, number, number];
    if (viewMode === "assembly") {
      // В assembly bbox — сырой (ещё без позы) центр c; поза задаётся как
      // c + move = target, поэтому move = target − c (текущий move не учитываем).
      next = [
        +(target[0] - cx).toFixed(3),
        +(target[1] - cy).toFixed(3),
        +(target[2] - cz).toFixed(3),
      ];
    } else {
      next = [
        +(move[0] + target[0] - cx).toFixed(3),
        +(move[1] + target[1] - cy).toFixed(3),
        +(move[2] + target[2] - cz).toFixed(3),
      ];
    }
    setMove(next);
    console.info("[CFD] center in tunnel", { part: selected, mode: viewMode, bbox: bb, target, move: next });
    setMsg(viewMode === "assembly"
      ? `Испытательная поза: центр детали выставлен к центру туннеля (${target.map((v) => v.toFixed(1)).join(", ")} мм): ${next.join(", ")}. Нажми «Применить» (поза трубы).`
      : `Сдвиг выставлен к центру туннеля (${target.map((v) => v.toFixed(1)).join(", ")} мм): ${next.join(", ")}. Нажми «Применить к детали».`);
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
          Реальный 3D-расчёт обтекания геометрии модели решателем LBM D3Q19
          (встроенный Rust или XLB/JAX). Результат — цветные объёмные струи
          (цвет по скорости) прямо в 3D-виде. Для вращения/перемещения детали: M/R.
        </div>
      </div>

      <div style={{ display: "grid", gap: 8 }}>
        <div className="sub"><strong>Туннель</strong></div>
        <label title="Длина расчётной области вдоль потока, мм." style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Длина (мм)</span><input type="number" value={tunnel.length} onChange={(e) => setTunnel({ length: num(e.target.value, 600) })} /></label>
        <label title="Ширина расчётной области (поперёк потока), мм." style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Ширина (мм)</span><input type="number" value={tunnel.width} onChange={(e) => setTunnel({ width: num(e.target.value, 200) })} /></label>
        <label title="Высота расчётной области от стола (Z=0), мм." style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Высота (мм)</span><input type="number" value={tunnel.height} onChange={(e) => setTunnel({ height: num(e.target.value, 200) })} /></label>
        <label title="Скорость на входе в трубу, м/с. В решателе пересчитывается в безразмерную lattice-скорость." style={{ display: "flex", gap: 8, alignItems: "center" }}><span style={{ width: 110 }}>Вход (м/с)</span><input type="number" step="0.1" value={tunnel.inletMps} onChange={(e) => setTunnel({ inletMps: num(e.target.value, 10) })} /></label>
        <div className="sub">Размеры и скорость применяются к следующему расчёту; после расчёта синяя рамка строится по реальной сетке поля, поэтому рамка и объёмный поток всегда совпадают.</div>
      </div>

      <div style={{ display: "grid", gap: 8, borderTop: "1px solid var(--line)", paddingTop: 10 }}>
        <div className="sub"><strong>3D-решатель</strong></div>
        <label
          style={{ display: "flex", gap: 8, alignItems: "center" }}
          title="Какой настоящий 3D LBM-решатель считатет поле."
        >
          <span style={{ width: 110 }}>Солвер</span>
          <select
            value={solver}
            onChange={(e) => setSolver(e.target.value as SolverId)}
            style={{ flex: 1 }}
            title="LBM 3D (Rust): быстрый встроенный D3Q19. XLB 3D: D3Q19 на JAX/Warp (Apache-2.0), медленнее на этом CPU."
          >
            <option value="lbm3d">LBM 3D · Rust D3Q19 (быстрый, встроенный)</option>
            <option value="xlb3d">XLB 3D · JAX/Warp D3Q19 (Apache-2.0)</option>
          </select>
        </label>
        <label
          style={{ display: "flex", gap: 8, alignItems: "center" }}
          title="Число кадров анимации (4–120). Для 3D LBM это также масштаб прогона: число шагов решателя = max(200, кадры×15), а сами кадры — сколько состояний трассеров сохраняется. Больше кадров — плавнее анимация, но дольше расчёт и больше файл."
        >
          <span style={{ width: 110 }}>Кадры</span>
          <input title="Число кадров анимации; для 3D LBM — ещё и масштаб числа шагов (max(200, кадры×15))." type="number" min={4} max={120} value={frames} onChange={(e) => setFrames(num(e.target.value, 24))} />
        </label>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button className="primary" disabled={busy} onClick={() => void run()}>
            <Play size={14} style={{ marginRight: 6 }} />
            {busy ? "Считаю 3D-поток..." : "Запустить расчёт"}
          </button>
          {playback && <span className="sub">Playback загружен ({playback.frames.length} кадров)</span>}
        </div>
        {simRunning && (
          <div style={{ display: "grid", gap: 5 }}>
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(prog?.percent ?? 4)}
              style={{ height: 8, borderRadius: 6, background: "var(--line, rgba(128,150,180,.25))", overflow: "hidden" }}
            >
              <div style={{
                width: `${Math.max(3, Math.min(100, Number(prog?.percent) || 4))}%`,
                height: "100%",
                borderRadius: 6,
                background: "linear-gradient(90deg, #2f7fe0, #5cc2ff)",
                transition: "width .45s ease",
              }} />
            </div>
            <div className="sub" style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {prog?.message || "Подготовка расчёта…"}
              </span>
              {typeof prog?.percent === "number" && <span style={{ flex: "none" }}>{Math.round(prog.percent)}%</span>}
            </div>
          </div>
        )}
      </div>

      <div style={{ borderTop: "1px solid var(--line)", paddingTop: 10, display: "grid", gap: 7 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Wind size={15} />
          <strong>Вид потока</strong>
          <button
            className="sub"
            style={{ marginLeft: "auto", background: "none", border: "none", cursor: "pointer", textDecoration: "underline", padding: 0 }}
            title="Вернуть все пять настроек к значениям по умолчанию"
            onClick={() => setViz({ ...DEFAULT_FLOW_VIZ })}
          >
            сбросить
          </button>
        </div>
        {([
          { key: "density", label: "Плотность линий", min: 200, max: 2000, step: 50, fmt: (v: number) => `${v}`, tip: "Сколько траекторий-струй строится по полю. Больше — плотнее и нагляднее, но тяжелее рендер и перестроение." },
          { key: "speed", label: "Скорость анимации", min: 0.25, max: 3, step: 0.05, fmt: (v: number) => `${v.toFixed(2)}×`, tip: "Только скорость движения светящихся частиц на экране, не физическая скорость входа (она задаётся полем «Вход, м/с» и пересчитывается решателем)." },
          { key: "trail", label: "Длина следа", min: 0.4, max: 2.5, step: 0.1, fmt: (v: number) => `${v.toFixed(1)}×`, tip: "Длина светящегося хвоста вдоль каждой струи." },
          { key: "puff", label: "Размер сгустков", min: 0.5, max: 2.5, step: 0.1, fmt: (v: number) => `${v.toFixed(1)}×`, tip: "Размер мягких объёмных точек-«сгустков», бегущих по струям." },
          { key: "glow", label: "Яркость", min: 0.4, max: 1.6, step: 0.05, fmt: (v: number) => `${v.toFixed(2)}×`, tip: "Множитель яркости линий и сгустков (аддитивное свечение)." },
        ] as const).map((row) => (
          <label key={row.key} title={row.tip} style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span style={{ width: 132, flex: "none" }}>{row.label}</span>
            <input
              type="range"
              min={row.min}
              max={row.max}
              step={row.step}
              value={viz[row.key]}
              onChange={(e) => setViz({ [row.key]: Number(e.target.value) } as Partial<typeof viz>)}
              style={{ flex: 1 }}
            />
            <span className="sub" style={{ width: 46, flex: "none", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{row.fmt(viz[row.key])}</span>
          </label>
        ))}
        <div className="sub">Настройки только для рендера: на расчёт и физику не влияют.</div>
      </div>

      <div style={{ borderTop: "1px solid var(--line)", paddingTop: 10, display: "grid", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Move3d size={15} />
          <strong>Положение модели</strong>
        </div>
        <div className="sub">Выбранная деталь: {selected ?? "не выбрана"}</div>
        <div className="sub">
          {viewMode === "assembly"
            ? "Режим «Сборка»: Move/Rotate задают испытательную позу для аэротрубы (поворот/сдвиг поверх геометрии сборки). В placement.yaml печати это не записывается."
            : "Режим «Печать»: Move/Rotate правят placement.yaml — раскладку детали на столе печати."}
        </div>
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
          <button disabled={busy || simRunning || !selected} onClick={() => void applyTransform()}>Применить к детали</button>
          <button disabled={busy || simRunning || !selected} onClick={centerInTunnel}>Центрировать в туннеле</button>
        </div>
      </div>

      {msg && <div className="sub" style={{ whiteSpace: "pre-wrap" }}>{msg}</div>}
    </div>
  );
}
