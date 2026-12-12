"use server";

import { cookies } from "next/headers";
import { UI_COOKIE, constantTimeEqual, unlockCookieValue } from "@/lib/checks/unlock";

export type UnlockState = { error?: string; ok?: boolean };

/**
 * Dashboard unlock, as a POST form backed by a Server Action.
 *
 * Deliberately NOT `?token=…`: a secret in a query string leaks through browser
 * history, Referer headers, Vercel access logs, corporate TLS inspection, and
 * every screenshot anyone takes of a status page. A cookie set from a POST body
 * avoids all five — the secret appears once, in a body that is not logged.
 */
export async function unlockDashboard(
  _prev: UnlockState,
  formData: FormData,
): Promise<UnlockState> {
  const supplied = String(formData.get("secret") ?? "");
  const actual = process.env.MCP_AUTH_SECRET ?? "";

  if (!actual || actual.length < 32) {
    return { error: "This server has no MCP_AUTH_SECRET set, so there is nothing to unlock." };
  }
  if (!supplied) return { error: "Enter the secret." };
  if (!constantTimeEqual(supplied, actual)) return { error: "Incorrect secret." };

  const store = await cookies();
  store.set(UI_COOKIE, unlockCookieValue(actual), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 60 * 60 * 8,
  });
  return { ok: true };
}

export async function lockDashboard(): Promise<void> {
  const store = await cookies();
  store.delete(UI_COOKIE);
}
