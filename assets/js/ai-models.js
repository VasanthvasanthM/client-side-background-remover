/**
 * The AI model registry — metadata only.
 *
 * Deliberately separate from `ai.js`. That module reaches for ONNX Runtime and
 * is only ever imported once a visitor has opted in; this one is plain data and
 * is safe to import from the store, the UI and the build checks, none of which
 * should drag the inference path onto the default page load.
 *
 * ## The models, and what each is for
 *
 * - `quality` — BiRefNet_lite. The one that competes. 1024x1024 native input
 *   and a soft alpha good enough to resolve individual hair strands and
 *   dandelion filaments. 114.5 MB, so it is opt-in and WebGPU-first.
 *
 * - `portrait` — MODNet, trained to matte *humans*. Soft alpha, small, runs
 *   on a CPU. The fast path for headshot and profile-picture traffic.
 *
 * - `general` — U^2-Net (u2netp), salient-object detection at 320x320. Small
 *   and quick, and the reason this tool's output used to look the way it did:
 *   a 320px mask stretched over a 12-megapixel photo cannot represent a hair,
 *   a chair leg or a pair of glasses arms, because those are thinner than one
 *   of its pixels. Kept only as the instant preview and the no-WebGPU
 *   fallback.
 *
 * ## Why `quality` is 114.5 MB and not ~50
 *
 * int8 was measured, not assumed, and it is the wrong trade here:
 *
 *   fp16                        114.5 MB
 *   int8 (naive)                202.7 MB   <- larger than fp16
 *   int8 (Identity folded)       93.1 MB
 *
 * The naive figure is not a mistake in the quantiser. It quantises correctly
 * -- MatMul weights 109.7 -> 27.5 MB, Conv 67.1 -> 16.8 -- but 51 `Identity`
 * nodes consume the same initialisers as the 51 MatMul nodes, so the fp32
 * originals stay reachable and nothing can be dropped. Folding Identity first
 * gets the saving to land.
 *
 * Even at 93 MB it is still the wrong choice, for a reason that has nothing
 * to do with size: ONNX Runtime Web's WebGPU backend implements none of
 * `MatMulInteger`, `ConvInteger` or `DynamicQuantizeLinear`. This graph has
 * 373 such nodes, and every one would fall back to the CPU with a GPU->CPU->GPU
 * copy. The int8 build would be slower than the fp16 build on the exact
 * hardware it exists to exploit.
 *
 * fp16 needs no calibration, carries no quantisation risk, and is the format
 * WebGPU is happiest with. It is split across several files only because
 * Cloudflare Pages caps a single asset at 25 MiB.
 *
 * ## Why the WebGPU re-export and not the stock one
 *
 * The stock onnx-community export loads and runs on a CPU, and fails on a GPU
 * at the first forward pass:
 *
 *   Non-zero status code returned while running Split node '/decoder/Split_33'
 *   numbers_storage_buffers_ <= limits_.maxStorageBuffersPerShaderStage
 *   Too many storage buffers in shader. Current: 17, Max is 16
 *
 * ORT's WebGPU kernels bind one storage buffer per input or output, and a
 * shader stage has a hard ceiling on how many it may bind. The stock decoder
 * partitions its feature maps with enormous Split and Concat nodes -- 50
 * Splits of 16 or 32 outputs, and Concats of up to 1024 inputs, which would
 * need 1025 buffers. None of that is reachable on any GPU, and no device
 * limit can be raised far enough to make it so.
 *
 * The re-export rewrites that partitioning into chains: its widest Split has
 * 6 outputs and its widest Concat 6 inputs, so the worst shader binds 7
 * buffers and clears even the WebGPU spec's 8-buffer floor. It is the same
 * network -- verified by running both against the same photos, where they
 * agree to a mean absolute alpha difference of 0.0004 and an IoU of 0.999 --
 * and the same MIT licence, in a graph a GPU can actually execute.
 *
 * It costs 8.7 MB more than the stock export. That is the price of running
 * at all.
 *
 * ## Licensing
 *
 * `quality` is BiRefNet_lite, MIT, and the MIT grant covers the weights as
 * well as the code. That is rarer than it sounds in this field and it is why
 * this model was chosen over better-known alternatives:
 *
 *   RMBG-1.4 / 2.0   CC BY-NC-4.0 -- no commercial use
 *   IS-Net           Apache-2.0 covers the *code*; the published weights
 *                    carry no licence at all and the authors have not
 *                    answered the question
 *
 * The two small models are a problem this registry inherits rather than one
 * it introduces, and they want replacing before any commercial launch:
 * MODNet's pretrained weights are non-commercial, and u2netp's come from the
 * same unlicensed-weights situation as IS-Net.
 */

