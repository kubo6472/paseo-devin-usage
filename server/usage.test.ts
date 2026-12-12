import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discover, discoverSession, fetchUsage } from "./usage.js";

const TOKEN = "test-token";

function writeCredentials(directory: string, apiServer = "https://server.codeium.com"): string {
  mkdirSync(join(directory, "devin"), { recursive: true });
  const path = join(directory, "devin", "credentials.toml");
  writeFileSync(
    path,
    [
      `windsurf_api_key = "${TOKEN}"`,
      `api_server_url = "${apiServer}"`,
      'devin_webapp_host = "app.devin.ai"',
      'devin_api_url = "https://api.devin.ai"',
    ].join("\n"),
  );
  return path;
}

function writeOrgConfig(directory: string, orgId: string): void {
  mkdirSync(join(directory, "devin"), { recursive: true });
  writeFileSync(
    join(directory, "devin", "config.json"),
    JSON.stringify({ version: 1, devin: { org_id: orgId } }),
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function quotaResponse(overrides: Record<string, unknown> = {}): unknown {
  return {
    userStatus: {
      planStatus: {
        planInfo: {
          planName: "Pro",
          billingStrategy: "BILLING_STRATEGY_QUOTA",
        },
        dailyQuotaRemainingPercent: 75,
        weeklyQuotaRemainingPercent: 40,
        dailyQuotaResetAtUnix: "1797000000",
        weeklyQuotaResetAtUnix: "1797600000",
        ...overrides,
      },
    },
    planInfo: {
      planName: "Pro",
      billingStrategy: "BILLING_STRATEGY_QUOTA",
    },
  };
}

describe("devin usage source", () => {
  let dataHome: string;
  beforeEach(() => {
    dataHome = mkdtempSync(join(tmpdir(), "devin-usage-"));
  });
  afterEach(() => {
    rmSync(dataHome, { recursive: true, force: true });
  });

  it("discovers the effective Devin CLI credential store without using the token as identity", async () => {
    const path = writeCredentials(dataHome);
    const env = { XDG_DATA_HOME: dataHome, HOME: "/unused" };

    const accounts = await discover(env);

    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      provider: "devin",
      input: { path },
    });
    expect(accounts[0]!.key).toMatch(/^[a-f0-9]{64}$/);
    expect(accounts[0]!.key).not.toContain(TOKEN);
  });

  it("uses the configured organization as the stable account key", async () => {
    writeCredentials(dataHome);
    writeOrgConfig(dataHome, "org-test_123");

    const accounts = await discover({
      XDG_DATA_HOME: dataHome,
      XDG_CONFIG_HOME: dataHome,
      HOME: "/unused",
    });

    expect(accounts[0]!.key).toBe("org-test_123");
  });

  it("uses a session's XDG data home and ignores other providers", async () => {
    const path = writeCredentials(dataHome);
    const scope = {
      kind: "session" as const,
      provider: "devin",
      env: { XDG_DATA_HOME: dataHome, HOME: "/unused" },
    };

    await expect(discoverSession(scope)).resolves.toMatchObject([{ input: { path } }]);
    await expect(discoverSession({ ...scope, provider: "claude" })).resolves.toEqual([]);
  });

  it("calls the CLI's Connect endpoint and maps remaining quota to used windows", async () => {
    const path = writeCredentials(dataHome);
    const fetchApi = vi.fn(async () => jsonResponse(quotaResponse())) as unknown as typeof fetch;

    const report = await fetchUsage({ path }, fetchApi);

    expect(fetchApi).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(fetchApi).mock.calls[0]!;
    expect(url).toBe(
      "https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus",
    );
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
    });
    const body = JSON.parse(String(init?.body));
    expect(body.metadata).toMatchObject({
      apiKey: TOKEN,
      ideName: "devin-cli",
      ideType: "chisel",
      extensionName: "chisel",
      locale: "en",
    });

    expect(report).toEqual({
      status: "available",
      planLabel: "Pro",
      windows: [
        {
          id: "daily",
          label: "Daily limit",
          shortLabel: "day",
          summary: true,
          usedPct: 25,
          remainingPct: 75,
          resetsAt: new Date(1_797_000_000_000).toISOString(),
          durationSeconds: 86_400,
          tone: "ok",
        },
        {
          id: "weekly",
          label: "Weekly limit",
          shortLabel: "wk",
          summary: true,
          usedPct: 60,
          remainingPct: 40,
          resetsAt: new Date(1_797_600_000_000).toISOString(),
          durationSeconds: 604_800,
          tone: "ok",
        },
      ],
      balances: [],
      details: [],
    });
  });

  it("treats a missing zero-valued remaining percent as exhausted when its reset is present", async () => {
    const path = writeCredentials(dataHome);
    const response = quotaResponse({
      dailyQuotaRemainingPercent: undefined,
      weeklyQuotaRemainingPercent: undefined,
    }) as {
      userStatus: { planStatus: Record<string, unknown> };
    };
    delete response.userStatus.planStatus.dailyQuotaRemainingPercent;
    delete response.userStatus.planStatus.weeklyQuotaRemainingPercent;
    const fetchApi = vi.fn(async () => jsonResponse(response)) as unknown as typeof fetch;

    const report = await fetchUsage({ path }, fetchApi);

    expect(report).toMatchObject({
      status: "available",
      windows: [
        { id: "daily", usedPct: 100, remainingPct: 0, tone: "danger" },
        { id: "weekly", usedPct: 100, remainingPct: 0, tone: "danger" },
      ],
    });
  });

  it("uses the hidden daily reading for weekly-only plans", async () => {
    const path = writeCredentials(dataHome);
    const response = quotaResponse({
      dailyQuotaRemainingPercent: 30,
      weeklyQuotaRemainingPercent: undefined,
    }) as {
      userStatus: {
        planStatus: Record<string, unknown> & { planInfo: Record<string, unknown> };
      };
      planInfo: Record<string, unknown>;
    };
    delete response.userStatus.planStatus.weeklyQuotaRemainingPercent;
    response.userStatus.planStatus.planInfo.hideDailyQuota = true;
    response.planInfo.hideDailyQuota = true;
    const fetchApi = vi.fn(async () => jsonResponse(response)) as unknown as typeof fetch;

    const report = await fetchUsage({ path }, fetchApi);

    expect(report).toMatchObject({
      status: "available",
      windows: [{ id: "weekly", usedPct: 70, remainingPct: 30 }],
    });
    expect(report.status === "available" && report.windows.some((w) => w.id === "daily")).toBe(
      false,
    );
  });

  it("hides quota windows the plan says to hide", async () => {
    const path = writeCredentials(dataHome);
    const response = quotaResponse();
    (response as { planInfo: Record<string, unknown> }).planInfo.hideDailyQuota = true;
    (response as { planInfo: Record<string, unknown> }).planInfo.hideWeeklyQuota = true;
    const fetchApi = vi.fn(async () => jsonResponse(response)) as unknown as typeof fetch;

    const report = await fetchUsage({ path }, fetchApi);

    expect(report).toMatchObject({ status: "available", windows: [] });
  });

  it("maps ACU consumption to a billing balance", async () => {
    const path = writeCredentials(dataHome);
    const response = {
      userStatus: {
        planStatus: {
          planInfo: { planName: "Enterprise", billingStrategy: "BILLING_STRATEGY_ACU" },
          planEnd: "2026-12-28T17:39:58Z",
          acuConsumed: 125.5,
          acuLimit: 500,
        },
      },
      planInfo: { planName: "Enterprise", billingStrategy: "BILLING_STRATEGY_ACU" },
    };
    const fetchApi = vi.fn(async () => jsonResponse(response)) as unknown as typeof fetch;

    const report = await fetchUsage({ path }, fetchApi);

    expect(report).toEqual({
      status: "available",
      planLabel: "Enterprise",
      windows: [],
      balances: [
        {
          id: "billing_cycle_acu",
          label: "Billing cycle ACU",
          used: 125.5,
          remaining: 374.5,
          limit: 500,
          unit: "credits",
          resetsAt: "2026-12-28T17:39:58.000Z",
          tone: "ok",
        },
      ],
      details: [],
    });
  });

  it("uses the credential file's first-party HTTPS API server", async () => {
    const path = writeCredentials(dataHome, "https://eu.server.codeium.com/");
    const fetchApi = vi.fn(async () => jsonResponse(quotaResponse())) as unknown as typeof fetch;

    await fetchUsage({ path }, fetchApi);

    expect(vi.mocked(fetchApi).mock.calls[0]![0]).toBe(
      "https://eu.server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus",
    );
  });

  it("does not send the session token to a custom or credentialed API server", async () => {
    for (const apiServer of [
      "https://devin-enterprise.example.com/",
      "https://user@server.codeium.com/",
      "https://server.codeium.com/proxy/",
      "http://server.codeium.com/",
    ]) {
      const path = writeCredentials(dataHome, apiServer);
      const fetchApi = vi.fn(async () => jsonResponse(quotaResponse())) as unknown as typeof fetch;

      await fetchUsage({ path }, fetchApi);

      expect(vi.mocked(fetchApi).mock.calls[0]![0]).toBe(
        "https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus",
      );
    }
  });

  it("falls back to the primary ACU limit and treats omitted consumption as zero", async () => {
    const path = writeCredentials(dataHome);
    const response = {
      userStatus: {
        planStatus: {
          planInfo: { planName: "Enterprise", billingStrategy: "BILLING_STRATEGY_ACU" },
          planEnd: "2026-12-28T17:39:58Z",
          primaryAcuLimit: 500,
        },
      },
      planInfo: { planName: "Enterprise", billingStrategy: "BILLING_STRATEGY_ACU" },
    };
    const fetchApi = vi.fn(async () => jsonResponse(response)) as unknown as typeof fetch;

    const report = await fetchUsage({ path }, fetchApi);

    expect(report).toMatchObject({
      status: "available",
      balances: [
        {
          id: "billing_cycle_acu",
          used: 0,
          remaining: 500,
          limit: 500,
        },
      ],
    });
  });

  it("reports positive overage as a balance and negative overage as money owed", async () => {
    const path = writeCredentials(dataHome);
    const positive = vi.fn(async () =>
      jsonResponse(quotaResponse({ overageBalanceMicros: "1829587876" })),
    ) as unknown as typeof fetch;
    const negative = vi.fn(async () =>
      jsonResponse(quotaResponse({ overageBalanceMicros: "-1258186" })),
    ) as unknown as typeof fetch;

    await expect(fetchUsage({ path }, positive)).resolves.toMatchObject({
      balances: [
        {
          id: "overage_balance",
          label: "Overage balance",
          remaining: 1829.587876,
          unit: "usd",
          tone: "ok",
        },
      ],
    });
    await expect(fetchUsage({ path }, negative)).resolves.toMatchObject({
      balances: [
        {
          id: "overage_balance",
          label: "Overage owed",
          used: 1.258186,
          unit: "usd",
          tone: "danger",
        },
      ],
    });
  });

  it("marks rejected credentials unavailable", async () => {
    const path = writeCredentials(dataHome);
    const fetchApi = vi.fn(async () => jsonResponse({}, 401)) as unknown as typeof fetch;

    await expect(fetchUsage({ path }, fetchApi)).resolves.toEqual({
      status: "unavailable",
      problem: { kind: "rejected", status: 401 },
    });
  });

  it("throws when the credential store disappears", async () => {
    await expect(fetchUsage({ path: join(dataHome, "missing.toml") })).rejects.toThrow(
      "Devin login store no longer exists",
    );
  });
});
