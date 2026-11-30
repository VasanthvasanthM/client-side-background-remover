/**
 * Fetch and install the large quality model, and the runtime that can use it.
 *
 *   node scripts/fetch-model.js
 *
 * The weights are ~114 MB, so they are not in the repository. This script is
 * what turns a fresh checkout into one that can serve AI mode at full quality,
 * and it is idempotent: everything already in place and the right size is left
 * alone.
 *
 * ## Why the file is split
 *
 * Cloudflare Pages refuses any single asset over 25 MiB. The model is written
 * out as `<name>.onnx.001`, `.002`, ... and the browser concatenates them back
 * into one buffer before handing it to ONNX Runtime, which accepts raw bytes.
 * The split is a deployment constraint and nothing above the loader knows
 * about it.
 *
 * Order is load-bearing. The parts are a byte stream cut into pieces, so a
 * join in the wrong order produces a corrupt graph rather than an error, which
 * is why the names sort lexicographically and the loader relies on that.
 *
 * ## Why these files
 *
 * BiRefNet_lite, fp16, MIT licensed with the grant covering the weights. See
 * `assets/js/ai-models.js` for why fp16 rather than int8 -- the short version
 * is that WebGPU has no kernel for the integer ops, so an int8 build would run
 * slower on the hardware it exists to use.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AI_MODELS, FILE_CAP, modelFiles } from '../assets/js/ai-models.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_DIR = path.join(ROOT, 'assets', 'model');
const VENDOR_DIR = path.join(ROOT, 'assets', 'vendor', 'ort');

/** Leaves headroom under the 25 MiB cap for any per-asset overhead. */
const CHUNK_BYTES = 24 * 1024 * 1024;

/**
 * The WebGPU-safe re-export, not the stock one.
 *
 * The stock onnx-community export cannot run on a GPU at all: its decoder
 * uses Split nodes with up to 32 outputs and Concat nodes with up to 1024
 * inputs, and ORT's WebGPU kernels bind a storage buffer per input and
 * output against a hard per-stage ceiling. See `assets/js/ai-models.js`.
 */
const MODEL_SOURCE =
  'https://huggingface.co/wonfy/BiRefNet_lite-ONNX-webgpu/resolve/main/onnx/model_fp16.onnx';

/**
 * The GPU-capable build of ONNX Runtime Web, plus the glue and binary it loads.
 *
 * Pinned to the version already vendored. The `.mjs` loader and the `.wasm`
 * it fetches are a matched pair -- a mismatched pair fails at instantiation
 * with an unhelpful message -- and `npm run check` enforces that they move
 * together.
 *
 * ## Why the JSPI build and not the one called "webgpu"
 *
 * Both register exactly the same execution providers -- webgpu, webnn, wasm,
 * cpu. They differ only in how the WebAssembly side suspends for async work,
 * and that choice decides which binary gets fetched:
 *
 *   ort.webgpu.min.mjs  ->  ort-wasm-simd-threaded.asyncify.wasm   26.78 MB
 *   ort.jspi.min.mjs    ->  ort-wasm-simd-threaded.jspi.wasm       16.76 MB
 *
 * Cloudflare Pages refuses any single asset over 25 MiB and the limit cannot
 * be raised on any plan. The asyncify binary misses it by about half a
 * megabyte, and unlike the model it cannot be split: the runtime fetches it
 * by URL itself. The JSPI binary fits with room to spare.
 *
 * The cost is that JSPI is a newer browser feature than WebGPU, so a browser
 * with WebGPU but without JSPI -- Safari and Firefox today -- takes the CPU
 * path instead. `ai.js` feature-detects both and never loads this build
 * unless each is present. If that trade stops being acceptable, the fix is to
 * serve the asyncify binary from R2 with a custom domain, which is what
 * Cloudflare recommends for assets over the cap.
 */
const ORT_VERSION = '1.30.0';
const ORT_FILES = [
  'ort.jspi.min.mjs',
  'ort-wasm-simd-threaded.jspi.mjs',
  'ort-wasm-simd-threaded.jspi.wasm',
];

function mib(bytes) {
  return `${(bytes / 1048576).toFixed(1)} MiB`;
}

async function sizeOf(file) {
  try {
    return (await stat(file)).size;
  } catch {
    return -1;
  }
}

async function download(url, label) {
  process.stdout.write(`  fetching ${label} ... `);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  process.stdout.write(`${mib(bytes.length)}\n`);
  return bytes;
}

