import { zipBlob, type ZipFile } from "@/lib/zipBlob";
import { printSize } from "./PhotoPrint";

/** The print's paper: the same white as `--paper` in PhotoPrint.module.css (keep the two together). */
const PAPER = "#f5f2ea";
const JPEG_QUALITY = 0.95;

/** A small tile of paper fibre: near-white grey noise, multiplied into the paper like the CSS texture. */
function fibreTile(): HTMLCanvasElement {
  const size = 128;
  const tile = document.createElement("canvas");
  tile.width = tile.height = size;
  const ctx = tile.getContext("2d")!;
  const data = ctx.createImageData(size, size);
  for (let i = 0; i < data.data.length; i += 4) {
    const v = 255 - Math.round(Math.random() * Math.random() * 26);
    data.data[i] = v;
    data.data[i + 1] = v - 1;
    data.data[i + 2] = v - 3;
    data.data[i + 3] = 255;
  }
  ctx.putImageData(data, 0, 0);
  return tile;
}

/**
 * The photo as a print, for «Скачать»: the full-size picture in its white paper border (the same share of the short
 * side as on the page), with the paper's fibre and the hairline where the picture meets it. Front only.
 */
export async function framedPhoto(src: string): Promise<Blob> {
  const img = new Image();
  img.src = src;
  await img.decode();
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const { width, height, border } = printSize(w, h);

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, width, height);
  ctx.globalCompositeOperation = "multiply";
  ctx.fillStyle = ctx.createPattern(fibreTile(), "repeat")!;
  ctx.fillRect(0, 0, width, height);
  ctx.globalCompositeOperation = "source-over";
  ctx.drawImage(img, border, border, w, h);
  // The emulsion's edge.
  ctx.strokeStyle = "rgb(0 0 0 / 0.3)";
  ctx.lineWidth = 1;
  ctx.strokeRect(border + 0.5, border + 0.5, w - 1, h - 1);

  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("toBlob failed"))), "image/jpeg", JPEG_QUALITY),
  );
}

/**
 * Several photos as prints (framedPhoto) in one zip, for «Скачать всё». One at a time, so only one full-size canvas
 * exists at once; `onProgress(done, total)` after each.
 */
export async function framedZip(
  photos: { src: string; name: string }[],
  mtime: Date,
  onProgress?: (done: number, total: number) => void,
): Promise<Blob> {
  const files: ZipFile[] = [];
  for (const p of photos) {
    files.push({ name: p.name, data: await framedPhoto(p.src), mtime });
    onProgress?.(files.length, photos.length);
  }
  return zipBlob(files);
}

/** Hands a file to the browser's download. */
export function saveFile(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
