import { Send, Square, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Msg = { id: string; role: string; text: string; name?: string };

function apiBridge(): any {
  return (window as any).datum?.apiAgent;
}

export function ApiChat() {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const api = apiBridge();
    if (!api) return;
    let alive = true;
    void api.history().then((r: any) => {
      if (!alive) return;
      setMessages(Array.isArray(r?.messages) ? r.messages : []);
      setRunning(Boolean(r?.running));
    }).catch(() => {});
    const off = api.onEvent((event: any) => {
      if (!alive || !event) return;
      if (event.type === "message" && event.message) {
        setMessages((prev) => {
          const m = event.message;
          const i = prev.findIndex((x) => x.id === m.id);
          if (i >= 0) {
            const copy = [...prev];
            copy[i] = { ...copy[i], ...m };
            return copy;
          }
          return [...prev, m];
        });
      } else if (event.type === "delta" && event.id) {
        setMessages((prev) => prev.map((m) => m.id === event.id ? { ...m, text: String(event.text || "") } : m));
      } else if (event.type === "status") {
        setRunning(event.status === "running");
        if (event.status !== "error") setError("");
      } else if (event.type === "error") {
        setError(String(event.error || "??????"));
      }
    });
    return () => { alive = false; off?.(); };
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  async function send() {
    const api = apiBridge();
    const value = text.trim();
    if (!api || !value || running) return;
    setText("");
    setError("");
    const res = await api.send(value).catch((e: any) => ({ ok: false, error: String(e?.message || e) }));
    if (!res?.ok && res?.error) setError(String(res.error));
  }

  async function stop() { await apiBridge()?.stop?.(); }
  async function reset() {
    await apiBridge()?.reset?.();
    setMessages([]);
    setError("");
  }

  return (
    <div className="api-chat" style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <div ref={listRef} style={{ flex: 1, overflow: "auto", padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
        {messages.length === 0 && <div className="sub">API-??? (OpenAI-compatible). ????????? ????? API ? ?????????? ??????, ????? ????????? ?????????.</div>}
        {messages.map((m) => (
          <div key={m.id} style={{ whiteSpace: "pre-wrap", fontSize: 12, lineHeight: 1.4, opacity: m.role === "tool" ? 0.8 : 1 }}>
            <strong>{m.role === "user" ? "??" : m.role === "assistant" ? "??????" : m.name || "tool"}:</strong> {m.text}
          </div>
        ))}
        {error && <div className="alert" role="alert">{error}</div>}
      </div>
      <div style={{ display: "flex", gap: 8, padding: 8, borderTop: "1px solid var(--line)" }}>
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
          placeholder="????????? ??? API-??????..."
          style={{ flex: 1 }}
          disabled={running}
        />
        <button className="icon-button" title="?????????" aria-label="?????????" onClick={() => void send()} disabled={running || !text.trim()}>
          <Send size={15} />
        </button>
        <button className="icon-button" title="????" aria-label="????" onClick={() => void stop()} disabled={!running}>
          <Square size={15} />
        </button>
        <button className="icon-button" title="????????" aria-label="????????" onClick={() => void reset()} disabled={running}>
          <Trash2 size={15} />
        </button>
      </div>
    </div>
  );
}
