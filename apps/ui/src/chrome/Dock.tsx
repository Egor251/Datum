/**
 * Нижняя док-панель: терминал агента, лог, API чат, аэротруба.
 */
import { ChevronDown, ListTree, Puzzle, Settings2, SquareTerminal, Wind } from "lucide-react";
import { useState } from "react";
import { Fault } from "../fault";
import { Log } from "../panels/Log";
import { TerminalPanel } from "../panels/Terminal";
import { ApiChat } from "../panels/ApiChat";
import { FlowPanel } from "../panels/FlowPanel";
import { PluginsPanel } from "../panels/PluginsPanel";
import { useDoc } from "../store/doc";
import { type DockTab, useUi } from "../store/ui";
import { AgentSettingsDialog } from "./AgentSettingsDialog";
import { Grip } from "./Grip";
import { DOCK_DEFAULT } from "./layout";

const TABS: { key: DockTab; label: string; Icon: typeof ListTree }[] = [
  { key: "agent", label: "Агент", Icon: SquareTerminal },
  { key: "log", label: "Лог", Icon: ListTree },
  { key: "api", label: "API чат", Icon: SquareTerminal },
  { key: "flow", label: "Аэротруба", Icon: Wind },
  { key: "plugins", label: "Плагины", Icon: Puzzle },
];

export function Dock() {
  const tab = useUi((s) => s.dock);
  const open = useUi((s) => s.dockOpen);
  const { showDock, toggleDock, setDockHeight } = useUi.getState();
  const running = useDoc((s) => s.jobs.filter((j) => j.status === "running").length);
  const [settingsOpen, setSettingsOpen] = useState(false);

  return (
    <section className="dock panel" style={{ display: open ? "flex" : "none" }} aria-label="Нижняя панель">
      <Grip edge="top" onSize={(px) => setDockHeight(px ?? DOCK_DEFAULT)} />
      <div className="panel-head">
        <div className="tabs underline" role="tablist" aria-label="Нижняя панель">
          {TABS.map(({ key, label, Icon }) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              onClick={() => showDock(key)}
            >
              <Icon size={15} />
              {label}
              {key === "log" && running > 0 && <span className="count busy">{running}</span>}
            </button>
          ))}
        </div>
        <div className="panel-actions">
          {tab === "agent" && (
            <button
              className="icon-button small" title="Настройки агента" aria-label="Настройки агента"
              aria-haspopup="dialog" onClick={() => setSettingsOpen(true)}
            >
              <Settings2 size={16} />
            </button>
          )}
          <button className="icon-button small" title="Скрыть (`)" aria-label="Скрыть" onClick={toggleDock}>
            <ChevronDown size={16} />
          </button>
        </div>
      </div>
      <div className="dock-body">
        <Fault area="Терминал">
          <TerminalPanel visible={open && tab === "agent"} />
        </Fault>
        {tab === "log" && (
          <div className="scroll pad">
            <Fault area="Лог">
              <Log />
            </Fault>
          </div>
        )}

        {tab === "api" && (
          <div style={{ minHeight: 0, height: "100%" }}>
            <Fault area="API чат">
              <ApiChat />
            </Fault>
          </div>
        )}

        {tab === "flow" && (
          <div className="scroll pad">
            <Fault area="Аэротруба">
              <FlowPanel />
            </Fault>
          </div>
        )}

        {tab === "plugins" && (
          <div className="scroll">
            <Fault area="Плагины">
              <PluginsPanel />
            </Fault>
          </div>
        )}
      </div>
      {settingsOpen && <AgentSettingsDialog onClose={() => setSettingsOpen(false)} />}
    </section>
  );
}
