export const maxBytes = 10 * 1024 * 1024;
export const formats = ["image/png", "image/jpeg", "image/webp"];
export type Point = { x: number; y: number };
export type Region = Point & { width: number; height: number };

export function point(
  clientX: number,
  clientY: number,
  bounds: DOMRect,
  image: HTMLImageElement,
): Point {
  const scale = (offset: number, size: number, pixels: number) =>
    Math.round(Math.max(0, Math.min(1, offset / size)) * pixels);
  return {
    x: scale(clientX - bounds.left, bounds.width, image.naturalWidth),
    y: scale(clientY - bounds.top, bounds.height, image.naturalHeight),
  };
}

export function region(a: Point, b: Point): Region | null {
  const width = Math.abs(b.x - a.x),
    height = Math.abs(b.y - a.y);
  return width && height
    ? { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width, height }
    : null;
}

export async function readScreenshot(file: File) {
  if (!formats.includes(file.type) || file.size > maxBytes)
    throw new Error("invalid-image");
  const image = new Image();
  image.src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  await image.decode();
  if (
    !image.naturalWidth ||
    !image.naturalHeight ||
    image.naturalWidth * image.naturalHeight > 16000000
  )
    throw new Error("invalid-size");
  return image;
}

export function crop(image: HTMLImageElement, box: Region) {
  const canvas = document.createElement("canvas");
  canvas.width = box.width;
  canvas.height = box.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas-unavailable");
  ctx.drawImage(
    image,
    box.x,
    box.y,
    box.width,
    box.height,
    0,
    0,
    box.width,
    box.height,
  );
  const data = canvas.toDataURL("image/png").split(",")[1];
  if (!data) throw new Error("invalid-export");
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if ((data.length * 3) / 4 - padding > maxBytes)
    throw new Error("invalid-export");
  return data;
}
