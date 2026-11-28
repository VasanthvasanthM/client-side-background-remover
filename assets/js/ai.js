/**
 * Optional AI segmentation.
 *
 * Everything in this file is opt-in and lazily loaded. Nothing here is
 * imported at page load — the module is only pulled in once a visitor
 * explicitly turns AI mode on, so the default path stays at zero bytes of
 * machine-learning anything.
 *
 * The important property is unchanged: the model travels to the browser, the
 * image never travels anywhere. Both files are served from this origin, so
 * enabling AI mode still makes no third-party request.
 *
 * ## Two models, because one cannot cover both jobs
 *
 * `portrait` is MODNet, a human matting network. It is the right answer for
 * the headshot, passport and profile-picture traffic: it is trained to produce
 * a *soft* alpha, so hair resolves as hair instead of a cut-out helmet.
 *
 * `general` is U^2-Net, salient-object detection. It has no idea what a person
 * is and no idea what a kettle is either — it finds whatever stands out, which
 * is exactly what a product shot needs.
 *
 * They are not interchangeable and the difference is not subtle. Measured on
 * the sample set, MODNet keeps 0.1% of a product photo — it erases the
 * product, because there is no human in it to find. Routing by subject is
 * therefore a correctness requirement, not a quality preference.
 *
 * Runtime: ONNX Runtime Web, MIT, 13.58 MB of WebAssembly, shared by both.
 */

import { AI_MODELS, DEFAULT_MODEL, modelInfo as lookup } from './ai-models.js';

/** Where the vendored runtime sits, relative to this module. */
const ORT_DIR = new URL('../vendor/ort/', import.meta.url);

/** Where the weights sit. */
const MODEL_DIR = new URL('../model/', import.meta.url);

export { DEFAULT_MODEL };

/** The registry entry plus the resolved URL of its weights. */
export function modelInfo(id) {
  const model = lookup(id);
  const url = new URL(model.file, MODEL_DIR);
  // The Cache API is keyed on a string. Passing the URL object works -- WebIDL
  // coerces it -- but being explicit means the key the write uses and the key
  // the read uses are visibly the same value, which is the part that matters
  // when a miss would silently re-fetch several megabytes.
  return { ...model, url, cacheKey: url.href };
}

/** Re-exported so callers need only one import. */
export const MODELS = AI_MODELS;

/**
 * Bumped whenever a model file changes, so a stale cached copy is never
 * paired with a newer build. v2 adds the portrait model.
 */
const CACHE_NAME = 'csbr-model-v2';

/** Sessions are built at most once per model and kept for the page's life. */
const sessionPromises = new Map();

/**
 * Fetch one model's weights, reporting progress, and keep them in the Cache
 * API.
 *
 * The HTTP cache would also hold them, but it is free to evict a multi-megabyte
 * entry whenever it likes. For a download this size that would be a nasty
 * surprise on a metered connection, so the copy is kept explicitly.
 */
async function loadModelBytes(model, onProgress) {
  const cache = typeof caches !== 'undefined' ? await caches.open(CACHE_NAME).catch(() => null) : null;

  const cached = cache ? await cache.match(model.cacheKey).catch(() => null) : null;
  if (cached) {
    onProgress?.({ loaded: 1, total: 1, cached: true, model: model.id });
    return cached.arrayBuffer();
  }

  const response = await fetch(model.url);
  if (!response.ok) throw new Error(`model ${response.status}`);

  // Clone before draining: the response body can only be read once, and the
  // cache needs its own copy.
  if (cache) await cache.put(model.cacheKey, response.clone()).catch(() => {});

  // content-length is absent behind some proxies and on any compressed
  // response; fall back to the figure the registry states so the progress bar
  // still moves against a real total instead of sitting at zero.
  const total = Number(response.headers.get('content-length')) || model.size || 0;
  if (!response.body || !total) {
    onProgress?.({ loaded: 1, total: 1, cached: false, model: model.id });
    return response.arrayBuffer();
  }

  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress?.({ loaded, total, cached: false, model: model.id });
  }

  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes.buffer;
}

/**
 * Load the runtime and build an inference session for one model, once.
 *
 * Single-threaded on purpose. Threads need SharedArrayBuffer, which needs
 * cross-origin isolation, which would mean sending COEP and breaking the
 * analytics snippet for anyone who enables it. A one-shot forward pass takes a
 * couple of seconds on one thread, which is an acceptable price for not
 * reshaping the whole site's headers around an optional feature.
 */
