import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { measurePng } from "../evidence/visual.ts";
import { decodePng, encodePng, type RgbaImage } from "../utils/png.ts";

describe("measurePng", () => {
  it("flags a solid white screenshot as mostly blank", () => {
    const image = blankImage(80, 60);
    for (let index = 0; index < image.data.length; index += 4) {
      image.data[index] = 255;
      image.data[index + 1] = 255;
      image.data[index + 2] = 255;
      image.data[index + 3] = 255;
    }

    expect(measurePng(encodePng(image)).mostlyBlank).toBe(true);
  });

  it("does not flag sparse UI-like pixels as blank", () => {
    const image = blankImage(120, 80);
    for (let index = 0; index < image.data.length; index += 4) {
      image.data[index] = 247;
      image.data[index + 1] = 244;
      image.data[index + 2] = 238;
      image.data[index + 3] = 255;
    }

    for (let y = 20; y < 60; y += 1) {
      for (let x = 20; x < 100; x += 1) {
        const index = (y * image.width + x) * 4;
        image.data[index] = 255;
        image.data[index + 1] = 255;
        image.data[index + 2] = 255;
      }
    }

    for (let y = 30; y < 45; y += 2) {
      for (let x = 30; x < 90; x += 3) {
        const index = (y * image.width + x) * 4;
        image.data[index] = x % 255;
        image.data[index + 1] = y % 255;
        image.data[index + 2] = 80;
      }
    }

    expect(measurePng(encodePng(image)).mostlyBlank).toBe(false);
  });
});

describe("png", () => {
  it("reads back what it writes", () => {
    const image = blankImage(7, 5);
    for (let index = 0; index < image.data.length; index += 1) image.data[index] = (index * 37) % 256;
    const decoded = decodePng(encodePng(image));
    expect(decoded.width).toBe(7);
    expect(decoded.height).toBe(5);
    expect(decoded.data.equals(image.data)).toBe(true);
  });

  it("refuses a file that is not a PNG or has a damaged chunk", () => {
    expect(() => decodePng(Buffer.from("not a png"))).toThrow("bad signature");
    const png = encodePng(blankImage(2, 2));
    png[20] = png[20]! ^ 0xff;
    expect(() => decodePng(png)).toThrow("bad checksum");
  });
});

function blankImage(width: number, height: number): RgbaImage {
  return { width, height, data: Buffer.alloc(width * height * 4) };
}
