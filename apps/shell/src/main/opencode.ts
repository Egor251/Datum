import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pythonExe } from "./paths";
import { pluginDir } from "./plugin";
import { proxyEnvironment, type AgentSettings } from "./agent-settings";

function readJsonc(file: string): any {
  try {
    const raw = fs.readFileSync(file, "utf8");
    // minimal jsonc: strip // and /* */ comments
    const noBlock = raw.replace(/\/\*[\s\S]*?\*\//g, "");
    const noLine = noBlock.replace(/^\s*\/\/.*$/gm, "");
    return JSON.parse(noLine);
  } catch {
    return null;
  }
}

const MCP_ARGS = ["-m", "datum.cli", "mcp", "--stdio"];

export type OCEvent =
  | { type: "text"; text: string; sessionID?: string }
  | { type: "tool"; name: string; status: string; input?: string; sessionID?: string }
  | { type: "step_start"; sessionID?: string }
  | { type: "step_finish"; sessionID?: string }
  | { type: "error"; message: string }
  | { type: "done"; code: number; sessionID?: string };

/**
 * Поток JSON-событий пишется в temp-лог только по явному включению
 * DATUM_OPENCODE_DEBUG=1: в обычном запуске это и блокирующий appendFileSync
 * на каждом событии, и неограниченный рост файла с чувствительным текстом.
 */
const OC_DEBUG = process.env.DATUM_OPENCODE_DEBUG === "1" || process.env.DATUM_OPENCODE_DEBUG === "true";
function debugEvent(line: string): void {
  if (!OC_DEBUG) return;
  try { fs.appendFileSync(path.join(os.tmpdir(), "datum-opencode-events.log"), line + "\n", "utf8"); } catch { /* ignore */ }
}

function canExecute(file: string): boolean {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
}

function findOpencode(): string | undefined {
  const explicit = process.env.DATUM_OPENCODE;
  if (explicit) { const f = path.resolve(explicit); return canExecute(f) ? f : undefined; }
  const home = os.homedir();
  const names = process.platform === "win32" ? ["opencode", "opencode.cmd", "opencode.exe"] : ["opencode"];
  const dirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".opencode", "bin"),
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin",
  ];
  const out: string[] = [];
  for (const d of dirs) for (const n of names) out.push(path.join(d, n));
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    out.push(path.join(local, "Programs", "ai.opencode.desktop", "opencode-cli.exe"));
    out.push(path.join(local, "opencode", "opencode.exe"));
  } else if (process.platform === "darwin") {
    out.push("/Applications/OpenCode.app/Contents/MacOS/opencode-cli");
  }
  return out.find(canExecute);
}

export function listOpencodeModels(): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const command = findOpencode();
    if (!command) { resolve({ ok: false, error: "OpenCode не найден." }); return; }
    const proc = spawn(command, ["models"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    proc.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    proc.on("error", (e) => resolve({ ok: false, error: e.message }));
    proc.on("close", (code) => {
      if (code !== 0) { resolve({ ok: false, error: "Не удалось получить список моделей." }); return; }
      const models = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      resolve({ ok: true, models });
    });
  });
}

export class OpenCodeChat {
  private proc: ChildProcess | null = null;
  private dir: string | null = null;
  private sessionID: string | null = null;
  private buffer = "";
  private runSeq = 0;
  private projectConfigPath: string | null = null;
  private projectConfigBackup: string | null = null;
  private projectConfigExisted = false;

  get busy(): boolean { return this.proc !== null; }
  get session(): string | null { return this.sessionID; }
  setSession(id: string | null) { if (!this.proc) this.sessionID = id; }

