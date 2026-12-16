"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createAuthorizationCode, verifyClientRedirect } from "@/lib/auth/oauth";
import { UI_COOKIE, constantTimeEqual, isUnlocked, unlockCookieValue } from "@/lib/checks/unlock";
import { resolveRuntimeConfig } from "@/lib/config/runtime";

export type AuthorizeState = { error?: string };

export async function approveOAuthRequest(
  _prev: AuthorizeState,
  formData: FormData,
): Promise<AuthorizeState> {
  const config = resolveRuntimeConfig();
  if (!config.capabilities.mcpAuthConfigured || !config.mcpAuthSecret) {
    return { error: "Server is missing MCP_AUTH_SECRET." };
  }
  if (!config.capabilities.dashboardAuthConfigured || !config.dashboardPassword) {
    return { error: "Server is missing DASHBOARD_PASSWORD." };
  }

  const clientId = String(formData.get("client_id") ?? "");
  const redirectUri = String(formData.get("redirect_uri") ?? "");
  const state = String(formData.get("state") ?? "");
  const codeChallenge = String(formData.get("code_challenge") ?? "");
  const codeChallengeMethod = String(formData.get("code_challenge_method") ?? "");

  const check = verifyClientRedirect(config.mcpAuthSecret, clientId, redirectUri);
  if (!check.ok) return { error: check.error };

  const store = await cookies();
  const alreadyUnlocked = isUnlocked(store.get(UI_COOKIE)?.value);

  if (!alreadyUnlocked) {
    const supplied = String(formData.get("password") ?? "");
    if (!supplied) return { error: "Enter your DASHBOARD_PASSWORD to approve." };
    if (!constantTimeEqual(supplied, config.dashboardPassword)) {
      return { error: "Incorrect DASHBOARD_PASSWORD." };
    }
    store.set(UI_COOKIE, unlockCookieValue(config.dashboardPassword), {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      maxAge: 60 * 60 * 8,
    });
  }

  const code = createAuthorizationCode(config.mcpAuthSecret, {
    clientId,
    redirectUri,
    ...(codeChallenge ? { codeChallenge, codeChallengeMethod: codeChallengeMethod || "S256" } : {}),
  });

  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  if (state) target.searchParams.set("state", state);

  redirect(target.toString());
}
