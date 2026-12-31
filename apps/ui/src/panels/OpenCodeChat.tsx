import type { AgentBridge, OCEvent } from "../../../shell/src/preload/index";
import { useEffect, useRef, useState } from "react";
import { Send, Square, Trash2, ListPlus } from "lucide-react";

type Msg = { id: string; role: "user" | "assistant" | "system"; text: string };

function uid() { return Math.random().toString(36).slice(2); }

function formatToolDetail(name: string, input?: string): string {
  if (!input) return "";
  let obj: any = undefined;
  try { obj = JSON.parse(input); } catch { /* plain string */ }
  const pick = (...keys: string[]) => {
    if (!obj || typeof obj !== "object") return undefined;
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
  };
  const oneLine = (s: string, max = 140) => {
    const flat = s.replace(/\s+/g, " ").trim();
    return flat.length > max ? flat.slice(0, max) + "…" : flat;
  };

  if (name === "execute" || name === "shell" || name === "bash") {
    const cmd = pick("command", "code", "cmd");
    if (cmd) return oneLine(cmd, 160);
  }
  if (name === "read" || name === "write" || name === "edit") {
    const p = pick("filePath", "path", "file");
    if (p) return oneLine(p, 160);
  }
  if (name === "grep") {
    const pat = pick("pattern", "query");
    const p = pick("path");
    if (pat && p) return `${oneLine(pat, 60)} in ${oneLine(p, 90)}`;
    if (pat) return oneLine(pat, 140);
  }
  if (name === "glob") {
    const pat = pick("pattern", "path");
    if (pat) return oneLine(pat, 140);
  }
  if (name === "websearch" || name === "webfetch") {
    const q = pick("query", "url");
    if (q) return oneLine(q, 160);
  }
  if (obj && typeof obj === "object") {
    const keys = Object.keys(obj);
    if (keys.length === 0) return "";
    // show a compact key=value summary for small inputs
    const parts: string[] = [];
    for (const k of keys.slice(0, 3)) {
      const v = obj[k];
      if (typeof v === "string") parts.push(`${k}: ${oneLine(v, 60)}`);
      else if (typeof v === "number" || typeof v === "boolean") parts.push(`${k}: ${v}`);
      else if (Array.isArray(v)) parts.push(`${k}: [${v.length}]`);
      else if (v && typeof v === "object") parts.push(`${k}: {...}`);
    }
    return parts.join(", ");
  }
  return oneLine(input, 160);
}

const MODEL_KEY = "datum.oc.model";
const AGENT_KEY = "datum.oc.agent";

