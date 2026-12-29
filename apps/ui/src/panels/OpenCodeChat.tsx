import type { AgentBridge, OCEvent } from "../../../shell/src/preload/index";
import { useEffect, useRef, useState } from "react";
import { Send, Square, Trash2, ListPlus } from "lucide-react";

type Msg = { id: string; role: "user" | "assistant" | "system"; text: string };

function uid() { return Math.random().toString(36).slice(2); }

const MODEL_KEY = "datum.oc.model";
const AGENT_KEY = "datum.oc.agent";

const QUICK_PROMPTS = [
  "?????? ??????????????? ????? 30 ??, ?????? ? ???????.",
  "?????? ????????? ??????? ? ?????? ???????.",
  "??????? ?????? (check_run) ? ?????? ????????.",
];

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
  const [configured, setConfigured] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const currentId = useRef<string | null>(null);
  const queuedRef = useRef<string | null>(null);
  const modelRef = useRef(model);
  const agentModeRef = useRef(agentMode);
  const sessionRef = useRef<string | null>(null);
  const autoFixesRef = useRef(0);

  useEffect(() => { modelRef.current = model; localStorage.setItem(MODEL_KEY, model); }, [model]);
  useEffect(() => { agentModeRef.current = agentMode; localStorage.setItem(AGENT_KEY, agentMode); }, [agentMode]);
  useEffect(() => { queuedRef.current = queued; }, [queued]);

  useEffect(() => {
    void agent.ocModels().then((r) => {
      if (r.ok) {
        setModels(r.models);
        setModel((cur) => {
          if (cur) return cur;
          const pick = r.models.find((m) => m.includes("iceman")) || r.models[0] || "";
          return pick;
        });
      }
    }).catch(() => undefined);
  }, [agent]);

  const sendPrompt = async (text: string, opts?: { auto?: boolean }) => {
    if (!opts?.auto) autoFixesRef.current = 0;
    setError(null);
    setMessages((prev) => [...prev, { id: uid(), role: "user", text }]);
    setBusy(true);
    setStatus("??????...");
    const res = await agent.ocSend(text, { model: modelRef.current || undefined, agent: agentModeRef.current || undefined });
    void agent.ocStatus().then((s: any) => setConfigured(!!s.configured)).catch(() => undefined);
    if (!res.ok) {
      setBusy(false);
      setStatus(null);
      setError(res.error);
      setMessages((prev) => [...prev, { id: uid(), role: "system", text: `??????: ${res.error}` }]);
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
        const label = `[??????????: ${ev.name}${ev.status ? ` (${ev.status})` : ""}]`;
        setStatus(`??????????: ${ev.name}${ev.status ? ` (${ev.status})` : ""}`);
        setMessages((prev) => {
          const id = currentId.current;
          if (id) {
            const idx = prev.findIndex((m) => m.id === id);
            if (idx >= 0) {
              const next = prev.slice();
              const cur = next[idx].text;
              if (!cur.includes(label)) next[idx] = { ...next[idx], text: (cur ? cur + "\n" : "") + label + "\n" };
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
        setStatus("?????...");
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
          void sendPrompt(q, { auto: false });
          return;
        }
        void (async () => {
          if ((ev as any).code !== 0) return;
          if (autoFixesRef.current >= 2) return;
          try {
            const v = await (agent as any).projectValidate();
            if (v && v.ok === false && v.error) {
              autoFixesRef.current += 1;
              const msg = `?????? ?? ???????? ????? ?????????. ??????? ?????? ?? ?????????? ? ????? ????? ??????? ??????.\n\n??????:\n${v.error}`;
              setMessages((prev) => [...prev, { id: uid(), role: "system", text: "???????????? Datum: ?????? ??????, ????????? ?????? ?? ???????????." }]);
              await sendPrompt(msg, { auto: true });
            } else {
              autoFixesRef.current = 0;
            }
          } catch {}
        })();
      }
    });
    return off;
  }, [agent]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, status]);

  useEffect(() => {
    void agent.ocStatus().then((s: any) => { setBusy(!!s.busy); setConfigured(!!s.configured); }).catch(() => undefined);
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
      setStatus("????????? ?????????? ? ??????? (?????????? ????? ??????).");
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
    setStatus("???????????.");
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
    autoFixesRef.current = 0;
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
          title="??????"
        >
          {model && !models.includes(model) && <option value={model}>{model}</option>}
          {models.length === 0 && <option value="">???????? ???????...</option>}
          {models.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <input
          value={agentMode}
          onChange={(e) => setAgentMode(e.target.value)}
          placeholder="agent (optional)"
          style={{ width: 110, background: "var(--panel-2, #141b24)", color: "var(--text, #d5dde8)", border: "1px solid var(--line, #223)", borderRadius: 6, padding: "4px 6px", fontSize: 12 }}
          title="?????/????? OpenCode (?????????????)"
        />
        <span style={{ opacity: 0.7, fontSize: 11 }}>Datum MCP: ????{configured ? " ? ???????? ???????????" : ""} (????? ??? ????? ?????????? ??????????)</span>
        <div style={{ flex: 1 }} />
        <button onClick={() => void reset()} title="????? ???" style={btnStyle}>
          <Trash2 size={14} />
        </button>
        <button onClick={() => void abort()} title="??????????" style={btnStyle} disabled={!busy}>
          <Square size={14} />
        </button>
      </div>

      <div style={{ display: "flex", gap: 6, padding: "6px 10px", borderBottom: "1px solid var(--line, #223)", flexWrap: "wrap" }}>
        {QUICK_PROMPTS.map((p) => (
          <button key={p} onClick={() => { setDraft(p); }} style={chipStyle} title="?????????? ??????">
            {p}
          </button>
        ))}
      </div>

      <div ref={listRef} style={{ flex: 1, minHeight: 0, overflow: "auto", padding: 10, fontSize: 13, lineHeight: 1.45 }}>
        {messages.length === 0 && !busy && (
          <div style={{ opacity: 0.65 }}>
            <div>??? OpenCode ?????? Datum.</div>
            <div style={{ marginTop: 6, fontSize: 12 }}>
              ??? ????? ??????? ?????? ????? ???????????? ??????????? Datum MCP (`part_scaffold`, `param_set`, `part_build/build`, `check_run`, `part_view`).
            </div>
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} style={{ marginBottom: 10, whiteSpace: "pre-wrap" }}>
            <div style={{ fontSize: 11, opacity: 0.6, marginBottom: 2 }}>
              {m.role === "user" ? "??" : m.role === "assistant" ? "OpenCode" : "???????"}
            </div>
            <div>{m.text}</div>
          </div>
        ))}
        {busy && status && <div style={{ opacity: 0.7, fontSize: 12 }}>{status}</div>}
        {queued && <div style={{ opacity: 0.7, fontSize: 12, marginTop: 6 }}>? ???????: {queued}</div>}
      </div>

      {error && <div style={{ padding: "6px 10px", color: "#ff8a8a", fontSize: 12, borderTop: "1px solid var(--line, #223)" }}>{error}</div>}

      <div style={{ display: "flex", gap: 8, padding: 10, borderTop: "1px solid var(--line, #223)" }}>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={busy ? "???????? ????????? ????????? (??????? ? ???????)..." : "???????? OpenCode... (Enter ? ?????????, Shift+Enter ? ????? ??????)"}
          rows={3}
          style={{ flex: 1, resize: "vertical", minHeight: 54, maxHeight: 180, background: "var(--panel-2, #141b24)", color: "var(--text, #d5dde8)", border: "1px solid var(--line, #223)", borderRadius: 8, padding: 8, fontSize: 13 }}
        />
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <button onClick={() => void send()} title={busy ? "????????? ? ???????" : "?????????"} style={btnStyle}>
            {busy ? <ListPlus size={16} /> : <Send size={16} />}
          </button>
        </div>
      </div>
    </div>
  );
}

const btnStyle: React.CSSProperties = {
  background: "var(--panel-2, #141b24)",
  color: "var(--text, #d5dde8)",
  border: "1px solid var(--line, #223)",
  borderRadius: 8,
  padding: "8px 10px",
  cursor: "pointer",
};

const chipStyle: React.CSSProperties = {
  background: "transparent",
  color: "var(--text, #d5dde8)",
  border: "1px solid var(--line, #223)",
  borderRadius: 999,
  padding: "4px 8px",
  fontSize: 11,
  cursor: "pointer",
  opacity: 0.9,
};
