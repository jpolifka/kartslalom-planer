// Kartslalom Streckenplaner
// Copyright (c) Jens Polifka
// All rights reserved.

// Persönliche API-Tokens für den MCP-Server (docs/mcp-server.md).
// Rückgabetypen der RPCs list_api_tokens / create_api_token.

export type ApiTokenScope = "read" | "write";

export type ApiToken = {
  id: string;
  name: string;
  token_prefix: string;
  scope: ApiTokenScope;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

// Klartext-Token: wird genau einmal von create_api_token geliefert und nie
// wieder — der Server speichert nur den SHA-256-Hash.
export type CreatedApiToken = {
  id: string;
  token: string;
  token_prefix: string;
  expires_at: string;
};

export type CreateApiTokenInput = {
  name: string;
  scope: ApiTokenScope;
  expiresDays: number;
};
