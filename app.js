"use strict";

// Clip data format: see tools/build_data.py.
const BASE_COLS = 192;
const BASE_ROWS = 108;
const FPS = 30;
const FRAME_BYTES = (BASE_COLS * BASE_ROWS) / 8;
const WIDTH = 1920;
const HEIGHT = 1080;
const START_FRAME = 29 * FPS; // The clip opens on a blank screen; start on a silhouette.
const MIN_LUMA_GAP = 0.2;
const MAX_MERGE = 16; // Largest square, in cells, shown as one picture. A power of two.
const DARK = 0;
const LIGHT = 1;
const MIXED = 2;

const ui = Object.fromEntries([
  "preview", "screenMessage", "screenText", "retryLoad", "play", "seek", "time", "mute",
  "settings", "fileError", "contrastNote", "layoutNote", "create", "progressBox",
  "progressText", "progress", "cancel", "download", "exportNote",
  "part", "startRow", "start", "startText",
  "cropDialog", "cropTitle", "cropStage", "cropZoom", "cropReset", "cropCancel", "cropDone",
].map((id) => [id, document.getElementById(id)]));

// source: the whole picture; crop: which square of it to show; image: that square.
const slots = {
  dark: { defaultColor: "#000000", color: "#000000", source: null, crop: null, image: null, hasAlpha: false, request: 0 },
  light: { defaultColor: "#ffffff", color: "#ffffff", source: null, crop: null, image: null, hasAlpha: false, request: 0 },
};
let cols = 64;
let merge = true; // Large pictures in uniform areas, or a plain grid.
let clip = null; // { bytes, count, audioBlob }
let currentFrame = START_FRAME;
let partLength = 0; // Seconds to export, 0 for the whole clip.
let partStart = 0; // Seconds.
let exportJob = null; // { cancelled, from, to }
let downloadUrl = null;
const audio = new Audio();

/* ---------- Clip ---------- */