  private prepare(endpoint: { port: number; token: string; project: string }) {
    const base = process.env.XDG_RUNTIME_DIR || os.tmpdir();
    this.dir = fs.mkdtempSync(path.join(base, "datum-oc-"));
    const handshake = path.join(this.dir, "handshake.json");
    fs.writeFileSync(handshake, JSON.stringify({ port: endpoint.port, token: endpoint.token, pid: process.pid, project: endpoint.project }), { mode: 0o600, flag: "wx" });
    const configPath = path.join(this.dir, "opencode.json");
    const instructions: string[] = [];
    const skill = path.join(pluginDir, "skills", "datum", "SKILL.md");
    if (fs.existsSync(skill)) instructions.push(skill);
    // Project context instruction so the agent prefers Datum tools over other CAD MCPs.
    const contextPath = path.join(this.dir, "DATUM_CONTEXT.md");
    const context = [
      "# Datum project context",
      "",
      `You are running inside the Datum desktop app for project: ${endpoint.project}`,
      "",
      "- Use the `datum` MCP server tools for project/CAD/geometry/print tasks in this project.",
      "- Do not use FreeCAD/other CAD tools unless the user explicitly asks for them.",
      "- Project files (parts/, params/, NOTES.md, datum.toml) are in the project directory.",
      "- If the user asks to create/edit a model/part in this project, use Datum MCP tools and project workflow.",
    ].join("\n");
    fs.writeFileSync(contextPath, context, { mode: 0o600, flag: "wx" });
    instructions.push(contextPath);

    // Build merged config: global + Datum MCP + disable conflicting CAD MCPs (keep serper).
    const globalPath = path.join(os.homedir(), ".config", "opencode", "opencode.jsonc");
    const globalCfg = readJsonc(globalPath) ?? {};
    const merged = { ...globalCfg, $schema: "https://opencode.ai/config.json" };
    const mcp = (merged.mcp && typeof merged.mcp === "object") ? { ...merged.mcp } : {};
    const servers = (mcp.servers && typeof mcp.servers === "object") ? { ...mcp.servers } : {};
    servers.datum = { type: "local", command: [pythonExe, ...MCP_ARGS], environment: { DATUM_HANDSHAKE: handshake } };
    // soft-conflict: disable other CAD MCPs for Datum launch, keep serper
    for (const name of ["freecad", "inventor", "sculta", "kicad"]) {
      const prev = (servers[name] && typeof servers[name] === "object") ? servers[name] : {};
      servers[name] = { ...prev, enabled: false };
    }
    mcp.servers = servers;
    merged.mcp = mcp;
    const prevInstructions = Array.isArray(merged.instructions) ? merged.instructions : [];
    merged.instructions = [...prevInstructions, ...instructions];
    fs.writeFileSync(configPath, JSON.stringify(merged, null, 2), { mode: 0o600, flag: "wx" });

    // v2 regression workaround: OPENCODE_CONFIG env is ignored; write project config.
    try {
      const ocDir = path.join(endpoint.project, ".opencode");
      fs.mkdirSync(ocDir, { recursive: true });
      const projCfg = path.join(ocDir, "opencode.jsonc");
      if (fs.existsSync(projCfg)) {
        this.projectConfigExisted = true;
        this.projectConfigBackup = fs.readFileSync(projCfg, "utf8");
      } else {
        this.projectConfigExisted = false;
        this.projectConfigBackup = null;
      }
      this.projectConfigPath = projCfg;
      fs.writeFileSync(projCfg, JSON.stringify(merged, null, 2), { encoding: "utf8" });
    } catch {
      // ignore; env vars may still work in future versions
    }
    return { configPath, handshake };
  }

