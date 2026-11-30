/**
 * Optional AI segmentation.
 *
 * Everything in this file is opt-in and lazily loaded. Nothing here is
 * imported at page load — the module is only pulled in once a visitor
 * explicitly turns AI mode on, so the default path stays at zero bytes of
 * machine-learning anything.
 *
 * The important property is unchanged: the model travels to the browser, the
 * image never travels anywhere. Every file is served from this origin, so
 * enabling AI mode still makes no third-party request.
 *
 * ## Three models, because they answer different questions
 *
 * `quality` is BiRefNet_lite at 1024x1024 — the one that competes with the
 * hosted services. `portrait` is MODNet, a human matting network. `general`
 * is u2netp at 320x320, kept for the instant preview and for machines with no
 * WebGPU. See `ai-models.js` for what each is for and why the big one is
 * 114.5 MB rather than 50.
 *
 * ## Execution providers
 *
 * WebGPU where it exists, WASM otherwise, decided at session build time.
 * The difference is not a nicety: BiRefNet_lite is a 56-million-parameter
 * network run at a megapixel, which is minutes on one WASM thread and well
 * under a second on a mid-range GPU. The small models stay usable either way.
 *
 * Runtime: ONNX Runtime Web, MIT.
 */

import { ACTIVATION, AI_MODELS, DEFAULT_MODEL, modelFiles, modelInfo as lookup } from './ai-models.js';

/** Where the vendored runtime sits, relative to this module. */
const ORT_DIR = new URL('../vendor/ort/', import.meta.url);

/** Where the weights sit. */
const MODEL_DIR = new URL('../model/', import.meta.url);

export { DEFAULT_MODEL, ACTIVATION };

/** The registry entry plus the resolved URLs of its weights. */
export function modelInfo(id) {
  const model = lookup(id);
  const files = modelFiles(model);
  // The Cache API is keyed on a string. Passing the URL object works -- WebIDL
  // coerces it -- but being explicit means the key the write uses and the key
  // the read uses are visibly the same value, which is the part that matters
  // when a miss would silently re-fetch a hundred megabytes.
  const urls = files.map((file) => new URL(file, MODEL_DIR));
  return { ...model, urls, cacheKeys: urls.map((u) => u.href) };
}

/** Re-exported so callers need only one import. */
export const MODELS = AI_MODELS;

/**
 * Bumped whenever a model file changes, so a stale cached copy is never
 * paired with a newer build. v4 swaps the quality model for the WebGPU-safe
 * re-export; without the bump the superseded 114 MB set would sit in the
 * visitor's cache forever, since nothing would ever ask for those keys again.
 */
const CACHE_NAME = 'csbr-model-v4';

/**
 * A failure a caller can act on, rather than a wall of runtime text.
 *
 * The motivating case: a graph can load perfectly and then fail on its first
 * forward pass, because some limits are only discovered when a shader is
 * actually compiled. The user had already paid for a 114 MB download by then
 * and got the raw message -- a C++ file path, a line number and an assertion
 * about storage buffers. A `code` lets the page say something true and
 * actionable instead, and keeps the original for the console.
 */
export class ModelError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'ModelError';
    this.code = code;
    this.cause = cause;
    // The runtime's own words, kept separate from the human sentence. A
    // friendly message that discards this leaves a failure nobody can
    // diagnose -- which is exactly how the first version of this went wrong.
    this.detail = String(cause?.message ?? cause ?? '').slice(0, 600);
    this.gpu = gpuSummary();
  }
}

/**
 * Models this device has proven it cannot run, by failing at inference.
 *
 * A capability probe cannot see this: `requestAdapter` succeeds, the session
 * builds, and only the forward pass discovers that a shader exceeds a device
 * limit. Remembering the failure stops the UI offering the same dead end
 * again for the rest of the session.
 */
const unusable = new Set();

/** True once this model has failed at inference on this device. */
export function isUnusable(modelId) {
  return unusable.has(modelId);
}

/** Sessions are built at most once per model and kept for the page's life. */
const sessionPromises = new Map();

/**
 * Is WebGPU usable here?
 *
 * Asking the adapter rather than sniffing `navigator.gpu` alone: the property
 * exists in browsers that will still fail to hand out an adapter — a blocked
 * GPU, a software renderer that has been denied, a headless context. A model
 * that needs the GPU must not be offered on the strength of a property that
 * is merely present.
 */
let gpuProbe = null;

/**
 * What the adapter said about itself, captured during the probe.
 *
 * Kept because a GPU failure is otherwise undiagnosable from a bug report.
 * The fields that matter in practice are `shader-f16` -- the weights are
 * fp16, and a device without that feature cannot execute them -- and the
 * storage-buffer limit, which is what the decoder's widest shader has to fit
 * inside.
 */
