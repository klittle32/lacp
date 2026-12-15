/**
 * Real Letta Code / Letta Cloud failure strings for classifier and FakeLetta tests.
 *
 * Inventing a string that happens to match `src/letta/Errors.ts` makes the suite
 * green while real Letta still mis-classifies (codex-merge-interrogate findings 1–2).
 * Import from here. Do not paste a new failure phrase into a test.
 *
 * Captured against Letta Code 0.34.x / Cloud; bump this comment when re-probing.
 */

/** Local / App Server: agent missing (no HTTP envelope). */
export const agentNotFound = (agentId: string) => `Agent ${agentId} not found`

/** Phrase Letta Cloud puts inside its 404 detail (also appears bare in some paths). */
export const agentNotFoundWithId = (agentId: string) => `Agent with ID ${agentId} not found`

/**
 * Letta Cloud HTTP body when the agent id is gone. Classifiers must match this form,
 * not only the bare phrase inside `detail`.
 */
export const agentNotFoundCloud = (agentId: string) => `404 {"detail":"${agentNotFoundWithId(agentId)}"}`

/**
 * `update_model` / list_models rejection text from Letta Code (not `Unknown model '…'`).
 * Grep of letta.js: this phrase exists; `Unknown model '` does not.
 */
export const modelNotFound = "Model not found. Provide a valid model_id from list_models or a model_handle."

/** CLI / BYOK: `letta model set` refuses an effort level. */
export const invalidReasoningEffort = (level: string) => `Invalid reasoning effort '${level}'`

/** Auth samples also used by `test/auth-status.test.ts` (Letta Code 0.34.98). */
export const missingApiKey =
  "Missing LETTA_API_KEY. Run 'letta' to configure authentication, or set LETTA_API_KEY to your API key."
export const unauthorizedHttp = "401 {\"detail\":\"Unauthorized\"}"
export const connectionError = "Connection error."
export const serviceUnavailable = "503 {\"detail\":\"Service unavailable\"}"
