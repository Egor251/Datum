import type { AgentBridge, OCEvent } from "../../../shell/src/preload/index";
import { useEffect, useRef, useState } from "react";
import { Send, Square, Trash2, ListPlus, ImagePlus, X, Eraser } from "lucide-react";

type Attachment = { id: string; name: string; dataUrl: string };
type QueuedItem = { id: string; text: string; files: Attachment[] };
type Msg = { id: string; role: "user" | "assistant" | "system"; text: string; images?: string[] };

function uid() { return Math.random().toString(36).slice(2); }

/** В историю чата не пишем тяжёлые dataURL картинок — только текст. */
function toHistory(msgs: Msg[]) {
  return msgs.map(({ images: _images, ...rest }) => rest);
}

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
    const pat = pick("pattern", "query");
    const p = pick("path");
    if (pat && p) return `${oneLine(pat, 60)} in ${oneLine(p, 90)}`;
    if (pat) return oneLine(pat, 140);
  }
  if (name === "websearch" || name === "webfetch") {
    const q = pick("query", "url");
    if (q) return oneLine(q, 160);
  }
  if (obj && typeof obj === "object") {
    const keys = Object.keys(obj);
    if (keys.length === 0) return "";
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
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [queue, setQueue] = useState<QueuedItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState<string>(() => localStorage.getItem(MODEL_KEY) ?? "");
  const [agentMode, setAgentMode] = useState<string>(() => localStorage.getItem(AGENT_KEY) ?? "");

  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const currentId = useRef<string | null>(null);
  const sessionRef = useRef<string | null>(null);
  const queueRef = useRef<QueuedItem[]>([]);
  const busyRef = useRef(false);
  const activeRunRef = useRef<number | null>(null);
  const sendPromptRef = useRef<(item: QueuedItem) => Promise<void>>(async () => {});
  const pumpRef = useRef<() => void>(() => {});

  useEffect(() => { localStorage.setItem(MODEL_KEY, model); }, [model]);
  useEffect(() => { localStorage.setItem(AGENT_KEY, agentMode); }, [agentMode]);
  useEffect(() => { busyRef.current = busy; }, [busy]);

  useEffect(() => {
    void (agent as any).ocModels().then((r: any) => {
      if (!r?.ok) return;
      setModels(r.models ?? []);
      setModel((prev) => prev || r.models?.[0] || "");
    });
  }, [agent]);

  const runItem = async (item: QueuedItem) => {
    setError(null);
    setBusy(true);
    busyRef.current = true;
    setStatus("Запуск...");
    setMessages((prev) => [...prev, {
      id: uid(),
      role: "user",
      text: item.text,
      images: item.files.length ? item.files.map((f) => f.dataUrl) : undefined,
    }]);
    const res = await (agent as any).ocSend(
      item.text || "Посмотри на изображение и ответь по задаче.",
      {
        model: model || undefined,
        agent: agentMode || undefined,
        files: item.files.map((f) => ({ name: f.name, dataUrl: f.dataUrl })),
      },
    );
    if (!res?.ok) {
      setBusy(false);
      busyRef.current = false;
      setStatus(null);
      activeRunRef.current = null;
      setError(res?.error || "Ошибка отправки");
      setMessages((prev) => [...prev, { id: uid(), role: "system", text: `Ошибка: ${res?.error || "send failed"}` }]);
      return;
    }
    activeRunRef.current = typeof res.runId === "number" ? res.runId : null;
  };
  sendPromptRef.current = runItem;

  const pump = () => {
    if (busyRef.current) return;
    const next = queueRef.current[0];
    if (!next) return;
    const rest = queueRef.current.slice(1);
    queueRef.current = rest;
    setQueue(rest);
    void sendPromptRef.current(next);
  };
  pumpRef.current = pump;

  useEffect(() => {
    const off = agent.onOcEvent((ev: OCEvent) => {
      // Игнорируем события от старого (отменённого/истёкшего) прогона.
      if (typeof ev.runId === "number" && activeRunRef.current != null && ev.runId !== activeRunRef.current) return;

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
        busyRef.current = false;
        setStatus(null);
        currentId.current = null;
        activeRunRef.current = null;
        setMessages((prev) => {
          const next = prev.filter((m) => !(m.role === "assistant" && m.text === ""));
          void agent.ocStatus()
            .then((s) => {
              sessionRef.current = s.sessionID ?? sessionRef.current;
              void (agent as any).ocHistorySet({ messages: toHistory(next), sessionID: sessionRef.current }).catch(() => undefined);
            })
            .catch(() => undefined);
          return next;
        });
        // Надёжная доставка следующего сообщения очереди — через ref на свежую функцию.
        pumpRef.current();
      }
    });
    return () => { off(); };
  }, [agent]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, status, queue]);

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
      } catch { /* нет истории */ }
    })();
  }, [agent]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      void (agent as any).ocHistorySet({ messages: toHistory(messages), sessionID: sessionRef.current }).catch(() => undefined);
    }, 300);
    return () => window.clearTimeout(t);
  }, [messages, agent]);

  const submit = async () => {
    const text = draft.trim();
    const files = attachments;
    if (!text && files.length === 0) return;
    const item: QueuedItem = { id: uid(), text, files };
    setDraft("");
    setAttachments([]);
    if (busyRef.current) {
      const q = [...queueRef.current, item];
      queueRef.current = q;
      setQueue(q);
      setStatus(`В очереди: ${q.length} (отправится после текущего ответа).`);
      return;
    }
    await runItem(item);
  };

  const cancelQueued = (id: string) => {
    const q = queueRef.current.filter((x) => x.id !== id);
    queueRef.current = q;
    setQueue(q);
  };

  const clearQueue = () => {
    queueRef.current = [];
    setQueue([]);
  };

  const abort = async () => {
    clearQueue();
    activeRunRef.current = null;
    await agent.ocAbort();
    setBusy(false);
    busyRef.current = false;
    setStatus("Остановлено.");
  };

  const reset = async () => {
    clearQueue();
    setAttachments([]);
    activeRunRef.current = null;
    await agent.ocReset();
    setMessages([]);
    setError(null);
    setStatus(null);
    setBusy(false);
    busyRef.current = false;
    currentId.current = null;
    sessionRef.current = null;
    void (agent as any).ocHistorySet({ messages: [], sessionID: null }).catch(() => undefined);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  const readImage = (file: File) => {
    if (!file.type.startsWith("image/")) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      if (dataUrl) setAttachments((prev) => [...prev, { id: uid(), name: file.name || "image.png", dataUrl }]);
    };
    reader.readAsDataURL(file);
  };

  const onPick = (list: FileList | null) => {
    if (list) Array.from(list).forEach(readImage);
    if (fileRef.current) fileRef.current.value = "";
  };

  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const imgs = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/"));
    if (imgs.length) {
      e.preventDefault();
      imgs.forEach(readImage);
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
            <div style={{ fontSize: 12 }}>MCP Datum подключён. Выберите модель/агента сверху, напишите задачу и при необходимости прикрепите изображение (кнопка или Ctrl+V).</div>
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} style={{ alignSelf: m.role === "user" ? "flex-end" : "flex-start", maxWidth: "92%", display: "flex", flexDirection: "column", alignItems: m.role === "user" ? "flex-end" : "flex-start", gap: 6 }}>
            {m.images && m.images.length > 0 && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                {m.images.map((src, i) => (
                  <img key={i} src={src} alt="вложение" style={{ maxWidth: 180, maxHeight: 140, borderRadius: 8, border: "1px solid var(--line, #223)", objectFit: "cover" }} />
                ))}
              </div>
            )}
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
              {m.text || (m.images?.length ? "📷 изображение" : "")}
            </div>
          </div>
        ))}
        {busy && (
          <div style={{ color: "var(--muted, #889)", fontSize: 12, padding: "0 4px" }}>{status ?? "..."}</div>
        )}

        {queue.length > 0 && (
          <div style={{ display: "grid", gap: 6, padding: "6px 8px", border: "1px dashed var(--line, #334)", borderRadius: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--muted, #889)", fontSize: 11 }}>
              <ListPlus size={13} />
              <span>В очереди: {queue.length}</span>
              <button className="ghost" style={{ marginLeft: "auto", fontSize: 11, padding: "2px 6px" }} onClick={clearQueue} title="Убрать все ожидающие">
                <Eraser size={12} style={{ marginRight: 4 }} /> очистить
              </button>
            </div>
            {queue.map((q, i) => (
              <div key={q.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--text, #d5dde8)", background: "var(--panel-2, #141b24)", border: "1px solid var(--line, #223)", borderRadius: 6, padding: "5px 8px" }}>
                <span className="sub" style={{ flex: "none" }}>{i + 1}.</span>
                {q.files.length > 0 && <ImagePlus size={13} style={{ flex: "none", color: "var(--muted, #889)" }} />}
                <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {q.text || `📷 ${q.files.length} изображение(й)`}
                </span>
                <button className="icon-button small" title="Убрать из очереди" onClick={() => cancelQueued(q.id)} style={{ flex: "none" }}>
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {error && <div style={{ color: "#ff9a9a", fontSize: 12, padding: "4px 10px", borderTop: "1px solid var(--line, #223)" }}>{error}</div>}

      {attachments.length > 0 && (
        <div style={{ display: "flex", gap: 8, padding: "8px 10px 0", flexWrap: "wrap", borderTop: "1px solid var(--line, #223)" }}>
          {attachments.map((a) => (
            <div key={a.id} style={{ position: "relative" }}>
              <img src={a.dataUrl} alt={a.name} title={a.name} style={{ width: 56, height: 56, objectFit: "cover", borderRadius: 6, border: "1px solid var(--line, #223)" }} />
              <button
                onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== a.id))}
                title="Убрать"
                style={{ position: "absolute", top: -6, right: -6, width: 18, height: 18, borderRadius: "50%", border: "1px solid var(--line, #223)", background: "var(--panel-2, #141b24)", color: "var(--text, #d5dde8)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", padding: 0 }}
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div style={{ display: "flex", gap: 8, padding: 10, borderTop: "1px solid var(--line, #223)", alignItems: "flex-end" }}>
        <input ref={fileRef} type="file" accept="image/*" multiple style={{ display: "none" }} onChange={(e) => onPick(e.target.files)} />
        <button
          className="ghost"
          title="Прикрепить изображение (можно и вставить Ctrl+V)"
          onClick={() => fileRef.current?.click()}
          style={{ padding: "8px 9px", flex: "none" }}
        >
          <ImagePlus size={16} />
        </button>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={busy ? "Сообщение встанет в очередь… (Enter — в очередь)" : "Сообщение OpenCode… (Enter — отправить, Shift+Enter — новая строка, Ctrl+V — картинка)"}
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
            <button className="ghost" onClick={() => void submit()} disabled={!draft.trim() && attachments.length === 0} title="Поставить в очередь" style={{ padding: "8px 10px" }}>
              <ListPlus size={14} />
            </button>
            <button className="ghost" onClick={() => void abort()} title="Остановить и очистить очередь" style={{ padding: "8px 10px" }}>
              <Square size={14} />
            </button>
          </div>
        ) : (
          <button className="primary" onClick={() => void submit()} disabled={!draft.trim() && attachments.length === 0} title="Отправить" style={{ padding: "8px 10px" }}>
            <Send size={14} />
          </button>
        )}
      </div>
    </div>
  );
}