let gpuReport = { supported: false, reason: 'not probed' };

/** A one-line summary for an error panel or a bug report. */
export function gpuSummary() {
  const r = gpuReport;
  if (!r.supported) return `WebGPU unavailable (${r.reason})`;
  return [
    r.vendor || 'unknown vendor',
    r.architecture || '',
    `f16:${r.f16 ? 'yes' : 'NO'}`,
    `storageBuffers:${r.maxStorageBuffersPerShaderStage ?? '?'}`,
    `maxBufferMiB:${r.maxBufferSize ? Math.round(r.maxBufferSize / 1048576) : '?'}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The full probe result, for callers that want more than one line. */
export function gpuDetails() {
  return { ...gpuReport };
}

export function hasWebGpu() {
  if (gpuProbe) return gpuProbe;
  gpuProbe = (async () => {
    if (typeof navigator === 'undefined' || !navigator.gpu) {
      gpuReport = { supported: false, reason: 'navigator.gpu missing' };
      return false;
    }
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) {
        gpuReport = { supported: false, reason: 'no adapter granted' };
        return false;
      }

      // `requestAdapterInfo` is not everywhere; `adapter.info` is the newer
      // spelling. Neither is required for the decision, only for the report.
      let info = {};
      try {
        info = adapter.info ?? (await adapter.requestAdapterInfo?.()) ?? {};
      } catch {
        info = {};
      }

      const limits = adapter.limits ?? {};
      gpuReport = {
        supported: true,
        reason: '',
        vendor: info.vendor || '',
        architecture: info.architecture || '',
        device: info.device || '',
        description: info.description || '',
        f16: adapter.features?.has?.('shader-f16') ?? false,
        features: adapter.features ? [...adapter.features] : [],
        maxStorageBuffersPerShaderStage: limits.maxStorageBuffersPerShaderStage,
        maxBufferSize: limits.maxBufferSize,
        maxStorageBufferBindingSize: limits.maxStorageBufferBindingSize,
        maxComputeInvocationsPerWorkgroup: limits.maxComputeInvocationsPerWorkgroup,
      };
      return true;
    } catch (error) {
      gpuReport = { supported: false, reason: String(error?.message ?? error) };
      return false;
    }
  })();
  return gpuProbe;
}

/**
 * Fetch one file, reporting bytes as they arrive.
 *
 * `onChunk` is called with the byte delta rather than a running total, so the
 * caller can sum across several files downloading at once.
 */
async function fetchPart(url, cacheKey, cache, onChunk) {
  const cached = cache ? await cache.match(cacheKey).catch(() => null) : null;
  if (cached) {
    const buffer = await cached.arrayBuffer();
    onChunk?.(buffer.byteLength, true);
    return new Uint8Array(buffer);
  }

  const response = await fetch(url);
  if (!response.ok) throw new Error(`model ${response.status} for ${url}`);

  // Clone before draining: the response body can only be read once, and the
  // cache needs its own copy.
  if (cache) await cache.put(cacheKey, response.clone()).catch(() => {});

  if (!response.body) {
    const buffer = await response.arrayBuffer();
    onChunk?.(buffer.byteLength, false);
    return new Uint8Array(buffer);
  }

  const reader = response.body.getReader();
  const parts = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    loaded += value.length;
    onChunk?.(value.length, false);
  }

  const bytes = new Uint8Array(loaded);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/**
 * Fetch a model's weights and keep them in the Cache API.
 *
 * The HTTP cache would also hold them, but it is free to evict a
 * hundred-megabyte entry whenever it likes. For a download this size that
 * would be a nasty surprise on a metered connection, so the copy is kept
 * explicitly.
 *
 * A chunked model's parts are fetched concurrently and joined back into one
 * buffer. The split exists only to clear Cloudflare's 25 MiB per-asset cap;
 * nothing above this function needs to know about it.
 */
async function loadModelBytes(model, onProgress) {
  const cache = typeof caches !== 'undefined' ? await caches.open(CACHE_NAME).catch(() => null) : null;

  const total = model.size || 0;
  let loaded = 0;
  let anyCached = false;
  const report = (delta, wasCached) => {
    loaded += delta;
    anyCached = anyCached || wasCached;
    onProgress?.({ loaded, total: total || loaded, cached: wasCached, model: model.id });
  };

  const parts = await Promise.all(
    model.urls.map((url, i) => fetchPart(url, model.cacheKeys[i], cache, report)),
  );

  if (parts.length === 1) return parts[0].buffer;

  // Order matters and `Promise.all` preserves it, which is the only reason
  // concurrent fetching is safe here: the parts are a byte stream cut into
  // pieces, so a reordered join produces a corrupt graph rather than an error.
  const size = parts.reduce((sum, p) => sum + p.length, 0);
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined.buffer;
}

/**
 * Is JSPI available?
 *
 * The GPU-capable runtime vendored here is the JSPI build, so this gates it.
 * The reason it is the JSPI build and not the one named "webgpu" is a
 * deployment constraint rather than a preference: the webgpu bundle loads a
 * 26.78 MB WebAssembly binary and Cloudflare Pages refuses any asset over
 * 25 MiB, a limit that cannot be raised and that -- unlike the model -- cannot
 * be worked around by splitting, because the runtime fetches that binary by
 * URL itself. The JSPI build registers exactly the same execution providers
 * and its binary is 16.76 MB.
 *
 * The cost is that JSPI landed later than WebGPU, so a browser can have
 * WebGPU and still not have this. Detecting it rather than assuming keeps
 * such a browser on a slower path instead of a broken one.
 */
function hasJspi() {
  return typeof WebAssembly !== 'undefined' && typeof WebAssembly.Suspending === 'function';
}

/**
 * Import the runtime, preferring a build that can reach the GPU.
 *
 * The GPU build is tried first and the WASM-only bundle is the fallback,
 * because the two are separate files and a checkout may not have run
 * `npm run fetch:model` to vendor the former. Failing softly here means a
 * missing vendor file costs speed rather than breaking AI mode outright.
 */
async function importRuntime(wantGpu) {
  if (wantGpu && hasJspi()) {
    try {
      return {
        ort: await import(/* @vite-ignore */ new URL('ort.jspi.min.mjs', ORT_DIR).href),
        gpu: true,
      };
    } catch {
      /* fall through to the wasm-only build */
    }
  }
  // The wasm-only bundle, not the default one. ort.min.mjs bundles every
  // backend and reaches for the GPU glue, which pairs with a much larger
  // wasm; this build has no use for it when the GPU is out of reach.
  return {
    ort: await import(/* @vite-ignore */ new URL('ort.wasm.min.mjs', ORT_DIR).href),
    gpu: false,
  };
}

/**
 * Can this browser actually run the GPU-only models?
 *
 * Both halves are required: WebGPU for the execution provider, JSPI for the
 * runtime build that carries it. The UI asks this before offering a 114 MB
 * download that would otherwise land on a machine that cannot use it.
 */
export async function canRunGpuModels(modelId = 'quality') {
  if (unusable.has(modelId)) return false;
  return hasJspi() && (await hasWebGpu());
}

/**
 * Load the runtime and build an inference session for one model, once.
 */
export function loadSession(modelId = DEFAULT_MODEL, onProgress) {
  const model = modelInfo(modelId);
  const existing = sessionPromises.get(model.id);
  if (existing) return existing;

  const promise = (async () => {
    const gpuAvailable = await hasWebGpu();
    // The small models are quick enough on a CPU that moving them to the GPU
    // buys little and costs a context; the big one is unusable without it.
    const wantGpu = gpuAvailable && (model.requiresGpu || model.inputSize >= 512);

    const { ort, gpu } = await importRuntime(wantGpu);

    ort.env.wasm.simd = true;
    // Threads need SharedArrayBuffer, which needs cross-origin isolation.
    // `crossOriginIsolated` is the browser telling us whether the COOP/COEP
    // pair actually took effect, which is more trustworthy than assuming the
    // headers we shipped arrived intact through every proxy in the way.
    const isolated = typeof globalThis.crossOriginIsolated === 'boolean' ? globalThis.crossOriginIsolated : false;
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
    ort.env.wasm.numThreads = isolated ? Math.max(1, Math.min(4, cores)) : 1;
    // Serve the .wasm from our own origin rather than ORT's default CDN.
    ort.env.wasm.wasmPaths = ORT_DIR.href;

    const bytes = await loadModelBytes(model, onProgress);

    const providers = gpu && wantGpu ? ['webgpu', 'wasm'] : ['wasm'];
    let session;
    try {
      session = await ort.InferenceSession.create(bytes, {
        executionProviders: providers,
        graphOptimizationLevel: 'all',
      });
    } catch (error) {
      // A GPU that accepts an adapter can still refuse a particular graph --
      // out of memory, a driver bug, a shader that fails to compile. Retrying
      // on the CPU turns that into slow rather than broken.
      if (providers[0] !== 'webgpu') throw error;
      session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
    }

    return { ort, model, session, backend: providers[0] };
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
    const keys = modelInfo(modelId).cacheKeys;
    const found = await Promise.all(keys.map((k) => cache.match(k)));
    // Every part, not just the first: a download interrupted halfway would
    // otherwise look complete and then fail at session build.
    return found.every(Boolean);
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
    await Promise.all(modelInfo(modelId).cacheKeys.map((k) => cache.delete(k)));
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
 * A fixed-shape model can only be fed its square. Stretching a tall photo into
 * that square is what made the old masks read as a blob: the network sees a
 * person squashed to half their height, and it has never been shown one of
 * those. The padding is mid-grey because it is the most neutral thing to show
 * a network normalised around a mean — black or white both read as a real
 * region.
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
 * Turn one raw network output into alpha, 0..255.
 *
 * Exported because the choice between these is the difference between a matte
 * and a confident-looking guess, and it deserves a test of its own.
 */
export function activate(raw, activation) {
  const out = new Uint8ClampedArray(raw.length);

  if (activation === ACTIVATION.SIGMOID) {
    for (let i = 0; i < raw.length; i += 1) {
      // The logits reach roughly +-90 on real photos, and Math.exp(90) is
      // finite but Math.exp(800) is not; clamping keeps a pathological value
      // from poisoning a pixel with NaN.
      const z = raw[i] < -40 ? -40 : raw[i] > 40 ? 40 : raw[i];
      out[i] = Math.round((1 / (1 + Math.exp(-z))) * 255);
    }
    return out;
  }

  if (activation === ACTIVATION.MINMAX) {
    let min = Infinity;
    let max = -Infinity;
    for (const value of raw) {
      if (value < min) min = value;
      if (value > max) max = value;
    }
    const span = max - min || 1;
    for (let i = 0; i < raw.length; i += 1) {
      out[i] = Math.round(Math.min(1, Math.max(0, (raw[i] - min) / span)) * 255);
    }
    return out;
  }

  // ACTIVATION.NONE — the graph already applied a sigmoid.
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = Math.round(Math.min(1, Math.max(0, raw[i])) * 255);
  }
  return out;
}

/**
 * Turn a backend failure into something the page can say out loud.
 *
 * The strings matched here are ONNX Runtime's, not ours, so this is
 * deliberately loose: the point is to recognise the shape of the failure, and
 * anything unrecognised still degrades to a generic code rather than being
 * shown raw.
 */
function classifyRunFailure(error, backend) {
  const text = String(error?.message ?? error);

  // The weights are fp16. A device without `shader-f16` cannot run them at
  // all, and the message it produces does not say so in as many words, so
  // check the capability rather than trying to pattern-match the complaint.
  if (backend === 'webgpu' && gpuReport.supported && gpuReport.f16 === false) {
    return new ModelError(
      'gpu-no-f16',
      'This GPU does not support half-precision shaders (shader-f16), which the model needs.',
      error,
    );
  }

  // A device limit discovered at shader-compile time. The clearest example is
  // a Split or Concat whose arity needs more storage buffers than the stage
  // allows, which no amount of retrying will change.
  if (/storage buffers|maxStorage|exceeds the limit|Too many/i.test(text)) {
    return new ModelError(
      'gpu-limit',
      'This GPU cannot run the model: it needs more shader resources than the device allows.',
      error,
    );
  }
  if (/out of memory|OOM|allocation failed/i.test(text)) {
    return new ModelError('gpu-memory', 'The GPU ran out of memory running the model.', error);
  }
  if (backend === 'webgpu') {
    return new ModelError('gpu-failed', 'The model failed to run on this GPU.', error);
  }
  return new ModelError('run-failed', 'The model failed to run.', error);
}

/**
 * Run a model and return a full-resolution alpha mask.
 *
 * `onProgress` reports the download; the forward pass itself is a single
 * opaque call into the backend with no progress to report.
 */
export async function segment(rgba, width, height, onProgress, modelId = DEFAULT_MODEL) {
  if (width * height === 0) return new Uint8ClampedArray(0);

  const { ort, session, model, backend } = await loadSession(modelId, onProgress);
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

  let outputs;
  try {
    outputs = await session.run({
      [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, size.height, size.width]),
    });
  } catch (error) {
    // Some failures only appear on the first forward pass, long after the
    // session was built and the weights were paid for. Remember it, drop the
    // session so a retry rebuilds rather than reusing a poisoned one, and
    // report something the page can act on.
    unusable.add(model.id);
    sessionPromises.delete(model.id);
    // eslint-disable-next-line no-console
    console.error(`[ai] ${model.id} failed on ${backend}:`, error);
    throw classifyRunFailure(error, backend);
  }

  // U^2-Net emits several side outputs for training; the first is the fused
  // prediction and the only one worth reading. The others emit one.
  const raw = outputs[session.outputNames[0]].data;
  const alpha = activate(raw, model.activation);

  const maskSmall = new Uint8ClampedArray(plane * 4);
  for (let i = 0; i < plane; i += 1) {
    maskSmall[i * 4] = alpha[i];
    maskSmall[i * 4 + 1] = alpha[i];
    maskSmall[i * 4 + 2] = alpha[i];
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
