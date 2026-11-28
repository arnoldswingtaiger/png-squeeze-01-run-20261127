// png-squeeze-01-run-20261127: a lossless PNG re-encoder for 1280x720 RGBA
// screenshots. For every input image it decodes the stored PNG, then searches
// a small space of exact representations - palette / grey / grey+alpha /
// RGB / RGBA, with a transparent-colour key where one exists - and a space of
// per-row PNG filters (fixed, minimum-sum, fewest-pairs and per-row deflate
// cost), screens each candidate by actually compressing it with zlib, and
// writes the winner with the best of several zlib settings. Everything is
// deterministic: fixed iteration orders, fixed tie-breaks, no clock, no
// randomness, no network, no files outside /bot, /input and /output.
//
// Usage (local): MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out
//   node main.ts
// In the harness: node /bot/main.ts reads /input/<id>/image.png and writes
// /output/<id>/image.png for every id.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

// ---------------------------------------------------------------------------
// PNG container: CRC-32, chunk assembly, decoding.
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, from: number, to: number): number {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

/** Assemble a PNG from [type, data] chunks: signature, lengths, CRCs. */
function assemblePng(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = PNG_SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(asciiBytes(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrData(width: number, height: number, colourType: number): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  data[10] = 0; // compression
  data[11] = 0; // filter method
  data[12] = 0; // no interlace
  return data;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

/** Decode a PNG file's bytes into RGBA samples (4 bytes per pixel). */
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('not a PNG file');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = PNG_SIGNATURE.length;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (at + 12 + len > bytes.length) throw new Error('truncated ' + type + ' chunk');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(type + ' chunk fails its CRC');
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || idatParts.length === 0 || !(colourType in CHANNELS)) {
    throw new Error('incomplete PNG');
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts));
  const expected = height * (stride + 1);
  if (raw.length !== expected) throw new Error('inflated data is the wrong size');

  // Unfilter row by row, in place into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const above = dst - stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? samples[dst + i - bpp] : 0;
      const up = y > 0 ? samples[above + i] : 0;
      const upLeft = y > 0 && i >= bpp ? samples[above + i - bpp] : 0;
      let predict = 0;
      if (filter === 1) predict = left;
      else if (filter === 2) predict = up;
      else if (filter === 3) predict = (left + up) >> 1;
      else if (filter === 4) predict = paethPredictor(left, up, upLeft);
      else if (filter !== 0) throw new Error('bad filter type ' + filter);
      samples[dst + i] = (raw[src + i] + predict) & 0xff;
    }
  }

  // Expand whatever colour type to RGBA.
  const count = width * height;
  const rgba = new Uint8Array(count * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key =
      trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < count; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < count; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < count; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Colour type 3: palette.
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < count; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis.
// ---------------------------------------------------------------------------

interface ColourEntry {
  word: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: ColourEntry[] | null; // null when more than 256 distinct colours
  transparentKey: number | null; // RGB (or grey) value keyable by tRNS, else null
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let tooMany = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!tooMany) {
      // Pack the four bytes into one number key (little-endian word order is
      // irrelevant as long as it is consistent and injective).
      const word = rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24);
      const seen = counts.get(word);
      if (seen === undefined) {
        if (counts.size >= 256) tooMany = true;
        else counts.set(word, 1);
      } else {
        counts.set(word, seen + 1);
      }
    }
  }
  let colours: ColourEntry[] | null = null;
  if (!tooMany) {
    colours = [];
    for (const [word, count] of counts) {
      colours.push({
        word,
        r: word & 0xff,
        g: (word >>> 8) & 0xff,
        b: (word >>> 16) & 0xff,
        a: (word >>> 24) & 0xff,
        count,
      });
    }
  }

  // A single fully-transparent value that no opaque pixel shares can be
  // carried by tRNS instead of an alpha channel.
  let transparentKey: number | null = null;
  if (!opaque) {
    let key = -1;
    let usable = true;
    for (let d = 0; d < rgba.length; d += 4) {
      const a = rgba[d + 3];
      if (a === 255) continue;
      if (a !== 0) {
        usable = false;
        break;
      }
      const value = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (key === -1) key = value;
      else if (key !== value) {
        usable = false;
        break;
      }
    }
    if (usable && key !== -1) {
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d + 3] !== 255) continue;
        const value = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
        if (value === key) {
          usable = false;
          break;
        }
      }
      if (usable) transparentKey = key;
    }
  }
  return { opaque, grey, colours, transparentKey };
}

// ---------------------------------------------------------------------------
// Candidate representations (forms).
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

/** Extra file bytes a form's PLTE/tRNS chunks add (12 bytes of framing each). */
function formOverhead(form: Form): number {
  let bytes = 0;
  if (form.plte !== null) bytes += 12 + form.plte.length;
  if (form.trns !== null) bytes += 12 + form.trns.length;
  return bytes;
}

function luminance(c: ColourEntry): number {
  return 299 * c.r + 587 * c.g + 114 * c.b;
}

/** Palette form: transparent entries first, then by count or by luminance. */
function paletteForm(rgba: Uint8Array, colours: ColourEntry[], order: 'count' | 'luminance'): Form {
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') {
      const d = luminance(x) - luminance(y);
      if (d !== 0) return d;
    } else {
      const d = y.count - x.count;
      if (d !== 0) return d;
    }
    return x.word - y.word;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0
      ? null
      : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24);
    indices[i] = index.get(word) as number;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** The channel samples of an image in colour type ct (0, 2, 4 or 6). */
