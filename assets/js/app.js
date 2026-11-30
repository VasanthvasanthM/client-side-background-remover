/**
 * Application bootstrap.
 *
 * Wires the controls to the editor and keeps the DOM in step with the store.
 * Deliberately the only file that knows about both: the engine knows nothing
 * about the DOM, and the editor knows nothing about which button is which.
 */

import { store } from './store.js';
import { initChrome } from './chrome.js';
import { initShell } from './shell.js';
import { t, applyTranslations, formatBytes, formatDimensions } from './i18n.js';
import { Editor, ACCEPTED_TYPES } from './editor.js';
import { parseHex, luminance } from './color.js';
import { modelInfo, isModelId } from './ai-models.js';
import { readPreset } from './preset.js';

const $ = (selector, scope = document) => scope.querySelector(selector);
const $$ = (selector, scope = document) => [...scope.querySelectorAll(selector)];

/** Preset output backgrounds, in swatch order. */
const BACKGROUND_PRESETS = ['transparent', '#ffffff', '#000000', '#f3f4f6', '#0b1220', '#00b140', '#2563eb'];

const app = $('[data-app]');
if (app) boot(app);

function boot(root) {
  initChrome();
  // Sizes the workspace to the window and wires the control tabs. Runs
  // before the editor so the rail is laid out before anything measures it.
  initShell();

  const canvas = $('[data-canvas]', root);
  const viewport = $('[data-viewport]', root);
  const stage = canvas.closest('[data-drop]');
  const brushCursor = $('[data-brush-cursor]', root);
  const editor = new Editor({
    canvas,
    onState: () => renderState(),
    onProgress: (progress) => showProgress(progress),
  });

  /** null = fit to the viewport; a number = screen pixels per image pixel. */
  let zoom = null;

  /** The colour the eyedropper last picked, kept out of the store until used. */
  let pickedColor = '';
  /** 'none' | 'pick' | 'brush' */
  let pointerMode = 'none';
  let painting = false;
  let refreshHandle = 0;

  // -------------------------------------------------------------------------
  // Refresh scheduling
  // -------------------------------------------------------------------------

  /**
   * Coalesce rapid changes into one recompute per frame.
   *
   * A range input fires on every pixel of travel. Without this, dragging the
   * tolerance slider across its width queues a hundred full segmentations and
   * the preview trails the handle by seconds.
   */
  function scheduleRefresh() {
    if (refreshHandle) cancelAnimationFrame(refreshHandle);
    refreshHandle = requestAnimationFrame(() => {
      refreshHandle = 0;
      editor.refresh(pickedColor);
    });
  }

  // -------------------------------------------------------------------------
  // Loading
  // -------------------------------------------------------------------------

  const fileInput = $('[data-file]', root);
  const dropZone = $('[data-drop]', root);

  fileInput?.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (file) accept(file);
    // Cleared so choosing the same file twice still fires a change event.
    fileInput.value = '';
  });

  async function accept(file) {
    const ok = await editor.load(file);
    if (ok) {
      pickedColor = '';
      // A new image always starts fitted. applyZoom has to run too: clearing
      // the variable alone would leave the previous image's pixel width on
      // the canvas and the stage still in zoom mode.
      zoom = null;
      applyZoom();
      scheduleRefresh();
    }
  }

  if (dropZone) {
    for (const type of ['dragenter', 'dragover']) {
      dropZone.addEventListener(type, (event) => {
        event.preventDefault();
        dropZone.classList.add('is-dragging');
      });
    }
    for (const type of ['dragleave', 'drop']) {
      dropZone.addEventListener(type, (event) => {
        event.preventDefault();
        dropZone.classList.remove('is-dragging');
      });
    }
    dropZone.addEventListener('drop', (event) => {
      const file = event.dataTransfer?.files?.[0];
      if (file) accept(file);
    });
  }

  // Paste is how people move a screenshot in, and it is the fastest path
  // there is — no file dialog, no temporary file on disk.
  document.addEventListener('paste', (event) => {
    const item = [...(event.clipboardData?.items ?? [])].find((entry) => entry.type.startsWith('image/'));
    if (!item) return;
    const file = item.getAsFile();
    if (file) {
      event.preventDefault();
      accept(file);
    }
  });

  $('[data-clear]', root)?.addEventListener('click', () => {
    editor.unload();
    pickedColor = '';
    zoom = null;
    applyZoom();
  });

  // -------------------------------------------------------------------------
  // Controls
  // -------------------------------------------------------------------------

  // Mode tabs
  for (const button of $$('[data-mode]', root)) {
    button.addEventListener('click', () => {
      const mode = button.dataset.mode;

      // AI mode costs a multi-megabyte download, so it is asked for once
      // and explicitly rather than triggered by a button press.
      if (mode === 'ai' && !store.get('aiAccepted')) {
        showConsent(true);
        return;
      }

      store.set({ mode });
      // Chroma keying without a key colour is meaningless; seed a sensible
      // green so the first result is the one the user expected.
      if (mode === 'chroma' && !pickedColor) pickedColor = '#00b140';
      if (mode === 'auto') pickedColor = '';
      renderState();
      scheduleRefresh();
    });
  }

  // Numeric and boolean fields, bound by name.
  for (const input of $$('[data-field]', root)) {
    const field = input.dataset.field;
    const event = input.type === 'checkbox' || input.tagName === 'SELECT' ? 'change' : 'input';

    input.addEventListener(event, () => {
      const value =
        input.type === 'checkbox'
          ? input.checked
          : input.type === 'range' || input.type === 'number'
            ? Number(input.value)
            : input.value;

      store.set({ [field]: value });
      renderState();
      // Brush and export settings change nothing about the current mask.
      if (!input.dataset.local) scheduleRefresh();
    });
  }

  // Background swatches
  const swatchRow = $('[data-swatches]', root);
  if (swatchRow) {
    for (const preset of BACKGROUND_PRESETS) {
      swatchRow.append(buildSwatch(preset));
    }
  }

  function buildSwatch(value) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'swatch';
    button.dataset.background = value;
    button.setAttribute('aria-label', value === 'transparent' ? t('out.transparent') : value);
    button.title = value === 'transparent' ? t('out.transparent') : value;

    if (value === 'transparent') {
      button.classList.add('swatch-transparent');
    } else {
      button.style.backgroundColor = value;
      const rgb = parseHex(value);
      if (rgb) button.classList.add(luminance(...rgb) > 0.5 ? 'swatch-light' : 'swatch-dark');
    }

    button.addEventListener('click', () => {
      store.set({ background: value });
      renderState();
      scheduleRefresh();
    });
    return button;
  }

  $('[data-custom-background]', root)?.addEventListener('input', (event) => {
    store.set({ background: event.target.value });
    renderState();
    scheduleRefresh();
  });

  // Pointer tools
  for (const button of $$('[data-tool]', root)) {
    button.addEventListener('click', () => {
      pointerMode = pointerMode === button.dataset.tool ? 'none' : button.dataset.tool;
      renderState();
    });
  }

  $('[data-undo-stroke]', root)?.addEventListener('click', () => {
    if (editor.undoStroke()) scheduleRefresh();
  });

  $('[data-clear-strokes]', root)?.addEventListener('click', () => {
    if (editor.clearStrokes()) scheduleRefresh();
  });

  $('[data-reset-settings]', root)?.addEventListener('click', () => {
    store.resetSettings();
    pickedColor = '';
    renderState();
    scheduleRefresh();
  });

  // -------------------------------------------------------------------------
  // Canvas interaction
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Worked examples
  // -------------------------------------------------------------------------

  /**
   * The settings each example is meant to demonstrate.
   *
   * They are the same values the matching landing page recommends, so the
   * example and the documentation cannot drift apart.
   */
  const EXAMPLES = {
    auto: { mode: 'auto', tolerance: 32, settings: {} },
    color: { mode: 'color', pick: '#ffffff', settings: { tolerance: 24, contiguous: false } },
    chroma: { mode: 'chroma', pick: '#00b140', settings: { tolerance: 60 } },
    ai: { mode: 'ai', settings: {} },
  };

  for (const button of $$('[data-example]', root)) {
    button.addEventListener('click', () => loadExample(button.dataset.example));
  }

  /**
   * Load an example picture and switch to the mode it demonstrates.
   *
   * Fetched from this origin and turned into a File so it travels the
   * identical path a dropped file does — no second code path to keep in
   * step, and the privacy story is unchanged because the bytes never
   * leave the page.
   */
  async function loadExample(name) {
    const example = EXAMPLES[name];
    if (!example) return;

    // The AI example needs consent first, or clicking it would start a
    // multi-megabyte download nobody asked for.
    if (example.mode === 'ai' && !store.get('aiAccepted')) {
      showConsent(true);
      return;
    }

    try {
      const url = new URL(`../samples/${name}.png`, import.meta.url);
      const blob = await (await fetch(url)).blob();
      const file = new File([blob], `example-${name}.png`, { type: 'image/png' });

      store.set({ mode: example.mode, ...example.settings });
      pickedColor = example.pick ?? '';

      const ok = await editor.load(file);
      if (ok) {
        zoom = null;
        applyZoom();
        renderState();
        scheduleRefresh();
      }
    } catch {
      setStatus(t('err.unknown'));
    }
  }

  // -------------------------------------------------------------------------
  // AI mode: consent, progress and failure
  // -------------------------------------------------------------------------

  const consentPanel = $('[data-ai-consent]', root);
  const progressPanel = $('[data-ai-progress]', root);
  const progressBar = $('[data-ai-progress-bar]', root);
  const progressLabel = $('[data-ai-progress-label]', root);
  const aiNote = $('[data-ai-note]', root);
  const modelPicker = $('[data-ai-model-picker]', root);
  const modelHint = $('[data-ai-model-hint]', root);
  const consentBody = $('[data-ai-consent-body]', root);
  const gpuNote = $('[data-ai-gpu-note]', root);
  const aiDetail = $('[data-ai-detail]', root);
  const busyPanel = $('[data-busy]', root);
  const busyLabel = $('[data-busy-label]', root);
  const gpuOnlyButtons = $$('[data-ai-needs-gpu]', root);
  const aiOnlyBlocks = $$('[data-ai-only]', root);
  const aiStatus = $('[data-ai-status]', root);

  /**
   * Whether this machine can run the GPU-only models.
   *
   * Probed once, lazily, and never on the critical path: the answer only
   * decides whether one extra button is offered. Until it resolves the button
   * stays hidden, which is the safe default -- showing it and then taking it
   * away would be worse than showing it a moment late.
   *
   * Failing closed on any error matters here. The alternative is offering a
   * 114 MB download that ends in a session that cannot be created, after the
   * visitor has already paid for the bytes.
   */
  let gpuReady = false;
  (async () => {
    try {
      const { canRunGpuModels } = await import('./ai.js');
      gpuReady = await canRunGpuModels();
    } catch {
      gpuReady = false;
    }
    render();
  })();
  const aiStatusText = $('[data-ai-status-text]', root);
  const aiStatusIcon = $('[data-ai-status-icon]', root);

  /** '' | 'downloading' | 'ready' | 'running' | 'failed' */
  let aiState = '';

  /**
   * The model to restore if the visitor declines a switch they started.
   *
   * Choosing a model it turns out we have to download changes the store before
   * the download is agreed to. Declining has to put that back, or the picker
   * would show a model selected that was never fetched and the preview would
   * quietly keep using the old one.
   */
  let modelBeforeSwitch = '';

  /**
   * Whether the consent prompt is currently being asked.
   *
   * The single source of truth for that panel's visibility. It used to be
   * derived from `aiAccepted` -- hide it once the visitor has agreed once --
   * which was fine while there was one model to agree to. With two, agreeing
   * to the first must not silently authorise fetching the second, so the panel
   * has to be able to reopen after `aiAccepted` is already true. Deriving it
   * from the flag instead meant any later render slammed it shut again, which
   * showed up as a prompt that flickered and vanished.
   */
  let consentPending = false;

  function setAiState(next, detail) {
    aiState = next;
    // A stale technical detail sitting under a "ready" line is worse than
    // none, so it is cleared on every state change and re-filled only by the
    // failure path.
    if (aiDetail && next !== 'failed') {
      aiDetail.hidden = true;
      aiDetail.textContent = '';
    }
    if (!aiStatus) return;

    const label = {
      ready: t('ai.ready'),
      running: t('ai.running'),
      failed: detail || t('ai.failed'),
    }[next];

    aiStatus.hidden = !label;
    if (!label) return;

    if (aiStatusText) aiStatusText.textContent = label;
    if (aiStatusIcon) aiStatusIcon.textContent = next === 'failed' ? '\u26a0' : next === 'ready' ? '\u2713' : '\u22ef';
    aiStatus.className =
      next === 'failed'
        ? 'mt-2 flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300'
        : 'mt-2 flex items-start gap-1.5 text-xs text-ink-600 dark:text-ink-300';
  }

  /**
   * Ask the worker for the model directly.
   *
   * Deliberately not routed through the preview path: that returns
   * immediately when no image is loaded, so pressing the consent button
   * before opening a photo used to do nothing at all — no download, no
   * progress, no error. A button that promises a download has to start one.
   */
  async function downloadModel() {
    setAiState('downloading');
    try {
      await editor.warmup(store.get('aiModel'));
      if (progressPanel) progressPanel.hidden = true;
      setAiState('ready');
      return true;
    } catch (error) {
      if (progressPanel) progressPanel.hidden = true;
      handleAiFailure(error);
      return false;
    }
  }

  /**
   * Report a model failure in terms the person can act on.
   *
   * Two things were wrong with showing `error.message`. It is ONNX Runtime's
   * text -- a source path, a line number and an assertion about storage
   * buffers -- which tells a visitor nothing. And when the cause is that this
   * device simply cannot run this model, leaving it selected means the next
   * attempt fails the same way. So a device-capability failure also steps
   * down to a model that works and says that is what happened.
   */
  function handleAiFailure(error) {
    const code = error?.code || '';
    const cannotRun =
      code === 'gpu-limit' || code === 'gpu-memory' || code === 'gpu-failed' || code === 'gpu-no-f16';

    // eslint-disable-next-line no-console
    if (error) console.error('[ai]', code || 'unclassified', error, error?.detail || '');

    if (cannotRun) {
      gpuReady = false;
      if (store.get('aiModel') === 'quality') store.set({ aiModel: 'general' });
      setAiState('failed', t('ai.gpuCannotRun'));
      showAiDetail(error);
      render();
      return;
    }

    setAiState('failed', t('ai.failed'));
    showAiDetail(error);
  }

  /**
   * Show what actually went wrong, underneath the sentence a person can act on.
   *
   * The first version of the friendly message threw this away, which made the
   * next failure impossible to diagnose from a screenshot -- the panel said
   * "failed to run on this GPU" and nothing else, so the only way to learn
   * anything was to ask someone to open devtools. The runtime's own words and
   * the adapter summary go here: small, monospaced, and out of the way, but
   * present.
   */
  function showAiDetail(error) {
    if (!aiDetail) return;
    const parts = [];
    if (error?.gpu) parts.push(error.gpu);
    if (error?.detail) parts.push(error.detail);
    else if (error?.message) parts.push(error.message);

    const text = parts.join('\n');
    aiDetail.textContent = text;
    aiDetail.hidden = !text;
  }

  /**
   * Choosing a model.
   *
   * Switching is cheap to ask for and expensive to serve: each model is its
   * own download and its own forward pass. So the click records the choice and
   * refreshes; the worker notices the model changed and recomputes, and the
   * weights for a model already on disk are not fetched twice.
   */
  for (const button of $$('[data-ai-model]', root)) {
    button.addEventListener('click', async () => {
      const next = button.dataset.aiModel;
      const previous = store.get('aiModel');
      if (!isModelId(next) || previous === next) return;

      store.set({ aiModel: next });
      renderState();

      if (!store.get('aiAccepted')) return;

      // Consent was given for a named model at a stated size, so it does not
      // silently extend to fetching a second one. If the newly chosen model is
      // not on disk, ask again -- the prompt names this model and its own
      // size. A model already cached just runs.
      const cached = await import('./ai.js')
        .then(({ isModelCached }) => isModelCached(next))
        .catch(() => false);

      if (!cached) {
        modelBeforeSwitch = previous;
        showConsent(true);
        return;
      }

      setAiState('ready');
      scheduleRefresh();
    });
  }

  /** The consent prompt names the model it is about to fetch, and its size. */
  function renderConsentBody() {
    if (!consentBody) return;
    const model = modelInfo(store.get('aiModel'));
    // One label key per model. The two-way conditional this replaces
    // predated the third model and quietly named the wrong one -- a prompt
    // about a 123 MB download that called it "Objects".
    const labelKey = {
      portrait: 'ai.modelPortrait',
      general: 'ai.modelGeneral',
      quality: 'ai.modelQuality',
    }[model.id];
    consentBody.textContent = t('ai.consentBody', {
      size: formatBytes(model.size),
      model: labelKey ? t(labelKey) : model.id,
    });
  }

  function showConsent(visible) {
    consentPending = visible;
    if (visible) renderConsentBody();
    if (consentPanel) consentPanel.hidden = !visible;
  }

  $('[data-ai-accept]', root)?.addEventListener('click', async () => {
    modelBeforeSwitch = '';
    store.set({ aiAccepted: true, mode: 'ai' });
    showConsent(false);
    renderState();

    // Fetch first, then render. With an image already open the preview
    // would start the same download anyway; without one, this is the only
    // thing that does.
    if (await downloadModel()) scheduleRefresh();
  });

  $('[data-ai-cancel]', root)?.addEventListener('click', () => {
    showConsent(false);
    // Put back the model whose download was just declined.
    if (modelBeforeSwitch) {
      store.set({ aiModel: modelBeforeSwitch });
      modelBeforeSwitch = '';
      renderState();
    }
  });

  /**
   * Report the model download.
   *
   * The first run fetches several megabytes before anything appears to
   * happen, and a silent multi-second wait is indistinguishable from a hang.
   */
  function showProgress(progress) {
    // Stage reports carry no byte counts; they say what the worker is
    // doing so a silent few seconds does not read as a hang.
    if (progress?.stage === 'running') {
      if (progressPanel) progressPanel.hidden = true;
      setAiState('running');
      return;
    }
    if (progress?.stage === 'done') {
      if (progressPanel) progressPanel.hidden = true;
      setAiState('ready');
      return;
    }

    if (!progressPanel) return;

    if (progress?.cached || !progress || progress.loaded >= progress.total) {
      progressPanel.hidden = true;
      if (progress?.cached) setAiState('ready');
      return;
    }

    const percent = Math.round((progress.loaded / progress.total) * 100);
    progressPanel.hidden = false;
    if (progressBar) progressBar.style.width = `${percent}%`;
    if (progressLabel) {
      progressLabel.textContent = t('ai.downloading', {
        percent: String(percent),
        size: formatBytes(progress.total),
      });
    }
  }

  // -------------------------------------------------------------------------
  // Zoom
  // -------------------------------------------------------------------------

  const MIN_ZOOM = 0.1;
  const MAX_ZOOM = 8;

  /**
   * The scale that "fit" currently resolves to.
   *
   * Measured from the rendered canvas rather than recomputed from the
   * viewport box, because the CSS constraints that produce the fit are the
   * source of truth and duplicating them here would drift from them.
   */
  function fittedScale() {
    if (!editor.hasImage || canvas.width === 0) return 1;
    const rect = canvas.getBoundingClientRect();
    return rect.width > 0 ? rect.width / canvas.width : 1;
  }

  function currentScale() {
    return zoom ?? fittedScale();
  }

  /**
   * Change zoom, keeping a chosen point of the image where it already is.
   *
   * Without an anchor the scroll offsets stay put while the content grows, so
   * whatever you were looking at slides off screen — the image appears to leap
   * away on every click. Anchoring to the viewport centre, or to the pointer
   * for a wheel zoom, is what makes it feel attached.
   */
  function setZoom(next, anchor) {
    if (!editor.hasImage) return;

    const previous = currentScale();
    const clamped = next === null ? null : Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));

    const focusX = anchor ? anchor.contentX : viewport.scrollLeft + viewport.clientWidth / 2;
    const focusY = anchor ? anchor.contentY : viewport.scrollTop + viewport.clientHeight / 2;
    const keepX = anchor ? anchor.viewX : viewport.clientWidth / 2;
    const keepY = anchor ? anchor.viewY : viewport.clientHeight / 2;

    zoom = clamped;
    applyZoom();

    if (zoom !== null && previous > 0) {
      const ratio = currentScale() / previous;
      viewport.scrollLeft = focusX * ratio - keepX;
      viewport.scrollTop = focusY * ratio - keepY;
    }
    renderState();
  }

  function applyZoom() {
    root.dataset.zoomMode = zoom === null ? 'fit' : 'zoom';
    canvas.style.width = zoom === null ? '' : Math.round(canvas.width * zoom) + 'px';
  }

  for (const button of $$('[data-zoom]', root)) {
    button.addEventListener('click', () => {
      const action = button.dataset.zoom;
      if (action === 'fit') setZoom(null);
      else if (action === 'actual') setZoom(1);
      else setZoom(currentScale() * (action === 'in' ? 1.25 : 1 / 1.25));
    });
  }

  // Ctrl/Cmd + wheel zooms about the pointer. A plain wheel is left alone so
  // it scrolls the viewport, like every other scrollable region on the page.
  viewport.addEventListener(
    'wheel',
    (event) => {
      if (!event.ctrlKey && !event.metaKey) return;
      if (!editor.hasImage) return;
      event.preventDefault();

      const rect = viewport.getBoundingClientRect();
      const viewX = event.clientX - rect.left;
      const viewY = event.clientY - rect.top;

      setZoom(currentScale() * (event.deltaY < 0 ? 1.15 : 1 / 1.15), {
        contentX: viewport.scrollLeft + viewX,
        contentY: viewport.scrollTop + viewY,
        viewX,
        viewY,
      });
    },
    { passive: false },
  );

  // -------------------------------------------------------------------------
  // Drag to pan, only when no painting tool owns the pointer
  // -------------------------------------------------------------------------

  let panning = null;

  viewport.addEventListener('pointerdown', (event) => {
    if (zoom === null || pointerMode !== 'none' || !editor.hasImage) return;
    panning = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: viewport.scrollLeft,
      top: viewport.scrollTop,
    };
    viewport.setPointerCapture(event.pointerId);
    viewport.classList.add('is-panning');
  });

  viewport.addEventListener('pointermove', (event) => {
    if (!panning || panning.id !== event.pointerId) return;
    viewport.scrollLeft = panning.left - (event.clientX - panning.x);
    viewport.scrollTop = panning.top - (event.clientY - panning.y);
  });

  for (const type of ['pointerup', 'pointercancel']) {
    viewport.addEventListener(type, (event) => {
      if (!panning || panning.id !== event.pointerId) return;
      viewport.releasePointerCapture?.(event.pointerId);
      viewport.classList.remove('is-panning');
      panning = null;
    });
  }

  // -------------------------------------------------------------------------
  // Brush size ring
  // -------------------------------------------------------------------------

  /**
   * Draw the brush at its true on-screen size under the pointer.
   *
   * The brush radius is in image pixels, so it has to be multiplied by the
   * current scale to be shown: at 25% zoom a 40px brush covers 10 screen
   * pixels, and a ring of the wrong size is worse than no ring.
   */
  function moveBrushCursor(event) {
    if (!brushCursor) return;

    if (pointerMode !== 'brush' || !editor.hasImage) {
      brushCursor.hidden = true;
      return;
    }

    const rect = stage.getBoundingClientRect();
    const diameter = Math.max(4, store.get('brushSize') * currentScale());

    brushCursor.hidden = false;
    brushCursor.dataset.erase = String(store.get('brushErase'));
    brushCursor.style.width = diameter + 'px';
    brushCursor.style.height = diameter + 'px';
    brushCursor.style.left = event.clientX - rect.left + 'px';
    brushCursor.style.top = event.clientY - rect.top + 'px';
  }

  canvas.addEventListener('pointermove', moveBrushCursor);
  canvas.addEventListener('pointerenter', moveBrushCursor);
  canvas.addEventListener('pointerleave', () => {
    if (brushCursor) brushCursor.hidden = true;
  });

  // -------------------------------------------------------------------------

  canvas.addEventListener('pointerdown', (event) => {
    if (!editor.hasImage) return;

    if (pointerMode === 'pick') {
      const hex = editor.pick(event.clientX, event.clientY);
      if (hex) {
        pickedColor = hex;
        store.rememberColor(hex);
        if (store.get('mode') === 'auto') store.set({ mode: 'color' });
        renderState();
        scheduleRefresh();
      }
      return;
    }

    if (pointerMode === 'brush') {
      painting = true;
      canvas.setPointerCapture(event.pointerId);
      if (editor.paint(event.clientX, event.clientY)) scheduleRefresh();
    }
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!painting) return;
    if (editor.paint(event.clientX, event.clientY)) scheduleRefresh();
  });

  for (const type of ['pointerup', 'pointercancel']) {
    canvas.addEventListener(type, (event) => {
      if (!painting) return;
      painting = false;
      canvas.releasePointerCapture?.(event.pointerId);
    });
  }

  // Hold to compare against the original. Pointer and keyboard both, because
  // "hold a key" is unusable for anyone who cannot hold two at once.
  /**
   * Compare is a toggle, not a hold.
   *
   * Hold-to-compare is pleasant with a mouse and unusable everywhere
   * else: on a touchscreen a long press opens the context menu, and with
   * a keyboard there is nothing to hold. A toggle behaves identically on
   * all three, and the label says which way it will go.
   */
  function toggleCompare(force) {
    if (!editor.hasImage) return;
    store.set({ showOriginal: force ?? !store.get('showOriginal') });
    editor.draw();
    renderState();
  }

  $('[data-compare]', root)?.addEventListener('click', () => toggleCompare());

  // -------------------------------------------------------------------------
  // Export
  // -------------------------------------------------------------------------

  const downloadButton = $('[data-download]', root);
  downloadButton?.addEventListener('click', async () => {
    if (!editor.hasImage) return;

    downloadButton.disabled = true;
    setStatus(t('out.working'));

    try {
      const result = await editor.exportBlob(pickedColor);
      if (!result?.blob) {
        setStatus(t('err.exportFailed'));
        return;
      }

      const url = URL.createObjectURL(result.blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = editor.suggestedName(result.type);
      link.rel = 'noopener';
      document.body.append(link);
      link.click();
      link.remove();
      // Revoked on the next tick: revoking synchronously races the download
      // in Safari and silently produces an empty file.
      setTimeout(() => URL.revokeObjectURL(url), 10_000);

      setStatus(
        t('out.saved', {
          size: formatBytes(result.blob.size),
          dimensions: formatDimensions(result.width, result.height),
        }),
      );
    } catch (error) {
      setStatus(error.message || t('err.exportFailed'));
    } finally {
      downloadButton.disabled = false;
    }
  });

  // -------------------------------------------------------------------------
  // Keyboard
  // -------------------------------------------------------------------------

  document.addEventListener('keydown', (event) => {
    if (event.target.matches('input, textarea, select')) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key.toLowerCase() === 'z' && editor.hasImage) {
        event.preventDefault();
        if (editor.undoStroke()) scheduleRefresh();
      }
      return;
    }

    const key = event.key.toLowerCase();
    if (key === 'b') setPointerMode('brush');
    else if (key === 'i') setPointerMode('pick');
    else if (key === 'escape') setPointerMode('none');
    else if (key === 'c') toggleCompare();
    else if (key === '0') setZoom(null);
    else if (key === '1') setZoom(1);
    else if (key === '+' || key === '=') setZoom(currentScale() * 1.25);
    else if (key === '-') setZoom(currentScale() / 1.25);
  });

  function setPointerMode(mode) {
    pointerMode = pointerMode === mode ? 'none' : mode;
    renderState();
  }

  // -------------------------------------------------------------------------
  // Rendering the UI from state
  // -------------------------------------------------------------------------

  const statusLine = $('[data-status]', root);
  function setStatus(message) {
    if (statusLine) statusLine.textContent = message;
  }

  /**
   * Say what the tool is doing while it does it.
   *
   * The wording is specific on purpose. "Working" tells a visitor nothing
   * they cannot see; "Downloading the model, 46%" and "Finding the subject"
   * tell them whether to wait, and roughly how long for. The first is by far
   * the longest wait in the app and the only one that has a real percentage,
   * so it wins when both are true.
   */
  function renderBusy() {
    if (!busyPanel) return;

    const downloading = aiState === 'downloading';
    const working = editor.busy;
    const show = Boolean(working || downloading);

    busyPanel.hidden = !show;
    if (!show) return;

    if (busyLabel) {
      busyLabel.textContent = downloading
        ? progressLabel?.textContent || t('ai.downloading', { percent: 0, size: '' })
        : store.get('mode') === 'ai'
          ? t('ai.running')
          : t('common.working');
    }
  }

  function renderState() {
    const state = store.snapshot();

    root.dataset.hasImage = String(editor.hasImage);
    root.dataset.pointerMode = pointerMode;
    root.dataset.mode = state.mode;
    // Drives the working overlay. `busy` was already maintained by the
    // editor and read by nothing at all, which is why a multi-second AI pass
    // looked like a frozen tab.
    root.dataset.busy = String(editor.busy);
    renderBusy();

    for (const button of $$('[data-mode]', root)) {
      button.setAttribute('aria-pressed', String(button.dataset.mode === state.mode));
    }
    for (const button of $$('[data-tool]', root)) {
      button.setAttribute('aria-pressed', String(button.dataset.tool === pointerMode));
    }
    for (const button of $$('[data-background]', root)) {
      button.setAttribute('aria-pressed', String(button.dataset.background === state.background));
    }

    for (const input of $$('[data-field]', root)) {
      const field = input.dataset.field;
      if (!(field in state)) continue;
      if (input.type === 'checkbox') input.checked = Boolean(state[field]);
      else if (document.activeElement !== input) input.value = String(state[field]);
    }

    for (const output of $$('[data-value-of]', root)) {
      const field = output.dataset.valueOf;
      if (field in state) output.textContent = String(state[field]);
    }

    const picked = $('[data-picked]', root);
    if (picked) {
      picked.textContent = pickedColor || t('pick.none');
      picked.style.setProperty('--picked', pickedColor || 'transparent');
    }

    const level = $('[data-zoom-level]', root);
    if (level) level.textContent = editor.hasImage ? Math.round(currentScale() * 100) + '%' : '';

    for (const button of $$('[data-zoom]', root)) {
      const action = button.dataset.zoom;
      if (action === 'fit') button.setAttribute('aria-pressed', String(zoom === null));
      else if (action === 'actual') button.setAttribute('aria-pressed', String(zoom === 1));
    }

    // The ring belongs to the brush tool alone; leaving it on screen after
    // switching tools would suggest the brush is still armed.
    if (brushCursor && pointerMode !== 'brush') brushCursor.hidden = true;

    const modeHint = $('[data-mode-hint]', root);
    if (modeHint) modeHint.textContent = t(`mode.hint.${state.mode}`);

    const compareButton = $('[data-compare]', root);
    const compareLabel = $('[data-compare-label]', root);
    if (compareButton) compareButton.setAttribute('aria-pressed', String(state.showOriginal));
    if (compareLabel) compareLabel.textContent = state.showOriginal ? t('compare.showEdited') : t('compare.showOriginal');

    if (aiNote) aiNote.hidden = state.mode !== 'ai';
    if (modelPicker) modelPicker.hidden = state.mode !== 'ai';
    for (const button of $$('[data-ai-model]', root)) {
      button.setAttribute('aria-pressed', String(button.dataset.aiModel === state.aiModel));
    }
    for (const button of gpuOnlyButtons) button.hidden = !gpuReady;
    // Say why the option is missing rather than leaving a gap. Only in AI
    // mode, and only once the probe has actually come back negative.
    if (gpuNote) gpuNote.hidden = state.mode !== 'ai' || gpuReady;
    for (const block of aiOnlyBlocks) block.hidden = state.mode !== 'ai';
    // The quality model's hint quotes its download size, so it needs the
    // parameter the consent prompt uses. Rendering it without one left a
    // literal "{size}" on the page.
    if (modelHint) {
      modelHint.textContent = t(`ai.hint.${state.aiModel}`, {
        size: formatBytes(modelInfo(state.aiModel).size),
      });
    }
    if (aiStatus && state.mode !== 'ai') aiStatus.hidden = true;
    else if (aiStatus && aiState) aiStatus.hidden = false;
    if (consentPanel) consentPanel.hidden = !consentPending;

    renderInfo();
    renderWarning();
  }

  function renderInfo() {
    const info = $('[data-info]', root);
    if (!info) return;

    if (!editor.hasImage) {
      info.textContent = '';
      return;
    }
    info.textContent = t('info.image', {
      name: editor.fileName,
      dimensions: formatDimensions(editor.full.width, editor.full.height),
    });
  }

  function renderWarning() {
    const box = $('[data-warning]', root);
    if (!box) return;

    const warning = editor.error || (editor.hasImage ? editor.meta.warning : '');
    const key = editor.error ? '' : warning && `warn.${warning}`;

    box.textContent = editor.error || (key ? t(key) : '');
    box.hidden = !box.textContent;
  }

  // -------------------------------------------------------------------------

  const accepts = $('[data-accepts]', root);
  if (accepts) accepts.textContent = ACCEPTED_TYPES.map((type) => type.split('/')[1].toUpperCase()).join(', ');
  if (fileInput) fileInput.accept = ACCEPTED_TYPES.join(',');

  store.onPersistFailure = () => {
    const notice = $('[data-storage-state]', root);
    if (notice) notice.textContent = t('common.notSaved');
  };

  applyZoom();
  applyTranslations(root);

  // The landing page's preset, applied before the first render so the visitor
  // never sees the app flash through the wrong mode.
  const preset = readPreset(location.search);
  if (preset.model) store.set({ aiModel: preset.model });
  // pickedColor lives here rather than in the store -- store.set would drop it,
  // since it is not one of the persisted DEFAULTS.
  if (preset.color) pickedColor = preset.color;
  if (preset.mode) {
    // AI still costs a download, so a URL may *ask* for it but may not start
    // one. Unaccepted, the prompt is shown with the right model preselected
    // and the app waits in a mode that works without any download.
    if (preset.mode === 'ai' && !store.get('aiAccepted')) {
      showConsent(true);
    } else {
      store.set({ mode: preset.mode });
      if (preset.mode === 'chroma' && !pickedColor) pickedColor = '#00b140';
    }
  }

  renderState();

  // Report a model that is already on disk, so a returning visitor sees
  // "ready" rather than an empty panel and wonders whether it downloaded.
  if (store.get('aiAccepted')) {
    import('./ai.js')
      .then(({ isModelCached }) => isModelCached(store.get('aiModel')))
      .then((cached) => {
        if (cached) setAiState('ready');
        renderState();
      })
      .catch(() => {});
  }
}