async function fetchAsset(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

async function unpackFrames(response) {
  const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  for (let i = FRAME_BYTES; i < bytes.length; i++) bytes[i] ^= bytes[i - FRAME_BYTES];
  return bytes;
}

async function loadClip() {
  ui.retryLoad.hidden = true;
  if (location.protocol === "file:") {
    ui.screenText.textContent = "Сайт нужно открыть через локальный сервер. Запустите в папке проекта «python -m http.server» и откройте http://localhost:8000";
    return;
  }
  ui.screenText.textContent = "Загружаем клип…";
  try {
    const [bytes, audioBlob] = await Promise.all([
      fetchAsset("assets/frames.bin").then(unpackFrames),
      fetchAsset("assets/audio.m4a").then((response) => response.blob()),
    ]);
    clip = { bytes, count: bytes.length / FRAME_BYTES, audioBlob };
  } catch (error) {
    console.error(error);
    ui.screenText.textContent = "Не удалось загрузить клип. Проверьте интернет и попробуйте ещё раз.";
    ui.retryLoad.hidden = false;
    return;
  }
  audio.src = URL.createObjectURL(clip.audioBlob);
  updatePart();
  ui.play.disabled = ui.seek.disabled = ui.create.disabled = ui.part.disabled = false;
  ui.screenMessage.hidden = true;
  seekTo(partLength ? partRange().from : currentFrame);
  describeVideo();
}

/* ---------- Rendering, shared by the preview and the export ---------- */

function drawTile(canvas, slot) {
  const ctx = canvas.getContext("2d");
  const size = canvas.width;
  ctx.fillStyle = slot.color;
  ctx.fillRect(0, 0, size, size);
  if (!slot.image) return;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(slot.image, 0, 0, size, size);
}

// Draws a frame in one of two ways. Plain: every cell is a picture of the same size.
// Merged, a quadtree: a square of up to MAX_MERGE x MAX_MERGE cells of one colour
// becomes a single large picture, and only the outlines use small ones.
class Renderer {
  constructor(canvas) {
    this.ctx = canvas.getContext("2d");
  }

  configure(gridCols, merge) {
    this.merge = merge;
    this.cell = WIDTH / gridCols;
    this.block = BASE_COLS / gridCols;
    // levels[k] describes squares of 2^k cells: DARK, LIGHT or MIXED.
    // Only squares that fit the frame completely are stored.
    this.levels = [];
    for (let size = 1; size <= (merge ? MAX_MERGE : 1); size *= 2) {
      const cols = Math.floor(gridCols / size);
      const rows = Math.floor(BASE_ROWS / this.block / size);
      this.levels.push({
        size, cols, rows,
        squares: new Uint8Array(cols * rows),
        tiles: [slots.dark, slots.light].map((slot) => {
          const tile = document.createElement("canvas");
          tile.width = tile.height = size * this.cell;
          drawTile(tile, slot);
          return tile;
        }),
      });
    }
    // For the plain grid: whole frames of one picture, to copy runs of cells from.
    this.layers = merge ? null : this.levels[0].tiles.map((tile) => {
      const layer = document.createElement("canvas");
      layer.width = WIDTH;
      layer.height = HEIGHT;
      const ctx = layer.getContext("2d");
      ctx.fillStyle = ctx.createPattern(tile, "repeat");
      ctx.fillRect(0, 0, WIDTH, HEIGHT);
      return layer;
    });
  }

  readCells(index) {
    const { block } = this;
    const { cols, rows, squares } = this.levels[0];
    const start = index * FRAME_BYTES * 8;
    const half = (block * block) / 2;
    for (let y = 0, out = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++, out++) {
        let light = 0;
        for (let dy = 0; dy < block; dy++) {
          let bit = start + (y * block + dy) * BASE_COLS + x * block;
          for (let dx = 0; dx < block; dx++, bit++) {
            light += (clip.bytes[bit >> 3] >> (7 - (bit & 7))) & 1;
          }
        }
        squares[out] = light >= half ? LIGHT : DARK;
      }
    }
  }

  mergeCells() {
    for (let k = 1; k < this.levels.length; k++) {
      const { cols, rows, squares } = this.levels[k];
      const child = this.levels[k - 1];
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          const i = 2 * y * child.cols + 2 * x;
          const value = child.squares[i];
          const same = value === child.squares[i + 1] &&
            value === child.squares[i + child.cols] &&
            value === child.squares[i + child.cols + 1];
          squares[y * cols + x] = same ? value : MIXED;
        }
      }
    }
  }

  drawSquare(k, x, y) {
    const { size, cols, rows, squares, tiles } = this.levels[k];
    const side = size * this.cell;
    if (x * side >= WIDTH || y * side >= HEIGHT) return;
    const value = x < cols && y < rows ? squares[y * cols + x] : MIXED;
    if (value !== MIXED) {
      this.ctx.drawImage(tiles[value], x * side, y * side);
      return;
    }
    for (let i = 0; i < 4; i++) this.drawSquare(k - 1, 2 * x + (i & 1), 2 * y + (i >> 1));
  }

  // Copies whole runs of dark cells at once: far fewer calls than one per cell.
  drawPlain() {
    const { ctx, cell } = this;
    const { cols, rows, squares } = this.levels[0];
    ctx.drawImage(this.layers[LIGHT], 0, 0);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const from = x;
        while (x < cols && squares[y * cols + x] === DARK) x++;
        if (x === from) continue;
        const rect = [from * cell, y * cell, (x - from) * cell, cell];
        ctx.drawImage(this.layers[DARK], ...rect, ...rect);
      }
    }
  }

  draw(index) {
    this.readCells(index);
    if (!this.merge) {
      this.drawPlain();
      return;
    }
    this.mergeCells();
    const top = this.levels.length - 1;
    const side = MAX_MERGE * this.cell;
    for (let y = 0; y * side < HEIGHT; y++) {
      for (let x = 0; x * side < WIDTH; x++) this.drawSquare(top, x, y);
    }
  }
}

const preview = new Renderer(ui.preview);

/* ---------- Playback ---------- */

