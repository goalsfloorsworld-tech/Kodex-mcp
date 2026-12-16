"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { UI_COOKIE, constantTimeEqual, unlockCookieValue } from "@/lib/checks/unlock";
import { MIN_DASHBOARD_PASSWORD_LEN } from "@/lib/config/runtime";

export type UnlockState = { error?: string; ok?: boolean };

/**
 * Dashboard login, as a POST form backed by a Server Action.
 *
 * Authenticated strictly against DASHBOARD_PASSWORD (completely separate from
 * MCP_AUTH_SECRET). Deliberately NOT `?token=…`: a secret in a query string
 * leaks through browser history, Referer headers, Vercel access logs,
 * corporate TLS inspection, and screenshots.
 */
export async function unlockDashboard(
  _prev: UnlockState,
  formData: FormData,
): Promise<UnlockState> {
  const supplied = String(formData.get("password") ?? "");
  const actual = process.env.DASHBOARD_PASSWORD ?? "";

  if (!actual || actual.length < MIN_DASHBOARD_PASSWORD_LEN) {
    return {
      error: `DASHBOARD_PASSWORD is not configured (minimum ${MIN_DASHBOARD_PASSWORD_LEN} characters). Set it in Vercel Environment Variables and redeploy.`,
    };
  }
  if (!supplied) return { error: "Enter the dashboard password." };
  if (!constantTimeEqual(supplied, actual)) return { error: "Incorrect password." };

  const store = await cookies();
  store.set(UI_COOKIE, unlockCookieValue(actual), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 60 * 60 * 8,
  });
  revalidatePath("/");
  revalidatePath("/merge");
  return { ok: true };
}

export async function lockDashboard(): Promise<void> {
  const store = await cookies();
  store.delete(UI_COOKIE);
  revalidatePath("/");
  revalidatePath("/merge");
}

export async function refreshDashboard(): Promise<void> {
  revalidatePath("/");
}