/**
 * Install the quality model's chunks.
 *
 * `--from <file>` reuses a local copy rather than re-downloading, which is
 * what you want when iterating on the split.
 */
async function installModel(model) {
  const names = modelFiles(model);
  const present = await Promise.all(names.map((n) => sizeOf(path.join(MODEL_DIR, n))));
  const total = present.reduce((sum, s) => sum + Math.max(0, s), 0);

  if (present.every((s) => s > 0) && total === model.size) {
    console.log(`  "${model.id}" already installed: ${names.length} chunks, ${mib(total)}`);
    return;
  }

  const fromIndex = process.argv.indexOf('--from');
  let bytes;
  if (fromIndex !== -1 && process.argv[fromIndex + 1]) {
    const src = path.resolve(process.argv[fromIndex + 1]);
    console.log(`  reading ${src}`);
    bytes = new Uint8Array(await readFile(src));
  } else {
    bytes = await download(MODEL_SOURCE, `"${model.id}" weights`);
  }

  if (bytes.length !== model.size) {
    throw new Error(
      `downloaded ${bytes.length} bytes but the registry declares ${model.size}. ` +
        `If the upstream model changed, update \`size\` in assets/js/ai-models.js ` +
        `and re-run -- do not paper over it, the consent prompt quotes that figure.`,
    );
  }

  const digest = createHash('sha256').update(bytes).digest('hex');
  console.log(`  sha256 ${digest}`);

  if (model.sha256 && digest !== model.sha256) {
    throw new Error(
      `digest mismatch.
    expected ${model.sha256}
    got      ${digest}
` +
        `  These are not the bytes this build was verified against. The most likely ` +
        `cause is a source URL pointing at a different export of the same network -- ` +
        `which will load fine and then fail on a GPU. Verify the new graph before ` +
        `updating the pin.`,
    );
  }

  const expected = Math.ceil(bytes.length / CHUNK_BYTES);
  if (expected !== names.length) {
    throw new Error(
      `the registry lists ${names.length} chunks but ${bytes.length} bytes at ` +
        `${mib(CHUNK_BYTES)} each needs ${expected}. Update the \`chunks\` array.`,
    );
  }

  await mkdir(MODEL_DIR, { recursive: true });
  for (let i = 0; i < names.length; i += 1) {
    const start = i * CHUNK_BYTES;
    const part = bytes.subarray(start, Math.min(bytes.length, start + CHUNK_BYTES));
    if (part.length > FILE_CAP) {
      throw new Error(`chunk ${names[i]} would be ${mib(part.length)}, over the Pages cap`);
    }
    await writeFile(path.join(MODEL_DIR, names[i]), part);
    console.log(`  wrote ${names[i]}  ${mib(part.length)}`);
  }

  // Round-trip the split before declaring success: rejoin from disk and
  // compare the digest. A split that is wrong produces a file that looks
  // right and fails only in a visitor's browser.
  const rejoined = Buffer.concat(
    await Promise.all(names.map((n) => readFile(path.join(MODEL_DIR, n)))),
  );
  const check = createHash('sha256').update(rejoined).digest('hex');
  if (check !== digest) {
    throw new Error('rejoined chunks do not match the source digest — the split is wrong');
  }
  console.log(`  verified: ${names.length} chunks rejoin to the original ${mib(rejoined.length)}`);
}

async function installRuntime() {
  for (const file of ORT_FILES) {
    const dest = path.join(VENDOR_DIR, file);
    if ((await sizeOf(dest)) > 0) {
      console.log(`  ${file} already vendored`);
      continue;
    }
    const url = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/${file}`;
    const bytes = await download(url, file);
    await mkdir(VENDOR_DIR, { recursive: true });
    await writeFile(dest, bytes);
  }
}

async function main() {
  console.log(`installing into ${path.relative(ROOT, MODEL_DIR)} and ${path.relative(ROOT, VENDOR_DIR)}`);

  console.log('\nruntime');
  await installRuntime();

  console.log('\nweights');
  for (const model of Object.values(AI_MODELS)) {
    if (!model.chunks) continue;
    await installModel(model);
  }

  console.log('\ndone — run `npm run check` to verify');
}

main().catch((error) => {
  console.error(`\nfetch-model failed: ${error.message}`);
  process.exitCode = 1;
});
