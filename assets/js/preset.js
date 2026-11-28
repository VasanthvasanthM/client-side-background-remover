/**
 * The preset a landing page carries in its query string.
 *
 * Every landing page links into the app with `?mode=...` — the colour pages
 * add `&color=%23ffffff`, and the subject pages add `&model=portrait`. For a
 * long time nothing read any of it, so all 70-odd pages dropped the visitor
 * into whatever mode happened to be in localStorage: a page titled "remove
 * background from a headshot" opened the border-colour matcher, and a page
 * about removing white opened with no colour picked. The links were always
 * right; this is the half that was missing.
 *
 * Kept out of app.js so it can be tested without a DOM — app.js boots itself
 * on import and needs `document` to exist.
 */

import { parseHex } from './color.js';
import { isModelId } from './ai-models.js';

/** Modes the app implements. Anything else in a URL is ignored. */
const MODES = Object.freeze(['auto', 'color', 'chroma', 'ai']);

/**
 * Parse a query string into the settings it asks for.
 *
 * An explicit URL beats a remembered preference, because it is the more recent
 * statement of intent: the visitor clicked a link that promised a specific
 * tool. Anything unrecognised is dropped rather than defaulted, so a mangled
 * or hand-edited URL degrades to the normal app instead of to a wrong mode.
 *
 * Returns only the keys that were actually present and valid, so the caller
 * can tell "not specified" from "specified as the default".
 */
export function readPreset(search) {
  const params = new URLSearchParams(search ?? '');
  const preset = {};

  const mode = params.get('mode');
  if (MODES.includes(mode)) preset.mode = mode;

  // parseHex is the same validator the eyedropper uses, so a colour the URL
  // offers and one the user picks cannot disagree about what is valid. The
  // leading # survives percent-decoding as a literal, but a hand-written link
  // may omit it.
  const color = params.get('color');
  if (color && parseHex(color)) preset.color = color.startsWith('#') ? color : `#${color}`;

  const model = params.get('model');
  if (isModelId(model)) preset.model = model;

  return preset;
}
