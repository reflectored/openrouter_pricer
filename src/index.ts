#!/usr/bin/env bun
/**
 * orp — pick an OpenRouter upstream provider for a known model, then launch
 * `ori pi` with that provider pinned through a small Pi extension.
 */

import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  cancel,
  confirm,
  intro,
  isCancel,
  log,
  outro,
  password,
  select,
  spinner,
  text,
} from "@clack/prompts";
import {
  deleteKeyringKey,
  getKeyringKey,
  keyringBackend,
  keyringLocation,
  setKeyringKey,
} from "./keyring.ts";
import { ensurePiCredential } from "./pi-auth.ts";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
// Landed-cost model calibrated from observed agent usage: ~94.9% of prompt
// tokens hit the provider cache and completion is ~1.45% of prompt tokens.
// Override with ORP_CACHE_HIT_RATE (0..1) and ORP_OUTPUT_RATIO (>= 0).
const DEFAULT_CACHE_HIT_RATE = 0.9487;
const DEFAULT_OUTPUT_RATIO = 0.01454;
const ROUTING_EXTENSION = fileURLToPath(
  new URL("./routing-extension.ts", import.meta.url)
);

type SortMode = "price" | "tps" | "value";

interface CliOptions {
  model?: string;
  apiKey?: string;
  provider?: string;
  reasoningEffort?: string;
  sort: SortMode;
  allowFallbacks: boolean;
  list: boolean;
  json: boolean;
  noLaunch: boolean;
  noKeyring: boolean;
  noOriLogin: boolean;
  yes: boolean;
  passthrough: string[];
}

interface EndpointPricing {
  prompt?: string;
  completion?: string;
  input_cache_read?: string;
}

interface Percentiles {
  p50?: number;
  p75?: number;
  p90?: number;
  p99?: number;
}

interface RawEndpoint {
  name: string;
  provider_name?: string;
  tag?: string;
  status?: number;
  quantization?: string | null;
  pricing?: EndpointPricing;
  throughput_last_30m?: Percentiles | null;
  latency_last_30m?: Percentiles | null;
  uptime_last_30m?: number | null;
  supported_parameters?: string[];
}

interface ProviderRow {
  slug: string;
  baseSlug: string;
  provider: string;
  tag: string;
  quantization: string;
  supportsStrictTools: boolean;
  inputPerM: number;
  outputPerM: number;
  cachedPerM: number;
  totalPerM: number;
  tps: number;
  latency: number;
  uptime: number;
  score: number;
}

