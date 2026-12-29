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
  | { type: "tool"; name: string; status: string; sessionID?: string }
  | { type: "step_start"; sessionID?: string }
  | { type: "step_finish"; sessionID?: string }
  | { type: "error"; message: string }
  | { type: "done"; code: number; sessionID?: string };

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
  private projectConfigPath: string | null = null;
  private projectConfigBackup: string | null = null;
  private projectConfigExisted = false;

  get busy(): boolean { return this.proc !== null; }
  get session(): string | null { return this.sessionID; }
  get configured(): boolean { return this.dir !== null; }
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
      "Use the `datum` MCP server for Datum project actions (params, parts, build/check/export, views).",
      "In OpenCode Code Mode, discover tools with `search({namespace:\"datum\"})` and call them as `tools.datum[\"tool_name\"]({...})`.",
      "",
      "Minimal workflow (prefer this, avoid exploratory shell loops):",
      "1) Understand state: `project_info` / `params_list` / `project_brief` (only if needed).",
      "2) Change params: `param_set` / `param_set_many`.",
      "3) Create or edit part code in `parts/<name>.py` (normal file edit). Keep parts parametric (`from params import ...`), use `@part(...)`, return `centre_on_bed(body)`.",
      "4) Build: `part_build` or `build`.",
      "5) Validate: `check_run` (or `check_list` then `check_run`).",
      "6) Show result: `part_view` / `part_views` / `scene_view` when useful.",
      "",
      "- Do NOT run `datum` CLI via shell when an MCP tool exists.",
      "- Do not use FreeCAD/Inventor/Sculta/KiCad MCPs unless the user explicitly asks.",
      "- Web search (serper) is allowed when needed.",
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
    opts: { model?: string; agent?: string },
    onEvent: (ev: OCEvent) => void,
  ): { ok: true } | { ok: false; error: string } {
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

      const args = ["run", "--format", "json", "--auto"];
      if (this.sessionID) { args.push("--session", this.sessionID); }
      if (opts.model) { args.push("--model", opts.model); }
      if (opts.agent) { args.push("--agent", opts.agent); }
      // Inject Datum project context so the agent prefers Datum MCP by default.
      const finalPrompt =
        `[???????? Datum: ?????? ${endpoint.project}. ????????? MCP ?????? \`datum\` ??? ???????? Datum (? Code Mode: search({namespace:"datum"}) ????? tools.datum["..."](...)). ?? ????????? shell ??? datum CLI, ???? ???? MCP ??????????. ?? ????????? FreeCAD/Inventor/Sculta/KiCad MCP ??? ?????? ???????. ??? ????? ??????: param_set -> ?????? parts/*.py -> part_build/build -> check_run -> part_view.]\n\n${prompt}`;
      args.push(finalPrompt);

      const proc = spawn(command, args, {
        cwd: endpoint.project,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      this.proc = proc;
      this.buffer = "";

      const handleLine = (line: string) => {
        const t = line.trim();
        if (!t) return;
        try { fs.appendFileSync(path.join(os.tmpdir(), "datum-opencode-events.log"), t + "\n", "utf8"); } catch {}
        let obj: any;
        try { obj = JSON.parse(t); } catch { return; }
        if (obj.sessionID && typeof obj.sessionID === "string") this.sessionID = obj.sessionID;
        const sid = this.sessionID ?? undefined;
        const type = String(obj.type ?? "");
        const part = obj.part ?? obj;

        // text
        if (type === "text" || (type === "part" && part?.type === "text")) {
          const text = part?.text ?? obj.text ?? "";
          if (text) onEvent({ type: "text", text, sessionID: sid });
          return;
        }

        // tool events
        if (type === "tool_use" || type === "tool_call" || type === "tool" || (type === "part" && (part?.type === "tool" || part?.type === "tool-invocation" || part?.type === "tool-call"))) {
          const name = part?.tool ?? part?.name ?? obj.name ?? "tool";
          const st = part?.state?.status ?? obj.status ?? "";
          onEvent({ type: "tool", name, status: typeof st === "string" ? st : "", sessionID: sid });
          return;
        }

        if (type === "step_start") { onEvent({ type: "step_start", sessionID: sid }); return; }
        if (type === "step_finish") { onEvent({ type: "step_finish", sessionID: sid }); return; }

        if (type === "error") {
          const msg = obj.error?.message ?? obj.message ?? part?.message ?? "Ошибка OpenCode";
          onEvent({ type: "error", message: String(msg) });
          return;
        }

        if (type === "message" && obj.role === "assistant" && typeof obj.content === "string") {
          onEvent({ type: "text", text: obj.content, sessionID: sid });
          return;
        }
        if ((type === "assistant" || type === "message") && obj.message?.content && Array.isArray(obj.message.content)) {
          for (const c of obj.message.content) {
            if (c?.type === "text" && typeof c.text === "string" && c.text) onEvent({ type: "text", text: c.text, sessionID: sid });
          }
          return;
        }      };

      proc.stdout.on("data", (chunk: Buffer) => {
        this.buffer += chunk.toString("utf8");
        let idx;
        while ((idx = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + 1);
          handleLine(line);
        }
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        // forward as error-ish text? keep quiet to avoid noise; but log useful bits
        const s = chunk.toString("utf8").trim();
        if (s) onEvent({ type: "error", message: s });
      });
      proc.on("error", (e) => {
        if (this.proc === proc) this.proc = null;
        onEvent({ type: "error", message: e.message });
        onEvent({ type: "done", code: 1, sessionID: this.sessionID ?? undefined });
      });
      proc.on("close", (code) => {
        if (this.buffer.trim()) { handleLine(this.buffer); this.buffer = ""; }
        if (this.proc === proc) this.proc = null;
        onEvent({ type: "done", code: code ?? 0, sessionID: this.sessionID ?? undefined });
      });

      return { ok: true };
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