export function OpenCodeChatPanel({
  agent,
  visible,
}: {
  agent: AgentBridge;
  visible: boolean;
}) {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState<string>(() => localStorage.getItem(MODEL_KEY) ?? "");
  const [agentMode, setAgentMode] = useState<string>(() => localStorage.getItem(AGENT_KEY) ?? "");
  const [queued, setQueued] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const currentId = useRef<string | null>(null);
  const queuedRef = useRef<string | null>(null);
  const sessionRef = useRef<string | null>(null);

  useEffect(() => { localStorage.setItem(MODEL_KEY, model); }, [model]);
  useEffect(() => { localStorage.setItem(AGENT_KEY, agentMode); }, [agentMode]);

  useEffect(() => {
    void (agent as any).ocModels().then((r: any) => {
      if (!r?.ok) return;
      setModels(r.models ?? []);
      setModel((prev) => prev || r.models?.[0] || "");
    });
  }, [agent]);

  const sendPrompt = async (text: string) => {
    setError(null);
    setBusy(true);
    setStatus("Запуск...");
    const res = await (agent as any).ocSend(text, { model: model || undefined, agent: agentMode || undefined });
    if (!res.ok) {
      setBusy(false);
      setStatus(null);
      setError(res.error);
      setMessages((prev) => [...prev, { id: uid(), role: "system", text: `Ошибка: ${res.error}` }]);
    }
  };

  useEffect(() => {
    const off = agent.onOcEvent((ev: OCEvent) => {
      if (ev.type === "text") {
        setMessages((prev) => {
          const id = currentId.current;
          if (id) {
            const idx = prev.findIndex((m) => m.id === id);
            if (idx >= 0) {
              const next = prev.slice();
              next[idx] = { ...next[idx], text: next[idx].text + ev.text };
              return next;
            }
          }
          const nid = uid();
          currentId.current = nid;
          return [...prev, { id: nid, role: "assistant", text: ev.text }];
        });
      } else if (ev.type === "tool") {
        const detail = formatToolDetail(ev.name, ev.input);
        const label = `• ${ev.name}${ev.status ? ` (${ev.status})` : ""}${detail ? ` — ${detail}` : ""}`;
        setStatus(`Инструмент: ${ev.name}${ev.status ? ` (${ev.status})` : ""}`);
        setMessages((prev) => {
          const id = currentId.current;
          if (id) {
            const idx = prev.findIndex((m) => m.id === id);
            if (idx >= 0) {
              const next = prev.slice();
              const cur = next[idx].text;
              // Avoid spamming duplicate "running" lines for the same tool; always show completed/error.
              if (!cur.includes(`• ${ev.name} (`) || ev.status === "completed" || ev.status === "error") {
                next[idx] = { ...next[idx], text: (cur ? cur + "\n" : "") + label + "\n" };
              }
              return next;
            }
          }
          const nid = uid();
          currentId.current = nid;
          return [...prev, { id: nid, role: "assistant", text: label + "\n" }];
        });
      } else if (ev.type === "step_start") {
        const nid = uid();
        currentId.current = nid;
        setMessages((prev) => [...prev, { id: nid, role: "assistant", text: "" }]);
        setStatus("Думаю...");
      } else if (ev.type === "step_finish") {
        setStatus(null);
        currentId.current = null;
      } else if (ev.type === "error") {
        if (ev.message && !ev.message.startsWith("{") && ev.message.length < 500) {
          setError(ev.message);
        }
      } else if (ev.type === "done") {
        setBusy(false);
        setStatus(null);
        currentId.current = null;
        setMessages((prev) => {
          const next = prev.filter((m) => !(m.role === "assistant" && m.text === ""));
          void agent.ocStatus().then((s) => { sessionRef.current = s.sessionID ?? sessionRef.current; void (agent as any).ocHistorySet({ messages: next, sessionID: sessionRef.current }).catch(() => undefined); }).catch(() => undefined);
          return next;
        });
        const q = queuedRef.current;
        if (q) {
          queuedRef.current = null;
          setQueued(null);
          void sendPrompt(q);
        }
      }
    });
    return () => { off(); };
  }, [agent]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, status]);

  useEffect(() => {
    void agent.ocStatus().then((s) => setBusy(s.busy)).catch(() => undefined);
  }, [agent]);

  useEffect(() => {
    void (async () => {
      try {
        const r = await (agent as any).ocHistoryGet();
        if (r?.ok && r.history) {
          const msgs = Array.isArray(r.history.messages) ? r.history.messages : [];
          if (msgs.length > 0) setMessages(msgs);
          if (r.history.sessionID) { sessionRef.current = r.history.sessionID; await (agent as any).ocSessionSet(r.history.sessionID); }
        }
      } catch {}
    })();
  }, [agent]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      void (agent as any).ocHistorySet({ messages, sessionID: sessionRef.current }).catch(() => undefined);
    }, 300);
    return () => window.clearTimeout(t);
  }, [messages, agent]);

  const send = async () => {
    const text = draft.trim();
    if (!text) return;
    if (busy) {
      setQueued(text);
      queuedRef.current = text;
      setDraft("");
      setStatus("Сообщение поставлено в очередь (отправится после ответа).");
      return;
    }
    setDraft("");
    await sendPrompt(text);
  };

  const abort = async () => {
    queuedRef.current = null;
    setQueued(null);
    await agent.ocAbort();
    setBusy(false);
    setStatus("Остановлено.");
  };

  const reset = async () => {
    queuedRef.current = null;
    setQueued(null);
    await agent.ocReset();
    setMessages([]);
    setError(null);
    setStatus(null);
    setBusy(false);
    currentId.current = null;
    sessionRef.current = null;
    void (agent as any).ocHistorySet({ messages: [], sessionID: null }).catch(() => undefined);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div style={{ display: visible ? "flex" : "none", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", borderBottom: "1px solid var(--line, #223)", fontSize: 12, flexWrap: "wrap" }}>
        <span style={{ fontWeight: 600 }}>OpenCode</span>
        <select
          value={model}
          onChange={(e) => setModel(e.target.value)}
          style={{ background: "var(--panel-2, #141b24)", color: "var(--text, #d5dde8)", border: "1px solid var(--line, #223)", borderRadius: 6, padding: "4px 6px", fontSize: 12, maxWidth: 320 }}
          title="Модель"
        >
          {model && !models.includes(model) && <option value={model}>{model}</option>}
          {models.length === 0 && <option value="">Загрузка моделей...</option>}
          {models.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <input
          value={agentMode}
          onChange={(e) => setAgentMode(e.target.value)}
          placeholder="agent (опц.)"
          title="Агент/режим OpenCode (например build/plan), можно оставить пустым"
          style={{ width: 110, background: "var(--panel-2, #141b24)", color: "var(--text, #d5dde8)", border: "1px solid var(--line, #223)", borderRadius: 6, padding: "4px 6px", fontSize: 12 }}
        />
        <span style={{ color: "var(--muted, #889)", flex: 1, minWidth: 80 }}>{status ?? (busy ? "Работает..." : "Готово")}</span>
        <button className="ghost" onClick={() => void reset()} disabled={busy} title="Новый чат" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <Trash2 size={13} /> Новый чат
        </button>
      </div>

      <div ref={listRef} style={{ flex: 1, minHeight: 0, overflow: "auto", padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>
        {messages.length === 0 && (
          <div style={{ color: "var(--muted, #889)", fontSize: 13, padding: 16, textAlign: "center", lineHeight: 1.5 }}>
            <div style={{ marginBottom: 6 }}>Чат OpenCode внутри Datum.</div>
            <div style={{ fontSize: 12 }}>MCP Datum подключён. Выберите модель/агента сверху и напишите задачу.</div>
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} style={{ alignSelf: m.role === "user" ? "flex-end" : "flex-start", maxWidth: "92%" }}>
            <div style={{
              padding: "8px 10px",
              borderRadius: 8,
              whiteSpace: "pre-wrap",
              fontSize: 13,
              lineHeight: 1.45,
              background: m.role === "user" ? "var(--accent-bg, #1e3a5f)" : m.role === "system" ? "rgba(255,120,120,0.08)" : "var(--panel-2, #141b24)",
              border: "1px solid var(--line, #223)",
              color: m.role === "system" ? "#ff9a9a" : "var(--text, #d5dde8)",
            }}>
              {m.text}
            </div>
          </div>
        ))}
        {busy && (
          <div style={{ color: "var(--muted, #889)", fontSize: 12, padding: "0 4px" }}>{status ?? "..."}</div>
        )}
        {queued && (
          <div style={{ color: "var(--muted, #889)", fontSize: 12, padding: "0 4px" }}>В очереди: {queued.slice(0, 120)}{queued.length > 120 ? "…" : ""}</div>
        )}
      </div>

      {error && <div style={{ color: "#ff9a9a", fontSize: 12, padding: "4px 10px", borderTop: "1px solid var(--line, #223)" }}>{error}</div>}

      <div style={{ display: "flex", gap: 8, padding: 10, borderTop: "1px solid var(--line, #223)", alignItems: "flex-end" }}>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={busy ? "Напишите сообщение — оно встанет в очередь..." : "Сообщение OpenCode... (Enter — отправить, Shift+Enter — новая строка)"}
          rows={2}
          style={{
            flex: 1,
            resize: "vertical",
            minHeight: 42,
            maxHeight: 180,
            background: "var(--panel-2, #141b24)",
            color: "var(--text, #d5dde8)",
            border: "1px solid var(--line, #223)",
            borderRadius: 6,
            padding: "8px 10px",
            font: "inherit",
            fontSize: 13,
          }}
        />
        {busy ? (
          <div style={{ display: "flex", gap: 6 }}>
            <button className="ghost" onClick={() => void send()} disabled={!draft.trim()} title="Поставить в очередь" style={{ padding: "8px 10px" }}>
              <ListPlus size={14} />
            </button>
            <button className="ghost" onClick={() => void abort()} title="Остановить" style={{ padding: "8px 10px" }}>
              <Square size={14} />
            </button>
          </div>
        ) : (
          <button className="primary" onClick={() => void send()} disabled={!draft.trim()} title="Отправить" style={{ padding: "8px 10px" }}>
            <Send size={14} />
          </button>
        )}
      </div>
    </div>
  );
}