export function loadSession(modelId = DEFAULT_MODEL, onProgress) {
  const model = modelInfo(modelId);
  const existing = sessionPromises.get(model.id);
  if (existing) return existing;

  const promise = (async () => {
    // The wasm-only bundle, not the default one. ort.min.mjs bundles every
    // backend and reaches for the JSEP/WebGPU glue, which pairs with a 27 MB
    // wasm; this build has no use for it and shipping it would double the
    // download. Keeping the two in step matters — the bundle and its glue file
    // are a matched pair, and npm run check now enforces that.
    const ort = await import(/* @vite-ignore */ new URL('ort.wasm.min.mjs', ORT_DIR).href);

    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;
    // Serve the .wasm from our own origin rather than ORT's default CDN.
    ort.env.wasm.wasmPaths = ORT_DIR.href;

    const bytes = await loadModelBytes(model, onProgress);

    return {
      ort,
      model,
      session: await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      }),
    };
  })().catch((error) => {
    // A failed load must not poison every later attempt.
    sessionPromises.delete(model.id);
    throw error;
  });

  sessionPromises.set(model.id, promise);
  return promise;
}

/** True once a model's weights are on disk, so the UI can skip the prompt. */
export async function isModelCached(modelId = DEFAULT_MODEL) {
  if (typeof caches === 'undefined') return false;
  try {
    const cache = await caches.open(CACHE_NAME);
    return Boolean(await cache.match(modelInfo(modelId).cacheKey));
  } catch {
    return false;
  }
}

/** Forget downloaded weights — one model, or all of them. */
export async function clearModel(modelId) {
  if (modelId) {
    sessionPromises.delete(modelInfo(modelId).id);
  } else {
    sessionPromises.clear();
  }
  if (typeof caches === 'undefined') return;
  try {
    if (!modelId) {
      await caches.delete(CACHE_NAME);
      return;
    }
    const cache = await caches.open(CACHE_NAME);
    await cache.delete(modelInfo(modelId).cacheKey);
  } catch {
    /* nothing actionable */
  }
}

/**
 * Bilinear resample of an RGBA buffer.
 *
 * Written out rather than done on a canvas because this runs inside a worker
 * that may not have OffscreenCanvas, and because sampling from pixel centres
 * is what keeps the mask aligned with the image instead of creeping by half a
 * pixel at each end.
 */