function channelSamples(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function channelForm(rgba: Uint8Array, info: Analysis): Form {
  const { opaque, grey, transparentKey } = info;
  let colourType: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    colourType = opaque || transparentKey !== null ? 0 : 4;
    if (transparentKey !== null) trns = Uint8Array.of(0, transparentKey);
  } else {
    colourType = opaque || transparentKey !== null ? 2 : 6;
    if (transparentKey !== null) {
      trns = Uint8Array.of(
        0,
        (transparentKey >>> 16) & 0xff,
        0,
        (transparentKey >>> 8) & 0xff,
        0,
        transparentKey & 0xff,
      );
    }
  }
  const bpp = CHANNELS[colourType];
  return { colourType, bpp, samples: channelSamples(rgba, colourType), plte: null, trns };
}

/** Every exact form worth trying for this image. */
function candidateForms(rgba: Uint8Array, info: Analysis): Form[] {
  const forms: Form[] = [];
  if (info.colours !== null) {
    forms.push(paletteForm(rgba, info.colours, 'count'));
    forms.push(paletteForm(rgba, info.colours, 'luminance'));
    // A grey image with few colours may still compress better as grey
    // samples than as palette indices, so try that form too.
    if (info.grey) forms.push(channelForm(rgba, info));
  } else {
    forms.push(channelForm(rgba, info));
  }
  return forms;
}

// ---------------------------------------------------------------------------
// Row filtering.
// ---------------------------------------------------------------------------

/** Filter one row into out (stride bytes), given the row above (or null). */
function filterRowInto(
  type: number,
  cur: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  out: Uint8Array,
): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  for (let i = 0; i < n; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    const upLeft = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    let predict = 0;
    if (type === 1) predict = left;
    else if (type === 2) predict = up;
    else if (type === 3) predict = (left + up) >> 1;
    else predict = paethPredictor(left, up, upLeft);
    out[i] = (cur[i] - predict) & 0xff;
  }
}

/** Sum of |signed byte| over a filtered row: the PNG spec's filter heuristic. */
function signedAbsSum(row: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

/** Distinct adjacent byte pairs in a filtered row (lower compresses better). */
function distinctPairs(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let count = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      count++;
    }
  }
  return count;
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/** How many bytes of filtered output brute force looks back over as context. */
const BRUTE_CONTEXT = 32768;

/**
 * Filter every row of `samples` by `choice` into a fresh buffer:
 * a fixed filter (0-4) for all rows, or per-row 'minsum', 'pairs' or
 * 'brute' (each row's filter is the one whose bytes compress smallest at
 * zlib level 4 given the 32 KiB written just before it).
 */
function filterImage(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRowInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const contextFrom = Math.max(0, at - BRUTE_CONTEXT);
    const before = raw.subarray(contextFrom, at);
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t]);
      let cost: number;
      if (choice === 'minsum') cost = signedAbsSum(trials[t]);
      else if (choice === 'pairs') cost = distinctPairs(trials[t], seen, ++stamp);
      else {
        const trial = new Uint8Array(stride + 1);
        trial[0] = t;
        trial.set(trials[t], 1);
        cost = deflateSync(trial, {
          level: 4,
          memLevel: 9,
          dictionary: before.length === 0 ? undefined : before,
        }).length;
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestType = t;
      }
    }
    raw[at] = bestType;
    raw.set(trials[bestType], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Screening and final encoding.
// ---------------------------------------------------------------------------

/** zlib level used to screen candidates (fast, ranks like the final level). */
const SCREEN_LEVEL = 6;

/** Filter choices screened for each form. */
const FORM_CHOICES: FilterChoice[] = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];

/** Final zlib settings tried on the winning filtered data; smallest wins. */
const FINAL_SETTINGS = [
  { level: 9, memLevel: 9 },
  { level: 9, memLevel: 8 },
  { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: zlibConstants.Z_RLE },
  { level: 9, memLevel: 9, strategy: zlibConstants.Z_HUFFMAN_ONLY },
  { level: 8, memLevel: 9 },
  { level: 7, memLevel: 9 },
] as const;

interface Winner {
  form: Form;
  idat: Uint8Array;
  bytes: number;
}

/** Compress one image as tightly as this program can, losslessly. */
function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const info = analyse(rgba);
  const forms = candidateForms(rgba, info);
  let winner: Winner | null = null;
  for (const form of forms) {
    const overhead = formOverhead(form);
    for (const choice of FORM_CHOICES) {
      const filtered = filterImage(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(filtered, { level: SCREEN_LEVEL, memLevel: 8 });
      const bytes = zlib.length + overhead;
      if (winner === null || bytes < winner.bytes) {
        winner = { form, idat: new Uint8Array(zlib), bytes };
        // Keep the winning filtered data around for the final re-encode.
        (winner as Winner & { filtered?: Uint8Array }).filtered = filtered;
      }
    }
  }
  if (winner === null) throw new Error('no form produced');
  const filtered = (winner as Winner & { filtered?: Uint8Array }).filtered as Uint8Array;

  // Re-encode the winning filtered data under several zlib settings.
  let bestIdat: Uint8Array = winner.idat;
  let bestBytes = winner.bytes;
  for (const settings of FINAL_SETTINGS) {
    const zlib = deflateSync(filtered, settings);
    const bytes = zlib.length + formOverhead(winner.form);
    if (bytes < bestBytes) {
      bestBytes = bytes;
      bestIdat = new Uint8Array(zlib);
    }
  }

  const chunks: Array<[string, Uint8Array]> = [
    ['IHDR', ihdrData(width, height, winner.form.colourType)],
  ];
  if (winner.form.plte !== null) chunks.push(['PLTE', winner.form.plte]);
  if (winner.form.trns !== null) chunks.push(['tRNS', winner.form.trns]);
  chunks.push(['IDAT', bestIdat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return assemblePng(chunks);
}

// ---------------------------------------------------------------------------
// Driver: /input/<id>/image.png -> /output/<id>/image.png.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const out = squeeze(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