function formatTime(seconds) {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

// The chosen part as frames [from, to). The preview and the export both use it.
function partRange() {
  if (!partLength) return { from: 0, to: clip.count };
  return { from: partStart * FPS, to: (partStart + partLength) * FPS };
}

function showFrame(index) {
  const { from, to } = partRange();
  currentFrame = Math.max(from, Math.min(to - 1, index));
  preview.draw(currentFrame);
  const now = formatTime((currentFrame - from) / FPS);
  ui.seek.value = currentFrame;
  ui.seek.setAttribute("aria-valuetext", now);
  ui.time.textContent = `${now} / ${formatTime((to - from) / FPS)}`;
}

function seekTo(frame) {
  audio.currentTime = frame / FPS;
  showFrame(frame);
}

function tick() {
  if (audio.paused) return;
  const frame = Math.floor(audio.currentTime * FPS);
  const { from, to } = partRange();
  if (partLength && frame >= to) {
    audio.pause();
    seekTo(from);
    return;
  }
  if (frame !== currentFrame) showFrame(frame);
  requestAnimationFrame(tick);
}

function updatePlayButton() {
  ui.play.classList.toggle("is-playing", !audio.paused);
  ui.play.setAttribute("aria-label", audio.paused ? "Воспроизвести" : "Пауза");
}

audio.addEventListener("play", () => { updatePlayButton(); tick(); });
audio.addEventListener("pause", updatePlayButton);
ui.play.addEventListener("click", () => {
  if (audio.paused) audio.play().catch(console.error);
  else audio.pause();
});
ui.seek.addEventListener("input", () => seekTo(Number(ui.seek.value)));
ui.mute.addEventListener("click", () => {
  audio.muted = !audio.muted;
  ui.mute.setAttribute("aria-pressed", String(audio.muted));
});

/* ---------- Part of the clip ---------- */

function updatePart() {
  ui.startRow.hidden = !partLength;
  if (!clip) return;
  const lastStart = Math.floor(clip.count / FPS) - partLength;
  partStart = Math.min(partStart, lastStart);
  ui.start.max = lastStart;
  ui.start.value = partStart;
  ui.startText.textContent = `${formatTime(partStart)}–${formatTime(partStart + partLength)}`;
  ui.start.setAttribute("aria-valuetext", formatTime(partStart));
  const { from, to } = partRange();
  ui.seek.min = from;
  ui.seek.max = to - 1;
}

function setPartLength(seconds) {
  // A part first starts at the moment that is on the screen.
  if (!partLength) partStart = Math.floor(currentFrame / FPS);
  partLength = seconds;
  updatePart();
  if (!clip) return;
  audio.pause();
  seekTo(partLength ? partRange().from : currentFrame);
}

ui.start.addEventListener("input", () => {
  partStart = Number(ui.start.value);
  audio.pause();
  updatePart();
  seekTo(partRange().from);
  discardResult();
});

/* ---------- Pixels ---------- */

// Average brightness of a tile, 0 to 1.
function tileLuma(slot) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  drawTile(canvas, slot);
  const { data } = canvas.getContext("2d").getImageData(0, 0, 32, 32);
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
  }
  return sum / (data.length / 4) / 255;
}

function imageHasAlpha(image) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0, 64, 64);
  const { data } = ctx.getImageData(0, 0, 64, 64);
  for (let i = 3; i < data.length; i += 4) if (data[i] < 250) return true;
  return false;
}

// Returns the picture as a canvas of bounded size.
// Decoded through <img> so that SVG works too.
async function decodeImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const { naturalWidth: width, naturalHeight: height } = img;
    const fit = Math.min(1600 / Math.min(width, height), 4096 / Math.max(width, height));
    const scale = file.type === "image/svg+xml" ? fit : Math.min(1, fit); // Only vectors gain from enlarging.
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ---------- Cropping ---------- */

const CENTRE_CROP = { x: 0.5, y: 0.5, zoom: 1 }; // Centre of the square as a share of the picture.

// The visible square in source pixels, kept inside the picture.
function cropRect(source, crop) {
  const side = Math.min(source.width, source.height) / crop.zoom;
  const left = Math.min(Math.max(crop.x * source.width - side / 2, 0), source.width - side);
  const top = Math.min(Math.max(crop.y * source.height - side / 2, 0), source.height - side);
  return { left, top, side };
}

function drawCrop(canvas, source, crop) {
  const { left, top, side } = cropRect(source, crop);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, left, top, side, side, 0, 0, canvas.width, canvas.height);
}

function applyCrop(slot, crop) {
  slot.crop = crop;
  slot.image = document.createElement("canvas");
  slot.image.width = slot.image.height = Math.max(1, Math.min(1024, Math.round(cropRect(slot.source, crop).side)));
  drawCrop(slot.image, slot.source, crop);
  slot.hasAlpha = imageHasAlpha(slot.image);
  pixelsChanged();
}

let cropping = null; // { slot, source, crop } while the dialog is open.
const cropPointers = new Map();