/**
 * How a model's raw output becomes an alpha value.
 *
 * This used to be a `normalizeOutput` boolean, which hid a real bug. Stretching
 * a network's output to its own per-image min and max is not a normalisation,
 * it is a contrast stretch: it forces *some* pixel to 0 and *some* pixel to 1
 * in every image, so a photo the model is uncertain about comes back looking
 * confident, and a photo with no subject at all comes back with its noise
 * stretched into a mask. Naming the activation makes the right thing
 * unmissable.
 */
export const ACTIVATION = Object.freeze({
  /** The graph already ends in a sigmoid; the output *is* the alpha. */
  NONE: 'none',
  /** The graph emits logits. sigmoid(0) = 0.5 is the trained boundary. */
  SIGMOID: 'sigmoid',
  /**
   * Per-image min/max contrast stretch. Retained only for u2netp, whose
   * output genuinely is uncalibrated, and whose failure mode above is the
   * reason it is not the default.
   */
  MINMAX: 'minmax',
});

/** Cloudflare Pages refuses a single asset larger than this. */
export const FILE_CAP = 25 * 1024 * 1024;

/** Sizes are the real byte counts; `npm run check` asserts them against disk. */
export const AI_MODELS = Object.freeze({
  quality: Object.freeze({
    id: 'quality',
    /**
     * Split across files to clear the 25 MiB per-asset cap. They are fetched
     * in parallel and concatenated back into one buffer before the session is
     * built; ONNX Runtime takes the bytes directly, so the split is invisible
     * past the loader.
     */
    chunks: Object.freeze([
      'birefnet-lite-webgpu-fp16.onnx.001',
      'birefnet-lite-webgpu-fp16.onnx.002',
      'birefnet-lite-webgpu-fp16.onnx.003',
      'birefnet-lite-webgpu-fp16.onnx.004',
      'birefnet-lite-webgpu-fp16.onnx.005',
    ]),
    size: 123210389,
    /**
     * The exact bytes, pinned.
     *
     * `size` alone cannot tell the WebGPU-safe export from the stock one --
     * a different build of the same network would plausibly match on length
     * and then fail on a GPU at the first forward pass, after the visitor had
     * already downloaded it. The digest makes `npm run fetch:model` refuse
     * anything but the graph that was actually verified.
     */
    sha256: '2290313b335cfdb867eefac47b46aa2b225793fc3deb4da8dbc86e71e9cff2d7',
    shape: 'fixed',
    inputSize: 1024,
    // Standard ImageNet statistics. Verified by running the graph both ways:
    // normalising changes the matte materially on fine detail (49.3% vs 57.1%
    // coverage on a dandelion seed head), so this is not cosmetic.
    mean: [0.485, 0.456, 0.406],
    std: [0.229, 0.224, 0.225],
    // Measured: the graph ends in a Conv, not a Sigmoid, and emits logits in
    // roughly -23..+86.
    activation: ACTIVATION.SIGMOID,
    /** Hopeless on a CPU; the UI offers it only where WebGPU is available. */
    requiresGpu: true,
    label: 'High quality',
  }),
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
    activation: ACTIVATION.NONE,
    label: 'Portrait',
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
    // Uncalibrated, so a fixed threshold would be wrong on any image whose
    // subject is faint. See ACTIVATION.MINMAX for what this costs.
    activation: ACTIVATION.MINMAX,
    label: 'Fast',
  }),
});

/**
 * The model used when neither the page nor the visitor has said otherwise.
 *
 * Still the small one: `quality` is a 114.5 MB download and must never begin
 * without an explicit click.
 */
export const DEFAULT_MODEL = 'general';

/** Offered when the visitor asks for the best result and the GPU allows it. */
export const BEST_MODEL = 'quality';

/** Ids in the order the UI offers them. */
export const AI_MODEL_IDS = Object.freeze(Object.keys(AI_MODELS));

export function isModelId(value) {
  return typeof value === 'string' && Object.hasOwn(AI_MODELS, value);
}

/** Always returns a model; an unknown id degrades to the default. */
export function modelInfo(id) {
  return AI_MODELS[id] ?? AI_MODELS[DEFAULT_MODEL];
}

/** Every file a model needs, whether it ships as one piece or several. */
export function modelFiles(model) {
  return model.chunks ? [...model.chunks] : [model.file];
}
