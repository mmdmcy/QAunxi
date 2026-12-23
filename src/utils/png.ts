// A small PNG reader and writer on node:zlib, for screenshots: every colour
// type and bit depth the format allows, interlaced or not, read as 8-bit RGBA
// as pngjs read it: 16-bit samples rounded to 8 bits, a pixel of the tRNS
// colour transparent black.

import { crc32, deflateSync, inflateSync } from "node:zlib";

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel, rows top to bottom. */
  data: Buffer;
}

const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const channelsByColorType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// Adam7 passes: x start, y start, x step, y step.
const adam7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2]
] as const;

export function decodePng(buffer: Buffer): RgbaImage {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(signature)) throw new Error("Not a PNG file: bad signature");

  let header: { width: number; height: number; bitDepth: number; colorType: number; interlace: number } | undefined;
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  const compressed: Buffer[] = [];

  for (let offset = 8; offset < buffer.length;) {
    if (offset + 12 > buffer.length) throw new Error("PNG chunk is truncated");
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    const end = offset + 8 + length;
    if (end + 4 > buffer.length) throw new Error(`PNG chunk ${type} is truncated`);
    const body = buffer.subarray(offset + 8, end);
    if (crc32(buffer.subarray(offset + 4, end)) !== buffer.readUInt32BE(end)) throw new Error(`PNG chunk ${type} has a bad checksum`);
    offset = end + 4;

    if (type === "IHDR") {
      header = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        bitDepth: body[8]!,
        colorType: body[9]!,
        interlace: body[12]!
      };
    } else if (type === "PLTE") {
      palette = body;
    } else if (type === "tRNS") {
      transparency = body;
    } else if (type === "IDAT") {
      compressed.push(body);
    } else if (type === "IEND") {
      break;
    }
  }

  if (!header) throw new Error("PNG has no IHDR chunk");
  const { width, height, bitDepth, colorType, interlace } = header;
  const channels = channelsByColorType[colorType];
  if (!channels) throw new Error(`PNG colour type ${colorType} is not valid`);
  if (![1, 2, 4, 8, 16].includes(bitDepth)) throw new Error(`PNG bit depth ${bitDepth} is not valid`);
  if (colorType === 3 && !palette) throw new Error("Palette PNG has no PLTE chunk");

  const raw = inflateSync(Buffer.concat(compressed));
  const data = Buffer.alloc(width * height * 4);
  const bitsPerPixel = channels * bitDepth;
  const filterStep = Math.max(1, bitsPerPixel >> 3);
  const sampleMax = (1 << Math.min(bitDepth, 8)) - 1;
  let rawOffset = 0;

  const passes = interlace === 1 ? adam7 : [[0, 0, 1, 1] as const];
  for (const [startX, startY, stepX, stepY] of passes) {
    const passWidth = Math.ceil((width - startX) / stepX);
    const passHeight = Math.ceil((height - startY) / stepY);
    if (passWidth <= 0 || passHeight <= 0) continue;
    const rowBytes = Math.ceil((passWidth * bitsPerPixel) / 8);
    let previous = Buffer.alloc(rowBytes);

    for (let row = 0; row < passHeight; row += 1) {
      if (rawOffset + 1 + rowBytes > raw.length) throw new Error("PNG image data is truncated");
      const filter = raw[rawOffset]!;
      const line = Buffer.from(raw.subarray(rawOffset + 1, rawOffset + 1 + rowBytes));
      rawOffset += 1 + rowBytes;
      unfilter(filter, line, previous, filterStep);
      previous = line;

      const y = startY + row * stepY;
      for (let column = 0; column < passWidth; column += 1) {
        const target = (y * width + startX + column * stepX) * 4;
        const sample = (channel: number): number => readSample(line, column * channels + channel, bitDepth);
        let r: number;
        let g: number;
        let b: number;
        let a = 255;
        if (colorType === 3) {
          const index = sample(0);
          r = palette![index * 3] ?? 0;
          g = palette![index * 3 + 1] ?? 0;
          b = palette![index * 3 + 2] ?? 0;
          if (transparency && index < transparency.length) a = transparency[index]!;
        } else {
          const scale = (value: number): number => (bitDepth < 8 ? Math.round((value * 255) / sampleMax) : value);
          if (colorType === 0 || colorType === 4) {
            r = g = b = scale(sample(0));
            if (colorType === 4) a = sample(1);
            else if (transparency && transparency.length >= 2 && fullSample(line, column, 0, channels, bitDepth) === transparency.readUInt16BE(0)) r = g = b = a = 0;
          } else {
            r = sample(0);
            g = sample(1);
            b = sample(2);
            if (colorType === 6) a = sample(3);
            else if (
              transparency &&
              transparency.length >= 6 &&
              fullSample(line, column, 0, channels, bitDepth) === transparency.readUInt16BE(0) &&
              fullSample(line, column, 1, channels, bitDepth) === transparency.readUInt16BE(2) &&
              fullSample(line, column, 2, channels, bitDepth) === transparency.readUInt16BE(4)
            ) r = g = b = a = 0;
          }
        }
        data[target] = r;
        data[target + 1] = g;
        data[target + 2] = b;
        data[target + 3] = a;
      }
    }
  }

  return { width, height, data };
}

/** Writes 8-bit RGBA, no interlace, every row with filter 0. */
export function encodePng(image: RgbaImage): Buffer {
  const { width, height, data } = image;
  if (data.length !== width * height * 4) throw new Error("RGBA data does not match the image size");
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y += 1) {
    data.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  body.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
  return out;
}

function unfilter(filter: number, line: Buffer, previous: Buffer, step: number): void {
  for (let i = 0; i < line.length; i += 1) {
    const left = i >= step ? line[i - step]! : 0;
    const up = previous[i]!;
    const upLeft = i >= step ? previous[i - step]! : 0;
    let add: number;
    if (filter === 0) return;
    else if (filter === 1) add = left;
    else if (filter === 2) add = up;
    else if (filter === 3) add = (left + up) >> 1;
    else if (filter === 4) add = paeth(left, up, upLeft);
    else throw new Error(`PNG filter type ${filter} is not valid`);
    line[i] = (line[i]! + add) & 0xff;
  }
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toUpLeft = Math.abs(estimate - upLeft);
  if (toLeft <= toUp && toLeft <= toUpLeft) return left;
  return toUp <= toUpLeft ? up : upLeft;
}

/** One sample as 8 bits: packed samples as they are, 16-bit ones rounded. */
function readSample(line: Buffer, index: number, bitDepth: number): number {
  if (bitDepth === 8) return line[index]!;
  if (bitDepth === 16) return Math.round(line.readUInt16BE(index * 2) / 257);
  const bit = index * bitDepth;
  return (line[bit >> 3]! >> (8 - bitDepth - (bit & 7))) & ((1 << bitDepth) - 1);
}

/** One sample at full depth, to compare with a tRNS colour. */
function fullSample(line: Buffer, column: number, channel: number, channels: number, bitDepth: number): number {
  const index = column * channels + channel;
  return bitDepth === 16 ? line.readUInt16BE(index * 2) : readSample(line, index, bitDepth);
}
