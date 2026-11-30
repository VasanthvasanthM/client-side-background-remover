/**
 * Image-guided alpha matting.
 *
 * This is the stage the AI path was missing. A segmentation network returns a
 * coarse, low-resolution opinion about *which object* matters; it does not and
 * cannot tell you what fraction of a given full-resolution pixel is subject.
 * At a hair boundary that fraction is the only thing that matters, and no
 * amount of blurring an upscaled mask recovers it: `feather()` spreads the
 * mask symmetrically across the edge, so it turns a hard cut-out into a soft
 * cut-out while staying equally wrong about where the hair actually is.
 *
 * The fix is to let the original pixels decide. A guided filter treats the
 * photo as the guide and the coarse mask as a noisy measurement, then solves,
 * per neighbourhood, for the linear map from colour to alpha that best
 * explains the measurement. Where the image has a real edge the output snaps
 * to it; where the image is flat the output stays smooth. That is exactly the
 * behaviour an alpha channel needs, and it is why hair, fur, smoke and motion
 * blur come out as gradients rather than as a stencil.
 *
 * Two implementation choices are worth stating, because the naive version of
 * each is slow enough to be unusable in a browser:
 *
 *  - Neighbourhood sums come from an integral image, so a box mean costs four
 *    lookups regardless of radius. A 32-pixel radius is therefore no more
 *    expensive than a 2-pixel one, which matters because the useful radius
 *    scales with image size.
 *
 *  - The solve runs on a downsampled pair and only the resulting coefficients
 *    are upsampled, with the final combine done at full resolution against
 *    the full-resolution guide (He & Sun's "fast guided filter"). The
 *    coefficient fields are smooth by construction, so interpolating them
 *    costs almost no accuracy, while the edge detail in the output still comes
 *    from full-resolution pixels. On a 12-megapixel photo this is the
 *    difference between roughly a second and roughly a minute.
 *
 * Colour is the guide rather than luminance. A grey guide cannot see an edge
 * between two different hues at the same brightness -- a green screen behind
 * mid-tone skin, a red product on grey card -- and those are precisely the
 * edges this tool exists to cut. The cost is a symmetric 3x3 solve per pixel
 * instead of a scalar division, which the integral images make cheap.
 *
 * Pure: typed arrays in, typed arrays out, no DOM. Runs in the worker.
 */

/**
 * Summed-area table of one channel.
 *
 * Padded by one row and column so the four-corner lookup needs no bounds
 * tests in the inner loop. Float64 because the running total of a large image
 * overflows the 24-bit mantissa of Float32 long before the bottom-right
 * corner: on a 4000x4000 image the final sum reaches ~1.6e7, which Float32
 * can only represent to the nearest 2.
 */
function integral(src, width, height) {
  const stride = width + 1;
  const sum = new Float64Array(stride * (height + 1));

  for (let y = 0; y < height; y += 1) {
    let row = 0;
    const base = y * width;
    const out = (y + 1) * stride;
    const prev = y * stride;
    for (let x = 0; x < width; x += 1) {
      row += src[base + x];
      sum[out + x + 1] = sum[prev + x + 1] + row;
    }
  }
  return sum;
}

/**
 * Mean of each (2r+1)-square window, clipped at the edges.
 *
 * The divisor is the real pixel count of the clipped window, not the nominal
 * area. Dividing by the nominal area would darken every border pixel, which
 * on an alpha channel reads as a one-radius-wide transparent frame around the
 * whole picture.
 */
function boxMean(src, width, height, radius) {
  const sum = integral(src, width, height);
  const stride = width + 1;
  const out = new Float32Array(width * height);

  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    const top = y0 * stride;
    const bottom = y1 * stride;
    const rows = y1 - y0;

    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const area = rows * (x1 - x0);
      out[y * width + x] =
        (sum[bottom + x1] - sum[bottom + x0] - sum[top + x1] + sum[top + x0]) / area;
    }
  }
  return out;
}

/** Box-average downsample of one channel. */
function shrink(src, width, height, w, h) {
  const out = new Float32Array(w * h);
  const sx = width / w;
  const sy = height / h;

  for (let y = 0; y < h; y += 1) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.floor((y + 1) * sy)));
    for (let x = 0; x < w; x += 1) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor((x + 1) * sx)));
      let total = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy += 1) {
        const base = yy * width;
        for (let xx = x0; xx < x1; xx += 1) {
          total += src[base + xx];
          n += 1;
        }
      }
      out[y * w + x] = total / n;
    }
  }
  return out;
}

