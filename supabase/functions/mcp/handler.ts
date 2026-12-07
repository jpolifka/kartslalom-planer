// mcp — MCP-Server (Model Context Protocol) für Strecken und Hindernisse.
// Fachdoku: docs/mcp-server.md.
//
// Transport: "Streamable HTTP" in der zustandslosen Variante — jeder Request
// ist ein einzelner JSON-RPC-POST, Antwort als application/json, keine
// Sessions, kein SSE. Bewusst ohne MCP-SDK und ohne externe Imports (gleiche
// Konvention wie die übrigen Functions; testbar per vitest).
//
// Auth: persönliches API-Token ("ks_…", Settings → KI-Zugriff). Der Handler
// löst den SHA-256-Hash per resolve_api_token() (nur service_role) auf und
// erzeugt danach ein kurzlebiges User-JWT (HS256, JWT_SECRET). Alle weiteren
// Zugriffe laufen mit diesem JWT gegen PostgREST — RLS, Tarif-Limits und die
// bestehenden RPCs (create_track, save_track) greifen also unverändert, es
// gibt hier keine zweite Enforcement-Logik.
//
// Läuft NICHT im main-Prozess, sondern als isolierter User-Worker mit
// Speicher-/CPU-Limit und Env-Allowlist (siehe main/index.ts, MCP_WORKER).
// Ein Absturz hier trifft deshalb nur den einzelnen Request.

const SUPABASE_URL     = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY         = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const JWT_SECRET       = Deno.env.get("JWT_SECRET")!;

// ── Limits (Schutz vor Überlast und Missbrauch) ──────────────────────────────
export const LIMITS = {
  maxBodyBytes:      64 * 1024,
  maxStateBytes:     1024 * 1024,
  maxItems:          500,
  maxArrows:         500,
  maxCoord:          1000,      // Meter, Betrag
  maxNameLength:     100,
  upstreamTimeoutMs: 5000,
  jwtTtlSeconds:     60,
  listLimit:         200,
} as const;

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "kartslalom-planer", version: "1.0.0" };

// Eingebaute Formationen (Hindernisse). Muss zu src/lib/formationRegistry.ts
// passen — geprüft durch src/functions/mcpFormationDrift.test.ts. src/ ist
// nicht in den Functions-Container gemountet, deshalb eine Kopie.
export const BUILTIN_FORMATIONS: Record<string, string> = {
  startGate:       "Start (Pylonentor + Lichtschranke)",
  finishLane:      "Ziel (Gasse)",
  vorstartbereich: "Vorstartbereich",
  wechselzone:     "Wechselzone",
  singlePylon:     "Einzelpylone",
  tor:             "Tor",
  gasse:           "Gasse",
  swissSlalom:     "Schweizer Slalom",
  switchGate:      "Wechseltor",
  turn90to180:     "Wende 90-180 Grad",
  circle:          "Kreisel",
  ypsilon:         "Ypsilon",
  sLane:           "S-Spurgasse",
  zLane:           "Z-Gasse",
  boxStraight:     "Kasten Durchfahrt",
  boxTurn:         "Kasten Kurve",
  snail:           "Schneckenhaus",
  cross:           "Kreuz",
  pretzel:         "Brezel / Knoten / Schwammerl",
  germanCorner:    "Deutsches Eck",
  normalCorner:    "Normales Eck",
  normalCornerAlt: "Normales Eck (gerundet)",
  chicane:         "Schikane",
};

const DIRECTIONS = ["cw", "ccw", "none"] as const;

const TRACK_DETAIL_COLUMNS =
  "id,name,state_json,area_sel_json,manual_width,manual_length,map_provider_id,map_opacity,updated_at";

// ── Typen ────────────────────────────────────────────────────────────────────
type Scope = "read" | "write";
type Auth = { userId: string; scope: Scope; jwt: string };

type Placed = {
  id: string;
  key: string;
  x: number;
  y: number;
  rotationDeg: number;
  direction: string;
  durationSeconds?: number;
  customFormationId?: string;
  customSnapshot?: { cones: unknown[]; arrows: unknown[]; label: string };
};

type TrackRow = {
  id: string;
  name: string;
  state_json: { items?: Placed[]; arrows?: unknown[] } | null;
  area_sel_json: { widthM?: number; heightM?: number } | null;
  manual_width: number;
  manual_length: number;
  map_provider_id: string;
  map_opacity: number;
  updated_at: string;
};

// Fehler, die als Tool-Fehler (isError) an das Modell gehen, nicht als HTTP 500.
class ToolError extends Error {}

