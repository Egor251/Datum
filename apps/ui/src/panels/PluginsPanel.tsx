import { useEffect, useState } from "react";
import { Puzzle, RefreshCw, Trash2, FolderPlus, Power, AlertTriangle, CheckCircle2 } from "lucide-react";

import { usePlugins } from "../store/plugins";

export function PluginsPanel() {
  const { plugins, dirs, loading, busyId, error, notice, refresh, setEnabled, install, uninstall, clearNotice } = usePlugins();
  const [source, setSource] = useState("");

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <div className="pad" style={{ display: "flex", flexDirection: "column", gap: 12, fontSize: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Puzzle size={15} />
        <strong>Плагины</strong>
        <span className="sub" style={{ marginLeft: "auto" }}>{plugins.length} шт.</span>
        <button className="icon-button small" title="Обновить список" onClick={() => void refresh()} disabled={loading}>
          <RefreshCw size={14} className={loading ? "spin" : ""} />
        </button>
      </div>

      <div className="sub">
        Плагины добавляют операции (<code>@op</code>), солверы и UI-слоты. Манифест — <code>plugin.toml</code> в каталоге плагина.
        Включение подгружает Python-entry сразу; выключение и удаление полностью применяются после перезапуска Datum.
      </div>

      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input
          style={{ flex: 1, minWidth: 0 }}
          placeholder="Путь к каталогу плагина или .zip"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          title="Локальный каталог с plugin.toml или архив .zip"
        />
        <button
          className="primary"
          disabled={busyId === "install" || !source.trim()}
          onClick={() => { void install(source); setSource(""); }}
          title="Установить в пользовательский каталог плагинов"
        >
          <FolderPlus size={14} style={{ marginRight: 6 }} />
          Установить
        </button>
      </div>

      {error && (
        <div className="alert" style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
          <AlertTriangle size={15} style={{ flex: "none", marginTop: 1 }} />
          <span style={{ whiteSpace: "pre-wrap" }}>{error}</span>
        </div>
      )}
      {notice && (
        <div className="sub good" style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <CheckCircle2 size={14} />
          <span style={{ flex: 1 }}>{notice}</span>
          <button className="icon-button small" onClick={clearNotice} title="Скрыть">×</button>
        </div>
      )}

      <div style={{ display: "grid", gap: 10 }}>
        {plugins.map((p) => {
          const busy = busyId === p.id;
          return (
            <div key={`${p.source}:${p.id}`} className="card" style={{ padding: 10, display: "grid", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <strong>{p.name}</strong>
                <span className="sub">v{p.version}</span>
                <span
                  className="sub"
                  title={p.path}
                  style={{ marginLeft: "auto", fontSize: 10, textTransform: "uppercase", letterSpacing: 0.4,
                    padding: "1px 6px", borderRadius: 6, border: "1px solid var(--line)" }}
                >
                  {p.source === "user" ? "пользовательский" : "встроенный"}
                </span>
              </div>
              <div className="sub" style={{ whiteSpace: "pre-wrap" }}>{p.description || "—"}</div>

              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {p.solvers.map((s) => (
                  <span key={s} className="sub" style={{ fontSize: 10, padding: "1px 7px", borderRadius: 999, border: "1px solid var(--line)" }}>
                    солвер: {s}
                  </span>
                ))}
                {p.ops.slice(0, 6).map((o) => (
                  <code key={o} className="sub" style={{ fontSize: 10, padding: "1px 6px", borderRadius: 6, background: "var(--line, rgba(128,150,180,.15))" }}>{o}</code>
                ))}
                {p.ops.length > 6 && <span className="sub" style={{ fontSize: 10 }}>+{p.ops.length - 6}</span>}
              </div>

              {p.error && (
                <div className="sub" style={{ color: "var(--bad, #e5484d)", display: "flex", gap: 6, alignItems: "flex-start" }}>
                  <AlertTriangle size={13} style={{ flex: "none", marginTop: 1 }} />
                  <span style={{ whiteSpace: "pre-wrap" }}>{p.error}</span>
                </div>
              )}

              <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 2 }}>
                <button
                  className={p.enabled ? "primary" : ""}
                  disabled={busy}
                  onClick={() => void setEnabled(p.id, !p.enabled)}
                  title={p.enabled ? "Выключить (применится после перезапуска)" : "Включить и подгрузить"}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  <Power size={13} />
                  {busy ? "…" : p.enabled ? "Включён" : "Выключен"}
                </button>
                <span className="sub" title="Статус загрузки entry в этом процессе">
                  {p.loaded ? "entry загружен" : p.enabled ? "ожидает перезапуска" : "не активен"}
                </span>
                {p.source === "user" && (
                  <button
                    className="icon-button small"
                    style={{ marginLeft: "auto" }}
                    title="Удалить пользовательский плагин"
                    disabled={busy}
                    onClick={() => void uninstall(p.id)}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            </div>
          );
        })}
        {!loading && plugins.length === 0 && <div className="sub">Плагины не найдены.</div>}
      </div>

      {dirs && (
        <div className="sub" style={{ fontSize: 10, wordBreak: "break-all", borderTop: "1px solid var(--line)", paddingTop: 8 }}>
          <div>встроенные: {dirs.bundled}</div>
          <div>пользовательские: {dirs.user}</div>
        </div>
      )}
    </div>
  );
}
