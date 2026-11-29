// Server-side Gemini core client & structured-JSON role runner for Diagram Showdown.
// Never import any gemini/*.mjs file from browser code: GEMINI_API_KEY must stay on the server.
import { GoogleGenAI } from "@google/genai";
import { ROLES, STORE } from "./config.mjs";

let defaultClient;
let betaClient;

export function assertServer(moduleName = "gemini/client.mjs") {
  if (typeof window !== "undefined") {
    throw new Error(`${moduleName} runs on the server only: never send GEMINI_API_KEY to the browser.`);
  }
}

export function isGeminiConfigured() {
  assertServer();
  return Boolean(process.env.GEMINI_API_KEY);
}

/**
 * Shared server-only GoogleGenAI instance.
 * Pass `{ apiVersion: "v1beta" }` for Sandboxes (`ai.environments`), Managed Agents, Image, and Video Interactions.
 */
export function gemini({ apiVersion } = {}) {
  assertServer();
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing: create one at https://aistudio.google.com/apikey and add it to .env");
  }
  if (apiVersion === "v1beta") {
    betaClient ??= new GoogleGenAI({
      apiKey,
      apiVersion: "v1beta",
      httpOptions: { apiVersion: "v1beta", timeout: 120_000 },
    });
    return betaClient;
  }
  defaultClient ??= new GoogleGenAI({ apiKey, httpOptions: { timeout: 60_000 } });
  return defaultClient;
}

/**
 * Run one Gemini role from config.mjs and return its parsed JSON.
 * @param {keyof typeof ROLES} name  plan | translate | grade | followup | verify | dive | f13request
 * @param {unknown} input            a string, or an object sent as JSON
 * @returns {Promise<{ data: any, ms: number, model: string, usage: unknown }>}
 */
export async function runRole(name, input) {
  assertServer();
  const role = ROLES[name];
  // Student answers are untrusted: cap their length and strip control characters before they reach the model.
  if (name === "grade" && Array.isArray(input?.answers)) {
    input = {
      ...input,
      answers: input.answers.slice(0, 200).map((a) => ({
        ...a,
        text: String(a.text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80),
      })),
    };
  }
  if (!role) throw new Error(`Unknown Gemini role "${name}". Roles: ${Object.keys(ROLES).join(", ")}`);
  const started = performance.now();
  const interaction = await gemini().interactions.create({
    model: role.model,
    system_instruction: role.system,
    input: typeof input === "string" ? input : JSON.stringify(input),
    response_format: { type: "text", mime_type: "application/json", schema: role.schema },
    generation_config: { thinking_level: role.thinking, max_output_tokens: role.maxOutputTokens },
    store: STORE,
  });
  const text = interaction.output_text ?? "";
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Gemini role "${name}" returned something that is not JSON: ${text.slice(0, 200)}`);
  }
  return { data, ms: Math.round(performance.now() - started), model: role.model, usage: interaction.usage };
}

// Re-export specialized Gemini clients so callers can import from `./gemini/client.mjs` or per-service files.
export { IMAGE_MODELS, editImage, generateImage } from "./images.mjs";
export { VIDEO_MODELS, generateVideo } from "./video.mjs";
export {
  SANDBOX_AGENTS,
  createSandbox,
  deleteSandbox,
  getSandbox,
  listSandboxes,
  runCodeExecution,
  runSandboxAgent,
} from "./sandbox.mjs";
