/** Vercel AI SDK tools over the same definitions MCP, Pi, OMP and the CLI read. */

import { toAiTools, type AiTools } from "@agntn/tools/ai";
import { sessionsTools } from "./tools.ts";

/** Every sessions tool under its MCP name. All are read-only. */
export const sessionsAiTools: AiTools<typeof sessionsTools> = toAiTools(sessionsTools);