function setCrop(change) {
  const { source, crop } = cropping;
  const next = { ...crop, ...change };
  next.zoom = Math.min(Number(ui.cropZoom.max), Math.max(1, next.zoom));
  // Store the position that is really shown, so that dragging past an edge does not stick.
  const { left, top, side } = cropRect(source, next);
  next.x = (left + side / 2) / source.width;
  next.y = (top + side / 2) / source.height;
  cropping.crop = next;

  const ctx = ui.cropStage.getContext("2d");
  ctx.fillStyle = cropping.slot.color;
  ctx.fillRect(0, 0, ui.cropStage.width, ui.cropStage.height);
  drawCrop(ui.cropStage, source, next);
  ui.cropZoom.value = next.zoom;
  ui.cropZoom.setAttribute("aria-valuetext", `${Math.round(next.zoom * 100)} %`);
}

// Moves the picture by a share of the stage.
function panCrop(dx, dy) {
  const { source, crop } = cropping;
  const { side } = cropRect(source, crop);
  setCrop({ x: crop.x - (dx * side) / source.width, y: crop.y - (dy * side) / source.height });
}

function openCrop(slot) {
  audio.pause();
  cropPointers.clear();
  cropping = { slot, source: slot.source, crop: slot.crop };
  ui.cropTitle.textContent = slot === slots.dark ? "Кадр вместо чёрного" : "Кадр вместо белого";
  setCrop({});
  ui.cropDialog.showModal();
}

function pointerGap() {
  const [a, b] = [...cropPointers.values()];
  return b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
}

ui.cropStage.addEventListener("pointerdown", (event) => {
  ui.cropStage.setPointerCapture(event.pointerId);
  cropPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
});
ui.cropStage.addEventListener("pointermove", (event) => {
  const last = cropPointers.get(event.pointerId);
  if (!last || !cropping) return;
  const gap = pointerGap();
  const width = ui.cropStage.clientWidth * cropPointers.size; // Two fingers share one movement.
  cropPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  panCrop((event.clientX - last.x) / width, (event.clientY - last.y) / width);
  if (gap) setCrop({ zoom: cropping.crop.zoom * (pointerGap() / gap) });
});
for (const type of ["pointerup", "pointercancel"]) {
  ui.cropStage.addEventListener(type, (event) => cropPointers.delete(event.pointerId));
}
ui.cropStage.addEventListener("wheel", (event) => {
  event.preventDefault();
  setCrop({ zoom: cropping.crop.zoom * Math.exp(-event.deltaY / 500) });
}, { passive: false });
ui.cropStage.addEventListener("keydown", (event) => {
  // Arrows move the frame over the picture.
  const step = { ArrowLeft: [0.05, 0], ArrowRight: [-0.05, 0], ArrowUp: [0, 0.05], ArrowDown: [0, -0.05] }[event.key];
  if (!step) return;
  event.preventDefault();
  panCrop(...step);
});
ui.cropZoom.addEventListener("input", () => setCrop({ zoom: Number(ui.cropZoom.value) }));
ui.cropReset.addEventListener("click", () => setCrop(CENTRE_CROP));
ui.cropCancel.addEventListener("click", () => ui.cropDialog.close());
ui.cropDone.addEventListener("click", () => {
  const { slot, source, crop } = cropping;
  ui.cropDialog.close();
  if (slot.source === source) applyCrop(slot, crop);
});

/* ---------- Pixel controls ---------- */

function pixelsChanged() {
  for (const slot of Object.values(slots)) {
    const { tile, hint, colorLabel, colorInput, crop, reset } = slot.ui;
    drawTile(tile.querySelector("canvas"), slot);
    tile.classList.toggle("has-image", Boolean(slot.image));
    tile.style.setProperty("--tile-ink", tileLuma(slot) > 0.45 ? "#0b0b0b" : "#fff");
    hint.textContent = slot.image ? "Заменить" : "Выбрать картинку";
    // The colour is only offered when some of it can be seen.
    colorLabel.hidden = Boolean(slot.image) && !slot.hasAlpha;
    colorLabel.querySelector("span").textContent = slot.image ? "Фон" : "Цвет";
    colorInput.value = slot.color;
    crop.hidden = !slot.image;
    reset.hidden = !slot.image && slot.color === slot.defaultColor;
  }
  ui.contrastNote.hidden = Math.abs(tileLuma(slots.dark) - tileLuma(slots.light)) >= MIN_LUMA_GAP;
  ui.layoutNote.textContent = merge
    ? "Ровные области заполняют большие фото, до 16×16 пикселей каждое."
    : "Весь кадр собран из картинок одного размера.";
  preview.configure(cols, merge);
  if (clip) showFrame(currentFrame);
  discardResult();
}

