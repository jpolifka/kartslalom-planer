// Kartslalom Streckenplaner
// Copyright (c) Jens Polifka
// All rights reserved.
//
// Integration: persönliche API-Tokens + MCP-Server gegen echte lokale Supabase.
// Siehe 20261207000001_api_tokens.sql und docs/mcp-server.md.
//
// Deckt ab: Tarif beidseitig (Free lehnt ab, Pro erlaubt), Ablauf/Widerruf,
// service_role-only-Auflösung, Rate-Limit pro Token, Tabellen-Sperre für
// Clients und — über die laufende mcp-Edge-Function — dass ein Token-Aufruf
// RLS und die bestehenden RPCs (create_track, save_track) unverändert nutzt.

import { createHash } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  createTestUser, loginAsUser, cleanupUsers, admin,
  assertNoError, assertRpcError, ts,
} from "./helpers";

const SUPABASE_URL = process.env.SUPABASE_URL!;
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

type Client = Awaited<ReturnType<typeof loginAsUser>>;
type Created = { id: string; token: string; token_prefix: string; expires_at: string };

async function newToken(client: Client, scope: "read" | "write" = "write", name = "Test") {
  const { data, error } = await client.rpc("create_api_token", {
    p_name: name, p_scope: scope, p_expires_days: 30,
  });
  assertNoError(error, "create_api_token");
  return (data as Created[])[0];
}

async function mcp(token: string, method: string, params: unknown = {}, id = 1) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: res.status, body: res.status === 202 ? null : await res.json() };
}

async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
  const { body } = await mcp(token, "tools/call", { name, arguments: args });
  const r = body.result as { content: { text: string }[]; isError: boolean };
  return { isError: r.isError, text: r.content[0].text };
}

