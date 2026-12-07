// Kartslalom Streckenplaner
// Copyright (c) Jens Polifka
// All rights reserved.
//
// Settings-Abschnitt "KI-Zugriff (MCP)": persönliche API-Tokens für den
// MCP-Server verwalten (docs/mcp-server.md, Nutzerhilfe docs/user/).
// Der Klartext eines neuen Tokens wird genau einmal angezeigt.

import { useState } from "react";
import { useFeatureGate } from "../../../hooks/useFeatureGate";
import { mcpServerUrl } from "../api/apiTokens";
import { useApiTokens, useCreateApiToken, useRevokeApiToken } from "../hooks/useApiTokens";
import type { ApiToken, ApiTokenScope } from "../types";

const ERROR_TEXT: Record<string, string> = {
  PREMIUM_REQUIRED: "Für den KI-Zugriff ist ein höherer Tarif nötig.",
  TOKEN_LIMIT_REACHED: "Maximal 10 aktive Tokens. Bitte zuerst ein altes widerrufen.",
  INVALID_NAME: "Name muss 1–60 Zeichen lang sein.",
  INVALID_EXPIRY: "Gültigkeit muss zwischen 1 und 365 Tagen liegen.",
};

const sectionStyle = {
  background: "white", borderRadius: 16, padding: 18,
  boxShadow: "0 1px 3px rgba(0,0,0,0.06)", marginBottom: 14,
};
const labelStyle = {
  fontSize: 12, fontWeight: 700, textTransform: "uppercase" as const,
  letterSpacing: "0.06em", color: "#94a3b8", marginBottom: 6,
};
const inputStyle = {
  borderRadius: 10, border: "1px solid #cbd5e1", padding: "9px 12px",
  fontSize: 13, outline: "none", boxSizing: "border-box" as const,
};
const codeStyle = {
  display: "block", fontFamily: "ui-monospace, monospace", fontSize: 12,
  background: "#f1f5f9", borderRadius: 8, padding: "8px 10px",
  wordBreak: "break-all" as const, userSelect: "all" as const,
};

function formatDate(iso: string | null) {
  return iso ? new Date(iso).toLocaleDateString("de-DE") : "–";
}

function tokenStatus(t: ApiToken): string {
  if (t.revoked_at) return "widerrufen";
  if (new Date(t.expires_at) <= new Date()) return "abgelaufen";
  return `gültig bis ${formatDate(t.expires_at)}`;
}

export function ApiTokensSection() {
  const { allowed, requiredTier } = useFeatureGate("mcp");
  const tokens = useApiTokens(allowed);
  const create = useCreateApiToken();
  const revoke = useRevokeApiToken();

  const [name, setName] = useState("");
  const [scope, setScope] = useState<ApiTokenScope>("write");
  const [expiresDays, setExpiresDays] = useState(90);
  const [created, setCreated] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleCreate() {
    setError(null);
    setCreated(null);
    try {
      const t = await create.mutateAsync({ name: name || "KI-Client", scope, expiresDays });
      setCreated(t.token);
      setName("");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(ERROR_TEXT[msg] ?? "Token konnte nicht erstellt werden.");
    }
  }

  async function handleRevoke(id: string) {
    if (!confirm("Token widerrufen? Verbundene KI-Clients verlieren sofort den Zugriff.")) return;
    setError(null);
    try {
      await revoke.mutateAsync(id);
    } catch {
      setError("Token konnte nicht widerrufen werden.");
    }
  }

  return (
    <section style={sectionStyle} aria-labelledby="mcp-heading">
      <div id="mcp-heading" style={labelStyle}>KI-Zugriff (MCP)</div>
      <div style={{ fontSize: 12, color: "#64748b", marginBottom: 10, lineHeight: 1.5 }}>
        Verbinde KI-Assistenten wie Claude mit deinen Strecken. Ein Token mit
        Schreibrecht darf Strecken anlegen und Hindernisse setzen, verschieben
        und entfernen, aber keine Strecken löschen.
      </div>

      {!allowed ? (
        <div style={{ fontSize: 13, color: "#64748b" }}>
          Verfügbar ab Tarif „{requiredTier ?? "pro"}“.
        </div>
      ) : (
        <>
          {error && (
            <div role="alert" style={{ fontSize: 13, color: "#b91c1c", background: "#fef2f2", borderRadius: 8, padding: "8px 12px", marginBottom: 8 }}>
              {error}
            </div>
          )}

          {created && (
            <div style={{ background: "#f0fdf4", borderRadius: 10, padding: 12, marginBottom: 10, fontSize: 13 }}>
              <div style={{ fontWeight: 700, color: "#166534", marginBottom: 6 }}>
                Token erstellt. Jetzt kopieren, es wird nicht noch einmal angezeigt.
              </div>
              <code data-testid="new-token" style={codeStyle}>{created}</code>
              <div style={{ marginTop: 8, color: "#334155" }}>Für Claude Code:</div>
              <code style={codeStyle}>
                {`claude mcp add --transport http kartslalom ${mcpServerUrl()} --header "Authorization: Bearer ${created}"`}
              </code>
            </div>
          )}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
            <input
              aria-label="Token-Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="z. B. Claude Desktop"
              maxLength={60}
              style={{ ...inputStyle, flex: "1 1 160px" }}
            />
            <select aria-label="Berechtigung" value={scope} onChange={(e) => setScope(e.target.value as ApiTokenScope)} style={inputStyle}>
              <option value="write">Lesen + Schreiben</option>
              <option value="read">Nur lesen</option>
            </select>
            <select aria-label="Gültigkeit" value={expiresDays} onChange={(e) => setExpiresDays(Number(e.target.value))} style={inputStyle}>
              <option value={30}>30 Tage</option>
              <option value={90}>90 Tage</option>
              <option value={365}>1 Jahr</option>
            </select>
            <button
              onClick={handleCreate}
              disabled={create.isPending}
              style={{
                borderRadius: 10, border: "1px solid var(--c-primary, #2563eb)",
                background: "var(--c-primary, #2563eb)", color: "white",
                padding: "9px 16px", fontSize: 13, fontWeight: 600,
                cursor: create.isPending ? "wait" : "pointer",
              }}
            >
              {create.isPending ? "…" : "Token erstellen"}
            </button>
          </div>

          {tokens.data && tokens.data.length > 0 && (
            <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
              {tokens.data.map((t) => {
                const active = !t.revoked_at && new Date(t.expires_at) > new Date();
                return (
                  <li key={t.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: active ? "#334155" : "#94a3b8" }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 600 }}>
                        {t.name} <span style={{ fontFamily: "ui-monospace, monospace", fontWeight: 400 }}>{t.token_prefix}…</span>
                      </div>
                      <div style={{ fontSize: 12 }}>
                        {t.scope === "write" ? "Lesen + Schreiben" : "Nur lesen"} · {tokenStatus(t)} · zuletzt benutzt {formatDate(t.last_used_at)}
                      </div>
                    </div>
                    {active && (
                      <button
                        onClick={() => handleRevoke(t.id)}
                        disabled={revoke.isPending}
                        style={{
                          borderRadius: 8, border: "1px solid #fecaca", background: "#f8fafc",
                          padding: "6px 10px", fontSize: 12, color: "#b91c1c", cursor: "pointer",
                        }}
                      >
                        Widerrufen
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
