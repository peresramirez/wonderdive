// Server-side Gemini Sandboxes & Managed Agents client.
// Supports both:
//   1. Hosted Remote Linux Sandboxes (`ai.environments` + Antigravity Managed Agent via `v1beta`)
//   2. Fast Inline Python Code Execution Sandbox (`tools: [{ type: "code_execution" }]`)
import { MODELS, STORE } from "./config.mjs";
import { assertServer, gemini } from "./client.mjs";

export const SANDBOX_AGENTS = [
  "antigravity-preview-latest",
  "antigravity-preview-09-2026",
  "antigravity-preview-05-2026",
];

const cleanEnvId = (id) => String(id ?? "").replace(/^environments\//, "");

/**
 * Create a standalone Google-hosted Linux sandbox environment (`v1beta`).
 * Remember to call `deleteSandbox(env.id)` when finished if you do not plan to reuse it.
 */
export async function createSandbox(config = {}) {
  assertServer("gemini/sandbox.mjs");
  const started = performance.now();
  const env = await gemini({ apiVersion: "v1beta" }).environments.create({
    ...config,
    api_version: "v1beta",
  });
  return {
    id: env.id,
    status: env.status,
    ms: Math.round(performance.now() - started),
  };
}

/**
 * List active remote sandbox environments on this API key (`v1beta`).
 */
export async function listSandboxes() {
  assertServer("gemini/sandbox.mjs");
  const res = await gemini({ apiVersion: "v1beta" }).environments.list({ api_version: "v1beta" });
  return res.environments ?? [];
}

/**
 * Get metadata/status of one remote sandbox environment (`v1beta`).
 */
export async function getSandbox(environmentId) {
  assertServer("gemini/sandbox.mjs");
  return gemini({ apiVersion: "v1beta" }).environments.get(cleanEnvId(environmentId), { api_version: "v1beta" });
}

/**
 * Delete a remote sandbox environment (`v1beta`).
 */
export async function deleteSandbox(environmentId) {
  assertServer("gemini/sandbox.mjs");
  await gemini({ apiVersion: "v1beta" }).environments.delete(cleanEnvId(environmentId), { api_version: "v1beta" });
  return { deleted: true, id: cleanEnvId(environmentId) };
}

/**
 * Run a multi-step task inside a Google-hosted Linux sandbox via the Antigravity Managed Agent (`v1beta`).
 * - Pass `environment: "remote"` (default) to provision a fresh Linux sandbox.
 * - Pass `environment: "<environmentId>"` + `previousInteractionId` to reuse files/packages across turns.
 * - Pass `cleanup: true` for one-shot tasks to automatically delete the sandbox before returning.
 */
export async function runSandboxAgent(input, {
  agent = MODELS.sandboxAgent,
  environment = "remote",
  previousInteractionId,
  agentModel,
  maxTotalTokens,
  cleanup = false,
} = {}) {
  assertServer("gemini/sandbox.mjs");
  if (!input) throw new Error("runSandboxAgent() requires an input prompt.");

  const params = {
    api_version: "v1beta",
    agent,
    input: typeof input === "string" ? input : JSON.stringify(input),
    environment,
  };
  if (previousInteractionId) params.previous_interaction_id = previousInteractionId;
  if (agentModel || maxTotalTokens) {
    params.agent_config = {
      type: "antigravity",
      ...(agentModel ? { model: agentModel } : {}),
      ...(maxTotalTokens ? { max_total_tokens: String(maxTotalTokens) } : {}),
    };
  }

  const started = performance.now();
  const interaction = await gemini({ apiVersion: "v1beta" }).interactions.create(params);
  const environmentId = interaction.environment_id ?? null;

  if (cleanup && environmentId) {
    await deleteSandbox(environmentId).catch(() => {});
  }

  return {
    id: interaction.id,
    status: interaction.status,
    agent,
    environmentId: cleanup ? null : environmentId,
    text: interaction.output_text ?? "",
    steps: interaction.steps ?? [],
    ms: Math.round(performance.now() - started),
    usage: interaction.usage,
  };
}

/**
 * Run fast inline Python code execution inside a Gemini 4 model (`tools: [{ type: "code_execution" }]`).
 * Ideal when you only need isolated Python computation (~3-4 s) without spinning up a full Linux container.
 */
export async function runCodeExecution(input, { model = MODELS.live } = {}) {
  assertServer("gemini/sandbox.mjs");
  if (!input) throw new Error("runCodeExecution() requires an input prompt.");

  const started = performance.now();
  const interaction = await gemini().interactions.create({
    model,
    input: typeof input === "string" ? input : JSON.stringify(input),
    tools: [{ type: "code_execution" }],
    store: STORE,
  });

  return {
    id: interaction.id,
    model,
    text: interaction.output_text ?? "",
    steps: interaction.steps ?? [],
    ms: Math.round(performance.now() - started),
    usage: interaction.usage,
  };
}