// ── HTTP/JSON-RPC-Hilfen ─────────────────────────────────────────────────────
function httpJson(data: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extra },
  });
}

function rpcResult(id: unknown, result: unknown) {
  return httpJson({ jsonrpc: "2.0", id, result });
}

function rpcError(id: unknown, code: number, message: string, status = 200) {
  return httpJson({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status);
}

function unauthorized(message: string) {
  return httpJson(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message } },
    401,
    { "WWW-Authenticate": 'Bearer realm="kartslalom-mcp"' },
  );
}

async function upstream(path: string, init: RequestInit): Promise<Response> {
  return await fetch(`${SUPABASE_URL}${path}`, {
    ...init,
    signal: AbortSignal.timeout(LIMITS.upstreamTimeoutMs),
  });
}

// ── Krypto ───────────────────────────────────────────────────────────────────
export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function mintUserJwt(userId: string, now = Math.floor(Date.now() / 1000)): Promise<string> {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({
    sub: userId,
    role: "authenticated",
    aud: "authenticated",
    iat: now,
    exp: now + LIMITS.jwtTtlSeconds,
    via: "mcp",
  }));
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(JWT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

// ── Auth ─────────────────────────────────────────────────────────────────────
type AuthResult = { ok: true; auth: Auth } | { ok: false; response: Response };

async function authenticate(req: Request): Promise<AuthResult> {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer (ks_[0-9a-f]{64})$/.exec(h.trim());
  if (!m) return { ok: false, response: unauthorized("Missing or malformed API token") };

  const hash = await sha256Hex(m[1]);
  let res: Response;
  try {
    res = await upstream("/rest/v1/rpc/resolve_api_token", {
      method: "POST",
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ p_hash: hash }),
    });
  } catch {
    return { ok: false, response: rpcError(null, -32603, "Auth backend unavailable", 503) };
  }

  if (!res.ok) {
    const text = await res.text();
    if (text.includes("rate_limit_exceeded")) {
      return { ok: false, response: rpcError(null, -32002, "Rate limit exceeded (60/min per token)", 429) };
    }
    return { ok: false, response: unauthorized("Invalid, expired or revoked API token") };
  }

  const rows = await res.json() as Array<{ user_id: string; scope: Scope }>;
  const row = rows[0];
  if (!row?.user_id) return { ok: false, response: unauthorized("Invalid, expired or revoked API token") };

  return { ok: true, auth: { userId: row.user_id, scope: row.scope, jwt: await mintUserJwt(row.user_id) } };
}

