import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type AgentKind = "claude" | "codex" | "opencode" | "api";

export interface ApiAgentSettings {
  /** OpenAI-compatible base URL, e.g. https://api.openai.com/v1 */
  baseUrl: string;
  /** Model id, e.g. qwen2.5-coder, kimi-k2, gpt-4o-mini */
  model: string;
  /** Env var name that contains API key (preferred over storing key in file). */
  apiKeyEnv: string;
}

export interface AgentSettings {
  kind: AgentKind;
  /** null — из окружения; пустая строка — прямое соединение. */
  proxy: string | null;
  /** Настройки для kind="api" (OpenAI-compatible). */
  api: ApiAgentSettings | null;
}

export type SaveAgentSettingsResult =
  | { ok: true; settings: AgentSettings }
  | { ok: false; error: string };

const DEFAULTS: AgentSettings = { kind: "claude", proxy: null, api: null };
const DEFAULT_API: ApiAgentSettings = { baseUrl: "https://api.openai.com/v1", model: "", apiKeyEnv: "OPENAI_API_KEY" };
const HTTP_PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];
const ALL_PROXY_KEYS = ["ALL_PROXY", "all_proxy"];

function settingsFile(env: NodeJS.ProcessEnv): string {
  return path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config"),
    "datum", "agent.json");
}

function checkedApi(data: unknown): ApiAgentSettings | null {
  if (data === null || data === undefined) return null;
  if (!data || typeof data !== "object") throw new Error("Настройки API должны быть объектом.");
  const { baseUrl, model, apiKeyEnv } = data as Record<string, unknown>;
  const url = typeof baseUrl === "string" ? baseUrl.trim() : DEFAULT_API.baseUrl;
  if (!url) throw new Error("Укажите base URL API.");
  if (!URL.canParse(url)) throw new Error("Некорректный base URL API.");
  const m = typeof model === "string" ? model.trim() : "";
  const keyEnv = typeof apiKeyEnv === "string" && apiKeyEnv.trim() ? apiKeyEnv.trim() : DEFAULT_API.apiKeyEnv;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) throw new Error("Имя env-переменной API ключа некорректно.");
  return { baseUrl: url.replace(/\/+$/, ""), model: m, apiKeyEnv: keyEnv };
}

function checkedSettings(data: unknown): AgentSettings {
  if (!data || typeof data !== "object") throw new Error("Ожидался объект настроек агента.");
  const { kind, proxy, api } = data as Record<string, unknown>;
  if (kind !== "claude" && kind !== "codex" && kind !== "opencode" && kind !== "api") throw new Error("Неизвестный агент.");
  if (proxy !== null && typeof proxy !== "string") throw new Error("Некорректный формат прокси.");
  let normalizedProxy: string | null = null;
  if (proxy === null) {
    normalizedProxy = null;
  } else {
    const address = proxy.trim();
    if (address === "") {
      normalizedProxy = "";
    } else {
      const match = /^https?:\/\/(?:\[[0-9a-f:.]+\]|[\w.-]+):(\d{1,5})\/?$/i.exec(address);
      if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535 || !URL.canParse(address)) {
        throw new Error("Задайте HTTP(S)-прокси с портом, например http://127.0.0.1:10808.");
      }
      const url = new URL(address);
      normalizedProxy = `${url.protocol}//${url.hostname}:${Number(match[1])}`;
    }
  }
  const apiSettings = checkedApi(api ?? null);
  if (kind === "api") {
    const a = apiSettings ?? DEFAULT_API;
    if (!a.model) throw new Error("Для API-режима укажите модель.");
    return { kind, proxy: normalizedProxy, api: a };
  }
  return { kind, proxy: normalizedProxy, api: apiSettings };
}

export function loadAgentSettings(env: NodeJS.ProcessEnv = process.env): AgentSettings {
  try {
    return checkedSettings(JSON.parse(fs.readFileSync(settingsFile(env), "utf8")));
  } catch {
    return DEFAULTS;
  }
}

export function saveAgentSettings(
  data: unknown, env: NodeJS.ProcessEnv = process.env,
): SaveAgentSettingsResult {
  let settings: AgentSettings;
  try {
    settings = checkedSettings(data);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  const file = settingsFile(env);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
    return { ok: true, settings };
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* очистка по возможности */ }
    return { ok: false, error: "Не удалось сохранить настройки агента." };
  }
}

export function proxyEnvironment(
  proxy: AgentSettings["proxy"], parent: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env = { ...parent };
  // DATUM_PROXY на крайний случай — но новый выбор всегда побеждает.
  const configured = proxy ?? env.DATUM_PROXY?.trim() ?? null;
  if (proxy !== null) env.DATUM_PROXY = proxy;
  if (configured !== null) {
    for (const key of [...HTTP_PROXY_KEYS, ...ALL_PROXY_KEYS]) delete env[key];
    if (configured) {
      for (const key of HTTP_PROXY_KEYS) env[key] = configured;
    }
  }
  const exclusions = [env.NO_PROXY, env.no_proxy, "127.0.0.1,localhost,::1"]
    .flatMap((value) => value?.split(",").map((host) => host.trim()).filter(Boolean) ?? []);
  env.NO_PROXY = env.no_proxy = [...new Set(exclusions)].join(",");
  return env;
}
