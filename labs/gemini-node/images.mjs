// Server-side Gemini Image Generation & Editing client.
// Allowed models on this AI Studio key: gemini-3.1-flash-image, gemini-3.1-flash-lite-image,
// gemini-3-pro-image, gemini-2.5-flash-image, gemini-nano-banana-2.1.
import { MODELS, STORE } from "./config.mjs";
import { assertServer, gemini } from "./client.mjs";

export const IMAGE_MODELS = [
  "gemini-3.1-flash-image",
  "gemini-3.1-flash-lite-image",
  "gemini-3-pro-image",
  "gemini-2.5-flash-image",
  "gemini-nano-banana-2.1",
];

/**
 * Generate an image using Gemini's Interactions API (`v1beta`).
 * @param {string} prompt
 * @param {{
 *   model?: string,
 *   aspectRatio?: "1:1" | "16:9" | "9:16" | "4:3" | "3:4",
 *   imageSize?: "1K" | "2K",
 *   mimeType?: "image/png" | "image/jpeg" | "image/webp"
 * }} [options]
 */
export async function generateImage(prompt, {
  model = MODELS.image,
  aspectRatio,
  imageSize,
  mimeType,
} = {}) {
  assertServer("gemini/images.mjs");
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("generateImage() requires a non-empty prompt string.");
  }

  const responseFormat = { type: "image" };
  if (aspectRatio) responseFormat.aspect_ratio = aspectRatio;
  if (imageSize) responseFormat.image_size = imageSize;
  if (mimeType) responseFormat.mime_type = mimeType;

  const started = performance.now();
  const interaction = await gemini({ apiVersion: "v1beta" }).interactions.create({
    api_version: "v1beta",
    model,
    input: prompt.trim().slice(0, 2000),
    response_format: responseFormat,
    store: STORE,
  });

  const img = interaction.output_image;
  if (!img?.data && !img?.uri) {
    throw new Error(`Gemini image model "${model}" returned no output_image.`);
  }

  return {
    id: interaction.id,
    model,
    mimeType: img.mime_type ?? "image/jpeg",
    dataB64: img.data ?? null,
    buffer: img.data ? Buffer.from(img.data, "base64") : null,
    uri: img.uri ?? null,
    ms: Math.round(performance.now() - started),
    usage: interaction.usage,
  };
}

/**
 * Edit or transform an existing image (Buffer or base64 string) using a Gemini image model.
 * @param {{ prompt: string, image: Buffer | string, imageMimeType?: string, model?: string, aspectRatio?: string }} params
 */
export async function editImage({
  prompt,
  image,
  imageMimeType = "image/png",
  model = MODELS.image,
  aspectRatio,
}) {
  assertServer("gemini/images.mjs");
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("editImage() requires a non-empty prompt string.");
  }
  const b64 = Buffer.isBuffer(image) ? image.toString("base64") : String(image ?? "");
  if (!b64) throw new Error("editImage() requires an image Buffer or base64 string.");

  const responseFormat = { type: "image" };
  if (aspectRatio) responseFormat.aspect_ratio = aspectRatio;

  const started = performance.now();
  const interaction = await gemini({ apiVersion: "v1beta" }).interactions.create({
    api_version: "v1beta",
    model,
    input: [
      { type: "image", data: b64, mime_type: imageMimeType },
      { type: "text", text: prompt.trim().slice(0, 2000) },
    ],
    response_format: responseFormat,
    store: STORE,
  });

  const img = interaction.output_image;
  if (!img?.data && !img?.uri) {
    throw new Error(`Gemini image model "${model}" returned no edited output_image.`);
  }

  return {
    id: interaction.id,
    model,
    mimeType: img.mime_type ?? "image/jpeg",
    dataB64: img.data ?? null,
    buffer: img.data ? Buffer.from(img.data, "base64") : null,
    uri: img.uri ?? null,
    ms: Math.round(performance.now() - started),
    usage: interaction.usage,
  };
}
