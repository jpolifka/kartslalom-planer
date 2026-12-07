# MCP-Server für Strecken und Hindernisse

Über den MCP-Server (Model Context Protocol) lesen und bearbeiten KI-Clients wie
Claude Code oder Claude Desktop die Strecken eines Nutzers. Er ist als Edge
Function `supabase/functions/mcp/` umgesetzt und unter
`https://kartapi.cheezuscraizt.de/functions/v1/mcp` erreichbar (lokal:
`http://localhost:8000/functions/v1/mcp`). Der Kong-Pfad `/mcp` ist durch
Supabase Studio belegt und gesperrt, er hat mit diesem Server nichts zu tun.

## Auth-Fluss

1. Der Nutzer erzeugt unter **Einstellungen → KI-Zugriff (MCP)** ein persönliches
   API-Token (`ks_` + 64 Hex-Zeichen). Dabei wählt er den Scope (`read` oder
   `write`) und die Gültigkeit (1–365 Tage). Der Klartext wird genau einmal
   angezeigt, die DB speichert nur den SHA-256-Hash (`api_tokens.token_hash`).
2. Der Client schickt `Authorization: Bearer ks_…`.
3. Der Handler bildet den Hash und ruft mit dem Service-Role-Key
   `resolve_api_token(p_hash)` auf. Diese Funktion dürfen nur `service_role` ausführen.
   Sie prüft, ob das Token widerrufen oder abgelaufen ist, ob der Account
   soft-gelöscht ist und ob der Tarif reicht. Außerdem zählt sie das Rate-Limit.
   Alle Ablehnungsgründe liefern denselben Fehler `token_invalid`.
4. Der Handler erzeugt ein **60 Sekunden gültiges User-JWT** (HS256 mit
   `JWT_SECRET`, `sub = user_id`, `role = authenticated`, Claim `via = "mcp"`).
5. Alle weiteren Zugriffe laufen mit Anon-Key und diesem JWT gegen PostgREST.
   **RLS, Tarif-Limits und die bestehenden RPCs (`create_track`, `save_track`)
   greifen dadurch unverändert.** Der MCP-Server hat keine eigene
   Enforcement-Logik für Besitz oder Tarif.

Voraussetzung: PostgREST muss HS256-Tokens mit `JWT_SECRET` akzeptieren. Das ist
der Standard (`PGRST_JWT_SECRET: ${JWT_JWKS:-${JWT_SECRET}}`). Wird `JWT_JWKS`
gesetzt, muss das JWKS den symmetrischen Schlüssel enthalten.

Der nötige Tarif steht in `app_config.mcp_required_tier` (Default `"pro"`) und
lässt sich per SQL ohne Deploy ändern. Die UI liest ihn über
`useFeatureGate("mcp")`. Bei einem Downgrade werden vorhandene Tokens sofort
ungültig.

## Tools

| Tool | Scope | Wirkung |
| --- | --- | --- |
| `list_tracks` | read | eigene Strecken (max. 200) |
| `get_track` | read | Feldgröße (aus `area_sel_json`, sonst `manual_width/length`), Hindernisse, Pfeile |
| `list_formations` | read | eingebaute Formationen + zugängliche Custom-Formationen (RLS) |
| `create_track` | write | RPC `create_track` (Strecken-Limit gilt) |
| `add_obstacle` | write | Formation platzieren (`formation_key` oder `custom_formation_id` mit Snapshot) |
| `update_obstacle` | write | Position, Drehung, Richtung, Zeit ändern |
| `remove_obstacle` | write | Hindernis entfernen |

Die Schreib-Tools lesen den aktuellen Stand, ändern ihn und speichern über
`save_track`. Kartenausschnitt, Maße und Kartenanbieter bleiben dabei
unverändert (Last-Write-Wins wie im Editor). Strecken löschen, Sharing und
Admin-Funktionen sind bewusst nicht über MCP verfügbar.

`BUILTIN_FORMATIONS` in `handler.ts` ist eine Kopie der Keys und Labels aus
`src/lib/formationRegistry.ts`, weil `src/` nicht in den Functions-Container
gemountet ist. Den Gleichlauf prüft der Drift-Test in `src/functions/mcp.test.ts`.

## Transport

MCP „Streamable HTTP“ in der **zustandslosen** Variante: nur `POST`, eine
JSON-RPC-Nachricht pro Request, Antwort als `application/json`, keine
Sessions und kein SSE. `GET` und `DELETE` liefern 405. Unterstützte Methoden
sind `initialize`, `ping`, `tools/list`, `tools/call` und Notifications (202).
Batches werden abgelehnt. Der Server kommt ohne SDK und ohne externe Imports aus.

## Schutz gegen Überlast („darf nicht das ganze System lahmlegen“)

| Ebene | Maßnahme |
| --- | --- |
| Kong (`kong.yml`, Service `functions-mcp`) | `rate-limiting` 120/min pro Client-IP (aus `CF-Connecting-IP`, `KONG_TRUSTED_IPS`/`KONG_REAL_IP_HEADER`), `request-size-limiting` 64 KB, `read_timeout` 20 s |
| Dispatcher (`main/index.ts`, `serveMcp`) | eigener User-Worker: 64 MB RAM, 1 s/2 s CPU (soft/hard), 15 s Wall-Clock; Env-Allowlist (`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `JWT_SECRET`) |
| Handler | Auth vor dem Body-Parsing; Body ≤ 64 KB; ≤ 500 Hindernisse/Pfeile, State ≤ 1 MB; Koordinaten ±1000 m; 5 s Timeout pro Upstream-Aufruf |
| DB (`resolve_api_token`) | 60 Requests/min pro Token; max. 10 aktive Tokens pro Nutzer |
| Docker (`functions`-Service) | `mem_limit: 512m`, `cpus: 1.0` für die gesamte Edge-Runtime |

Läuft der Worker in ein Limit, scheitert nur dieser eine Request. `main`, die
anderen Functions, Postgres und die App bleiben davon unberührt. Ein Request
ohne gültig formatiertes Token wird ohne DB-Zugriff mit 401 abgewiesen.

## Client einrichten

```bash
claude mcp add --transport http kartslalom https://kartapi.cheezuscraizt.de/functions/v1/mcp \
  --header "Authorization: Bearer ks_…"
```

## Tests

- Unit: `src/functions/mcp.test.ts` (Handler) und `src/features/api-tokens/tests/`
  (UI und API).
- Integration: `src/__integration__/mcp-tokens.test.ts`. Prüft Token-Lebenszyklus,
  Tarif in beide Richtungen, Rate-Limit, und den echten MCP-Aufruf über Kong und
  den Worker inklusive RLS und Strecken-Limit.
- Security-Smoke: Abschnitt „MCP: persönliche API-Tokens“ in
  `scripts/security-smoke-test.ts`.
- `rpc-grants.test.ts` führt `resolve_api_token` und `_mcp_tier_allowed` als
  service_role-only.