/**
 * Bilinear upsample of one channel, sampling from pixel centres.
 *
 * Centre sampling rather than corner sampling is what keeps the coefficient
 * field aligned with the image. Sampling from corners shifts the result by
 * half a low-resolution pixel, which after an 8x upscale is a four-pixel
 * offset between the alpha edge and the colour edge -- visible as a bright or
 * dark seam tracing the whole subject.
 */
function grow(src, w, h, width, height) {
  const out = new Float32Array(width * height);

  for (let y = 0; y < height; y += 1) {
    const fy = Math.min(h - 1, Math.max(0, ((y + 0.5) * h) / height - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(h - 1, y0 + 1);
    const wy = fy - y0;

    for (let x = 0; x < width; x += 1) {
      const fx = Math.min(w - 1, Math.max(0, ((x + 0.5) * w) / width - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(w - 1, x0 + 1);
      const wx = fx - x0;

      const top = src[y0 * w + x0] * (1 - wx) + src[y0 * w + x1] * wx;
      const bottom = src[y1 * w + x0] * (1 - wx) + src[y1 * w + x1] * wx;
      out[y * width + x] = top * (1 - wy) + bottom * wy;
    }
  }
  return out;
}

/**
 * Colour-guided filter: solve alpha = a.rgb + b per neighbourhood.
 *
 * `eps` regularises the colour covariance. It sets how much colour variation
 * counts as texture to be smoothed over versus a real edge to be followed.
 * Too small and film grain is treated as structure, so the matte picks up
 * noise; too large and the filter degenerates towards a plain box blur of the
 * input mask.
 */
function guided(rgb, p, width, height, radius, eps) {
  const n = width * height;
  const [r, g, b] = rgb;

  const meanR = boxMean(r, width, height, radius);
  const meanG = boxMean(g, width, height, radius);
  const meanB = boxMean(b, width, height, radius);
  const meanP = boxMean(p, width, height, radius);

  const rr = new Float32Array(n);
  const rg = new Float32Array(n);
  const rb = new Float32Array(n);
  const gg = new Float32Array(n);
  const gb = new Float32Array(n);
  const bb = new Float32Array(n);
  const rp = new Float32Array(n);
  const gp = new Float32Array(n);
  const bp = new Float32Array(n);

  for (let i = 0; i < n; i += 1) {
    const ri = r[i];
    const gi = g[i];
    const bi = b[i];
    const pi = p[i];
    rr[i] = ri * ri;
    rg[i] = ri * gi;
    rb[i] = ri * bi;
    gg[i] = gi * gi;
    gb[i] = gi * bi;
    bb[i] = bi * bi;
    rp[i] = ri * pi;
    gp[i] = gi * pi;
    bp[i] = bi * pi;
  }

  const mRR = boxMean(rr, width, height, radius);
  const mRG = boxMean(rg, width, height, radius);
  const mRB = boxMean(rb, width, height, radius);
  const mGG = boxMean(gg, width, height, radius);
  const mGB = boxMean(gb, width, height, radius);
  const mBB = boxMean(bb, width, height, radius);
  const mRP = boxMean(rp, width, height, radius);
  const mGP = boxMean(gp, width, height, radius);
  const mBP = boxMean(bp, width, height, radius);

  const aR = new Float32Array(n);
  const aG = new Float32Array(n);
  const aB = new Float32Array(n);
  const bias = new Float32Array(n);

  for (let i = 0; i < n; i += 1) {
    const mr = meanR[i];
    const mg = meanG[i];
    const mb = meanB[i];
    const mp = meanP[i];

    // Symmetric colour covariance, regularised on the diagonal.
    const s11 = mRR[i] - mr * mr + eps;
    const s12 = mRG[i] - mr * mg;
    const s13 = mRB[i] - mr * mb;
    const s22 = mGG[i] - mg * mg + eps;
    const s23 = mGB[i] - mg * mb;
    const s33 = mBB[i] - mb * mb + eps;

    const covR = mRP[i] - mr * mp;
    const covG = mGP[i] - mg * mp;
    const covB = mBP[i] - mb * mp;

    // Cofactors of the symmetric 3x3, then an explicit inverse. Cramer's rule
    // is fine here: eps keeps the matrix away from singular, so the usual
    // objection to inverting a small matrix directly does not bite.
    const c11 = s22 * s33 - s23 * s23;
    const c12 = s13 * s23 - s12 * s33;
    const c13 = s12 * s23 - s13 * s22;
    const det = s11 * c11 + s12 * c12 + s13 * c13;

    if (det > 1e-12 || det < -1e-12) {
      const c22 = s11 * s33 - s13 * s13;
      const c23 = s13 * s12 - s11 * s23;
      const c33 = s11 * s22 - s12 * s12;
      const inv = 1 / det;
      const ar = (c11 * covR + c12 * covG + c13 * covB) * inv;
      const ag = (c12 * covR + c22 * covG + c23 * covB) * inv;
      const ab = (c13 * covR + c23 * covG + c33 * covB) * inv;
      aR[i] = ar;
      aG[i] = ag;
      aB[i] = ab;
      bias[i] = mp - ar * mr - ag * mg - ab * mb;
    } else {
      // Degenerate neighbourhood -- a perfectly flat patch. No colour
      // information to exploit, so fall back to the local mean.
      bias[i] = mp;
    }
  }

  return {
    aR: boxMean(aR, width, height, radius),
    aG: boxMean(aG, width, height, radius),
    aB: boxMean(aB, width, height, radius),
    b: boxMean(bias, width, height, radius),
  };
}

/**
 * How close to fully clear or fully opaque counts as being there.
 *
 * Two 8-bit steps: below the threshold of a visible difference, wide enough
 * to absorb the regression's bias term.
 */
const DEADZONE = 2;

/** Downsample factor that brings the long edge to roughly `target`. */
function scaleFor(width, height, target) {
  const longest = Math.max(width, height);
  if (longest <= target) return 1;
  return Math.max(1, Math.round(longest / target));
}

/**
 * How much the filter is trusted at each pixel: 255 on the coarse boundary,
 * falling to 0 at `radius` away from it.
 *
 * Built from the distance to the nearest 50% crossing, via a two-pass chamfer
 * transform. A chamfer is approximate -- it can be a few percent off true
 * Euclidean distance on diagonals -- but this is a feathering weight, not a
 * measurement, and the error is far below what a viewer could see.
 */
export function bandWeights(mask, width, height, radius) {
  const n = width * height;
  const INF = 1e9;
  const dist = new Float32Array(n).fill(INF);

  // Seed: any pixel whose right or lower neighbour sits on the other side of
  // the threshold.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      const here = mask[i] >= 128;
      const right = x + 1 < width && mask[i + 1] >= 128 !== here;
      const down = y + 1 < height && mask[i + width] >= 128 !== here;
      if (right || down) dist[i] = 0;
    }
  }

  const D1 = 1;
  const D2 = Math.SQRT2;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      let d = dist[i];
      if (y > 0) {
        if (dist[i - width] + D1 < d) d = dist[i - width] + D1;
        if (x > 0 && dist[i - width - 1] + D2 < d) d = dist[i - width - 1] + D2;
        if (x + 1 < width && dist[i - width + 1] + D2 < d) d = dist[i - width + 1] + D2;
      }
      if (x > 0 && dist[i - 1] + D1 < d) d = dist[i - 1] + D1;
      dist[i] = d;
    }
  }

  for (let y = height - 1; y >= 0; y -= 1) {
    for (let x = width - 1; x >= 0; x -= 1) {
      const i = y * width + x;
      let d = dist[i];
      if (y + 1 < height) {
        if (dist[i + width] + D1 < d) d = dist[i + width] + D1;
        if (x > 0 && dist[i + width - 1] + D2 < d) d = dist[i + width - 1] + D2;
        if (x + 1 < width && dist[i + width + 1] + D2 < d) d = dist[i + width + 1] + D2;
      }
      if (x + 1 < width && dist[i + 1] + D1 < d) d = dist[i + 1] + D1;
      dist[i] = d;
    }
  }

  const out = new Uint8ClampedArray(n);
  for (let i = 0; i < n; i += 1) {
    const t = 1 - Math.min(1, dist[i] / radius);
    // Smoothstep, so the band's own edge does not become a visible step.
    out[i] = Math.round(t * t * (3 - 2 * t) * 255);
  }
  return out;
}

