import type { UsageInput } from "../shared/input.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  usedPctOf,
  windowFromUsedPct,
  type UsageAccount,
  type UsageBalance,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";

const DEFAULT_API_SERVER = "https://server.codeium.com";
const CLIENT_VERSION = "0.0.0";
const GET_USER_STATUS_PATH = "/exa.seat_management_pb.SeatManagementService/GetUserStatus";

const ApiOptionalStringSchema = z.preprocess(
  (value) => (value == null ? undefined : value),
  z.coerce.string().optional(),
);
const ApiOptionalNumberSchema = z.preprocess(
  (value) => (value == null ? undefined : value),
  z.coerce.number().finite().optional(),
);

const PlanInfoSchema = z.object({
  planName: ApiOptionalStringSchema,
  billingStrategy: ApiOptionalStringSchema,
  hideDailyQuota: z.boolean().optional(),
  hideWeeklyQuota: z.boolean().optional(),
});

const PlanStatusSchema = z.object({
  planInfo: PlanInfoSchema.nullish(),
  planEnd: ApiOptionalStringSchema,
  dailyQuotaRemainingPercent: ApiOptionalNumberSchema,
  weeklyQuotaRemainingPercent: ApiOptionalNumberSchema,
  dailyQuotaResetAtUnix: ApiOptionalNumberSchema,
  weeklyQuotaResetAtUnix: ApiOptionalNumberSchema,
  overageBalanceMicros: ApiOptionalNumberSchema,
  acuConsumed: ApiOptionalNumberSchema,
  acuLimit: ApiOptionalNumberSchema,
  primaryAcuLimit: ApiOptionalNumberSchema,
  dollarsConsumed: ApiOptionalNumberSchema,
  dollarsLimit: ApiOptionalNumberSchema,
  primaryDollarsLimit: ApiOptionalNumberSchema,
});

const DevinUsageResponseSchema = z.object({
  userStatus: z
    .object({
      planStatus: PlanStatusSchema.nullish(),
    })
    .nullish(),
  planInfo: PlanInfoSchema.nullish(),
});

type DevinUsageResponse = z.infer<typeof DevinUsageResponseSchema>;
type PlanStatus = NonNullable<NonNullable<DevinUsageResponse["userStatus"]>["planStatus"]>;
type PlanInfo = z.infer<typeof PlanInfoSchema>;
type CredentialEnv = Record<string, string | undefined>;

interface DevinCredentials {
  apiKey: string;
  apiServer: string;
}

function firstPartyDevinHost(hostname: string): boolean {
  return ["codeium.com", "windsurf.com", "devin.ai"].some(
    (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
  );
}

function normalizeApiServer(value: string | undefined): string {
  if (!value) return DEFAULT_API_SERVER;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      !firstPartyDevinHost(url.hostname)
    ) {
      return DEFAULT_API_SERVER;
    }
    return url.origin;
  } catch {
    return DEFAULT_API_SERVER;
  }
}

function parseCredentials(text: string): DevinCredentials | null {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_]+)\s*=\s*"([^"\r\n]*)"\s*(?:#.*)?$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) values.set(match[1], match[2]);
  }
  const apiKey = values.get("windsurf_api_key")?.trim();
  if (!apiKey) return null;
  return {
    apiKey,
    apiServer: normalizeApiServer(values.get("api_server_url")?.trim()),
  };
}

async function readCredentials(input: UsageInput): Promise<DevinCredentials | null> {
  try {
    return parseCredentials(await readFile(input.path, "utf8"));
  } catch {
    return null;
  }
}

function credentialsPath(env: CredentialEnv, platform: NodeJS.Platform = process.platform): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (platform === "win32") {
    return join(env.APPDATA || join(home, "AppData", "Roaming"), "devin", "credentials.toml");
  }
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "devin", "credentials.toml");
}

const OrgConfigSchema = z.object({
  devin: z
    .object({
      org_id: z
        .string()
        .regex(/^[A-Za-z0-9._-]{1,128}$/)
        .optional(),
    })
    .optional(),
});