const usage = `
orp — choose an OpenRouter provider and launch ori pi

Usage:
  orp [--model <id>] [options] [-- <ori-pi args>]
  orp --model deepseek/deepseek-chat
  orp --model deepseek/deepseek-chat --provider deepinfra --yes

Model:
  --model, -m <id>          OpenRouter model id (or set MODEL / OPENROUTER_MODEL)
                             If omitted, orp prompts for it.

Provider selection:
  --api-key <key>            OpenRouter key for the pricing API (throughput/latency)
  --no-keyring               Do not read/prompt the OS keyring
  --no-ori-login             Do not run 'ori login --with-key' before launching
  --provider <slug>          Preselect provider, e.g. deepinfra (skips the picker)
  --sort price|tps|value     Ranking for the top 10 providers (default: price;
                             price uses OpenRouter effective in/out rates when
                             available, else landed cost from observed hit and
                             output ratios; override ratio with
                             ORP_CACHE_HIT_RATE and ORP_OUTPUT_RATIO)
  --no-fallback              Pass allow_fallbacks: false
  --reasoning-effort <lvl>   Forwarded to ori pi

Keyring:
  orp key status             Show keyring backend and whether a key is stored
  orp key set                Prompt for a key and save it to the OS keyring
  orp key clear              Delete the stored key

Output / launch:
  --list                     Print the top 10 table and exit
  --json                     Print JSON and exit
  --no-launch                Pick a provider but do not launch ori pi
  --yes, -y                  Skip the launch confirmation

Passthrough:
  Arguments after -- are forwarded to 'ori pi' after -e <routing extension>.
  Unknown flags before -- are treated as passthrough too.

Environment:
  OPENROUTER_API_KEY         Overrides the keyring. Required for throughput/latency
                             data; without a key the endpoints API returns nulls.
  ORI_OPENROUTER_BASE_URL    Optional API base (default: https://openrouter.ai/api/v1)
`.trim();

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    sort: "price",
    allowFallbacks: true,
    list: false,
    json: false,
    noLaunch: false,
    noKeyring: false,
    noOriLogin: false,
    yes: false,
    passthrough: [],
  };

  const separator = argv.indexOf("--");
  const head = separator === -1 ? argv : argv.slice(0, separator);
  opts.passthrough = separator === -1 ? [] : argv.slice(separator + 1);

  const takeValue = (args: string[], index: number, inline: string[]): string => {
    if (inline.length > 0) return inline.join("=");
    const value = args[index + 1];
    if (!value) throw new Error(`Missing value for ${args[index]}`);
    return value;
  };

  for (let i = 0; i < head.length; i += 1) {
    const arg = head[i]!;
    const [flag, ...inline] = arg.split("=");

    switch (flag) {
      case "--model":
      case "-m":
        opts.model = takeValue(head, i, inline);
        if (inline.length === 0) i += 1;
        break;
      case "--api-key":
        opts.apiKey = takeValue(head, i, inline);
        if (inline.length === 0) i += 1;
        break;
      case "--provider":
        opts.provider = takeValue(head, i, inline);
        if (inline.length === 0) i += 1;
        break;
      case "--reasoning-effort":
        opts.reasoningEffort = takeValue(head, i, inline);
        if (inline.length === 0) i += 1;
        break;
      case "--sort": {
        const value = takeValue(head, i, inline);
        if (value !== "price" && value !== "tps" && value !== "value") {
          throw new Error("--sort must be price, tps, or value");
        }
        opts.sort = value;
        if (inline.length === 0) i += 1;
        break;
      }
      case "--no-fallback":
        opts.allowFallbacks = false;
        break;
      case "--list":
        opts.list = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "--no-launch":
        opts.noLaunch = true;
        break;
      case "--no-keyring":
        opts.noKeyring = true;
        break;
      case "--no-ori-login":
        opts.noOriLogin = true;
        break;
      case "--yes":
      case "-y":
        opts.yes = true;
        break;
      case "--help":
      case "-h":
        console.log(usage);
        process.exit(0);
      default:
        if (arg.startsWith("-")) {
          opts.passthrough.push(arg);
        } else if (!opts.model) {
          opts.model = arg;
        } else {
          opts.passthrough.push(arg);
        }
    }
  }

  return opts;
}

function apiBaseUrl(): string {
  return (process.env.ORI_OPENROUTER_BASE_URL ?? DEFAULT_BASE_URL).replace(
    /\/+$/,
    ""
  );
}

function normalizeProvider(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Endpoint slugs keep their `/` segments (provider/variant/region/tier), e.g.
// `relace/fp4` or `deepinfra/fp4/flex`. Routing with only the base provider
// slug lets OpenRouter pick any of that provider's endpoints, including
// pricier variants, so preserve the full slug.
function normalizeEndpointSlug(value: string): string {
  return value
    .split("/")
    .map((segment) => normalizeProvider(segment))
    .filter(Boolean)
    .join("/");
}

function endpointSlug(endpoint: RawEndpoint): string {
  const fromTag = endpoint.tag?.trim();
  if (fromTag) return normalizeEndpointSlug(fromTag);
  return normalizeProvider(endpoint.provider_name ?? endpoint.name);
}

function perMillion(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed * 1_000_000 : Number.NaN;
}

function p50(value: Percentiles | null | undefined): number {
  return Number.isFinite(value?.p50) ? (value?.p50 as number) : 0;
}

// Higher precision wins ties: fp16/bf16 > fp8 > fp4, etc. Endpoints with no
// precision mentioned (or "unknown") rank below every explicit precision.
function precisionRank(quantization: string): number {
  const value = quantization.trim().toLowerCase();
  if (!value || value === "unknown" || value === "none") return 0;
  const match = value.match(/(?:fp|bf|int)(\d+)/);
  return match ? Number(match[1]) : 0;
}

function envRatio(name: string, fallback: number, max?: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw < 0) return fallback;
  if (max !== undefined && raw > max) return fallback;
  return raw;
}

