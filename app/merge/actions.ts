"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { UI_COOKIE, isDashboardConfigured, isUnlocked } from "@/lib/checks/unlock";
import { env } from "@/lib/config/env";
import { ghClient } from "@/lib/github/client";
import { executeConfirmedMerge, verifyMergeChallenge } from "@/lib/github/merge-gate";
import { redactString } from "@/lib/guards/redact";

export type ConfirmMergeResult = {
  repo: string;
  pr_number: number;
  pr_url: string;
  merge_sha: string | null;
  message: string;
  branch_deleted: boolean;
  warnings: string[];
};

export type ConfirmMergeState = {
  ok?: boolean;
  error?: string;
  result?: ConfirmMergeResult;
};

export async function confirmMergeAction(
  _prev: ConfirmMergeState,
  formData: FormData,
): Promise<ConfirmMergeState> {
  const store = await cookies();
  if (!isDashboardConfigured() || !isUnlocked(store.get(UI_COOKIE)?.value)) {
    return { error: "Dashboard session is locked or expired. Unlock with DASHBOARD_PASSWORD and retry." };
  }

  if (!env.ALLOW_MERGE) {
    return { error: "Merging is disabled (ALLOW_MERGE is not 'true')." };
  }

  const token = String(formData.get("challenge") ?? "").trim();
  if (!token) {
    return { error: "Missing merge approval challenge token." };
  }

  try {
    const challenge = verifyMergeChallenge(token);
    const result = await executeConfirmedMerge(ghClient(), challenge);
    revalidatePath("/merge");
    return { ok: true, result };
  } catch (e) {
    return {
      error: redactString(e instanceof Error ? e.message : String(e)),
    };
  }
}