function configPath(env: CredentialEnv, platform: NodeJS.Platform = process.platform): string {
  const home = env.HOME || env.USERPROFILE || homedir();
  if (platform === "win32") {
    return join(env.APPDATA || join(home, "AppData", "Roaming"), "devin", "config.json");
  }
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "devin", "config.json");
}

async function readOrgId(env: CredentialEnv): Promise<string | null> {
  try {
    const config = OrgConfigSchema.parse(JSON.parse(await readFile(configPath(env), "utf8")));
    return config.devin?.org_id ?? null;
  } catch {
    return null;
  }
}

function accountFor(input: UsageInput, orgId: string | null): UsageAccount {
  // shortcut: without Devin's org config a reused credential path keeps one key across users, upgrade if the CLI stores user identity locally.
  return {
    key: orgId ?? hashAccountKey(`devin:${input.path}`),
    provider: "devin",
    input,
  };
}

async function discoverInEnv(env: CredentialEnv): Promise<UsageAccount[]> {
  const input = { path: credentialsPath(env) };
  if (!(await readCredentials(input))) return [];
  return [accountFor(input, await readOrgId(env))];
}

export async function discover(env: CredentialEnv = process.env): Promise<UsageAccount[]> {
  return discoverInEnv(env);
}

export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
): Promise<UsageAccount[]> {
  if (scope.provider !== "devin") return [];
  return discoverInEnv(scope.env);
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function isoFromUnixSeconds(value: number | undefined): string | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value * 1000).toISOString();
}

function isoTimestamp(value: string | undefined): string | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function remainingPercent(
  reported: number | undefined,
  resetAt: number | undefined,
): number | null {
  if (reported !== undefined) return clampPercent(reported);
  // Connect JSON omits zero-valued numeric fields; a reset without a percentage means exhausted.
  return resetAt === undefined ? null : 0;
}

function quotaWindow(input: {
  id: "daily" | "weekly";
  label: string;
  shortLabel: string;
  durationSeconds: number;
  remainingPct: number;
  resetsAt: string | null;
}): UsageWindow {
  const usedPct = 100 - input.remainingPct;
  return windowFromUsedPct({
    id: input.id,
    label: input.label,
    shortLabel: input.shortLabel,
    summary: true,
    utilizationPct: usedPct,
    durationSeconds: input.durationSeconds,
    resetsAt: input.resetsAt,
    tone: toneFromUsedPct(usedPct),
  });
}

function quotaWindows(planStatus: PlanStatus, planInfo: PlanInfo | undefined): UsageWindow[] {
  const windows: UsageWindow[] = [];
  if (!planInfo?.hideDailyQuota) {
    const remainingPct = remainingPercent(
      planStatus.dailyQuotaRemainingPercent,
      planStatus.dailyQuotaResetAtUnix,
    );
    if (remainingPct !== null) {
      windows.push(
        quotaWindow({
          id: "daily",
          label: "Daily limit",
          shortLabel: "day",
          durationSeconds: 86_400,
          remainingPct,
          resetsAt: isoFromUnixSeconds(planStatus.dailyQuotaResetAtUnix),
        }),
      );
    }
  }
  if (!planInfo?.hideWeeklyQuota) {
    // Weekly-only plans reuse the hidden daily percentage as their one quota reading.
    const reportedWeekly =
      planStatus.weeklyQuotaRemainingPercent ??
      (planInfo?.hideDailyQuota ? planStatus.dailyQuotaRemainingPercent : undefined);
    const remainingPct = remainingPercent(reportedWeekly, planStatus.weeklyQuotaResetAtUnix);
    if (remainingPct !== null) {
      windows.push(
        quotaWindow({
          id: "weekly",
          label: "Weekly limit",
          shortLabel: "wk",
          durationSeconds: 604_800,
          remainingPct,
          resetsAt: isoFromUnixSeconds(planStatus.weeklyQuotaResetAtUnix),
        }),
      );
    }
  }
  return windows;
}

