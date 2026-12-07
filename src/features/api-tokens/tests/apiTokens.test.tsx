// Kartslalom Streckenplaner
// Copyright (c) Jens Polifka
// All rights reserved.

import { vi, describe, it, expect, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { mockRpc, gate } = vi.hoisted(() => ({
  mockRpc: vi.fn(),
  gate: { allowed: true, requiredTier: "pro" as string | null },
}));

vi.mock("../../../lib/supabase", () => ({
  supabase: { rpc: mockRpc },
  functionsUrl: (name: string) => `https://api.test/functions/v1/${name}`,
}));
vi.mock("../../../hooks/useFeatureGate", () => ({ useFeatureGate: () => gate }));

import { createApiToken, listApiTokens, mapApiTokenError, mcpServerUrl, revokeApiToken } from "../api/apiTokens";
import { ApiTokensSection } from "../components/ApiTokensSection";

const ok = (data: unknown) => Promise.resolve({ data, error: null });
const err = (message: string) => Promise.resolve({ data: null, error: { message } });

const TOKEN = "ks_" + "b".repeat(64);
const future = new Date(Date.now() + 86400000).toISOString();

beforeEach(() => {
  vi.clearAllMocks();
  gate.allowed = true;
});

describe("api-tokens API", () => {
  it("mcpServerUrl zeigt auf die mcp-Function", () => {
    expect(mcpServerUrl()).toBe("https://api.test/functions/v1/mcp");
  });

  it("mapApiTokenError mappt bekannte Codes, sonst Originalmeldung", () => {
    expect(mapApiTokenError("ERROR: premium_required").message).toBe("PREMIUM_REQUIRED");
    expect(mapApiTokenError("token_limit_reached").message).toBe("TOKEN_LIMIT_REACHED");
    expect(mapApiTokenError("boom").message).toBe("boom");
  });

  it("createApiToken ruft create_api_token mit getrimmtem Namen", async () => {
    mockRpc.mockReturnValueOnce(ok([{ id: "1", token: TOKEN, token_prefix: TOKEN.slice(0, 10), expires_at: future }]));
    const t = await createApiToken({ name: "  Claude ", scope: "read", expiresDays: 30 });
    expect(mockRpc).toHaveBeenCalledWith("create_api_token", { p_name: "Claude", p_scope: "read", p_expires_days: 30 });
    expect(t.token).toBe(TOKEN);
  });

  it("createApiToken: leere Antwort → EMPTY_RESPONSE, Fehler gemappt", async () => {
    mockRpc.mockReturnValueOnce(ok([]));
    await expect(createApiToken({ name: "x", scope: "read", expiresDays: 1 })).rejects.toThrow("EMPTY_RESPONSE");
    mockRpc.mockReturnValueOnce(err("invalid_expiry"));
    await expect(createApiToken({ name: "x", scope: "read", expiresDays: 1 })).rejects.toThrow("INVALID_EXPIRY");
  });

  it("listApiTokens und revokeApiToken", async () => {
    mockRpc.mockReturnValueOnce(ok(null));
    expect(await listApiTokens()).toEqual([]);
    mockRpc.mockReturnValueOnce(err("not_owner"));
    await expect(revokeApiToken("x")).rejects.toThrow("NOT_OWNER");
    mockRpc.mockReturnValueOnce(err("account_deleted"));
    await expect(listApiTokens()).rejects.toThrow("ACCOUNT_DELETED");
  });
});

function renderSection() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><ApiTokensSection /></QueryClientProvider>);
}

describe("ApiTokensSection", () => {
  it("zeigt ohne passenden Tarif nur den Hinweis und lädt nichts", () => {
    gate.allowed = false;
    renderSection();
    expect(screen.getByText(/Verfügbar ab Tarif/)).toBeInTheDocument();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it("listet Tokens mit Status und widerruft aktive", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mockRpc.mockImplementation((fn: string) => {
      if (fn === "list_api_tokens") return ok([
        { id: "a", name: "Aktiv", token_prefix: "ks_aaaaaaa", scope: "write", created_at: future, expires_at: future, last_used_at: null, revoked_at: null },
        { id: "b", name: "Alt", token_prefix: "ks_bbbbbbb", scope: "read", created_at: future, expires_at: future, last_used_at: null, revoked_at: future },
      ]);
      return ok(null);
    });
    renderSection();
    expect(await screen.findByText("Aktiv")).toBeInTheDocument();
    expect(screen.getByText(/widerrufen ·|· widerrufen/)).toBeInTheDocument();
    const buttons = screen.getAllByRole("button", { name: "Widerrufen" });
    expect(buttons).toHaveLength(1);
    await userEvent.click(buttons[0]);
    await waitFor(() => expect(mockRpc).toHaveBeenCalledWith("revoke_api_token", { p_id: "a" }));
  });

  it("zeigt neues Token einmalig samt Claude-Code-Befehl", async () => {
    mockRpc.mockImplementation((fn: string) => {
      if (fn === "list_api_tokens") return ok([]);
      return ok([{ id: "1", token: TOKEN, token_prefix: TOKEN.slice(0, 10), expires_at: future }]);
    });
    renderSection();
    await userEvent.type(screen.getByLabelText("Token-Name"), "Desktop");
    await userEvent.click(screen.getByRole("button", { name: "Token erstellen" }));
    expect(await screen.findByTestId("new-token")).toHaveTextContent(TOKEN);
    expect(screen.getByText(/claude mcp add --transport http kartslalom https:\/\/api.test\/functions\/v1\/mcp/)).toBeInTheDocument();
  });

  it("zeigt verständliche Fehlermeldung", async () => {
    mockRpc.mockImplementation((fn: string) =>
      fn === "list_api_tokens" ? ok([]) : err("token_limit_reached"));
    renderSection();
    await userEvent.click(screen.getByRole("button", { name: "Token erstellen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Maximal 10 aktive Tokens");
  });
});
