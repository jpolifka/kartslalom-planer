// Kartslalom Streckenplaner
// Copyright (c) Jens Polifka
// All rights reserved.
//
// Unit-Tests für supabase/functions/mcp/handler.ts (MCP-Server). fetch ist
// gemockt: 1. Aufruf = resolve_api_token, danach PostgREST-Zugriffe als Nutzer.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { FORMATIONS } from "../lib/formationRegistry";

const mockFetch = vi.fn();

vi.stubGlobal("Deno", {
  env: {
    get: (key: string) =>
      ({
        SUPABASE_URL: "http://supabase.test",
        SUPABASE_ANON_KEY: "anon-key",
        SUPABASE_SERVICE_ROLE_KEY: "svc-key",
        JWT_SECRET: "test-secret-with-at-least-32-characters!!",
      })[key],
  },
  serve: vi.fn(),
});
vi.stubGlobal("fetch", mockFetch);

const { handler, BUILTIN_FORMATIONS, LIMITS, fieldSize, mintUserJwt, sha256Hex } =
  await import("../../supabase/functions/mcp/index.ts");

const TOKEN = "ks_" + "a".repeat(64);
const TRACK_ID = "11111111-1111-1111-1111-111111111111";
const USER_ID = "22222222-2222-2222-2222-222222222222";

function ok(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), { status }));
}
function fail(text: string, status = 400) {
  return Promise.resolve(new Response(text, { status }));
}