function positiveLimit(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

function consumptionBalance(planStatus: PlanStatus): UsageBalance | null {
  const useDollars =
    planStatus.dollarsConsumed !== undefined ||
    planStatus.dollarsLimit !== undefined ||
    planStatus.primaryDollarsLimit !== undefined;
  const consumed = useDollars ? planStatus.dollarsConsumed : planStatus.acuConsumed;
  const reportedLimit = useDollars ? planStatus.dollarsLimit : planStatus.acuLimit;
  const primaryLimit = useDollars ? planStatus.primaryDollarsLimit : planStatus.primaryAcuLimit;
  if (consumed === undefined && reportedLimit === undefined && primaryLimit === undefined) {
    return null;
  }

  const limit = positiveLimit(reportedLimit) ?? positiveLimit(primaryLimit);
  // Connect JSON omits zero-valued numeric fields, including an untouched consumption counter.
  const used = consumed ?? (limit !== null ? 0 : null);
  const usedPct = usedPctOf(used, limit);
  return {
    id: useDollars ? "billing_cycle_spend" : "billing_cycle_acu",
    label: useDollars ? "Billing cycle spend" : "Billing cycle ACU",
    used,
    remaining: used !== null && limit !== null ? Math.max(0, limit - used) : null,
    limit,
    unit: useDollars ? "usd" : "credits",
    resetsAt: isoTimestamp(planStatus.planEnd),
    tone: toneFromUsedPct(usedPct),
  };
}

function overageBalance(planStatus: PlanStatus): UsageBalance | null {
  const micros = planStatus.overageBalanceMicros;
  if (micros === undefined || !Number.isFinite(micros) || micros === 0) return null;
  const dollars = micros / 1_000_000;
  return {
    id: "overage_balance",
    label: dollars < 0 ? "Overage owed" : "Overage balance",
    ...(dollars < 0 ? { used: -dollars } : { remaining: dollars }),
    unit: "usd",
    tone: dollars < 0 ? "danger" : "ok",
  };
}

function requestBody(apiKey: string): string {
  return JSON.stringify({
    metadata: {
      apiKey,
      ideName: "devin-cli",
      ideType: "chisel",
      ideVersion: CLIENT_VERSION,
      extensionName: "chisel",
      extensionVersion: CLIENT_VERSION,
      locale: "en",
    },
  });
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
): Promise<UsageReport> {
  const credentials = await readCredentials(input);
  if (!credentials) throw new Error("Devin login store no longer exists");

  const res = await fetchApi(`${credentials.apiServer}${GET_USER_STATUS_PATH}`, {
    signal: AbortSignal.timeout(15_000),
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
    },
    body: requestBody(credentials.apiKey),
  });

  if (res.status === 401 || res.status === 403) {
    return unavailable({ kind: "rejected", status: res.status });
  }
  if (!res.ok) throw new Error(`Devin usage API returned ${res.status}`);

  const response = DevinUsageResponseSchema.parse(await res.json());
  const planStatus = response.userStatus?.planStatus ?? null;
  const planInfo = response.planInfo ?? planStatus?.planInfo ?? undefined;
  const windows: UsageWindow[] = [];
  const balances: UsageBalance[] = [];

  if (planStatus) {
    if (planInfo?.billingStrategy === "BILLING_STRATEGY_ACU") {
      const balance = consumptionBalance(planStatus);
      if (balance) balances.push(balance);
    } else {
      windows.push(...quotaWindows(planStatus, planInfo));
      if (windows.length === 0) {
        const balance = consumptionBalance(planStatus);
        if (balance) balances.push(balance);
      }
    }
    const overage = overageBalance(planStatus);
    if (overage) balances.push(overage);
  }

  return {
    status: "available",
    planLabel: planInfo?.planName || undefined,
    windows,
    balances,
    details: [],
  };
}
