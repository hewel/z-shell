import type { Accessor } from "@hewel/zgui";
import type { ZShellClient } from "@z-shell/sdk";
import { useTopic } from "@z-shell/sdk/zgui";
import type { AiUsageSnapshot } from "./service.ts";

export function useQuotaSnapshot(client: Accessor<ZShellClient | undefined>) {
  return useTopic<AiUsageSnapshot>(client, "plugin.z-shell.ai-usage.quotas", {
    retryMissingMs: 1000,
  }).data;
}