async function setImage(slot, file) {
  ui.fileError.hidden = true;
  const request = ++slot.request;
  try {
    const source = await decodeImage(file);
    if (request !== slot.request || exportJob) return;
    slot.source = source;
    applyCrop(slot, CENTRE_CROP);
  } catch (error) {
    console.error(error);
    if (request !== slot.request) return;
    ui.fileError.textContent = `Не получилось открыть «${file.name}». Подойдёт картинка JPG, PNG, WebP, GIF или SVG.`;
    ui.fileError.hidden = false;
  }
}

for (const [name, slot] of Object.entries(slots)) {
  const root = document.querySelector(`[data-slot="${name}"]`);
  const tile = root.querySelector(".tile");
  const fileInput = root.querySelector('input[type="file"]');
  slot.ui = {
    tile,
    hint: root.querySelector(".tile-hint"),
    colorLabel: root.querySelector(".color"),
    colorInput: root.querySelector('input[type="color"]'),
    crop: root.querySelector(".crop"),
    reset: root.querySelector(".reset"),
  };
  slot.ui.crop.addEventListener("click", () => openCrop(slot));
  fileInput.addEventListener("change", () => {
    const [file] = fileInput.files;
    fileInput.value = ""; // Lets the same file be chosen again.
    if (file) setImage(slot, file);
  });
  slot.ui.colorInput.addEventListener("input", () => {
    slot.color = slot.ui.colorInput.value;
    pixelsChanged();
  });
  slot.ui.reset.addEventListener("click", () => {
    slot.request++;
    Object.assign(slot, { source: null, crop: null, image: null, hasAlpha: false, color: slot.defaultColor });
    ui.fileError.hidden = true;
    pixelsChanged();
    fileInput.focus();
  });
  tile.addEventListener("dragover", () => { if (!exportJob) tile.classList.add("is-dragover"); });
  tile.addEventListener("dragleave", () => tile.classList.remove("is-dragover"));
  tile.addEventListener("drop", (event) => {
    tile.classList.remove("is-dragover");
    const [file] = event.dataTransfer.files;
    if (file && !exportJob) setImage(slot, file);
  });
}
// A file dropped past a tile must not navigate away from the page.
for (const type of ["dragover", "drop"]) window.addEventListener(type, (event) => event.preventDefault());

function bindRadios(name, apply) {
  for (const radio of document.querySelectorAll(`input[name="${name}"]`)) {
    if (radio.checked) apply(radio.value); // Browsers may restore this on reload.
    radio.addEventListener("change", () => {
      apply(radio.value);
      pixelsChanged();
    });
  }
}
bindRadios("layout", (value) => { merge = value === "merged"; });
bindRadios("part", (value) => setPartLength(Number(value)));
bindRadios("cols", (value) => { cols = Number(value); });

/* ---------- Export ---------- */

// Lets the page repaint. Unlike setTimeout, not throttled in background tabs.
function yieldToPage() {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
    channel.port2.postMessage(0);
  });
}

async function renderVideo(job, onProgress) {
  const M = Mediabunny;
  const quality = new M.Quality("high");
  const codec = "VideoEncoder" in window && await M.getFirstEncodableVideoCodec(
    ["avc", "vp9", "av1"], { width: WIDTH, height: HEIGHT, quality, frameRate: FPS });
  if (!codec) throw Object.assign(new Error("No video encoder"), { unsupported: true });

  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const renderer = new Renderer(canvas);
  renderer.configure(cols, merge);

  const input = new M.Input({ source: new M.BlobSource(clip.audioBlob), formats: M.ALL_FORMATS });
  const output = new M.Output({ format: new M.Mp4OutputFormat(), target: new M.BufferTarget() });
  try {
    const track = await input.getPrimaryAudioTrack();
    const decoderConfig = await track.getDecoderConfig();
    const { from, to } = job;
    const sink = new M.EncodedPacketSink(track);
    // A part begins with the packet that is sounding at its start, moved to zero.
    const firstPacket = from > 0 ? await sink.getPacket(from / FPS) : null;
    const audioShift = firstPacket ? firstPacket.timestamp : 0;
    const packets = sink.packets(firstPacket ?? undefined);
    const videoSource = new M.CanvasSource(canvas, { codec, quality });
    const audioSource = new M.EncodedAudioPacketSource(await track.getCodec()); // Copied as is.
    output.addVideoTrack(videoSource, { frameRate: FPS });
    output.addAudioTrack(audioSource);
    await output.start();

    let packet = (await packets.next()).value;
    const addAudioUntil = async (time) => {
      while (packet && packet.timestamp - audioShift < time) {
        const { data, type, timestamp, duration } = packet;
        await audioSource.add(new M.EncodedPacket(data, type, timestamp - audioShift, duration), { decoderConfig });
        packet = (await packets.next()).value;
      }
    };

    let lastYield = performance.now();
    for (let i = from; i < to; i++) {
      if (job.cancelled) return null;
      const time = (i - from) / FPS;
      await addAudioUntil(time + 1 / FPS);
      renderer.draw(i);
      await videoSource.add(time, 1 / FPS);
      if (performance.now() - lastYield > 30) {
        onProgress(i);
        await yieldToPage();
        lastYield = performance.now();
      }
    }
    await output.finalize();
    return job.cancelled ? null : new Blob([output.target.buffer], { type: "video/mp4" });
  } finally {
    if (output.state !== "finalized") await output.cancel().catch(console.error);
    input.dispose();
  }
}

