/** Проигрыватель CFD-потока: кадры аналитического NS-вихря, таймлайн, вердикт. */

import { useEffect, useState } from "react";
import { Pause, Play, X } from "lucide-react";

import { endpoint } from "../transport/endpoint";
import { flowDuration, frameAt, useFlow } from "../store/flow";

export function FlowPlayer() {
  const notice = useFlow((s) => s.notice);
  const playback = useFlow((s) => s.playback);
  const t = useFlow((s) => s.t);
  const playing = useFlow((s) => s.playing);
  const loading = useFlow((s) => s.loading);
  const error = useFlow((s) => s.error);
  const [src, setSrc] = useState<string | null>(null);
  const { open, close, dismiss, seek, setPlaying } = useFlow.getState();

  const frame = playback ? frameAt(playback, t) : null;

  useEffect(() => {
    if (!frame) { setSrc(null); return; }
    let alive = true;
    let objectUrl: string | null = null;
    void (async () => {
      const { token } = await endpoint();
      const r = await fetch(frame.url, { headers: { "X-Datum-Token": token } });
      if (!r.ok) return;
      const blob = await r.blob();
      objectUrl = URL.createObjectURL(blob);
      if (alive) setSrc(objectUrl);
    })();
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [frame?.url]);

  useEffect(() => {
    if (!playing || !playback) return;
    let last = performance.now();
    let id = 0;
    const tick = (now: number) => {
      const s = useFlow.getState();
      const next = s.t + (now - last) / 1000;
      last = now;
      if (next >= flowDuration(s.playback!)) {
        s.seek(flowDuration(s.playback!));
        s.setPlaying(false);
        return;
      }
      s.seek(next);
      id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  }, [playing, playback]);

  if (!playback) {
    if (!notice && !error) return null;
    return (
      <div className="vp-bar sim-notice" data-flow="notice">
        {notice && (
          <>
            <span className="good">●</span>
            <span>Симуляция потока ({notice.frames} кадров) готова</span>
            <button disabled={loading} onClick={() => void open()}>
              {loading ? "Загружаю…" : "Показать"}
            </button>
          </>
        )}
        {error && <span className="bad">не показать: {error}</span>}
        <button className="icon-button" aria-label="Скрыть" onClick={dismiss}>
          <X size={14} />
        </button>
      </div>
    );
  }

  const end = flowDuration(playback);
  return (
    <div className="vp-bar sim-player" data-flow="player"
         style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
      {src && (
        <img src={src} alt="поле течения"
             style={{ width: 260, border: "1px solid #4a5568", borderRadius: 4 }} />
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 280 }}>
        <strong>
          Аэродинамическая труба {playback.verdict ? `— ${playback.verdict}` : ""}
        </strong>
        <span className="dim">
          кадра {Math.round(t / Math.max(playback.dt, 1e-6)) + 1} / {playback.frames.length}
          {" · "}t = {t.toFixed(2)} с
          {playback.numbers?.thrust_N !== undefined
            ? ` · тяга ${playback.numbers.thrust_N.toFixed(3)} Н` : ""}
        </span>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button className="icon-button" aria-label="Play/Pause"
                  onClick={() => setPlaying(!playing)}>
            {playing ? <Pause size={14} /> : <Play size={14} />}
          </button>
          <input type="range" min={0} max={end} step={playback.dt} value={t}
                 onChange={(e) => seek(Number(e.target.value))}
                 style={{ flex: 1 }} />
          <button className="icon-button" aria-label="Закрыть" onClick={close}>
            <X size={14} />
          </button>
        </div>
        {playback.assumes && playback.assumes.length > 0 && (
          <span className="dim" title={playback.assumes.join("\n")}>
            допущений солвера: {playback.assumes.length}
          </span>
        )}
      </div>
    </div>
  );
}
