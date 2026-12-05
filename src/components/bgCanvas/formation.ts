/**
 * Helpers that build formation targets for Flock.setFormation().
 * Output is a flat [x0,y0,x1,y1,…] list in formation space:
 * origin = canvas centre, 1 = min(canvas width, canvas height).
 */

/** Sample ~`count` dots that fill `text`, scaled to `width` formation units wide. */
export function pointsFromText(text: string, count = 300, width = 1.1): Float32Array {
  const fontPx = 200;
  const font = `900 ${fontPx}px Verdana, sans-serif`;
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d", { willReadFrequently: true });
  if (!ctx) return new Float32Array(0);

  ctx.font = font;
  const w = Math.ceil(ctx.measureText(text).width) + 20;
  const h = Math.ceil(fontPx * 1.3);
  c.width = w;
  c.height = h;
  ctx.font = font;
  ctx.textBaseline = "middle";
  ctx.fillText(text, 10, h / 2);

  const data = ctx.getImageData(0, 0, w, h).data;
  let area = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 128) area++;
  if (area === 0) return new Float32Array(0);

  const st = Math.max(1, Math.sqrt(area / count));
  const out: number[] = [];
  const k = width / w;
  for (let y = st / 2; y < h; y += st) {
    for (let x = st / 2; x < w; x += st) {
      if (data[((y | 0) * w + (x | 0)) * 4 + 3] > 128) out.push((x - w / 2) * k, (y - h / 2) * k);
    }
  }
  return Float32Array.from(out);
}
