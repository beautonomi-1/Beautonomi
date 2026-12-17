import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { randomUUID } from "crypto";
import type { CopilotInput } from "./copilot-types";

const MAX_STORED_MESSAGES = 32;
const MAX_CONTEXT_MESSAGES = 16;

type StoredMessage = { role: "user" | "assistant"; content: string };

/**
 * Server history is the source of truth after the first persisted turn.
 * The admin client also resends the new user line inside `messages`, so only
 * that trailing line is appended — concatenating both lists duplicates turns.
 */
export function mergeCopilotHistory(server: StoredMessage[], client: StoredMessage[]): StoredMessage[] {
  if (server.length === 0) return client.slice(-MAX_CONTEXT_MESSAGES);
  const lastClient = client[client.length - 1];
  const lastServer = server[server.length - 1];
  const alreadyStored =
    !lastClient ||
    (lastServer.role === lastClient.role && lastServer.content === lastClient.content);
  const merged = alreadyStored ? server : [...server, lastClient];
  return merged.slice(-MAX_CONTEXT_MESSAGES);
}

export async function prepareCopilotConversation(
  input: CopilotInput,
): Promise<{ conversationId: string; messages: StoredMessage[]; resolvedEntities: CopilotInput["resolvedEntities"] }> {
  const supabase = getSupabaseAdmin();
  let conversationId = input.conversationId ?? randomUUID();
  let resolvedEntities = input.resolvedEntities ?? {};

  if (input.conversationId) {
    const { data: existing } = await supabase
      .from("admin_copilot_conversations")
      .select("id, tenant_id, admin_user_id, resolved_entities")
      .eq("id", input.conversationId)
      .maybeSingle();

    if (!existing) {
      // First turn: the client already minted a UUID. Persist that id.
      conversationId = input.conversationId;
    } else if (existing.tenant_id === input.tenantId && existing.admin_user_id === input.adminUserId) {
      conversationId = existing.id;
      const stored = (existing.resolved_entities ?? {}) as CopilotInput["resolvedEntities"];
      resolvedEntities = { ...stored, ...resolvedEntities };
    } else {
      conversationId = randomUUID();
    }
  }

  const { data: convRow, error: convError } = await supabase
    .from("admin_copilot_conversations")
    .upsert(
      {
        id: conversationId,
        tenant_id: input.tenantId,
        admin_user_id: input.adminUserId,
        page_context: input.pageContext ?? null,
        resolved_entities: resolvedEntities ?? {},
        updated_at: new Date().toISOString(),
      },
      { onConflict: "id" },
    )
    .select("id")
    .maybeSingle();

  if (convError) {
    console.warn("[copilot] conversation upsert failed:", convError.message);
  } else if (convRow?.id) {
    conversationId = convRow.id;
  }

  const { data: priorRows } = await supabase
    .from("admin_copilot_messages")
    .select("role, content")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: false })
    .limit(MAX_STORED_MESSAGES);

  // Newest window, then chronological. Ascending+limit would keep the oldest turns.
  const serverMessages: StoredMessage[] = [...(priorRows ?? [])].reverse().map((r) => ({
    role: r.role as "user" | "assistant",
    content: String(r.content),
  }));

  const messages = mergeCopilotHistory(serverMessages, input.messages ?? []);

  return { conversationId, messages, resolvedEntities };
}

export async function persistCopilotTurn(params: {
  conversationId: string;
  tenantId: string;
  adminUserId: string;
  question: string;
  answer: string;
  toolSummary?: Record<string, unknown>;
  resolvedEntities?: CopilotInput["resolvedEntities"];
}): Promise<void> {
  const question = params.question.trim();
  const answer = params.answer.trim();
  if (!answer) return;
  const supabase = getSupabaseAdmin();

  const { data: recent } = await supabase
    .from("admin_copilot_messages")
    .select("role, content")
    .eq("conversation_id", params.conversationId)
    .order("created_at", { ascending: false })
    .limit(2);
  const newest = recent?.[0];
  const prior = recent?.[1];
  if (
    newest?.role === "assistant" &&
    newest.content === answer &&
    prior?.role === "user" &&
    prior.content === question
  ) {
    return;
  }

  const { error: insertError } = await supabase.from("admin_copilot_messages").insert([
    { conversation_id: params.conversationId, role: "user", content: question },
    {
      conversation_id: params.conversationId,
      role: "assistant",
      content: answer,
      tool_summary: params.toolSummary ?? null,
    },
  ]);
  if (insertError) {
    console.warn("[copilot] message insert failed:", insertError.message);
    return;
  }

  await supabase
    .from("admin_copilot_conversations")
    .update({
      resolved_entities: params.resolvedEntities ?? {},
      updated_at: new Date().toISOString(),
    })
    .eq("id", params.conversationId)
    .eq("tenant_id", params.tenantId)
    .eq("admin_user_id", params.adminUserId);
}