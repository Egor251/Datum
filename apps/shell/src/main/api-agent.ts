import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { AgentEndpoint } from "./agent";
import type { AgentSettings } from "./agent-settings";

export type ApiChatRole = "user" | "assistant" | "tool" | "system";
export interface ApiChatMessage {
  id: string;
  role: ApiChatRole;
  text: string;
  name?: string;
  /** dataURL изображений, прикреплённых к сообщению (только для живого UI). */
  images?: string[];
}

type OpenAIContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type ApiAgentEvent =
  | { type: "message"; message: ApiChatMessage }
  | { type: "delta"; id: string; text: string }
  | { type: "status"; status: "idle" | "running" | "error" }
  | { type: "error"; error: string };

type OpenAIToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type OpenAIMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | OpenAIContentPart[];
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

async function postChatStream(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  signal: AbortSignal,
  dispatcher: any,
  onDelta: (delta: { text?: string; toolCalls?: any[] }) => void,
): Promise<{ content: string; toolCalls: OpenAIToolCall[] }> {
  const init: any = {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  };
  if (dispatcher) init.dispatcher = dispatcher;
  const res = await fetch(url, init);
  if (!res.ok) {
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    const msg = data?.error?.message || data?.error || data?.message || text || `${res.status} ${res.statusText}`;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  if (!res.body) return { content: "", toolCalls: [] };
  const reader = (res.body as any).getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  const toolCalls: OpenAIToolCall[] = [];

  const applyToolDelta = (deltas: any[]) => {
    for (const d of deltas) {
      const idx = Number(d.index ?? toolCalls.length);
      while (toolCalls.length <= idx) toolCalls.push({ id: `call_${toolCalls.length}`, type: "function", function: { name: "", arguments: "" } });
      if (d.id) toolCalls[idx].id = String(d.id);
      if (d.function?.name) toolCalls[idx].function.name += String(d.function.name);
      if (d.function?.arguments) toolCalls[idx].function.arguments += String(d.function.arguments);
    }
    onDelta({ toolCalls: [...toolCalls] });
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() || "";
    for (const line of parts) {
      const m = line.match(/^data:\s*(.*)$/);
      if (!m) continue;
      const data = m[1].trim();
      if (!data || data === "[DONE]") continue;
      let json: any;
      try { json = JSON.parse(data); } catch { continue; }
      const delta = json?.choices?.[0]?.delta;
      if (!delta) continue;
      if (typeof delta.content === "string" && delta.content) {
        content += delta.content;
        onDelta({ text: content });
      }
      if (Array.isArray(delta.tool_calls)) applyToolDelta(delta.tool_calls);
    }
  }
  return { content, toolCalls: toolCalls.filter((c) => c.function.name) };
}

export class ApiAgent {
  private messages: OpenAIMessage[] = [];
  private history: ApiChatMessage[] = [];
  private abort: AbortController | null = null;
  private running = false;
  private endpoint: AgentEndpoint | null = null;
  private settings: AgentSettings | null = null;
  private onEvent: ((event: ApiAgentEvent) => void) | null = null;
  private loadedForProject: string | null = null;

  setEndpoint(endpoint: AgentEndpoint | null) { this.endpoint = endpoint; }

  configure(settings: AgentSettings) { this.settings = settings; }

  listen(onEvent: (event: ApiAgentEvent) => void) { this.onEvent = onEvent; }

  getHistory(): ApiChatMessage[] { this.loadHistory(); return [...this.history]; }

  isRunning(): boolean { return this.running; }

  reset() {
    this.messages = [];
    this.history = [];
    this.saveHistory();
  }

  stop() {
    this.abort?.abort();
  }

  private emit(event: ApiAgentEvent) { this.onEvent?.(event); }

  private historyFile(): string | null {
    const project = this.endpoint?.project;
    if (!project) return null;
    const base = process.env.APPDATA || process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    const dir = path.join(base, "Datum", "api-chat");
    fs.mkdirSync(dir, { recursive: true });
    const key = createHash("sha1").update(project).digest("hex").slice(0, 16);
    return path.join(dir, `${key}.json`);
  }

  private loadHistory() {
    const project = this.endpoint?.project || null;
    if (!project || this.loadedForProject === project) return;
    this.loadedForProject = project;
    this.messages = [];
    this.history = [];
    const file = this.historyFile();
    if (!file || !fs.existsSync(file)) return;
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(data?.history)) this.history = data.history.filter((m: any) => m && typeof m.id === "string");
      if (Array.isArray(data?.messages)) this.messages = data.messages.filter((m: any) => m && typeof m.role === "string");
    } catch {
      // ignore broken history
    }
  }

  private saveHistory() {
    const file = this.historyFile();
    if (!file) return;
    try {
      // Картинки — тяжёлые dataURL: в истории диска оставляем только текст.
      const history = this.history.slice(-200).map(({ images: _images, ...m }) => m);
      const messages = this.messages.slice(-60).map((m) => {
        if (Array.isArray(m.content)) {
          return { ...m, content: m.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n") || null };
        }
        return m;
      });
      fs.writeFileSync(file, JSON.stringify({ history, messages }, null, 2), "utf8");
    } catch {
      // ignore
    }
  }

  private pushMessage(message: ApiChatMessage) {
    this.history.push(message);
    this.emit({ type: "message", message });
    this.saveHistory();
  }

  private async datumOps(signal: AbortSignal): Promise<any[]> {
    if (!this.endpoint) return [];
    const data = await getJson(`http://127.0.0.1:${this.endpoint.port}/api/ops`, {
      "x-datum-token": this.endpoint.token,
    }, signal);
    return Array.isArray(data?.ops) ? data.ops : [];
  }

  private async callDatumOp(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<any> {
    if (!this.endpoint) throw new Error("Datum endpoint не подключён.");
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

  async send(text: string, images?: string[]): Promise<void> {
    const prompt = text.trim();
    const imageUrls = Array.isArray(images) ? images.filter((s) => typeof s === "string" && s.startsWith("data:image/")) : [];
    if ((!prompt && imageUrls.length === 0) || this.running) return;
    if (!this.settings || this.settings.kind !== "api" || !this.settings.api) {
      this.emit({ type: "error", error: "API-агент не настроен. Открой настройки агента и выбери режим API (OpenAI-compatible)." });
      return;
    }
    const api = this.settings.api;
    const key = process.env[api.apiKeyEnv] || "";
    if (!key) {
      this.emit({ type: "error", error: `Не найден API ключ в env-переменной ${api.apiKeyEnv}.` });
      return;
    }

    this.loadHistory();
    this.running = true;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.emit({ type: "status", status: "running" });
    this.pushMessage({ id: uid(), role: "user", text: prompt || "📷", images: imageUrls.length ? imageUrls : undefined });
    const userContent: OpenAIMessage["content"] = imageUrls.length
      ? [
          ...(prompt ? [{ type: "text" as const, text: prompt }] : []),
          ...imageUrls.map((url) => ({ type: "image_url" as const, image_url: { url } })),
        ]
      : prompt;
    this.messages.push({ role: "user", content: userContent });

    try {
      const dispatcher = await getProxyDispatcher(this.settings.proxy);
      const ops = await this.datumOps(signal).catch(() => []);
      const toolNames = ops.map((o: any) => String(o.name)).filter(Boolean);
      const opBrief = ops.slice(0, 120).map((o: any) => {
        const args = Array.isArray(o.args) ? o.args.map((a: any) => `${a.name}${a.required ? "*" : ""}`).join(", ") : "";
        return `${o.name}(${args})${o.description ? ` - ${String(o.description).slice(0, 100)}` : ""}`;
      }).join("\n");

      const guessSchema = (name: string, help: string) => {
        const n = name.toLowerCase();
        const h = help.toLowerCase();
        if (n === "parts" || n.endsWith("_parts") || n === "names" || n === "targets") return { type: "array", items: { type: "string" } };
        if (n === "args" || n === "values" || n === "overrides" || n === "fields" || (n === "params" && h.includes("объект"))) return { type: "object" };
        if (n.startsWith("is_") || n.startsWith("has_") || ["draft", "force", "hidden", "bed", "ghosts", "arrows", "checks", "confirm", "all"].includes(n) || h.includes("true/false") || h.includes("bool")) return { type: "boolean" };
        if (["limit", "offset", "at", "distance", "tolerance", "u", "gap", "step", "count", "width", "height", "depth", "size"].includes(n) || h.includes("мм") || h.includes("число")) return { type: "number" };
        if (n === "pose") return { type: "string", enum: ["print", "assembly"] };
        return { type: "string" };
      };

      const makeTool = (op: any) => {
        const props: Record<string, any> = {};
        const required: string[] = [];
        for (const a of (Array.isArray(op.args) ? op.args : [])) {
          if (!a?.name) continue;
          const argName = String(a.name);
          const help = String(a.help || a.name);
          props[argName] = { ...guessSchema(argName, help), description: help };
          if (a.required) required.push(argName);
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

      const preferred = new Set(["project_brief", "project_validate", "part_build", "check_run", "part_view", "section_view", "scene_view", "measure_distance", "measure_probe", "param_list", "param_get", "param_add", "param_set", "note_add", "window_show", "file_read", "file_write", "file_edit"]);
      const opTools = ops.filter((o: any) => preferred.has(String(o.name))).slice(0, 24).map(makeTool);
      const genericTool = {
        type: "function",
        function: {
          name: "datum_op",
          description: "Вызвать любую операцию Datum по имени, если нет отдельного инструмента.",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string", description: "Имя операции Datum" },
              args: { type: "object", description: "Аргументы операции" },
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

      const mutatingOps = new Set([
        "file_write", "file_edit", "file_delete", "param_set", "param_add", "param_delete",
        "part_scaffold", "project_rename", "project_init", "project_create", "note_add",
        "assembly_set", "bom_set", "checks_set",
      ]);
      const validatingOps = new Set(["project_validate", "part_build", "check_run"]);

      for (let step = 0; step < 8; step++) {
        const payload = {
          model: api.model,
          messages: [system, ...this.messages],
          tools,
          tool_choice: "auto",
          temperature: 0.2,
          stream: true,
        };
        const assistantId = uid();
        this.pushMessage({ id: assistantId, role: "assistant", text: "" });
        const { content: assistantText, toolCalls } = await postChatStream(
          `${baseUrl}/chat/completions`, payload, headers, signal, dispatcher,
          (delta) => {
            if (typeof delta.text === "string") {
              this.emit({ type: "delta" as any, id: assistantId, text: delta.text } as any);
            }
          },
        );

        if (assistantText) {
          this.emit({ type: "delta" as any, id: assistantId, text: assistantText } as any);
        } else if (!toolCalls.length) {
          // remove empty placeholder
          this.history = this.history.filter((m) => m.id !== assistantId);
        }

        this.messages.push({
          role: "assistant",
          content: assistantText || null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        });

        if (!toolCalls.length) break;

        let didMutate = false;
        let didValidate = false;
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
          const argsPreview = (() => {
            try { const s = JSON.stringify(opArgs); return s.length > 240 ? s.slice(0, 240) + "…" : s; } catch { return "{}"; }
          })();
          this.pushMessage({ id: uid(), role: "tool", name: opName || fn || "datum_op", text: `→ ${opName || fn} ${argsPreview}` });
          try {
            const result = await this.callDatumOp(opName, opArgs, signal);
            const content = JSON.stringify(result).slice(0, 20000);
            this.messages.push({ role: "tool", tool_call_id: call.id, content });
            this.pushMessage({ id: uid(), role: "tool", name: opName, text: `✓ ${content.slice(0, 4000)}` });
            if (mutatingOps.has(opName)) didMutate = true;
            if (validatingOps.has(opName)) didValidate = true;
          } catch (e) {
            const err = e instanceof Error ? e.message : String(e);
            this.messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ error: err }) });
            this.pushMessage({ id: uid(), role: "tool", name: opName, text: `✕ Ошибка: ${err}` });
            if (mutatingOps.has(opName)) didMutate = true;
          }
        }

        // Auto-validate after mutations when model didn't validate/build/check itself.
        if (didMutate && !didValidate && this.endpoint) {
          this.pushMessage({ id: uid(), role: "tool", name: "project_validate", text: "→ project_validate (auto) {}" });
          try {
            const result = await this.callDatumOp("project_validate", {}, signal);
            const content = JSON.stringify(result).slice(0, 20000);
            this.messages.push({ role: "user", content: `[auto-validation after edits]\n${content}\n\nIf there are errors, fix them before finishing.` });
            this.pushMessage({ id: uid(), role: "tool", name: "project_validate", text: `✓ ${content.slice(0, 4000)}` });
          } catch (e) {
            const err = e instanceof Error ? e.message : String(e);
            this.messages.push({ role: "user", content: `[auto-validation after edits failed]\n${err}\n\nFix the project before finishing.` });
            this.pushMessage({ id: uid(), role: "tool", name: "project_validate", text: `✕ Ошибка: ${err}` });
          }
        }
      }
      this.emit({ type: "status", status: "idle" });
      this.saveHistory();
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
      this.saveHistory();
    }
  }
}