function resample(rgba, sourceWidth, sourceHeight, width, height) {
  const out = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    const sy = Math.min(sourceHeight - 1, Math.max(0, ((y + 0.5) * sourceHeight) / height - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(sourceHeight - 1, y0 + 1);
    const fy = sy - y0;

    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(sourceWidth - 1, Math.max(0, ((x + 0.5) * sourceWidth) / width - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(sourceWidth - 1, x0 + 1);
      const fx = sx - x0;

      for (let c = 0; c < 4; c += 1) {
        const top = rgba[(y0 * sourceWidth + x0) * 4 + c] * (1 - fx) + rgba[(y0 * sourceWidth + x1) * 4 + c] * fx;
        const bottom = rgba[(y1 * sourceWidth + x0) * 4 + c] * (1 - fx) + rgba[(y1 * sourceWidth + x1) * 4 + c] * fx;
        out[(y * width + x) * 4 + c] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return out;
}

/**
 * The input size for one image.
 *
 * A fixed-shape model gets its square and no say in the matter. A dynamic one
 * keeps the aspect ratio with its short edge at `refSize`, rounded down to a
 * multiple of 32 because the encoder halves the resolution five times and a
 * size that is not a multiple of 32 makes the decoder's skip connections
 * disagree about a row.
 */
export function inputSizeFor(model, width, height) {
  if (model.shape === 'fixed') return { width: model.inputSize, height: model.inputSize };

  const ref = model.refSize;
  let w;
  let h;
  if (width >= height) {
    h = ref;
    w = Math.round((width / height) * ref);
  } else {
    w = ref;
    h = Math.round((height / width) * ref);
  }
  // Never round down to nothing on an extreme panorama.
  return { width: Math.max(32, w - (w % 32)), height: Math.max(32, h - (h % 32)) };
}

/**
 * Fit an image inside a square without distorting it, centred on grey.
 *
 * u2netp can only be fed a 320x320 square. Stretching a tall photo into that
 * square is what made the old masks read as a blob: the network sees a person
 * squashed to half their height, and it has never been shown one of those. The
 * padding is mid-grey because it is the most neutral thing to show a network
 * normalised around a mean — black or white both read as a real region.
 *
 * Returns the square plus the box the image actually occupies, which is what
 * the mask has to be cropped back out of.
 */
export function letterbox(rgba, width, height, size) {
  const scale = Math.min(size / width, size / height);
  const innerWidth = Math.max(1, Math.min(size, Math.round(width * scale)));
  const innerHeight = Math.max(1, Math.min(size, Math.round(height * scale)));
  const offsetX = (size - innerWidth) >> 1;
  const offsetY = (size - innerHeight) >> 1;

  const fitted = resample(rgba, width, height, innerWidth, innerHeight);
  const square = new Uint8ClampedArray(size * size * 4).fill(128);
  // Alpha stays opaque everywhere; only the colour channels are padded.
  for (let i = 3; i < square.length; i += 4) square[i] = 255;

  for (let y = 0; y < innerHeight; y += 1) {
    const target = ((y + offsetY) * size + offsetX) * 4;
    const source = y * innerWidth * 4;
    square.set(fitted.subarray(source, source + innerWidth * 4), target);
  }

  return { square, innerWidth, innerHeight, offsetX, offsetY };
}

/**
 * Run a model and return a full-resolution alpha mask.
 *
 * `onProgress` reports the download; the forward pass itself is a single
 * opaque call into wasm with no progress to report.
 */
export async function segment(rgba, width, height, onProgress, modelId = DEFAULT_MODEL) {
  if (width * height === 0) return new Uint8ClampedArray(0);

  const { ort, session, model } = await loadSession(modelId, onProgress);
  const size = inputSizeFor(model, width, height);
  const plane = size.width * size.height;

  // A fixed-shape model is letterboxed so the subject keeps its proportions;
  // a dynamic one is simply resampled, because its input already has the right
  // aspect ratio and there is nothing to pad.
  const box =
    model.shape === 'fixed'
      ? letterbox(rgba, width, height, model.inputSize)
      : {
          square: resample(rgba, width, height, size.width, size.height),
          innerWidth: size.width,
          innerHeight: size.height,
          offsetX: 0,
          offsetY: 0,
        };

  const input = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i += 1) {
    for (let c = 0; c < 3; c += 1) {
      input[c * plane + i] = (box.square[i * 4 + c] / 255 - model.mean[c]) / model.std[c];
    }
  }

  const outputs = await session.run({
    [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, size.height, size.width]),
  });

  // U^2-Net emits several side outputs for training; the first is the fused
  // prediction and the only one worth reading. MODNet emits one.
  const raw = outputs[session.outputNames[0]].data;

  let offset = 0;
  let span = 1;
  if (model.normalizeOutput) {
    let min = Infinity;
    let max = -Infinity;
    for (const value of raw) {
      if (value < min) min = value;
      if (value > max) max = value;
    }
    offset = min;
    span = max - min || 1;
  }

  const maskSmall = new Uint8ClampedArray(plane * 4);
  for (let i = 0; i < plane; i += 1) {
    const alpha = Math.round(Math.min(1, Math.max(0, (raw[i] - offset) / span)) * 255);
    maskSmall[i * 4] = alpha;
    maskSmall[i * 4 + 1] = alpha;
    maskSmall[i * 4 + 2] = alpha;
    maskSmall[i * 4 + 3] = 255;
  }

  // Crop the padding back off before scaling up, or the mask would be stretched
  // across bars that were never part of the picture.
  const cropped =
    box.innerWidth === size.width && box.innerHeight === size.height
      ? maskSmall
      : cropRgba(maskSmall, size.width, box.offsetX, box.offsetY, box.innerWidth, box.innerHeight);

  const scaled = resample(cropped, box.innerWidth, box.innerHeight, width, height);
  const mask = new Uint8ClampedArray(width * height);
  for (let i = 0; i < mask.length; i += 1) mask[i] = scaled[i * 4];

  return mask;
}

function cropRgba(rgba, stride, offsetX, offsetY, width, height) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const source = ((y + offsetY) * stride + offsetX) * 4;
    out.set(rgba.subarray(source, source + width * 4), y * width * 4);
  }
  return out;
}