function cacheHitRate(): number {
  return envRatio("ORP_CACHE_HIT_RATE", DEFAULT_CACHE_HIT_RATE, 1);
}

function outputInputRatio(): number {
  return envRatio("ORP_OUTPUT_RATIO", DEFAULT_OUTPUT_RATIO);
}

// Expected $ per million prompt tokens: uncached input at prompt rate, cached
// input at cache-read rate (full input rate when the provider omits cache
// pricing), plus output tokens at the completion rate scaled by the observed
// output/input token ratio.
function landedCostPerM(
  inputPerM: number,
  outputPerM: number,
  cachedPerM: number
): number {
  const hitRate = cacheHitRate();
  const cacheRate =
    Number.isFinite(cachedPerM) && cachedPerM >= 0 ? cachedPerM : inputPerM;
  return (
    inputPerM * (1 - hitRate) +
    cacheRate * hitRate +
    outputPerM * outputInputRatio()
  );
}

function formatPrice(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "free";
  if (value < 0.1) return `$${value.toFixed(4)}`;
  if (value < 1) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
}

function formatTps(value: number): string {
  return value > 0 ? value.toFixed(1) : "—";
}

function formatLatency(value: number): string {
  return value > 0 ? `${value.toFixed(2)}s` : "—";
}

function formatUptime(value: number): string {
  return Number.isFinite(value) && value > 0 ? `${value.toFixed(1)}%` : "—";
}

interface EffectivePricing {
  effectiveInputPrice: number;
  effectiveOutputPrice: number;
}

function rankRows(
  endpoints: RawEndpoint[],
  mode: SortMode,
  effective = new Map<string, EffectivePricing>()
): ProviderRow[] {
  const enriched: ProviderRow[] = endpoints
    .map((endpoint) => {
      const inputPerM = perMillion(endpoint.pricing?.prompt);
      const outputPerM = perMillion(endpoint.pricing?.completion);
      // Not every provider reports cached-input pricing.
      const cachedPerM = perMillion(endpoint.pricing?.input_cache_read);
      const slug = endpointSlug(endpoint);
      // Prefer OpenRouter's live effective rates (which already fold in each
      // provider's observed cache-hit rate and effective output price).
      const live = effective.get(slug);
      const totalPerM = live
        ? live.effectiveInputPrice +
          live.effectiveOutputPrice * outputInputRatio()
        : landedCostPerM(inputPerM, outputPerM, cachedPerM);
      const tps = p50(endpoint.throughput_last_30m);
      return {
        slug,
        baseSlug: slug.split("/")[0] ?? slug,
        provider: endpoint.provider_name ?? endpoint.name,
        tag: endpoint.tag ?? "",
        quantization: endpoint.quantization ?? "",
        supportsStrictTools: (endpoint.supported_parameters ?? []).includes(
          "strict_tool_schemas"
        ),
        inputPerM,
        outputPerM,
        cachedPerM,
        totalPerM,
        tps,
        // The endpoints API reports latency percentiles in milliseconds.
        latency: p50(endpoint.latency_last_30m) / 1000,
        uptime: endpoint.uptime_last_30m ?? 0,
        score: tps > 0 && totalPerM > 0 ? tps / totalPerM : 0,
      };
    })
    .filter(
      (row) =>
        row.slug.length > 0 &&
        Number.isFinite(row.inputPerM) &&
        Number.isFinite(row.outputPerM) &&
        row.inputPerM >= 0 &&
        row.outputPerM >= 0
    );

  const pool = enriched.filter((row) => row.slug.length > 0);

  const latencyRank = (row: ProviderRow): number =>
    row.latency > 0 ? row.latency : Number.POSITIVE_INFINITY;
  const tieBreak = (a: ProviderRow, b: ProviderRow): number =>
    precisionRank(b.quantization) - precisionRank(a.quantization) ||
    b.tps - a.tps ||
    b.uptime - a.uptime ||
    latencyRank(a) - latencyRank(b);

  const comparator = (a: ProviderRow, b: ProviderRow): number => {
    if (mode === "tps") {
      return b.tps - a.tps || a.totalPerM - b.totalPerM || tieBreak(a, b);
    }
    if (mode === "value") {
      return b.score - a.score || b.tps - a.tps || a.totalPerM - b.totalPerM || tieBreak(a, b);
    }
    return a.totalPerM - b.totalPerM || tieBreak(a, b);
  };

  // Keep the best row per exact endpoint slug. Distinct variants of the same
  // provider (e.g. relace/fp4 vs relace/prime) are separate routable targets.
  const seen = new Set<string>();
  return pool.sort(comparator).filter((row) => {
    if (seen.has(row.slug)) return false;
    seen.add(row.slug);
    return true;
  });
}

