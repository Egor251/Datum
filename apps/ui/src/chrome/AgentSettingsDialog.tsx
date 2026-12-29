import { X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import type { AgentKind, AgentSettings, ApiAgentSettings } from "../../../shell/src/main/agent-settings";
import { useUi } from "../store/ui";
import { AGENT_LABELS, agentBridge } from "../transport/agent";

type ProxyMode = "environment" | "direct" | "custom";

const DEFAULT_API: ApiAgentSettings = {
  baseUrl: "https://api.openai.com/v1",
  model: "",
  apiKeyEnv: "OPENAI_API_KEY",
};

export function AgentSettingsDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [kind, setKind] = useState<AgentKind>("claude");
  const [mode, setMode] = useState<ProxyMode>("environment");
  const [proxy, setProxy] = useState("");
  const [api, setApi] = useState<ApiAgentSettings>(DEFAULT_API);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    let active = true;
    const agent = agentBridge();
    void agent?.settings().then((settings) => {
      if (!active) return;
      setKind(settings.kind);
      setMode(settings.proxy === null ? "environment" : settings.proxy === "" ? "direct" : "custom");
      setProxy(settings.proxy ?? "");
      setApi(settings.api ?? DEFAULT_API);
      useUi.getState().setDefaultAgent(settings.kind);
      setLoaded(true);
    }).catch(() => {
      if (active) setProblem("Не удалось загрузить настройки агента.");
    });
    return () => {
      active = false;
      el?.close();
    };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const agent = agentBridge();
    if (!agent || !loaded || saving) return;
    if (mode === "custom" && !proxy.trim()) {
      setProblem("Укажите адрес прокси и порт.");
      return;
    }
    if (kind === "api" && !api.model.trim()) {
      setProblem("Для API-режима укажите модель.");
      return;
    }
    const settings: AgentSettings = {
      kind,
      proxy: mode === "custom" ? proxy : mode === "direct" ? "" : null,
      api: kind === "api" ? api : (api.model || api.baseUrl !== DEFAULT_API.baseUrl || api.apiKeyEnv !== DEFAULT_API.apiKeyEnv ? api : null),
    };
    setSaving(true);
    setProblem("");
    try {
      const result = await agent.saveSettings(settings);
      if (result.ok) {
        useUi.getState().setDefaultAgent(result.settings.kind);
        onClose();
      } else {
        setProblem(result.error);
      }
    } catch {
      setProblem("Не удалось сохранить настройки агента.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="modal agent-settings"
      aria-labelledby="agent-settings-title"
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}
    >
      <div className="modal-head">
        <h3 id="agent-settings-title">Настройки агента</h3>
        <button className="icon-button small" aria-label="Закрыть" disabled={saving} onClick={onClose}>
          <X size={15} />
        </button>
      </div>
      <form onSubmit={(event) => void save(event)}>
        <label>
          Агент по умолчанию
          <select value={kind} disabled={!loaded || saving} onChange={(event) => setKind(event.target.value as AgentKind)}>
            <option value="claude">{AGENT_LABELS.claude}</option>
            <option value="codex">{AGENT_LABELS.codex}</option>
            <option value="opencode">{AGENT_LABELS.opencode}</option>
            <option value="api">{AGENT_LABELS.api}</option>
          </select>
        </label>

        {kind === "api" && (
          <>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button type="button" className="chip-button" disabled={saving} onClick={() => setApi({ baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", apiKeyEnv: "OPENAI_API_KEY" })}>OpenAI</button>
              <button type="button" className="chip-button" disabled={saving} onClick={() => setApi({ baseUrl: "https://openrouter.ai/api/v1", model: "qwen/qwen-2.5-coder-32b-instruct", apiKeyEnv: "OPENROUTER_API_KEY" })}>OpenRouter/Qwen</button>
              <button type="button" className="chip-button" disabled={saving} onClick={() => setApi({ baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k2", apiKeyEnv: "MOONSHOT_API_KEY" })}>Kimi</button>
              <button type="button" className="chip-button" disabled={saving} onClick={() => setApi({ baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5-coder", apiKeyEnv: "OLLAMA_API_KEY" })}>Local/Ollama</button>
            </div>
            <label>
              Base URL (OpenAI-compatible)
              <input
                type="text"
                value={api.baseUrl}
                onChange={(event) => setApi({ ...api, baseUrl: event.target.value })}
                placeholder="https://api.openai.com/v1"
                spellCheck={false}
                disabled={saving}
              />
            </label>
            <label>
              Модель (например qwen2.5-coder, kimi-k2, gpt-4o-mini)
              <input
                type="text"
                value={api.model}
                onChange={(event) => setApi({ ...api, model: event.target.value })}
                placeholder="qwen2.5-coder"
                spellCheck={false}
                disabled={saving}
              />
            </label>
            <label>
              Env-переменная с API ключом
              <input
                type="text"
                value={api.apiKeyEnv}
                onChange={(event) => setApi({ ...api, apiKeyEnv: event.target.value })}
                placeholder="OPENAI_API_KEY"
                spellCheck={false}
                disabled={saving}
              />
            </label>
            <div className="sub">API-режим использует OpenAI-compatible endpoint (прямой или прокси). Ключ берётся из env-переменной, а не хранится в файле настроек.</div>
          </>
        )}

        <label>
          Прокси
          <select value={mode} disabled={!loaded || saving} onChange={(event) => setMode(event.target.value as ProxyMode)}>
            <option value="environment">Из окружения</option>
            <option value="direct">Напрямую</option>
            <option value="custom">Свой HTTP(S)-прокси</option>
          </select>
        </label>
        {mode === "custom" && (
          <label>
            Адрес прокси и порт
            <input
              type="text" value={proxy} onChange={(event) => setProxy(event.target.value)}
              placeholder="http://127.0.0.1:10808" spellCheck={false} disabled={saving}
            />
          </label>
        )}
        <div className="sub">Настройки применятся при следующем запуске агента.</div>
        {problem && <div className="alert" role="alert">{problem}</div>}
        <div className="agent-settings-actions">
          <button type="submit" className="primary" disabled={!loaded || saving}>Сохранить</button>
        </div>
      </form>
    </dialog>
  );
}