// ── PostgREST als Nutzer ─────────────────────────────────────────────────────
async function asUser(auth: Auth, path: string, init: RequestInit = {}): Promise<unknown> {
  let res: Response;
  try {
    res = await upstream(path, {
      ...init,
      headers: {
        apikey: ANON_KEY,
        Authorization: `Bearer ${auth.jwt}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  } catch {
    throw new ToolError("Backend nicht erreichbar (Timeout). Bitte später erneut versuchen.");
  }
  const text = await res.text();
  if (!res.ok) throw new ToolError(mapDbError(text));
  return text ? JSON.parse(text) : null;
}

// Postgres-Fehlermeldungen der RPCs → stabile Codes (wie src/lib/api/tracks.ts)
const DB_ERROR_CODES = [
  "track_limit_reached", "invalid_name", "map_provider_requires_pro", "not_owner", "account_deleted",
];
function mapDbError(text: string): string {
  const code = DB_ERROR_CODES.find((c) => text.includes(c));
  return code ? code.toUpperCase() : "DATABASE_ERROR";
}

async function loadTrack(auth: Auth, trackId: string): Promise<TrackRow> {
  const rows = await asUser(
    auth,
    `/rest/v1/tracks?select=${TRACK_DETAIL_COLUMNS}&id=eq.${encodeURIComponent(trackId)}`,
  ) as TrackRow[];
  if (!rows?.[0]) throw new ToolError("TRACK_NOT_FOUND");
  return rows[0];
}

// Effektive Feldgröße: bei Kartenausschnitt aus area_sel_json, NICHT aus
// manual_width/length (Ursache des Share-Link-Bugs 2026-07-13).
export function fieldSize(t: Pick<TrackRow, "area_sel_json" | "manual_width" | "manual_length">) {
  const a = t.area_sel_json;
  if (a && typeof a.widthM === "number" && typeof a.heightM === "number") {
    return { width: a.widthM, length: a.heightM };
  }
  return { width: Number(t.manual_width), length: Number(t.manual_length) };
}

async function saveState(auth: Auth, t: TrackRow, items: Placed[], arrows: unknown[]) {
  if (items.length > LIMITS.maxItems) throw new ToolError(`TOO_MANY_ITEMS (max. ${LIMITS.maxItems})`);
  if (arrows.length > LIMITS.maxArrows) throw new ToolError(`TOO_MANY_ARROWS (max. ${LIMITS.maxArrows})`);
  const state = { items, arrows };
  if (new TextEncoder().encode(JSON.stringify(state)).length > LIMITS.maxStateBytes) {
    throw new ToolError("STATE_TOO_LARGE");
  }
  await asUser(auth, "/rest/v1/rpc/save_track", {
    method: "POST",
    body: JSON.stringify({
      p_track_id:        t.id,
      p_state_json:      state,
      p_area_sel:        t.area_sel_json,
      p_width:           t.manual_width,
      p_length:          t.manual_length,
      p_map_provider_id: t.map_provider_id,
      p_opacity:         t.map_opacity,
    }),
  });
}

// ── Argument-Validierung ─────────────────────────────────────────────────────
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function argUuid(args: Record<string, unknown>, name: string): string {
  const v = args[name];
  if (typeof v !== "string" || !UUID_RE.test(v)) throw new ToolError(`Parameter '${name}' muss eine UUID sein`);
  return v;
}

function argNumber(args: Record<string, unknown>, name: string, opt: { min: number; max: number }, def?: number): number {
  const v = args[name] ?? def;
  if (typeof v !== "number" || !Number.isFinite(v) || v < opt.min || v > opt.max) {
    throw new ToolError(`Parameter '${name}' muss eine Zahl zwischen ${opt.min} und ${opt.max} sein`);
  }
  return v;
}

function argOptNumber(args: Record<string, unknown>, name: string, opt: { min: number; max: number }): number | undefined {
  return args[name] === undefined ? undefined : argNumber(args, name, opt);
}

function argDirection(args: Record<string, unknown>, def?: string): string | undefined {
  const v = args.direction ?? def;
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !(DIRECTIONS as readonly string[]).includes(v)) {
    throw new ToolError("Parameter 'direction' muss 'cw', 'ccw' oder 'none' sein");
  }
  return v;
}

function argName(args: Record<string, unknown>): string {
  const v = args.name;
  if (typeof v !== "string" || !v.trim() || v.trim().length > LIMITS.maxNameLength) {
    throw new ToolError(`Parameter 'name' muss 1-${LIMITS.maxNameLength} Zeichen lang sein`);
  }
  return v.trim();
}

const COORD = { min: -LIMITS.maxCoord, max: LIMITS.maxCoord };
const ROT = { min: -360, max: 360 };
const DURATION = { min: 0, max: 120 };

// ── Tools ────────────────────────────────────────────────────────────────────
type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  write: boolean;
  run: (auth: Auth, args: Record<string, unknown>) => Promise<unknown>;
};

const uuidProp = { type: "string", format: "uuid" };
const obstacleProps = {
  x: { type: "number", description: "x-Position in Metern (0 = linker Feldrand)" },
  y: { type: "number", description: "y-Position in Metern (0 = oberer Feldrand)" },
  rotation_deg: { type: "number", description: "Drehung in Grad, im Uhrzeigersinn" },
  direction: { type: "string", enum: [...DIRECTIONS], description: "Fahrtrichtung: cw, ccw oder none" },
  duration_seconds: { type: "number", description: "Optionale Zeitvorgabe in Sekunden (0-120)" },
};

export const TOOLS: Tool[] = [
  {
    name: "list_tracks",
    description: "Listet die eigenen Kartslalom-Strecken (id, Name, zuletzt geändert).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    write: false,
    run: async (auth) =>
      await asUser(auth, `/rest/v1/tracks?select=id,name,updated_at&order=updated_at.desc&limit=${LIMITS.listLimit}`),
  },
  {
    name: "get_track",
    description:
      "Liefert eine Strecke mit Feldgröße (Meter) und allen platzierten Hindernissen (Formationen) und Pfeilen. Koordinaten in Metern.",
    inputSchema: { type: "object", properties: { track_id: uuidProp }, required: ["track_id"], additionalProperties: false },
    write: false,
    run: async (auth, args) => {
      const t = await loadTrack(auth, argUuid(args, "track_id"));
      return {
        id: t.id,
        name: t.name,
        updated_at: t.updated_at,
        field: fieldSize(t),
        obstacles: (t.state_json?.items ?? []).map((i) => ({
          id: i.id,
          formation_key: i.key,
          label: i.key === "custom" ? i.customSnapshot?.label : BUILTIN_FORMATIONS[i.key],
          custom_formation_id: i.customFormationId,
          x: i.x,
          y: i.y,
          rotation_deg: i.rotationDeg,
          direction: i.direction,
          duration_seconds: i.durationSeconds,
        })),
        arrows: t.state_json?.arrows ?? [],
      };
    },
  },
  {
    name: "list_formations",
    description:
      "Listet verfügbare Hindernis-Typen: eingebaute Formationen (formation_key) und eigene, geteilte oder Bibliotheks-Formationen (custom_formation_id).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    write: false,
    run: async (auth) => {
      const custom = await asUser(
        auth,
        `/rest/v1/custom_formations?select=id,name,category,pylon_count,default_direction,duration_seconds,status&order=name.asc&limit=${LIMITS.listLimit}`,
      );
      return {
        builtin: Object.entries(BUILTIN_FORMATIONS).map(([key, label]) => ({ formation_key: key, label })),
        custom,
      };
    },
  },
  {
    name: "create_track",
    description: "Legt eine neue, leere Strecke an und gibt ihre id zurück. Tarif-Limits der App gelten.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", maxLength: LIMITS.maxNameLength } },
      required: ["name"],
      additionalProperties: false,
    },
    write: true,
    run: async (auth, args) => {
      const id = await asUser(auth, "/rest/v1/rpc/create_track", {
        method: "POST",
        body: JSON.stringify({ track_name: argName(args) }),
      });
      return { track_id: id };
    },
  },
  {
    name: "add_obstacle",
    description:
      "Platziert ein Hindernis auf einer Strecke. Entweder formation_key (eingebaut, siehe list_formations) oder custom_formation_id angeben.",
    inputSchema: {
      type: "object",
      properties: {
        track_id: uuidProp,
        formation_key: { type: "string", enum: Object.keys(BUILTIN_FORMATIONS) },
        custom_formation_id: uuidProp,
        ...obstacleProps,
      },
      required: ["track_id", "x", "y"],
      additionalProperties: false,
    },
    write: true,
    run: async (auth, args) => {
      const t = await loadTrack(auth, argUuid(args, "track_id"));
      const base = {
        id: crypto.randomUUID(),
        x: argNumber(args, "x", COORD),
        y: argNumber(args, "y", COORD),
        rotationDeg: argNumber(args, "rotation_deg", ROT, 0),
        durationSeconds: argOptNumber(args, "duration_seconds", DURATION),
      };

      let item: Placed;
      if (args.custom_formation_id !== undefined) {
        if (args.formation_key !== undefined) throw new ToolError("Nur formation_key ODER custom_formation_id angeben");
        const cfId = argUuid(args, "custom_formation_id");
        // RLS liefert nur Formationen, auf die der Nutzer Zugriff hat.
        const rows = await asUser(
          auth,
          `/rest/v1/custom_formations?select=id,name,cones_json,arrows_json,default_direction,duration_seconds&id=eq.${cfId}`,
        ) as Array<{ id: string; name: string; cones_json: unknown[]; arrows_json: unknown[]; default_direction: string | null; duration_seconds: number | null }>;
        const f = rows?.[0];
        if (!f) throw new ToolError("CUSTOM_FORMATION_NOT_FOUND");
        item = {
          ...base,
          key: "custom",
          direction: argDirection(args, f.default_direction ?? "none")!,
          durationSeconds: base.durationSeconds ?? f.duration_seconds ?? undefined,
          customFormationId: f.id,
          customSnapshot: { cones: f.cones_json, arrows: f.arrows_json, label: f.name },
        };
      } else {
        const key = args.formation_key;
        if (typeof key !== "string" || !(key in BUILTIN_FORMATIONS)) {
          throw new ToolError("Unbekannter formation_key — siehe list_formations");
        }
        item = { ...base, key, direction: argDirection(args, "none")! };
      }
      if (item.durationSeconds === undefined) delete item.durationSeconds;

      const items = [...(t.state_json?.items ?? []), item];
      await saveState(auth, t, items, t.state_json?.arrows ?? []);
      return { obstacle_id: item.id, obstacle_count: items.length };
    },
  },
  {
    name: "update_obstacle",
    description: "Verschiebt, dreht oder ändert Fahrtrichtung/Zeitvorgabe eines platzierten Hindernisses.",
    inputSchema: {
      type: "object",
      properties: { track_id: uuidProp, obstacle_id: { type: "string" }, ...obstacleProps },
      required: ["track_id", "obstacle_id"],
      additionalProperties: false,
    },
    write: true,
    run: async (auth, args) => {
      const t = await loadTrack(auth, argUuid(args, "track_id"));
      const items = [...(t.state_json?.items ?? [])];
      const idx = items.findIndex((i) => i.id === args.obstacle_id);
      if (idx < 0) throw new ToolError("OBSTACLE_NOT_FOUND");
      const patch: Partial<Placed> = {};
      if (args.x !== undefined) patch.x = argNumber(args, "x", COORD);
      if (args.y !== undefined) patch.y = argNumber(args, "y", COORD);
      if (args.rotation_deg !== undefined) patch.rotationDeg = argNumber(args, "rotation_deg", ROT);
      if (args.direction !== undefined) patch.direction = argDirection(args);
      if (args.duration_seconds !== undefined) patch.durationSeconds = argNumber(args, "duration_seconds", DURATION);
      items[idx] = { ...items[idx], ...patch };
      await saveState(auth, t, items, t.state_json?.arrows ?? []);
      return { obstacle_id: items[idx].id, updated: Object.keys(patch) };
    },
  },
  {
    name: "remove_obstacle",
    description: "Entfernt ein platziertes Hindernis von einer Strecke.",
    inputSchema: {
      type: "object",
      properties: { track_id: uuidProp, obstacle_id: { type: "string" } },
      required: ["track_id", "obstacle_id"],
      additionalProperties: false,
    },
    write: true,
    run: async (auth, args) => {
      const t = await loadTrack(auth, argUuid(args, "track_id"));
      const before = t.state_json?.items ?? [];
      const items = before.filter((i) => i.id !== args.obstacle_id);
      if (items.length === before.length) throw new ToolError("OBSTACLE_NOT_FOUND");
      await saveState(auth, t, items, t.state_json?.arrows ?? []);
      return { removed: args.obstacle_id, obstacle_count: items.length };
    },
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// ── JSON-RPC-Dispatch ────────────────────────────────────────────────────────
type RpcMessage = { jsonrpc?: string; id?: unknown; method?: unknown; params?: unknown };

async function dispatch(msg: RpcMessage, auth: Auth): Promise<Response> {
  const { id, method } = msg;
  const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;

  // Notifications (ohne id) bekommen laut Spezifikation 202 ohne Body.
  if (id === undefined) return new Response(null, { status: 202 });

  switch (method) {
    case "initialize": {
      const requested = params.protocolVersion;
      const protocolVersion = typeof requested === "string" && PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "Kartslalom-Streckenplaner. Koordinaten in Metern, Ursprung oben links. Hindernisse = Formationen. " +
          (auth.scope === "read" ? "Dieses Token ist nur lesend." : ""),
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: TOOLS
          .filter((t) => auth.scope === "write" || !t.write)
          .map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      });
    case "tools/call": {
      const tool = typeof params.name === "string" ? TOOL_BY_NAME.get(params.name) : undefined;
      if (!tool) return rpcError(id, -32602, "Unknown tool");
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      try {
        if (tool.write && auth.scope !== "write") throw new ToolError("READ_ONLY_TOKEN");
        const out = await tool.run(auth, args);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out) }], isError: false });
      } catch (e) {
        if (e instanceof ToolError) {
          return rpcResult(id, { content: [{ type: "text", text: e.message }], isError: true });
        }
        console.error("mcp tool error", tool.name, e);
        return rpcResult(id, { content: [{ type: "text", text: "INTERNAL_ERROR" }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, "Method not found");
  }
}

export async function handler(req: Request): Promise<Response> {
  // Nur server-zu-server (KI-Clients), kein Browser-CORS nötig.
  // GET (SSE-Stream) und DELETE (Session-Ende) gibt es im zustandslosen Modus nicht.
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > LIMITS.maxBodyBytes) return rpcError(null, -32600, "Request too large", 413);

  // Auth VOR dem Parsen des Bodys: unauthentifizierte Requests kosten so wenig wie möglich.
  const a = await authenticate(req);
  if (!a.ok) return a.response;

  const raw = await req.text();
  if (new TextEncoder().encode(raw).length > LIMITS.maxBodyBytes) {
    return rpcError(null, -32600, "Request too large", 413);
  }

  let msg: unknown;
  try {
    msg = JSON.parse(raw);
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }
  if (Array.isArray(msg)) return rpcError(null, -32600, "Batch requests are not supported", 400);
  if (!msg || typeof msg !== "object" || (msg as RpcMessage).jsonrpc !== "2.0") {
    return rpcError(null, -32600, "Invalid Request", 400);
  }

  return await dispatch(msg as RpcMessage, a.auth);
}
