import type { AgentEndpoint } from "./agent";
import type { AgentSettings } from "./agent-settings";

export type ApiChatRole = "user" | "assistant" | "tool" | "system";
export interface ApiChatMessage {
  id: string;
  role: ApiChatRole;
  text: string;
  name?: string;
}

export type ApiAgentEvent =
  | { type: "message"; message: ApiChatMessage }
  | { type: "status"; status: "idle" | "running" | "error" }
  | { type: "error"; error: string };

type OpenAIToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type OpenAIMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  name?: string;
};

function uid(): string {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function getProxyDispatcher(proxyUrl: string | null): Promise<any | undefined> {
  const proxy = (proxyUrl ?? process.env.DATUM_PROXY ?? process.env.HTTPS_PROXY ?? process.env.HTTP_PROXY ?? "").trim();
  if (!proxy) return undefined;
  try {
    const undici: any = await import("undici");
    if (undici?.ProxyAgent) return new undici.ProxyAgent(proxy);
  } catch {
    // ignore: fetch will run without explicit dispatcher
  }
  return undefined;
}

async function postJson(url: string, body: unknown, headers: Record<string, string>, signal: AbortSignal, dispatcher?: any): Promise<any> {
  const init: any = {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  };
  if (dispatcher) init.dispatcher = dispatcher;
  const res = await fetch(url, init);
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = data?.error?.message || data?.error || data?.message || text || `${res.status} ${res.statusText}`;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return data;
}

async function getJson(url: string, headers: Record<string, string>, signal: AbortSignal, dispatcher?: any): Promise<any> {
  const init: any = { headers, signal };
  if (dispatcher) init.dispatcher = dispatcher;
  const res = await fetch(url, init);
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(data?.error || text || `${res.status} ${res.statusText}`);
  return data;
}

export class ApiAgent {
  private messages: OpenAIMessage[] = [];
  private history: ApiChatMessage[] = [];
  private abort: AbortController | null = null;
  private running = false;
  private endpoint: AgentEndpoint | null = null;
  private settings: AgentSettings | null = null;
  private onEvent: ((event: ApiAgentEvent) => void) | null = null;

  setEndpoint(endpoint: AgentEndpoint | null) { this.endpoint = endpoint; }

  configure(settings: AgentSettings) { this.settings = settings; }

  listen(onEvent: (event: ApiAgentEvent) => void) { this.onEvent = onEvent; }

  getHistory(): ApiChatMessage[] { return [...this.history]; }

  isRunning(): boolean { return this.running; }

  reset() {
    this.messages = [];
    this.history = [];
  }

  stop() {
    this.abort?.abort();
  }

  private emit(event: ApiAgentEvent) { this.onEvent?.(event); }

  private pushMessage(message: ApiChatMessage) {
    this.history.push(message);
    this.emit({ type: "message", message });
  }

  private async datumOps(signal: AbortSignal): Promise<any[]> {
    if (!this.endpoint) return [];
    const data = await getJson(`http://127.0.0.1:${this.endpoint.port}/api/ops`, {
      "x-datum-token": this.endpoint.token,
    }, signal);
    return Array.isArray(data?.ops) ? data.ops : [];
  }

  private async callDatumOp(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<any> {
    if (!this.endpoint) throw new Error("Datum endpoint ?? ?????????.");
    const res = await fetch(`http://127.0.0.1:${this.endpoint.port}/api/ops/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-datum-token": this.endpoint.token,
      },
      body: JSON.stringify(args ?? {}),
      signal,
    });
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      throw new Error(data?.error || data?.report || text || `${res.status} ${res.statusText}`);
    }
    return data;
  }

  async send(text: string): Promise<void> {
    const prompt = text.trim();
    if (!prompt || this.running) return;
    if (!this.settings || this.settings.kind !== "api" || !this.settings.api) {
      this.emit({ type: "error", error: "API-????? ?? ????????. ???????? ????????? ?????? ? ???????? API (OpenAI-compatible)." });
      return;
    }
    const api = this.settings.api;
    const key = process.env[api.apiKeyEnv] || "";
    if (!key) {
      this.emit({ type: "error", error: `?? ?????? API ???? ? env-?????????? ${api.apiKeyEnv}.` });
      return;
    }

    this.running = true;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.emit({ type: "status", status: "running" });
    this.pushMessage({ id: uid(), role: "user", text: prompt });
    this.messages.push({ role: "user", content: prompt });

    try {
      const dispatcher = await getProxyDispatcher(this.settings.proxy);
      const ops = await this.datumOps(signal).catch(() => []);
      const toolNames = ops.map((o: any) => String(o.name)).filter(Boolean);
      const opBrief = ops.slice(0, 120).map((o: any) => {
        const args = Array.isArray(o.args) ? o.args.map((a: any) => `${a.name}${a.required ? "*" : ""}`).join(", ") : "";
        return `${o.name}(${args})${o.description ? ` - ${String(o.description).slice(0, 100)}` : ""}`;
      }).join("\n");

      const makeTool = (op: any) => {
        const props: Record<string, any> = {};
        const required: string[] = [];
        for (const a of (Array.isArray(op.args) ? op.args : [])) {
          if (!a?.name) continue;
          props[String(a.name)] = { type: "string", description: String(a.help || a.name) };
          if (a.required) required.push(String(a.name));
        }
        return {
          type: "function",
          function: {
            name: String(op.name),
            description: String(op.description || op.title || op.name).slice(0, 300),
            parameters: {
              type: "object",
              properties: props,
              ...(required.length ? { required } : {}),
            },
          },
        };
      };

      const preferred = new Set(["project_brief","project_validate","part_build","check_run","part_view","section_view","scene_view","measure_distance","measure_probe","param_list","param_get","param_add","param_set","note_add","window_show","file_read","file_write","file_edit"]);
      const opTools = ops.filter((o: any) => preferred.has(String(o.name))).slice(0, 24).map(makeTool);
      const genericTool = {
        type: "function",
        function: {
          name: "datum_op",
          description: "Call any Datum operation by name when no dedicated tool is available.",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "Datum op name" },
              args: { type: "object", description: "Arguments object for the op" },
            },
            required: ["name", "args"],
            additionalProperties: false,
          },
        },
      };
      const tools = [...opTools, genericTool];

      const system: OpenAIMessage = {
        role: "system",
        content: [
          "You are an AI assistant inside Datum (CAD/3D printing workspace).",
          "Use Datum tools to inspect/change the project. Prefer small, safe steps. You can call dedicated tools (preferred) or datum_op fallback.",
          "Common flow: project_brief -> read/modify files -> part_build/project_validate/check_run -> report.",
          "Do not guess project file contents when you can inspect with tools.",
          "If a tool fails, read the error and adjust arguments.",
          toolNames.length ? `Available Datum ops (${toolNames.length}): ${toolNames.join(", ")}` : "Datum ops list unavailable.",
          opBrief ? `Op signatures:\n${opBrief}` : "",
        ].filter(Boolean).join("\n"),
      };

      const headers: Record<string, string> = { authorization: `Bearer ${key}` };
      const baseUrl = api.baseUrl.replace(/\/+$/, "");

      for (let step = 0; step < 8; step++) {
        const payload = {
          model: api.model,
          messages: [system, ...this.messages],
          tools,
          tool_choice: "auto",
          temperature: 0.2,
        };
        const data = await postJson(`${baseUrl}/chat/completions`, payload, headers, signal, dispatcher);
        const choice = data?.choices?.[0];
        const msg = choice?.message;
        if (!msg) throw new Error("?????? ????? ??????.");

        const assistantText = typeof msg.content === "string" ? msg.content : "";
        const toolCalls: OpenAIToolCall[] = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

        this.messages.push({
          role: "assistant",
          content: assistantText || null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        });

        if (assistantText) {
          this.pushMessage({ id: uid(), role: "assistant", text: assistantText });
        }

        if (!toolCalls.length) break;

        for (const call of toolCalls) {
          if (call.type !== "function") {
            const err = `Unsupported tool call: ${call.type}`;
            this.messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ error: err }) });
            this.pushMessage({ id: uid(), role: "tool", name: "tool", text: err });
            continue;
          }
          let parsed: any = {};
          try { parsed = JSON.parse(call.function.arguments || "{}"); } catch { parsed = {}; }
          const fn = call.function?.name || "";
          let opName = fn;
          let opArgs: Record<string, unknown> = (parsed && typeof parsed === "object") ? parsed : {};
          if (fn === "datum_op") {
            opName = String(parsed.name || "");
            opArgs = (parsed.args && typeof parsed.args === "object") ? parsed.args as Record<string, unknown> : {};
          }
          this.pushMessage({ id: uid(), role: "tool", name: opName || fn || "datum_op", text: `? ${opName || fn}` });
          try {
            const result = await this.callDatumOp(opName, opArgs, signal);
            const content = JSON.stringify(result).slice(0, 20000);
            this.messages.push({ role: "tool", tool_call_id: call.id, content });
            this.pushMessage({ id: uid(), role: "tool", name: opName, text: content.slice(0, 4000) });
          } catch (e) {
            const err = e instanceof Error ? e.message : String(e);
            this.messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ error: err }) });
            this.pushMessage({ id: uid(), role: "tool", name: opName, text: `??????: ${err}` });
          }
        }
      }
      this.emit({ type: "status", status: "idle" });
    } catch (e) {
      if (signal.aborted) {
        this.emit({ type: "status", status: "idle" });
        return;
      }
      const err = e instanceof Error ? e.message : String(e);
      this.emit({ type: "error", error: err });
      this.emit({ type: "status", status: "error" });
    } finally {
      this.running = false;
      if (this.abort?.signal === signal) this.abort = null;
    }
  }
}
