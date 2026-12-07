// Kartslalom Streckenplaner
// Copyright (c) Jens Polifka
// All rights reserved.

import { supabase, functionsUrl } from "../../../lib/supabase";
import type { ApiToken, CreatedApiToken, CreateApiTokenInput } from "../types";

// Öffentliche URL des MCP-Servers (Kong-Route functions-mcp).
export function mcpServerUrl(): string {
  return functionsUrl("mcp");
}

// Postgres-Fehlermeldungen der Token-RPCs → stabile Codes für die UI.
const ERROR_CODES = [
  "premium_required", "token_limit_reached", "invalid_name", "invalid_scope",
  "invalid_expiry", "account_deleted", "not_owner",
] as const;

export function mapApiTokenError(message: string): Error {
  const code = ERROR_CODES.find((c) => message.includes(c));
  return new Error(code ? code.toUpperCase() : message);
}

export async function listApiTokens(): Promise<ApiToken[]> {
  const { data, error } = await supabase.rpc("list_api_tokens");
  if (error) throw mapApiTokenError(error.message);
  return (data ?? []) as ApiToken[];
}

export async function createApiToken(input: CreateApiTokenInput): Promise<CreatedApiToken> {
  const { data, error } = await supabase.rpc("create_api_token", {
    p_name: input.name.trim(),
    p_scope: input.scope,
    p_expires_days: input.expiresDays,
  });
  if (error) throw mapApiTokenError(error.message);
  const rows = data as CreatedApiToken[] | null;
  if (!rows?.[0]) throw new Error("EMPTY_RESPONSE");
  return rows[0];
}

export async function revokeApiToken(id: string): Promise<void> {
  const { error } = await supabase.rpc("revoke_api_token", { p_id: id });
  if (error) throw mapApiTokenError(error.message);
}