describe("API-Tokens + MCP", () => {
  const userIds: string[] = [];
  let pro: Client;
  let free: Client;
  let other: Client;
  let proId: string;

  beforeAll(async () => {
    const p = await createTestUser(`int-mcp-pro-${ts()}@test.invalid`, "pro");
    const f = await createTestUser(`int-mcp-free-${ts()}@test.invalid`, "free");
    const o = await createTestUser(`int-mcp-other-${ts()}@test.invalid`, "pro");
    userIds.push(p.id, f.id, o.id);
    proId = p.id;
    pro = await loginAsUser(p.email!);
    free = await loginAsUser(f.email!);
    other = await loginAsUser(o.email!);
  });

  afterAll(async () => {
    await cleanupUsers(userIds);
  });

  // ── Token-RPCs ─────────────────────────────────────────────────────────────

  it("Free-Tarif: create_api_token wird mit premium_required abgelehnt", async () => {
    const { error } = await free.rpc("create_api_token", { p_name: "x", p_scope: "read", p_expires_days: 30 });
    assertRpcError(error, "premium_required", "free create_api_token");
  });

  it("Pro-Tarif: create_api_token liefert Klartext einmalig, list zeigt nur Präfix", async () => {
    const t = await newToken(pro, "read", "Liste");
    expect(t.token).toMatch(/^ks_[0-9a-f]{64}$/);
    expect(t.token_prefix).toBe(t.token.slice(0, 10));

    const { data, error } = await pro.rpc("list_api_tokens");
    assertNoError(error, "list_api_tokens");
    const row = (data as Record<string, unknown>[]).find((r) => r.id === t.id)!;
    expect(row.token_prefix).toBe(t.token_prefix);
    expect(row).not.toHaveProperty("token_hash");
    expect(JSON.stringify(data)).not.toContain(t.token);
  });

  it("ungültige Parameter werden abgelehnt", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ p_name: "", p_scope: "read", p_expires_days: 30 }, "invalid_name"],
      [{ p_name: "x", p_scope: "admin", p_expires_days: 30 }, "invalid_scope"],
      [{ p_name: "x", p_scope: "read", p_expires_days: 0 }, "invalid_expiry"],
      [{ p_name: "x", p_scope: "read", p_expires_days: 366 }, "invalid_expiry"],
    ];
    for (const [args, code] of cases) {
      const { error } = await pro.rpc("create_api_token", args);
      assertRpcError(error, code, `create_api_token ${code}`);
    }
  });

  it("api_tokens-Tabelle ist für Clients weder les- noch schreibbar", async () => {
    const { data } = await pro.from("api_tokens").select("id, token_hash");
    expect(data ?? []).toEqual([]);
    const { error } = await pro.from("api_tokens").insert({
      user_id: proId, name: "x", token_prefix: "ks_x", token_hash: "0".repeat(64),
      scope: "write", expires_at: new Date(Date.now() + 86400000).toISOString(),
    });
    expect(error).not.toBeNull();
  });

  it("resolve_api_token ist für authenticated nicht ausführbar", async () => {
    const t = await newToken(pro, "read");
    const { error } = await pro.rpc("resolve_api_token", { p_hash: sha(t.token) });
    expect(error).not.toBeNull();
  });

  it("revoke_api_token: fremdes Token → not_owner, eigenes → danach token_invalid", async () => {
    const t = await newToken(pro, "read");
    const { error: foreign } = await other.rpc("revoke_api_token", { p_id: t.id });
    assertRpcError(foreign, "not_owner", "fremdes Token widerrufen");

    const { error: ok } = await admin.rpc("resolve_api_token", { p_hash: sha(t.token) });
    assertNoError(ok, "resolve vor Widerruf");

    assertNoError((await pro.rpc("revoke_api_token", { p_id: t.id })).error, "revoke");
    const { error } = await admin.rpc("resolve_api_token", { p_hash: sha(t.token) });
    assertRpcError(error, "token_invalid", "resolve nach Widerruf");
  });

  it("abgelaufenes Token → token_invalid", async () => {
    const t = await newToken(pro, "read");
    await admin.from("api_tokens").update({ expires_at: new Date(Date.now() - 1000).toISOString() }).eq("id", t.id);
    const { error } = await admin.rpc("resolve_api_token", { p_hash: sha(t.token) });
    assertRpcError(error, "token_invalid", "resolve abgelaufen");
  });

  it("Downgrade auf Free macht vorhandene Tokens unbrauchbar", async () => {
    const t = await newToken(other, "read");
    const otherId = userIds[2];
    await admin.from("profiles").update({ tier: "free" }).eq("id", otherId);
    const { error } = await admin.rpc("resolve_api_token", { p_hash: sha(t.token) });
    await admin.from("profiles").update({ tier: "pro" }).eq("id", otherId);
    assertRpcError(error, "token_invalid", "resolve nach Downgrade");
  });

  it("Rate-Limit: der 61. Aufruf innerhalb einer Minute → rate_limit_exceeded", async () => {
    const t = await newToken(pro, "read");
    for (let i = 0; i < 60; i++) {
      assertNoError((await admin.rpc("resolve_api_token", { p_hash: sha(t.token) })).error, `resolve #${i + 1}`);
    }
    const { error } = await admin.rpc("resolve_api_token", { p_hash: sha(t.token) });
    assertRpcError(error, "rate_limit_exceeded", "resolve #61");
  });

  it("max. 10 aktive Tokens → token_limit_reached", async () => {
    const { data } = await pro.rpc("list_api_tokens");
    const active = (data as { revoked_at: string | null; expires_at: string }[])
      .filter((r) => !r.revoked_at && new Date(r.expires_at) > new Date()).length;
    for (let i = active; i < 10; i++) await newToken(pro, "read", `Fill ${i}`);
    const { error } = await pro.rpc("create_api_token", { p_name: "11", p_scope: "read", p_expires_days: 1 });
    assertRpcError(error, "token_limit_reached", "11. Token");
    // Aufräumen, damit die MCP-Tests unten neue Tokens anlegen können
    const { data: all } = await pro.rpc("list_api_tokens");
    for (const r of all as { id: string }[]) await pro.rpc("revoke_api_token", { p_id: r.id });
  });

  // ── MCP-Endpunkt (laufende Edge Function) ─────────────────────────────────

  describe("MCP-Endpunkt", () => {
    let writeToken: string;
    let readToken: string;
    let trackId: string;
    let foreignTrackId: string;

    beforeAll(async () => {
      writeToken = (await newToken(pro, "write", "MCP write")).token;
      readToken = (await newToken(pro, "read", "MCP read")).token;
      const { data, error } = await other.rpc("create_track", { track_name: "Fremd" });
      assertNoError(error, "fremde Strecke");
      foreignTrackId = data as string;
    });

    it("ohne/mit falschem Token → 401", async () => {
      expect((await mcp("ks_" + "0".repeat(64), "ping")).status).toBe(401);
      const res = await fetch(`${SUPABASE_URL}/functions/v1/mcp`, { method: "POST", body: "{}" });
      expect(res.status).toBe(401);
    });

    it("initialize + tools/list (read-Token sieht keine Schreib-Tools)", async () => {
      const init = await mcp(readToken, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
      expect(init.body.result.serverInfo.name).toBe("kartslalom-planer");
      const names = (await mcp(readToken, "tools/list")).body.result.tools.map((t: { name: string }) => t.name);
      expect(names).toContain("get_track");
      expect(names).not.toContain("add_obstacle");
    });

    it("create_track → add_obstacle → get_track → update → remove (über bestehende RPCs)", async () => {
      const created = await callTool(writeToken, "create_track", { name: "MCP-Strecke" });
      expect(created.isError).toBe(false);
      trackId = JSON.parse(created.text).track_id;

      const added = await callTool(writeToken, "add_obstacle", { track_id: trackId, formation_key: "tor", x: 5, y: 7, direction: "cw" });
      expect(added.isError).toBe(false);
      const obstacleId = JSON.parse(added.text).obstacle_id;

      const got = JSON.parse((await callTool(readToken, "get_track", { track_id: trackId })).text);
      expect(got.obstacles).toHaveLength(1);
      expect(got.obstacles[0]).toMatchObject({ formation_key: "tor", x: 5, y: 7, direction: "cw" });

      expect((await callTool(writeToken, "update_obstacle", { track_id: trackId, obstacle_id: obstacleId, x: 9 })).isError).toBe(false);
      const { data } = await pro.from("tracks").select("state_json").eq("id", trackId).single();
      expect((data!.state_json as { items: { x: number }[] }).items[0].x).toBe(9);

      expect((await callTool(writeToken, "remove_obstacle", { track_id: trackId, obstacle_id: obstacleId })).isError).toBe(false);
    });

    it("read-Token darf nicht schreiben", async () => {
      const r = await callTool(readToken, "create_track", { name: "nope" });
      expect(r).toEqual({ isError: true, text: "READ_ONLY_TOKEN" });
    });

    it("RLS greift: fremde Strecke ist nicht sichtbar und nicht änderbar", async () => {
      expect(await callTool(writeToken, "get_track", { track_id: foreignTrackId })).toEqual({ isError: true, text: "TRACK_NOT_FOUND" });
      expect((await callTool(writeToken, "add_obstacle", { track_id: foreignTrackId, formation_key: "tor", x: 1, y: 1 })).isError).toBe(true);
    });

    it("Tarif-Limit von create_track gilt auch über MCP", async () => {
      // Pro-Limit (50) per service_role mit Füllzeilen erreichen; der nächste
      // create_track über MCP muss dann am RPC-Limit scheitern.
      const { count } = await admin.from("tracks").select("id", { count: "exact", head: true }).eq("owner_id", proId);
      const rows = Array.from({ length: 50 - (count ?? 0) }, (_, i) => ({ owner_id: proId, name: `Fill ${i}` }));
      if (rows.length > 0) assertNoError((await admin.from("tracks").insert(rows)).error, "Fill tracks");
      expect(await callTool(writeToken, "create_track", { name: "zu viel" })).toEqual({ isError: true, text: "TRACK_LIMIT_REACHED" });
    });
  });
});
