/**
 * Терминал системного Claude Code или Codex. У каждого свой CLI, настройки
 * и авторизация. Временный MCP подключается к серверу открытого проекта.
 */
import { spawn as ptySpawn, type IPty } from "node-pty";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { pythonExe } from "./paths";
import { Backlog } from "./backlog";
import { agentArgs, pluginDir } from "./plugin";
import { proxyEnvironment, type AgentKind, type AgentSettings } from "./agent-settings";

export const AGENT_LABELS: Record<AgentKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  api: "API (OpenAI-compatible)",
};
const MCP_ARGS = ["-m", "datum.cli", "mcp", "--stdio"];

export interface AgentEndpoint {
  port: number;
  token: string;
  project: string;
}

function canExecute(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function agentPaths(kind: AgentKind): string[] {
  const home = os.homedir();
  const names = process.platform === "win32" ? [kind, `${kind}.cmd`, `${kind}.exe`] : [kind];
  const dirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".opencode", "bin"),
    path.join(home, ".bun", "bin"),
    ...(process.env.PATH ?? "").split(path.delimiter).filter((dir) => dir.length > 0),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];
  const out: string[] = [];
  for (const dir of dirs) {
    for (const name of names) out.push(path.join(dir, name));
  }
  // Common app-bundled locations.
  if (kind === "opencode") {
    if (process.platform === "win32") {
      const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
      out.push(path.join(local, "Programs", "ai.opencode.desktop", "opencode-cli.exe"));
      out.push(path.join(local, "opencode", "opencode.exe"));
    } else if (process.platform === "darwin") {
      out.push("/Applications/OpenCode.app/Contents/MacOS/opencode-cli");
      out.push(path.join(home, "Applications", "OpenCode.app", "Contents", "MacOS", "opencode-cli"));
    } else {
      out.push(path.join(home, ".local", "share", "opencode", "opencode"));
    }
  }
  return out;
}

function findAgent(kind: AgentKind, variable: string): string | undefined {
  const explicit = process.env[variable];
  if (explicit) {
    const file = path.resolve(explicit);
    return canExecute(file) ? file : undefined;
  }
  return agentPaths(kind).find(canExecute);
}

export type StartResult = { ok: true; kind: AgentKind; backlog?: string; chat?: boolean } | { ok: false; error: string };

export class Agent {
  private pty: IPty | null = null;
  private dir: string | null = null;
  private provider: AgentKind | null = null;
  private readonly backlog = new Backlog();
  /** ????? ?????? ?????? `claude`, ??; 0 ? ?? ???????. */
  private started = 0;

  get running(): boolean {
    return this.pty !== null;
  }

  get kind(): AgentKind | null {
    return this.provider;
  }

  /** ????? ??????? ???????? `claude` ? ????? ?? ??????? ??????? ?? ??????. */
  get startedAt(): number {
    return this.pty ? this.started : 0;
  }