/**
 * Refine a coarse mask into a full-resolution alpha matte.
 *
 * `bandRadius` restricts the result to a ring around the coarse boundary.
 * Inside the ring the filter's answer is used; outside it the coarse mask's
 * own verdict is kept at full strength. Without that restriction the filter
 * is free to rewrite alpha in the middle of a flat background, where it has a
 * weak measurement and strong smoothing -- which shows up as faint ghosts of
 * the subject floating in what should be fully transparent, and as patches of
 * translucency inside what should be a solid object. Pass 0 to refine
 * everywhere.
 *
 * @param {Uint8ClampedArray} rgba   full-resolution source pixels
 * @param {Uint8ClampedArray} mask   coarse alpha, one byte per pixel
 * @returns {Uint8ClampedArray} refined alpha, one byte per pixel
 */
export function matte(rgba, mask, width, height, options = {}) {
  const n = width * height;
  if (n === 0) return new Uint8ClampedArray(0);

  const {
    // Radius and eps are expressed at the working scale, and `target`
    // normalises the long edge, so the same numbers behave the same way on a
    // thumbnail and on a 24-megapixel original.
    //
    // These defaults are measured, not guessed, and they are a compromise
    // between two scenes that want opposite things (see `detail` below):
    //
    //   radius  hair-on-plain-bg        busy background
    //      8    13% of strands back     RMSE 0.079  (coarse: 0.113)
    //    128    89% of strands back     RMSE 0.282  -- far worse than coarse
    //
    // A large radius is what recovers hair, and it is also what invents alpha
    // in a textured background. 12 with a band is the setting that improves
    // on the raw mask in both scenes rather than winning one and losing the
    // other.
    radius = 12,
    // Below ~1e-5 the regularisation is too weak to matter and the filter
    // stops correcting the edge at all: at 1e-6 a mask 8px out of place stays
    // 8px out of place, at every radius. 1e-3 sits well clear of that cliff
    // and scored at or above every larger value tested.
    eps = 1e-3,
    // 512 keeps the solve near a quarter-megapixel whatever comes in.
    target = 512,
    // How far either side of the coarse boundary the filter is trusted,
    // measured at full resolution. On a busy background this is what keeps
    // the halo down -- at radius 32 it cut invented background alpha from
    // 2.88% to 0.63%. Set it to 0 for fine detail; see `detail`.
    bandRadius = 16,
    strength = 1,
    // Fine-detail mode, for hair, fur, feathers and smoke.
    //
    // Widens the window and lifts the band restriction together, because the
    // band is precisely what blocks this case: strands live *outside* the
    // coarse boundary, so a ring drawn around that boundary clips the very
    // pixels being recovered. Measured on the strand scene, turning the band
    // off and widening the radius moved recovery from 19% to 89%.
    //
    // The cost is real and is why this is not the default: on a textured
    // background the same settings hallucinate alpha.
    detail = false,
  } = options;

  const workRadius = detail ? Math.max(radius, 64) : radius;
  const workBand = detail ? 0 : bandRadius;

  const scale = scaleFor(width, height, target);
  const w = Math.max(16, Math.round(width / scale));
  const h = Math.max(16, Math.round(height / scale));

  // Planar float, 0..1. The guide is needed at both scales: low for the
  // solve, full for the combine.
  const rFull = new Float32Array(n);
  const gFull = new Float32Array(n);
  const bFull = new Float32Array(n);
  const pFull = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    rFull[i] = rgba[i * 4] / 255;
    gFull[i] = rgba[i * 4 + 1] / 255;
    bFull[i] = rgba[i * 4 + 2] / 255;
    pFull[i] = mask[i] / 255;
  }

  const small =
    scale === 1
      ? { r: rFull, g: gFull, b: bFull, p: pFull, w: width, h: height }
      : {
          r: shrink(rFull, width, height, w, h),
          g: shrink(gFull, width, height, w, h),
          b: shrink(bFull, width, height, w, h),
          p: shrink(pFull, width, height, w, h),
          w,
          h,
        };

  const coef = guided([small.r, small.g, small.b], small.p, small.w, small.h, workRadius, eps);

  // Only the coefficients cross the scale gap; the detail comes from rFull.
  const aR = scale === 1 ? coef.aR : grow(coef.aR, small.w, small.h, width, height);
  const aG = scale === 1 ? coef.aG : grow(coef.aG, small.w, small.h, width, height);
  const aB = scale === 1 ? coef.aB : grow(coef.aB, small.w, small.h, width, height);
  const bias = scale === 1 ? coef.b : grow(coef.b, small.w, small.h, width, height);

  const weights = workBand > 0 ? bandWeights(mask, width, height, workBand) : null;
  const out = new Uint8ClampedArray(n);

  for (let i = 0; i < n; i += 1) {
    let alpha = aR[i] * rFull[i] + aG[i] * gFull[i] + aB[i] * bFull[i] + bias[i];
    alpha = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;

    // Blend towards the refined answer only as far as the band and the
    // strength dial allow.
    const t = (weights ? weights[i] / 255 : 1) * strength;
    const blended = Math.round((pFull[i] * (1 - t) + alpha * t) * 255);

    // Snap the last step to the rails.
    //
    // A linear regression lands near 0 and near 1 but essentially never on
    // them: the bias term leaves a pixel of empty background sitting at 1/255
    // rather than 0. That is invisible, and it is still wrong in ways that
    // bite downstream -- `dropSpeckles` no longer sees a speck as isolated,
    // an erode takes its minimum from a neighbourhood that is not quite
    // empty, a PNG that should encode a flat transparent region encodes
    // noise, and "fully transparent" is not transparent. The deadzone is
    // narrower than one step of visible opacity, so nothing real is lost.
    out[i] = blended <= DEADZONE ? 0 : blended >= 255 - DEADZONE ? 255 : blended;
  }
  return out;
}
