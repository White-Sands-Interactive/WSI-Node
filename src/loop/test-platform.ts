import type { InlinePlatform, StartSessionRequest } from "../types.js";
import { createScriptedModel, type ModelClient, type ScriptEntry } from "./model.js";
import { loopEventToAgentEvent, SessionLoop } from "./session-loop.js";

/**
 * In-process platform that replays a script of tool calls, or asks your own model.
 * Same session loop as production; no network and no platform key.
 */
export function createTestPlatform(source: ScriptEntry[] | ModelClient): InlinePlatform {
  const model = Array.isArray(source) ? createScriptedModel(source) : source;
  const loops = new Map<string, SessionLoop>();

  return {
    async startSession(request: StartSessionRequest) {
      const loop = new SessionLoop({
        sessionId: request.sessionId,
        transport: request.transport,
        instructions: request.instructions,
        ...(request.goal ? { goal: request.goal } : {}),
        ...(request.maxActions ? { maxActions: request.maxActions } : {}),
        ...(request.subgoals === false ? { subgoals: false } : {}),
        model,
        ...(request.logger ? { logger: request.logger } : {}),
        onUsage: async (tokens) => {
          await request.onUsage?.(tokens);
        },
        onTurnResult: request.onTurnResult,
        onEvent: (event) => {
          request.onEvent?.(loopEventToAgentEvent(request.sessionId, event));
        },
      });
      loops.set(request.sessionId, loop);
      await loop.start();
    },

    async stopSession(sessionId: string) {
      const loop = loops.get(sessionId);
      if (!loop) return;
      loops.delete(sessionId);
      await loop.stop();
    },

    async close() {
      const ids = [...loops.keys()];
      for (const id of ids) {
        const loop = loops.get(id);
        loops.delete(id);
        await loop?.stop();
      }
    },
  };
}
