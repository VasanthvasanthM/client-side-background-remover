/**
 * The AI model registry — metadata only.
 *
 * Deliberately separate from `ai.js`. That module reaches for ONNX Runtime and
 * is only ever imported once a visitor has opted in; this one is plain data and
 * is safe to import from the store, the UI and the build checks, none of which
 * should drag the inference path onto the default page load.
 *
 * ## Why there are two models rather than one good one
 *
 * They answer different questions, and neither can answer the other's.
 *
 * - `portrait` — MODNet, trained to matte *humans*. It returns a soft alpha,
 *   which is the only way hair comes out looking like hair. It is the model
 *   the headshot, passport and profile-picture pages need.
 *
 * - `general` — U^2-Net (u2netp), salient-object detection. It finds whatever
 *   stands out, with no notion of people or products, which is what a listing
 *   photo needs.
 *
 * Measured on the sample set, MODNet keeps 0.1% of a product photo: with no
 * human in the frame it returns an empty matte and the product disappears. So
 * routing by subject is a correctness requirement, not a quality preference,
 * and the page picks the default rather than leaving it to chance.
 *
 * ## Why not a single larger model
 *
 * BiRefNet-Lite is the usual answer to "one model for everything", and it does
 * not fit this architecture. Its 54M parameters put the int8 floor near 54 MB,
 * against a 25 MiB per-file limit on Cloudflare Pages, and no published int8
 * build exists; the smallest real files are 213 MiB (fp32) and 109 MiB (fp16).
 * Chunking around the file cap would still leave a ~54 MB download running on
 * one WebAssembly thread. The registry below takes a third entry the day that
 * arithmetic changes.
 */

/** Sizes are the real byte counts; `npm run check` asserts them against disk. */
export const AI_MODELS = Object.freeze({
  portrait: Object.freeze({
    id: 'portrait',
    file: 'modnet-portrait-int8.onnx',
    size: 6632188,
    // MODNet is fully convolutional, so the input is chosen per image: the
    // short edge goes to 512 and the aspect ratio is kept.
    shape: 'dynamic',
    refSize: 512,
    // (x / 255 - 0.5) / 0.5 — the -1..1 range MODNet was trained on.
    mean: [0.5, 0.5, 0.5],
    std: [0.5, 0.5, 0.5],
    // The network ends in a sigmoid, so the output already *is* the alpha.
    // Re-normalising to its own min/max would be actively wrong: on a photo
    // with no person in it that would stretch noise into a confident mask.
    normalizeOutput: false,
  }),
  general: Object.freeze({
    id: 'general',
    file: 'u2netp.onnx',
    size: 4574861,
    // u2netp's graph hard-codes [1, 3, 320, 320]; it takes nothing else.
    shape: 'fixed',
    inputSize: 320,
    mean: [0.485, 0.456, 0.406],
    std: [0.229, 0.224, 0.225],
    // U^2-Net is not calibrated to 0-1, so a fixed threshold would be wrong on
    // any image whose subject is faint.
    normalizeOutput: true,
  }),
});

/** The model used when neither the page nor the visitor has said otherwise. */
export const DEFAULT_MODEL = 'general';

/** Ids in the order the UI offers them. */
export const AI_MODEL_IDS = Object.freeze(Object.keys(AI_MODELS));

export function isModelId(value) {
  return typeof value === 'string' && Object.hasOwn(AI_MODELS, value);
}

/** Always returns a model; an unknown id degrades to the default. */
export function modelInfo(id) {
  return AI_MODELS[id] ?? AI_MODELS[DEFAULT_MODEL];
}