function rpc(method: string, params: unknown = {}, token = TOKEN, id: unknown = 1) {
  return new Request("http://fn.test/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

function call(name: string, args: Record<string, unknown>) {
  return rpc("tools/call", { name, arguments: args });
}

function resolveAs(scope: "read" | "write" = "write") {
  mockFetch.mockImplementationOnce(() => ok([{ user_id: USER_ID, scope }]));
}

function trackRow(items: unknown[] = [], extra: Record<string, unknown> = {}) {
  return {
    id: TRACK_ID, name: "T", state_json: { items, arrows: [] }, area_sel_json: null,
    manual_width: 18, manual_length: 36, map_provider_id: "osm", map_opacity: 0.5,
    updated_at: "2026-12-07T00:00:00Z", ...extra,
  };
}

async function toolResult(res: Response) {
  const body = await res.json();
  return body.result as { content: { text: string }[]; isError: boolean };
}

beforeEach(() => mockFetch.mockReset());

describe("mcp handler — Transport & Auth", () => {
  it("lehnt GET mit 405 ab", async () => {
    const res = await handler(new Request("http://fn.test/mcp", { method: "GET" }));
    expect(res.status).toBe(405);
  });

  it("401 ohne Token, ohne Backend-Aufruf", async () => {
    const res = await handler(new Request("http://fn.test/mcp", { method: "POST", body: "{}" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("Bearer");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("401 bei falsch formatiertem Token (z. B. Supabase-JWT), ohne Backend-Aufruf", async () => {
    const res = await handler(rpc("ping", {}, "eyJhbGciOi.abc.def"));
    expect(res.status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("sendet nur den SHA-256-Hash an resolve_api_token, nie den Klartext", async () => {
    resolveAs();
    await handler(rpc("ping"));
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe("http://supabase.test/rest/v1/rpc/resolve_api_token");
    expect(JSON.parse(init.body)).toEqual({ p_hash: await sha256Hex(TOKEN) });
    expect(init.body).not.toContain(TOKEN);
    expect(init.headers.Authorization).toBe("Bearer svc-key");
  });

  it("401 wenn resolve_api_token token_invalid meldet", async () => {
    mockFetch.mockImplementationOnce(() => fail('{"message":"token_invalid"}'));
    expect((await handler(rpc("ping"))).status).toBe(401);
  });

  it("429 bei rate_limit_exceeded", async () => {
    mockFetch.mockImplementationOnce(() => fail('{"message":"rate_limit_exceeded"}'));
    expect((await handler(rpc("ping"))).status).toBe(429);
  });

  it("503 wenn das Backend nicht antwortet", async () => {
    mockFetch.mockImplementationOnce(() => Promise.reject(new Error("timeout")));
    expect((await handler(rpc("ping"))).status).toBe(503);
  });

  it("413 bei zu großem Body (Content-Length)", async () => {
    const req = new Request("http://fn.test/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-length": String(LIMITS.maxBodyBytes + 1) },
      body: "x",
    });
    expect((await handler(req)).status).toBe(413);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("lehnt Batches und kaputtes JSON ab", async () => {
    resolveAs();
    const batch = new Request("http://fn.test/mcp", {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "[]",
    });
    expect((await handler(batch)).status).toBe(400);
    resolveAs();
    const broken = new Request("http://fn.test/mcp", {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{",
    });
    expect((await handler(broken)).status).toBe(400);
  });

  it("Notification ohne id → 202 ohne Body", async () => {
    resolveAs();
    const req = new Request("http://fn.test/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    const res = await handler(req);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
  });

  it("initialize verhandelt die Protokollversion", async () => {
    resolveAs();
    const body = await (await handler(rpc("initialize", { protocolVersion: "2025-03-26" }))).json();
    expect(body.result.protocolVersion).toBe("2025-03-26");
    expect(body.result.capabilities.tools).toBeDefined();
    resolveAs();
    const fallback = await (await handler(rpc("initialize", { protocolVersion: "1999-01-01" }))).json();
    expect(fallback.result.protocolVersion).toBe("2025-06-18");
  });

  it("unbekannte Methode → -32601", async () => {
    resolveAs();
    const body = await (await handler(rpc("resources/list"))).json();
    expect(body.error.code).toBe(-32601);
  });
});

describe("mcp handler — Scopes", () => {
  it("tools/list zeigt einem read-Token keine Schreib-Tools", async () => {
    resolveAs("read");
    const names = (await (await handler(rpc("tools/list"))).json()).result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(["list_tracks", "get_track", "list_formations"]);
  });

  it("read-Token kann Schreib-Tool nicht aufrufen (kein DB-Zugriff)", async () => {
    resolveAs("read");
    const r = await toolResult(await handler(call("create_track", { name: "x" })));
    expect(r).toEqual({ content: [{ type: "text", text: "READ_ONLY_TOKEN" }], isError: true });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("mcp handler — Tools", () => {
  it("Nutzer-Zugriffe laufen mit Anon-Key + kurzlebigem User-JWT", async () => {
    resolveAs();
    mockFetch.mockImplementationOnce(() => ok([]));
    await handler(call("list_tracks", {}));
    const init = mockFetch.mock.calls[1][1];
    expect(init.headers.apikey).toBe("anon-key");
    const jwt = init.headers.Authorization.replace("Bearer ", "");
    const payload = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
    expect(payload).toMatchObject({ sub: USER_ID, role: "authenticated", via: "mcp" });
    expect(payload.exp - payload.iat).toBe(LIMITS.jwtTtlSeconds);
  });

  it("get_track liefert effektive Feldgröße aus area_sel_json", async () => {
    resolveAs();
    mockFetch.mockImplementationOnce(() =>
      ok([trackRow([{ id: "o1", key: "tor", x: 1, y: 2, rotationDeg: 0, direction: "cw" }], {
        area_sel_json: { widthM: 40, heightM: 60 },
      })]));
    const r = await toolResult(await handler(call("get_track", { track_id: TRACK_ID })));
    const out = JSON.parse(r.content[0].text);
    expect(out.field).toEqual({ width: 40, length: 60 });
    expect(out.obstacles[0]).toMatchObject({ id: "o1", formation_key: "tor", label: "Tor" });
  });

  it("get_track: unbekannte/fremde Strecke → TRACK_NOT_FOUND", async () => {
    resolveAs();
    mockFetch.mockImplementationOnce(() => ok([]));
    const r = await toolResult(await handler(call("get_track", { track_id: TRACK_ID })));
    expect(r).toMatchObject({ isError: true, content: [{ text: "TRACK_NOT_FOUND" }] });
  });

  it("get_track: keine UUID → Tool-Fehler ohne DB-Zugriff", async () => {
    resolveAs();
    const r = await toolResult(await handler(call("get_track", { track_id: "1 or 1=1" })));
    expect(r.isError).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("add_obstacle speichert über save_track und übernimmt Karteneinstellungen", async () => {
    resolveAs();
    mockFetch.mockImplementationOnce(() => ok([trackRow([], { map_provider_id: "rlp_dop20", area_sel_json: { widthM: 1, heightM: 2 } })]));
    mockFetch.mockImplementationOnce(() => ok(null, 200));
    const r = await toolResult(await handler(call("add_obstacle", { track_id: TRACK_ID, formation_key: "gasse", x: 3, y: 4 })));
    expect(r.isError).toBe(false);
    const [url, init] = mockFetch.mock.calls[2];
    expect(url).toBe("http://supabase.test/rest/v1/rpc/save_track");
    const body = JSON.parse(init.body);
    expect(body.p_map_provider_id).toBe("rlp_dop20");
    expect(body.p_area_sel).toEqual({ widthM: 1, heightM: 2 });
    expect(body.p_state_json.items[0]).toMatchObject({ key: "gasse", x: 3, y: 4, rotationDeg: 0, direction: "none" });
  });

  it("add_obstacle lehnt unbekannte formation_key und Koordinaten außerhalb ab", async () => {
    resolveAs();
    mockFetch.mockImplementationOnce(() => ok([trackRow()]));
    expect((await toolResult(await handler(call("add_obstacle", { track_id: TRACK_ID, formation_key: "rm -rf", x: 1, y: 1 })))).isError).toBe(true);
    resolveAs();
    mockFetch.mockImplementationOnce(() => ok([trackRow()]));
    expect((await toolResult(await handler(call("add_obstacle", { track_id: TRACK_ID, formation_key: "tor", x: 1e9, y: 1 })))).isError).toBe(true);
  });

  it("add_obstacle mit custom_formation_id übernimmt einen Snapshot", async () => {
    resolveAs();
    mockFetch.mockImplementationOnce(() => ok([trackRow()]));
    mockFetch.mockImplementationOnce(() => ok([{ id: TRACK_ID, name: "Meine", cones_json: [{ x: 0, y: 0, kind: "standing" }], arrows_json: [], default_direction: "ccw", duration_seconds: 3 }]));
    mockFetch.mockImplementationOnce(() => ok(null));
    const r = await toolResult(await handler(call("add_obstacle", { track_id: TRACK_ID, custom_formation_id: TRACK_ID, x: 1, y: 1 })));
    expect(r.isError).toBe(false);
    const item = JSON.parse(mockFetch.mock.calls[3][1].body).p_state_json.items[0];
    expect(item).toMatchObject({ key: "custom", direction: "ccw", durationSeconds: 3, customSnapshot: { label: "Meine" } });
  });

  it("Item-Limit: 501. Hindernis wird abgelehnt, ohne zu speichern", async () => {
    resolveAs();
    const full = Array.from({ length: LIMITS.maxItems }, (_, i) => ({ id: `i${i}`, key: "tor", x: 0, y: 0, rotationDeg: 0, direction: "none" }));
    mockFetch.mockImplementationOnce(() => ok([trackRow(full)]));
    const r = await toolResult(await handler(call("add_obstacle", { track_id: TRACK_ID, formation_key: "tor", x: 1, y: 1 })));
    expect(r).toMatchObject({ isError: true });
    expect(r.content[0].text).toContain("TOO_MANY_ITEMS");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("update_obstacle ändert nur übergebene Felder", async () => {
    resolveAs();
    mockFetch.mockImplementationOnce(() => ok([trackRow([{ id: "o1", key: "tor", x: 1, y: 2, rotationDeg: 0, direction: "cw" }])]));
    mockFetch.mockImplementationOnce(() => ok(null));
    await handler(call("update_obstacle", { track_id: TRACK_ID, obstacle_id: "o1", rotation_deg: 90 }));
    const item = JSON.parse(mockFetch.mock.calls[2][1].body).p_state_json.items[0];
    expect(item).toEqual({ id: "o1", key: "tor", x: 1, y: 2, rotationDeg: 90, direction: "cw" });
  });

  it("remove_obstacle: unbekannte id → OBSTACLE_NOT_FOUND", async () => {
    resolveAs();
    mockFetch.mockImplementationOnce(() => ok([trackRow()]));
    const r = await toolResult(await handler(call("remove_obstacle", { track_id: TRACK_ID, obstacle_id: "nope" })));
    expect(r).toMatchObject({ isError: true, content: [{ text: "OBSTACLE_NOT_FOUND" }] });
  });

  it("RPC-Fehler werden auf stabile Codes gemappt", async () => {
    resolveAs();
    mockFetch.mockImplementationOnce(() => fail('{"message":"track_limit_reached","hint":"free"}'));
    const r = await toolResult(await handler(call("create_track", { name: "x" })));
    expect(r).toMatchObject({ isError: true, content: [{ text: "TRACK_LIMIT_REACHED" }] });
  });

  it("Upstream-Timeout → Tool-Fehler statt 500", async () => {
    resolveAs();
    mockFetch.mockImplementationOnce(() => Promise.reject(new DOMException("timeout", "TimeoutError")));
    const res = await handler(call("list_tracks", {}));
    expect(res.status).toBe(200);
    expect((await toolResult(res)).isError).toBe(true);
  });
});

describe("mcp handler — Hilfsfunktionen", () => {
  it("fieldSize fällt ohne Kartenausschnitt auf manual_width/length zurück", () => {
    expect(fieldSize({ area_sel_json: null, manual_width: 18, manual_length: 36 })).toEqual({ width: 18, length: 36 });
  });

  it("mintUserJwt erzeugt ein gültiges HS256-Token", async () => {
    const jwt = await mintUserJwt(USER_ID, 1000);
    const [h, p, s] = jwt.split(".");
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode("test-secret-with-at-least-32-characters!!"),
      { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
    );
    const valid = await crypto.subtle.verify("HMAC", key, Buffer.from(s, "base64url"), new TextEncoder().encode(`${h}.${p}`));
    expect(valid).toBe(true);
  });
});

// Drift-Schutz: Die Function hat eine eigene Kopie der Formation-Keys, weil
// src/ nicht in den Functions-Container gemountet ist.
describe("mcp handler — Drift gegen formationRegistry", () => {
  it("BUILTIN_FORMATIONS entspricht FORMATIONS (Keys und Labels)", () => {
    const registry = Object.fromEntries(FORMATIONS.map((f) => [f.key, f.label]));
    expect(BUILTIN_FORMATIONS).toEqual(registry);
  });
});
