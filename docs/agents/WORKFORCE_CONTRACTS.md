# Agent workforce contracts

The canonical 12-agent acceptance matrix lives in code:

- `apps/web/src/lib/agents/agent-workforce-contracts.ts` — triggers, modes, action types, fallbacks
- `apps/web/src/lib/agents/default-roster-seed.ts` — brain defaults; fresh install `operational_state: disabled`
- `apps/web/src/lib/agents/agent-workforce-contracts` tests — policy coverage for operational action types

**Conversational:** `admin-copilot`, `support-assistant`  
**Operational:** all other roster keys (propose → approve → execute)

Enablement remains gated per `docs/AGENT_ENABLEMENT_RUNBOOK.md` (master switch, shadow mode, per-agent state, P0 env flags).