  send(
    prompt: string,
    endpoint: { port: number; token: string; project: string },
    settings: AgentSettings,
    opts: { model?: string; agent?: string; files?: { name: string; dataUrl?: string; path?: string }[] },
    onEvent: (ev: OCEvent) => void,
  ): { ok: true; runId: number } | { ok: false; error: string } {
    if (this.proc) return { ok: false, error: "OpenCode уже отвечает." };
    const command = findOpencode();
    if (!command) return { ok: false, error: "OpenCode не найден. Установите CLI или задайте путь через DATUM_OPENCODE." };
    try {
      if (!this.dir) this.prepare(endpoint);
      // refresh handshake project/port each time? keep same dir; handshake is fine.
      // but config was written once; reuse.
      const configPath = path.join(this.dir!, "opencode.json");
      const env = proxyEnvironment(settings.proxy, process.env);
      env.OPENCODE_CONFIG = configPath;
      env.DATUM_HANDSHAKE = path.join(this.dir!, "handshake.json");
      delete env.OPENCODE_CONFIG_CONTENT;

      // Вложения (изображения): CLI принимает повторяемый --file/-f. Картинки из
      // renderer приходят dataURL — сохраняем их в каталог чата; пути с диска
      // используем как есть.
      const attachPaths: string[] = [];
      const files = Array.isArray(opts.files) ? opts.files : [];
      if (files.length) {
        const upDir = path.join(this.dir!, "uploads");
        fs.mkdirSync(upDir, { recursive: true });
        files.forEach((f, i) => {
          try {
            if (f.path && fs.existsSync(f.path)) { attachPaths.push(f.path); return; }
            const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(f.dataUrl ?? "");
            if (!m) return;
            const mime = m[1] || "image/png";
            const ext = (f.name && /\.[a-z0-9]{2,5}$/i.exec(f.name)?.[0])
              || (mime.includes("jpeg") ? ".jpg" : mime.includes("webp") ? ".webp" : mime.includes("gif") ? ".gif" : ".png");
            const safe = `att_${Date.now()}_${i}${ext}`.replace(/[^\w.\-]/g, "_");
            const target = path.join(upDir, safe);
            const b64 = m[2] ? m[3] : Buffer.from(decodeURIComponent(m[3]), "utf8").toString("base64");
            fs.writeFileSync(target, Buffer.from(b64, "base64"));
            attachPaths.push(target);
          } catch { /* пропускаем битое вложение, не валим отправку */ }
        });
      }

      const runId = ++this.runSeq;
      const emit = (ev: OCEvent) => {
        const out: OCEvent & { runId: number } = { ...ev, runId };
        onEvent(out);
      };

      const args = ["run", "--format", "json", "--auto"];
      if (this.sessionID) { args.push("--session", this.sessionID); }
      if (opts.model) { args.push("--model", opts.model); }
      if (opts.agent) { args.push("--agent", opts.agent); }
      for (const fp of attachPaths) { args.push("--file", fp); }
      // Inject Datum project context so the agent prefers Datum MCP by default.
      const finalPrompt =
        `[Контекст Datum: текущий проект ${endpoint.project}.
Используй MCP сервер datum для задач проекта (детали/параметры/сборка/проверки/экспорт). Не используй FreeCAD/KiCad/другие CAD MCP в этом проекте, если пользователь явно не попросил.
Для простой детали: при необходимости project_brief/params_list, затем создай/обнови parts/<name>.py и добавь параметры через param_set, затем вызови part_build. Не делай лишних shell/python-разведок, если хватает MCP инструментов Datum.
После создания/изменения детали обязательно вызови part_build для этой детали и кратко сообщи результат.]` + "\n\n" + prompt;
      args.push(finalPrompt);

      const proc = spawn(command, args, {
        cwd: endpoint.project,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.proc = proc;
      this.buffer = "";

      // Сторож полного молчания: долгая генерация/инструмент шлёт события и
      // сбрасывает таймер; 15 минут без единого байта означает зависание CLI
      // (например, незакрывшийся потомок MCP держит дескрипторы). Убиваем —
      // close дошлёт done, и очередь UI не останется висеть навсегда.
      const IDLE_MS = 15 * 60_000;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          emit({ type: "error", message: "OpenCode не отвечал 15 минут — процесс остановлен по таймауту простоя." });
          try { proc.kill(); } catch { /* уже завершился */ }
        }, IDLE_MS);
      };
      const clearIdle = () => { if (idleTimer) clearTimeout(idleTimer); idleTimer = null; };
      armIdle();

      const handleLine = (line: string) => {
        const t = line.trim();
        if (!t) return;
        debugEvent(t);
        let obj: any;
        try { obj = JSON.parse(t); } catch { return; }
        if (obj.sessionID && typeof obj.sessionID === "string") this.sessionID = obj.sessionID;
        const sid = this.sessionID ?? undefined;
        const type = String(obj.type ?? "");
        const part = obj.part ?? obj;

        // text
        if (type === "text" || (type === "part" && part?.type === "text")) {
          const text = part?.text ?? obj.text ?? "";
          if (text) emit({ type: "text", text, sessionID: sid });
          return;
        }

        // tool events
        if (type === "tool_use" || type === "tool_call" || type === "tool" || (type === "part" && (part?.type === "tool" || part?.type === "tool-invocation" || part?.type === "tool-call"))) {
          const name = part?.tool ?? part?.name ?? obj.name ?? "tool";
          const st = part?.state?.status ?? obj.status ?? "";
          const rawInput = part?.state?.input ?? part?.input ?? obj.input ?? obj.args ?? obj.arguments;
          let input = "";
          if (rawInput !== undefined) {
            try {
              input = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
              if (input.length > 300) input = input.slice(0, 300) + "…";
            } catch { input = String(rawInput); }
          }
          emit({ type: "tool", name, status: typeof st === "string" ? st : "", input: input || undefined, sessionID: sid });
          return;
        }

        if (type === "step_start") { emit({ type: "step_start", sessionID: sid }); return; }
        if (type === "step_finish") { emit({ type: "step_finish", sessionID: sid }); return; }

        if (type === "error") {
          const msg = obj.error?.message ?? obj.message ?? part?.message ?? "Ошибка OpenCode";
          emit({ type: "error", message: String(msg) });
          return;
        }

        if (type === "message" && obj.role === "assistant" && typeof obj.content === "string") {
          emit({ type: "text", text: obj.content, sessionID: sid });
          return;
        }
        if ((type === "assistant" || type === "message") && obj.message?.content && Array.isArray(obj.message.content)) {
          for (const c of obj.message.content) {
            if (c?.type === "text" && typeof c.text === "string" && c.text) emit({ type: "text", text: c.text, sessionID: sid });
          }
          return;
        }      };

      proc.stdout.on("data", (chunk: Buffer) => {
        armIdle();
        this.buffer += chunk.toString("utf8");
        let idx;
        while ((idx = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + 1);
          handleLine(line);
        }
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        armIdle();
        // stderr у `opencode run` содержит и ворнинги MCP/сервиса: не превращаем
        // каждый чанк в красную ошибку UI. Показываем только строки, похожие на
        // реальный сбой; полный stderr пишется в отладочный лог при OC_DEBUG.
        const s = chunk.toString("utf8");
        if (OC_DEBUG) debugEvent("[stderr] " + s.trim());
        for (const raw of s.split(/\r?\n/)) {
          const line = raw.trim();
          if (!line || line.length > 400) continue;
          if (/\b(error|fatal|exception|failed|unauthorized|forbidden|rate[- ]?limit|invalid|cannot)\b/i.test(line)) {
            emit({ type: "error", message: line });
          }
        }
      });
      proc.on("error", (e) => {
        clearIdle();
        if (this.proc === proc) this.proc = null;
        emit({ type: "error", message: e.message });
        emit({ type: "done", code: 1, sessionID: this.sessionID ?? undefined });
      });
      proc.on("close", (code) => {
        clearIdle();
        if (this.buffer.trim()) { handleLine(this.buffer); this.buffer = ""; }
        if (this.proc === proc) this.proc = null;
        emit({ type: "done", code: code ?? 0, sessionID: this.sessionID ?? undefined });
      });

      return { ok: true, runId };
    } catch (e) {
      this.proc = null;
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  abort(): void {
    const p = this.proc;
    this.proc = null;
    try { p?.kill(); } catch { /* ignore */ }
  }

  reset(): void {
    this.abort();
    this.sessionID = null;
    const dir = this.dir;
    this.dir = null;
    if (dir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    // restore project opencode config
    const p = this.projectConfigPath;
    if (p) {
      try {
        if (this.projectConfigExisted && this.projectConfigBackup !== null) {
          fs.writeFileSync(p, this.projectConfigBackup, { encoding: "utf8" });
        } else if (!this.projectConfigExisted) {
          fs.unlinkSync(p);
          // remove .opencode dir if empty
          const d = path.dirname(p);
          const items = fs.readdirSync(d);
          if (items.length === 0) fs.rmdirSync(d);
        }
      } catch { /* ignore */ }
    }
    this.projectConfigPath = null;
    this.projectConfigBackup = null;
    this.projectConfigExisted = false;
  }

  dispose(): void { this.reset(); }
}
