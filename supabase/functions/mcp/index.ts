// mcp — dünner Deno.serve-Entrypoint. Logik in handler.ts.
// main/index.ts startet diese Datei als isolierten User-Worker (MCP_WORKER),
// nicht per statischem Import — siehe dortiger Kommentar.
export { handler, BUILTIN_FORMATIONS, TOOLS, LIMITS, fieldSize, mintUserJwt, sha256Hex } from "./handler.ts";
import { handler } from "./handler.ts";
Deno.serve(handler);
