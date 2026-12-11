// img-fx always cover-crops the picture it reveals. The settled <img> uses the
// box's --image-fit, so that one blit is restamped or the picture jumps when
// the reveal ends.

export type ImageFit = "cover" | "contain";

type Hold = { boxes: HTMLElement[]; holders: number };

const holds = new Map<string, Hold>();

export function fittedRect(
  imageWidth: number,
  imageHeight: number,
  boxWidth: number,
  boxHeight: number,
  fit: ImageFit,
): { x: number; y: number; width: number; height: number } {
  const scale =
    fit === "cover"
      ? Math.max(boxWidth / imageWidth, boxHeight / imageHeight)
      : Math.min(boxWidth / imageWidth, boxHeight / imageHeight);
  const width = imageWidth * scale;
  const height = imageHeight * scale;
  return { x: (boxWidth - width) / 2, y: (boxHeight - height) / 2, width, height };
}

export function readImageFit(el: HTMLElement): ImageFit {
  const value = getComputedStyle(el).getPropertyValue("--image-fit").trim();
  return value === "cover" ? "cover" : "contain";
}

function urlKeys(url: string): string[] {
  const keys = new Set<string>([url]);
  if (typeof window !== "undefined") {
    try {
      keys.add(new URL(url, window.location.href).href);
    } catch {
      // The raw string is still a usable key.
    }
  }
  return [...keys];
}

/** Keep `url`'s reveal matched to `box` until the returned release runs. */
export function holdRevealFit(url: string, box: HTMLElement): () => void {
  const keys = urlKeys(url);
  for (const key of keys) {
    const row = holds.get(key) ?? { boxes: [], holders: 0 };
    row.boxes.push(box);
    row.holders += 1;
    holds.set(key, row);
  }
  return () => {
    for (const key of keys) {
      const current = holds.get(key);
      if (!current) continue;
      const index = current.boxes.lastIndexOf(box);
      if (index >= 0) current.boxes.splice(index, 1);
      current.holders -= 1;
      if (current.holders <= 0) holds.delete(key);
    }
  };
}

function holdFor(image: HTMLImageElement): Hold | null {
  return holds.get(image.currentSrc) ?? holds.get(image.src) ?? null;
}

function backdropOf(el: HTMLElement): string | null {
  let node: HTMLElement | null = el;
  while (node) {
    const bg = getComputedStyle(node).backgroundColor;
    const channels = bg.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/);
    if (channels) {
      const alpha = channels[4] == null ? 1 : channels[4].endsWith("%") ? Number(channels[4].slice(0, -1)) / 100 : Number(channels[4]);
      if (alpha > 0.99) return bg;
    }
    node = node.parentElement;
  }
  return null;
}

let installed = false;

export function installRevealFit(): void {
  if (installed || typeof CanvasRenderingContext2D === "undefined") return;
  installed = true;
  const original = CanvasRenderingContext2D.prototype.drawImage;
  function drawImage(this: CanvasRenderingContext2D, image: CanvasImageSource, ...args: number[]) {
    const boxWidth = args[6];
    const boxHeight = args[7];
    const hold =
      image instanceof HTMLImageElement &&
      args.length === 8 &&
      args[4] === 0 &&
      args[5] === 0 &&
      boxWidth === this.canvas.width &&
      boxHeight === this.canvas.height
        ? holdFor(image)
        : null;
    const box = hold?.boxes[hold.boxes.length - 1];
    const fit = box ? readImageFit(box) : null;
    const imageWidth = image instanceof HTMLImageElement ? image.naturalWidth || image.width : 0;
    const imageHeight = image instanceof HTMLImageElement ? image.naturalHeight || image.height : 0;
    if (box && fit && imageWidth > 0 && imageHeight > 0 && boxWidth > 0 && boxHeight > 0) {
      const fill = this.fillStyle;
      const composite = this.globalCompositeOperation;
      this.globalCompositeOperation = "source-over";
      const backdrop = backdropOf(box);
      if (backdrop) {
        this.fillStyle = backdrop;
        this.fillRect(0, 0, boxWidth, boxHeight);
      }
      const rect = fittedRect(imageWidth, imageHeight, boxWidth, boxHeight, fit);
      const paint = original as (image: CanvasImageSource, dx: number, dy: number, dw: number, dh: number) => void;
      paint.call(this, image, rect.x, rect.y, rect.width, rect.height);
      this.fillStyle = fill;
      this.globalCompositeOperation = composite;
      return;
    }
    original.apply(this, [image, ...args] as unknown as Parameters<typeof original>);
  }
  CanvasRenderingContext2D.prototype.drawImage = drawImage as typeof original;
}