  /**
   * ??????????? ? ??????? ????? ? ????? 0600 ?????? ?????????? ???????? 0700.
   * MCP-??????? ?????????? ????. Codex ???????? ?????? ?????? ?? ???? ??????.
   */
  private prepare(
    endpoint: AgentEndpoint,
    kind: AgentKind,
    command: string,
  ): { ok: true; args: string[]; env?: Record<string, string> } | { ok: false; error: string } {
    const base = process.env.XDG_RUNTIME_DIR || os.tmpdir();
    this.dir = fs.mkdtempSync(path.join(base, "datum-agent-"));
    const handshake = path.join(this.dir, "handshake.json");
    fs.writeFileSync(
      handshake,
      JSON.stringify({ port: endpoint.port, token: endpoint.token,
                       pid: process.pid, project: endpoint.project }),
      { mode: 0o600, flag: "wx" },
    );
    if (kind === "codex") {
      // ? ???????? ??????? ????? ?????? ???? ?????? datum. ????? ????? ?? .venv.
      return { ok: true, args: ["-I", "-m", "datum.tools.codex_adapter", "launch", command, handshake, pluginDir] };
    }
    if (kind === "opencode") {
      // OpenCode: ???????? MCP-?????? Datum ????? ????????? ??????-????.
      // ????????? ? OPENCODE_CONFIG, ? OPENCODE_CONFIG_CONTENT ??? ?????????????
      // ? ??????? ???????? CLI.
      const configPath = path.join(this.dir, "opencode.json");
      const instructions: string[] = [];
      const skill = path.join(pluginDir, "skills", "datum", "SKILL.md");
      if (fs.existsSync(skill)) instructions.push(skill);
      const config: Record<string, unknown> = {
        $schema: "https://opencode.ai/config.json",
        mcp: {
          servers: {
            datum: {
              type: "local",
              command: [pythonExe, ...MCP_ARGS],
              environment: { DATUM_HANDSHAKE: handshake },
            },
          },
        },
      };
      if (instructions.length > 0) config.instructions = instructions;
      const text = JSON.stringify(config, null, 2);
      fs.writeFileSync(configPath, text, { mode: 0o600, flag: "wx" });
      return {
        ok: true,
        args: [],
        env: {
          OPENCODE_CONFIG: configPath,
          OPENCODE_CONFIG_CONTENT: text,
          DATUM_HANDSHAKE: handshake,
        },
      };
    }
    const config = path.join(this.dir, "mcp.json");
    fs.writeFileSync(
      config,
      JSON.stringify(
        {
          mcpServers: {
            datum: {
              command: pythonExe,
              args: MCP_ARGS,
              env: { DATUM_HANDSHAKE: handshake },
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600, flag: "wx" },
    );
    return agentArgs(config);
  }

  start(
    endpoint: AgentEndpoint,
    size: { cols: number; rows: number },
    onData: (chunk: string) => void,
    onExit: (code: number) => void,
    { kind, proxy }: AgentSettings,
    attachOnly = false,
  ): StartResult {
    if (kind === "opencode") {
      return { ok: false, error: "OpenCode ?????????? ?????????? ??? (?? PTY-????????). ?????? ?????? OpenCode." };
    }
    if (kind === "api") {
      return { ok: false, error: "API-????? ?????????? ??????? API ??? (?? PTY-????????)." };
    }
    if (this.pty && this.provider) {
      this.resize(size.cols, size.rows);
      return { ok: true, kind: this.provider, backlog: this.backlog.text() };
    }
    if (attachOnly) return { ok: false, error: "????? ?????? ??????????." };
    const variable = kind === "claude" ? "DATUM_CLAUDE" : kind === "codex" ? "DATUM_CODEX" : "DATUM_OPENCODE";
    const command = findAgent(kind, variable);
    if (!command) {
      return {
        ok: false,
        error: `${AGENT_LABELS[kind]} ?? ??????. ?????????? CLI ??? ??????? ???? ????? ${variable}.`,
      };
    }
    const env = proxyEnvironment(proxy, process.env);
    env.TERM = "xterm-256color";
    delete env.DATUM_HANDSHAKE;
    delete env.DATUM_DESKTOP_LAUNCH;   // ???? ? ???, ??? ?????? ??? ?? GUI
    delete env.DATUM_SCENARIO;
    delete env.CODEX_THREAD_ID;

    let pty: IPty;
    try {
      const launch = this.prepare(endpoint, kind, command);
      if (!launch.ok) {
        this.cleanup();
        return { ok: false, error: launch.error };
      }

      if (kind === "opencode") {
        // OpenCode uses native chat UI (not PTY). Backend runs via opencode:send IPC.
        this.cleanup();
        this.provider = kind;
        this.started = Date.now();
        return { ok: true, kind, chat: true };
      }
      pty = ptySpawn(kind === "codex" ? pythonExe : command, launch.args ?? [], {
        name: "xterm-256color",
        cols: Math.max(20, size.cols),
        rows: Math.max(5, size.rows),
        // cwd ? ??????? ???????, ??????? Read/Edit/Grep ? ?????? ???????????
        // ???????? ? parts/, params/ ? NOTES.md.
        cwd: endpoint.project,
        env: { ...env, ...(launch.env ?? {}) },
      });
    } catch (e) {
      this.cleanup();
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    this.pty = pty;
    this.provider = kind;
    this.started = Date.now();

    // Обработчики привязаны к СВОЕМУ процессу и своим файлам (идея из Kadr).
    // `stop` не ждёт смерти процесса: убитый claude может выйти уже после
    // того, как запущен следующий, — и прежде его onExit обнулял ссылку на
    // НОВЫЙ процесс (тот оставался без управления), стирал его файлы и
    // сообщал окну «агент вышел», а его поздний вывод ложился в чужой экран.
    const dir = this.dir;
    this.backlog.clear();
    pty.onData((chunk) => {
      if (this.pty !== pty) return;
      this.backlog.push(chunk);
      onData(chunk);
    });
    pty.onExit(({ exitCode }) => {
      removeSessionDir(dir);
      if (this.pty === pty) {
        this.pty = null;
        this.provider = null;
        this.dir = null;
        onExit(exitCode);
      }
    });
    return { ok: true, kind };
  }

  write(data: string): void {
    this.pty?.write(data);
  }

  resize(cols: number, rows: number): void {
    try {
      this.pty?.resize(Math.max(20, cols), Math.max(5, rows));
    } catch {
      /* терминал мог уже закрыться — не беда */
    }
  }

  stop(): void {
    const pty = this.pty;
    this.pty = null;
    this.provider = null;
    try {
      pty?.kill();
    } catch {
      /* уже мёртв */
    }
    this.cleanup();
  }

  private cleanup(): void {
    removeSessionDir(this.dir);
    this.dir = null;
  }
}

function removeSessionDir(dir: string | null): void {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* не прерывать остановку агента */
  }
}
