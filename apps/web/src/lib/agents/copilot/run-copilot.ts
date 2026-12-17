import { runAdminCopilotOrchestrator } from "./copilot-orchestrator";
import { copilotInputSchema } from "./copilot-types";
import { persistCopilotTurn, prepareCopilotConversation } from "./copilot-conversation-store";

export async function runAdminCopilot(raw: unknown) {
  const parsed = copilotInputSchema.parse(raw);
  const prepared = await prepareCopilotConversation(parsed);
  const effectiveInput = {
    ...parsed,
    conversationId: prepared.conversationId,
    messages: prepared.messages,
    resolvedEntities: prepared.resolvedEntities,
  };

  const result = await runAdminCopilotOrchestrator(effectiveInput);

  if (result && typeof result === "object" && !("error" in result)) {
    const answer = (result as { answer?: string }).answer;
    if (typeof answer === "string" && answer.length > 0) {
      await persistCopilotTurn({
        conversationId: prepared.conversationId,
        tenantId: parsed.tenantId,
        adminUserId: parsed.adminUserId,
        question: parsed.question,
        answer,
        resolvedEntities: (result as { resolvedEntities?: typeof prepared.resolvedEntities }).resolvedEntities,
        toolSummary: {
          toolCalls: (result as { toolCalls?: number }).toolCalls,
          deniedTools: (result as { deniedTools?: string[] }).deniedTools,
          findingsCount: Array.isArray((result as { findings?: unknown[] }).findings)
            ? (result as { findings: unknown[] }).findings.length
            : 0,
        },
      });
    }
  }

  return result;
}