function describeVideo() {
  if (!clip) return; // The page itself says it for the whole clip.
  const { from, to } = partRange();
  ui.exportNote.textContent = `MP4 со звуком, ${WIDTH}×${HEIGHT}, ${formatTime((to - from) / FPS)}. Картинки остаются на вашем устройстве.`;
}

function discardResult() {
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = null;
  ui.download.hidden = true;
  ui.create.hidden = false;
  describeVideo();
  ui.exportNote.classList.remove("error");
}

function setExporting(active) {
  ui.settings.disabled = ui.part.disabled = active;
  ui.play.disabled = ui.seek.disabled = active;
  ui.progressBox.hidden = !active;
  ui.create.hidden = active;
}

async function createVideo() {
  if (exportJob) return;
  audio.pause();
  discardResult();
  const job = (exportJob = { cancelled: false, ...partRange() });
  const returnTo = currentFrame;
  setExporting(true);
  ui.progress.value = 0;
  ui.progressText.textContent = "Готовим видео…";
  ui.exportNote.textContent = "Не закрывайте вкладку, пока видео создаётся.";
  ui.cancel.focus();

  const started = performance.now();
  let lastUpdate = 0;
  let blob = null;
  let failure = null;
  try {
    blob = await renderVideo(job, (frame) => {
      const now = performance.now();
      if (job.cancelled || now - lastUpdate < 500) return;
      lastUpdate = now;
      const done = (frame + 1 - job.from) / (job.to - job.from);
      const left = Math.ceil(((now - started) / 1000) * (1 - done) / done);
      ui.progress.value = done;
      ui.progressText.textContent = `${Math.floor(done * 100)} %` +
        (now - started > 3000 ? `, осталось ${formatTime(left)}` : "");
      showFrame(frame);
    });
  } catch (error) {
    console.error(error);
    failure = error;
  }

  exportJob = null;
  setExporting(false);
  showFrame(returnTo);
  if (blob) {
    downloadUrl = URL.createObjectURL(blob);
    ui.download.href = downloadUrl;
    ui.download.textContent = `Скачать видео, ${Math.max(1, Math.round(blob.size / 1e6))} МБ`;
    ui.download.hidden = false;
    ui.create.hidden = true;
    ui.exportNote.textContent = "Видео готово. Если поменять настройки, его нужно будет создать заново.";
    ui.download.focus();
    return;
  }
  discardResult();
  if (failure) {
    ui.exportNote.classList.add("error");
    ui.exportNote.textContent = failure.unsupported
      ? "Этот браузер не умеет создавать видео. Откройте сайт в свежей версии Chrome, Edge или Safari."
      : "Не удалось создать видео. Закройте лишние вкладки, чтобы освободить память, и попробуйте ещё раз.";
  }
  ui.create.focus();
}

ui.create.addEventListener("click", createVideo);
ui.cancel.addEventListener("click", () => {
  if (!exportJob) return;
  exportJob.cancelled = true;
  ui.progressText.textContent = "Отменяем…";
});
ui.retryLoad.addEventListener("click", loadClip);
window.addEventListener("beforeunload", (event) => { if (exportJob) event.preventDefault(); });

pixelsChanged();
loadClip();