function printTable(model: string, rows: ProviderRow[], mode: SortMode): void {
  const top = rows.slice(0, 10);
  const header = [
    "Provider".padEnd(22),
    "Total $/M".padStart(11),
    "tps".padStart(8),
    "latency".padStart(9),
    "uptime".padStart(8),
  ].join("  ");

  console.log(`\nModel: ${model}`);
  console.log(`Ranking: ${mode} (top 10 providers)\n`);
  console.log(header);
  console.log("-".repeat(header.length));
  for (const row of top) {
    console.log(
      [
        row.slug.padEnd(22),
        formatPrice(row.totalPerM).padStart(11),
        formatTps(row.tps).padStart(8),
        formatLatency(row.latency).padStart(9),
        formatUptime(row.uptime).padStart(8),
      ].join("  ")
    );
  }
  console.log();
}

function resolveApiKey(
  explicit: string | undefined,
  useKeyring: boolean
): { key?: string; source: string } {
  const fromFlag = explicit?.trim();
  if (fromFlag) return { key: fromFlag, source: "--api-key" };

  for (const name of [
    "OPENROUTER_API_KEY",
    "OR_API_KEY",
    "OPENROUTER_KEY",
  ] as const) {
    const value = process.env[name]?.trim();
    if (value) return { key: value, source: name };
  }

  if (useKeyring) {
    const key = getKeyringKey();
    if (key) return { key, source: "system keyring" };
  }

  return { source: "none" };
}

async function handleKeyCommand(argv: string[]): Promise<boolean> {
  if (argv[0] !== "key") return false;
  const subcommand = argv[1] ?? "status";

  if (subcommand === "status") {
    const envKey = Boolean(
      process.env.OPENROUTER_API_KEY?.trim() ||
        process.env.OR_API_KEY?.trim() ||
        process.env.OPENROUTER_KEY?.trim()
    );
    const stored = getKeyringKey();
    console.log(`keyring backend: ${keyringLocation()}`);
    console.log(`stored key:      ${stored ? "yes" : "no"}`);
    console.log(`env key:         ${envKey ? "set" : "not set"}`);
    if (envKey) console.log("resolution:      environment (overrides keyring)");
    else if (stored) console.log("resolution:      system keyring");
    else console.log("resolution:      none");
    return true;
  }

  if (subcommand === "clear") {
    if (!keyringBackend()) {
      console.error("No keyring backend found (install libsecret-tools or python3-keyring).");
      process.exitCode = 1;
      return true;
    }
    const removed = deleteKeyringKey();
    console.log(removed ? "Removed stored OpenRouter key." : "No stored key to remove.");
    return true;
  }

  if (subcommand === "set") {
    if (!keyringBackend()) {
      console.error("No keyring backend found (install libsecret-tools or python3-keyring).");
      process.exitCode = 1;
      return true;
    }
    const value = await password({
      message: "OpenRouter API key (hidden, stored in the OS keyring)",
      validate: (input) => (input?.trim() ? undefined : "Key cannot be empty"),
    });
    if (isCancel(value)) {
      cancel("Cancelled");
      return true;
    }
    const saved = setKeyringKey(String(value).trim());
    if (saved) {
      console.log("Saved OpenRouter key to the system keyring.");
    } else {
      console.error("Failed to save key to the system keyring.");
      process.exitCode = 1;
    }
    return true;
  }

  console.error(`Unknown key subcommand: ${subcommand}`);
  console.error("Use: orp key status | orp key set | orp key clear");
  process.exitCode = 1;
  return true;
}

