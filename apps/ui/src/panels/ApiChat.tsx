import { Send, Square, Trash2, ImagePlus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Msg = { id: string; role: string; text: string; name?: string; images?: string[] };
type Img = { id: string; name: string; dataUrl: string };

function apiBridge(): any {
  return (window as any).datum?.apiAgent;
}

export function ApiChat() {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [images, setImages] = useState<Img[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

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
        const m = event.message;
        setMessages((prev) => {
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
        setError(String(event.error || "Ошибка"));
      }
    });
    return () => { alive = false; off?.(); };
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  const readImage = (file: File) => {
    if (!file.type.startsWith("image/")) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      if (dataUrl) setImages((prev) => [...prev, { id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, name: file.name || "image.png", dataUrl }]);
    };
    reader.readAsDataURL(file);
  };

  async function send() {
    const api = apiBridge();
    const value = text.trim();
    if (!api || running || (!value && images.length === 0)) return;
    const shots = images.map((i) => i.dataUrl);
    setText("");
    setImages([]);
    setError("");
    const res = await api.send(value, { images: shots }).catch((e: any) => ({ ok: false, error: String(e?.message || e) }));
    if (!res?.ok && res?.error) setError(String(res.error));
  }

  async function stop() { await apiBridge()?.stop?.(); }
  async function reset() {
    await apiBridge()?.reset?.();
    setMessages([]);
    setImages([]);
    setError("");
  }

  return (
    <div className="api-chat" style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <div ref={listRef} style={{ flex: 1, overflow: "auto", padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
        {messages.length === 0 && <div className="sub">API-чат (OpenAI-compatible). Настрой режим API в настройках агента, затем отправь сообщение. К картинкам модели с поддержкой vision можно прикрепить изображение (кнопка или Ctrl+V).</div>}
        {messages.map((m) => (
          <div key={m.id} style={{ whiteSpace: "pre-wrap", fontSize: 12, lineHeight: 1.4, opacity: m.role === "tool" ? 0.8 : 1, display: "flex", flexDirection: "column", alignItems: m.role === "user" ? "flex-end" : "flex-start", gap: 4 }}>
            {m.images && m.images.length > 0 && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                {m.images.map((src, i) => (
                  <img key={i} src={src} alt="вложение" style={{ maxWidth: 180, maxHeight: 140, borderRadius: 8, border: "1px solid var(--line, #223)", objectFit: "cover" }} />
                ))}
              </div>
            )}
            <span><strong>{m.role === "user" ? "Вы" : m.role === "assistant" ? "Модель" : m.name || "tool"}:</strong> {m.text}</span>
          </div>
        ))}
        {error && <div className="alert" role="alert">{error}</div>}
      </div>

      {images.length > 0 && (
        <div style={{ display: "flex", gap: 8, padding: "8px 10px 0", flexWrap: "wrap", borderTop: "1px solid var(--line)" }}>
          {images.map((a) => (
            <div key={a.id} style={{ position: "relative" }}>
              <img src={a.dataUrl} alt={a.name} title={a.name} style={{ width: 52, height: 52, objectFit: "cover", borderRadius: 6, border: "1px solid var(--line)" }} />
              <button
                onClick={() => setImages((prev) => prev.filter((x) => x.id !== a.id))}
                title="Убрать"
                style={{ position: "absolute", top: -6, right: -6, width: 18, height: 18, borderRadius: "50%", border: "1px solid var(--line)", background: "var(--panel-2, #141b24)", color: "var(--text)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", padding: 0 }}
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div style={{ display: "flex", gap: 8, padding: 8, borderTop: "1px solid var(--line)", alignItems: "flex-end" }}>
        <input ref={fileRef} type="file" accept="image/*" multiple style={{ display: "none" }} onChange={(e) => { if (e.target.files) Array.from(e.target.files).forEach(readImage); if (fileRef.current) fileRef.current.value = ""; }} />
        <button className="icon-button" title="Прикрепить изображение" aria-label="Прикрепить изображение" onClick={() => fileRef.current?.click()} disabled={running} style={{ flex: "none" }}>
          <ImagePlus size={15} />
        </button>
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const imgs = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/"));
            if (imgs.length) { e.preventDefault(); imgs.forEach(readImage); }
          }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
          placeholder={images.length ? "Подпись к изображению (можно пустую)..." : "Сообщение для API-модели... (Ctrl+V — картинка)"}
          style={{ flex: 1, minWidth: 0 }}
          disabled={running}
        />
        <button className="icon-button primary" title="Отправить" aria-label="Отправить" onClick={() => void send()} disabled={running || (!text.trim() && images.length === 0)}>
          <Send size={15} />
        </button>
        <button className="icon-button" title="Стоп" aria-label="Стоп" onClick={() => void stop()} disabled={!running}>
          <Square size={15} />
        </button>
        <button className="icon-button" title="Очистить" aria-label="Очистить" onClick={() => void reset()} disabled={running}>
          <Trash2 size={15} />
        </button>
      </div>
    </div>
  );
}
