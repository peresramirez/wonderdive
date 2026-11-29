// Server-side Gemini Video Generation client.
// Uses `gemini-omni-flash-preview` via the Interactions API (`v1beta`), which is enabled on this AI Studio key
// and returns MP4 video (`video/mp4`). Note: standalone Veo (`models.generateVideos`) requires Vertex/Enterprise.
import { MODELS, STORE } from "./config.mjs";
import { assertServer, gemini } from "./client.mjs";

export const VIDEO_MODELS = ["gemini-omni-flash-preview"];

/**
 * Generate a video clip (`video/mp4`) from a text prompt (and optional reference image) using Gemini Omni Flash.
 * @param {string} prompt
 * @param {{
 *   model?: string,
 *   aspectRatio?: "16:9" | "9:16" | "1:1",
 *   duration?: string,
 *   resolution?: "720p" | "1080p",
 *   referenceImage?: Buffer | string,
 *   referenceImageMimeType?: string
 * }} [options]
 */
export async function generateVideo(prompt, {
  model = MODELS.video,
  aspectRatio,
  duration,
  resolution,
  referenceImage,
  referenceImageMimeType = "image/png",
} = {}) {
  assertServer("gemini/video.mjs");
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error("generateVideo() requires a non-empty prompt string.");
  }

  const responseFormat = { type: "video" };
  if (aspectRatio) responseFormat.aspect_ratio = aspectRatio;
  if (duration) responseFormat.duration = duration;
  if (resolution) responseFormat.resolution = resolution;

  const cleanPrompt = prompt.trim().slice(0, 2000);
  const input = referenceImage
    ? [
        {
          type: "image",
          data: Buffer.isBuffer(referenceImage) ? referenceImage.toString("base64") : String(referenceImage),
          mime_type: referenceImageMimeType,
        },
        { type: "text", text: cleanPrompt },
      ]
    : cleanPrompt;

  const started = performance.now();
  const interaction = await gemini({ apiVersion: "v1beta" }).interactions.create({
    api_version: "v1beta",
    model,
    input,
    response_format: responseFormat,
    store: STORE,
  });

  const vid = interaction.output_video;
  if (!vid?.data && !vid?.uri) {
    throw new Error(`Gemini video model "${model}" returned no output_video.`);
  }

  return {
    id: interaction.id,
    model,
    mimeType: vid.mime_type ?? "video/mp4",
    dataB64: vid.data ?? null,
    buffer: vid.data ? Buffer.from(vid.data, "base64") : null,
    uri: vid.uri ?? null,
    ms: Math.round(performance.now() - started),
    usage: interaction.usage,
  };
}