function effectivePageUrl(model: string): string {
  const site = apiBaseUrl().replace(/\/api\/v1$/i, "");
  const path = model
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${site}/${path}/providers`;
}

// OpenRouter's model page embeds traffic-weighted effective prices per endpoint
// (effectiveInputPrice reflects each provider's observed cache-hit rate). They
// are not part of the public endpoints API, so scrape the page and fall back to
// the local landed-cost model if anything is missing.
async function fetchEffectivePricing(
  model: string
): Promise<Map<string, EffectivePricing>> {
  const result = new Map<string, EffectivePricing>();
  try {
    const response = await fetch(effectivePageUrl(model), {
      headers: { Accept: "text/html" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return result;
    const html = (await response.text())
      .replaceAll('\\"', '"')
      .replaceAll("\\\\", "\\");

    const anchor = html.indexOf('"weightedInputPrice"');
    if (anchor === -1) return result;
    const start = html.lastIndexOf("{", anchor);
    if (start === -1) return result;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < html.length; i += 1) {
      const ch = html[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end === -1) return result;

    const state = JSON.parse(html.slice(start, end)) as {
      providerSummaries?: Array<{
        endpointId?: string;
        effectiveInputPrice?: number;
        effectiveOutputPrice?: number;
      }>;
    };
    const byId = new Map<string, EffectivePricing>();
    for (const summary of state.providerSummaries ?? []) {
      const inputPrice = Number(summary.effectiveInputPrice);
      const outputPrice = Number(summary.effectiveOutputPrice);
      if (
        summary.endpointId &&
        Number.isFinite(inputPrice) &&
        Number.isFinite(outputPrice)
      ) {
        byId.set(summary.endpointId, {
          effectiveInputPrice: inputPrice,
          effectiveOutputPrice: outputPrice,
        });
      }
    }

    const slugPattern = /"provider_slug":"([^"]+)"/g;
    for (const match of html.matchAll(slugPattern)) {
      const slug = match[1];
      const at = match.index ?? 0;
      const before = html.slice(Math.max(0, at - 6000), at);
      const idMatches = [...before.matchAll(/"id":"([0-9a-f-]{36})"/g)];
      if (!idMatches.length) continue;
      const id = idMatches[idMatches.length - 1]![1]!;
      const live = byId.get(id);
      if (live) result.set(normalizeEndpointSlug(slug), live);
    }
  } catch {
    // Fall back to the local landed-cost model.
  }
  return result;
}

async function fetchEndpoints(
  model: string,
  key: string | undefined
): Promise<RawEndpoint[]> {
  const path = model
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const response = await fetch(`${apiBaseUrl()}/models/${path}/endpoints`, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
  });

  if (!response.ok) {
    throw new Error(
      `OpenRouter endpoints request failed (${response.status}): ${await response.text()}`
    );
  }

  const body = (await response.json()) as {
    data?: { endpoints?: RawEndpoint[] };
  };
  return body.data?.endpoints ?? [];
}

async function promptModel(): Promise<string> {
  const value = await text({
    message: "OpenRouter model ID",
    placeholder: "deepseek/deepseek-chat",
    validate: (input) =>
      input && input.includes("/") ? undefined : "Use an author/slug model id",
  });
  if (isCancel(value)) {
    cancel("Cancelled");
    process.exit(0);
  }
  return String(value).trim();
}

async function pickProvider(
  model: string,
  rows: ProviderRow[]
): Promise<ProviderRow> {
  const top = rows.slice(0, 10);
  const value = await select({
    message: `Provider for ${model}`,
    options: top.map((row) => ({
      value: row.slug,
      label: `${row.slug}  ${formatPrice(row.totalPerM)}/M  ${formatTps(row.tps)} tps`,
    })),
  });

  if (isCancel(value)) {
    cancel("Cancelled");
    process.exit(0);
  }

  return top.find((row) => row.slug === value) ?? top[0]!;
}

function findProvider(rows: ProviderRow[], wanted: string): ProviderRow | undefined {
  const slug = normalizeEndpointSlug(wanted);
  const exact = rows.find((row) => row.slug === slug);
  if (exact) return exact;

  const byBase = rows.filter(
    (row) =>
      row.baseSlug === slug ||
      normalizeProvider(row.provider) === normalizeProvider(wanted) ||
      row.provider.toLowerCase() === wanted.toLowerCase()
  );
  return byBase.length === 1 ? byBase[0] : undefined;
}

const KEY_ENV_VARS = [
  "OPENROUTER_API_KEY",
  "OR_API_KEY",
  "OPENROUTER_KEY",
] as const;

/**
 * Environment for every ori child process. The key is never part of it: an
 * https://openrouter.ai/api/v1 `OPENROUTER_API_KEY` in the environment takes
 * precedence over ori's stored credential, and everything a child inherits is
 * readable by the agent running inside it.
 */
function oriEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const name of KEY_ENV_VARS) delete env[name];
  return env;
}

/**
 * Hand the key to ori's own credential store (`~/.ori/credentials.json`).
 * `ori login --with-key` takes no value: it reads the key from piped stdin, so
 * the key never appears in argv/`ps` either.
 *
 * The key is written to the child's stdin explicitly rather than through
 * `spawnSync({ input })`, which does not reliably reach the child under bun.
 */
function oriLogin(key: string): Promise<{ ok: boolean; detail?: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("ori", ["login", "--with-key"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: oriEnv(),
    });

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);

    const timer = setTimeout(() => child.kill(), 120_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      const detail = (stderr.trim() || stdout.trim())
        .split("\n")
        .slice(-3)
        .join(" ")
        .slice(0, 400);
      resolve({ ok: code === 0, detail: detail || undefined });
    });

    // ori reads the key as a single value from stdin; no trailing newline.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(key);
  });
}

/** Forget a saved project-vs-stored login choice; deletes no keys. */
function oriClearWorkspaceChoice(): void {
  spawnSync("ori", ["auth", "--clear-workspace-choice"], {
    stdio: "ignore",
    timeout: 30_000,
    env: oriEnv(),
  });
}

/** Credential source as ori will see it, with the key env vars stripped. */
function oriAuthStatus(): { authenticated: boolean; source?: string } | undefined {
  const result = spawnSync("ori", ["auth", "--json"], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 30_000,
    env: oriEnv(),
  });
  if (result.error) throw result.error;

  const raw = result.stdout ?? "";
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const body = JSON.parse(raw.slice(start, end + 1)) as {
        data?: {
          authenticated?: boolean;
          source?: { kind?: string; location?: string };
        };
      };
      return {
        authenticated: Boolean(body.data?.authenticated),
        source: body.data?.source?.location ?? body.data?.source?.kind,
      };
    } catch {
      // fall through to the exit status below
    }
  }
  return result.status === 0 ? { authenticated: true } : undefined;
}

async function launch(
  model: string,
  provider: ProviderRow,
  opts: CliOptions,
  apiKey?: string
): Promise<number> {
  const args = ["pi", "--model", model];
  if (opts.reasoningEffort) {
    args.push("--reasoning-effort", opts.reasoningEffort);
  }
  args.push("--", "-e", ROUTING_EXTENSION, ...opts.passthrough);

  log.info(
    `Launching: ori ${args.join(" ")}\nPinned provider: ${provider.slug} (fallbacks: ${opts.allowFallbacks ? "on" : "off"})`
  );

  // Authenticate ori through its own login/credential store up front, so the
  // key never has to exist in the environment the agent inherits.
  if (apiKey && !opts.noOriLogin) {
    const login = await oriLogin(apiKey);
    if (login.ok) {
      let status = oriAuthStatus();

      // A saved login choice (e.g. "use the OPENROUTER_API_KEY environment
      // variable") shadows the key we just stored, which is fatal here because
      // that variable is stripped from the child. Forget the choice and re-check.
      if (!status?.authenticated) {
        oriClearWorkspaceChoice();
        status = oriAuthStatus();
      }

      if (status?.authenticated) {
        log.info(`ori auth: ok (credential source: ${status.source ?? "stored"})`);
      } else {
        log.warn(
          "`ori login --with-key` succeeded, but `ori auth` still reports no usable credential"
        );
      }
    } else {
      log.warn(
        `\`ori login --with-key\` failed; ori will use whatever credential it already has${
          login.detail ? `\n  ori: ${login.detail}` : ""
        }`
      );
    }
  }

  // The agent's own shell inherits Pi's environment, and the routing extension
  // strips the key from it. Pi therefore needs a non-env credential source.
  if (apiKey) {
    const credential = ensurePiCredential(apiKey);
    if (credential.ok) {
      log.info(`pi credential: ${credential.detail}`);
    } else {
      log.warn(
        `pi credential: ${credential.detail}\n  Pi may fail with "No API key found for openrouter".`
      );
    }
  }

  // The key reaches ori through its credential store, never through this env.
  const result = spawnSync("ori", args, {
    stdio: "inherit",
    env: oriEnv({
      OPENROUTER_PROVIDER_ORDER: provider.slug,
      OPENROUTER_ALLOW_FALLBACKS: opts.allowFallbacks ? "1" : "0",
      OPENROUTER_SUPPORTS_STRICT_TOOLS: provider.supportsStrictTools ? "1" : "0",
    }),
  });

  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (await handleKeyCommand(argv)) return;

  const opts = parseArgs(argv);

  if (!opts.json) intro("OpenRouter provider picker for ori pi");

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const model =
    opts.model?.trim() ||
    process.env.OPENROUTER_MODEL?.trim() ||
    process.env.MODEL?.trim() ||
    (interactive ? await promptModel() : "");

  if (!model) {
    throw new Error("No model given. Pass --model <author/slug> or set MODEL.");
  }

  let { key: apiKey, source: apiKeySource } = resolveApiKey(
    opts.apiKey,
    !opts.noKeyring
  );

  if (!apiKey && interactive && !opts.noKeyring) {
    const addKey = await confirm({
      message:
        "No OpenRouter API key found. Store one in the system keyring now?",
      initialValue: true,
    });
    if (!isCancel(addKey) && addKey) {
      const value = await password({
        message: "OpenRouter API key (hidden)",
        validate: (input) => (input?.trim() ? undefined : "Key cannot be empty"),
      });
      if (!isCancel(value) && value) {
        apiKey = String(value).trim();
        apiKeySource = "prompt";
        if (!keyringBackend() || !setKeyringKey(apiKey)) {
          log.warn("Could not save the keyring; using it for this run only.");
        }
      }
    }
  }

  if (!apiKey) {
    process.stderr.write(
      "warning: no OpenRouter API key found. The endpoints API only returns\n" +
        "         throughput (tps) and latency to authenticated requests, so those\n" +
        "         columns will be blank. Set OPENROUTER_API_KEY, pass --api-key,\n" +
        "         or run `orp key set`.\n"
    );
  } else if (!opts.json && !opts.list) {
    log.info(`API key source: ${apiKeySource}`);
  }

  const spin = spinner();
  if (!opts.json && !opts.list) spin.start(`Fetching providers for ${model}`);
  const [endpoints, effectivePricing] = await Promise.all([
    fetchEndpoints(model, apiKey),
    fetchEffectivePricing(model),
  ]);
  const rows = rankRows(endpoints, opts.sort, effectivePricing);
  if (!opts.json && !opts.list) {
    spin.stop(`${endpoints.length} endpoint${endpoints.length === 1 ? "" : "s"} found`);
  }

  if (rows.length === 0) {
    throw new Error(`No usable providers returned for ${model}`);
  }

  if (opts.json) {
    console.log(JSON.stringify({ model, rows }, null, 2));
    return;
  }

  if (opts.list) {
    printTable(model, rows, opts.sort);
    return;
  }

  let chosen: ProviderRow | undefined;
  if (opts.provider) {
    chosen = findProvider(rows, opts.provider);
    if (!chosen) {
      throw new Error(
        `Provider "${opts.provider}" not found. Available: ${rows
          .slice(0, 10)
          .map((row) => row.slug)
          .join(", ")}`
      );
    }
    log.info(`Selected provider: ${chosen.slug}`);
  } else if (!interactive) {
    log.info("No interactive terminal; re-run with --provider <slug> to launch.");
    return;
  } else {
    chosen = await pickProvider(model, rows);
  }

  if (opts.noLaunch) {
    log.info(`Selected ${chosen.slug}; --no-launch set, exiting.`);
    outro("Done");
    return;
  }

  if (interactive && !opts.yes) {
    const yes = await confirm({
      message: `Launch ori pi with ${model} pinned to ${chosen.slug}?`,
      initialValue: true,
    });
    if (isCancel(yes) || !yes) {
      cancel("Not launched");
      return;
    }
  }

  const status = await launch(model, chosen, opts, apiKey);
  process.exitCode = status;
}

main().catch((error: unknown) => {
  log.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
