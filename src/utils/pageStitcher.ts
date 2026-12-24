import type { BlurRegion, MangaPageItem } from '../types/manga';

function loadHtmlImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image for spread stitch: ${url}`));
    img.src = url;
  });
}

function remapBlurHalf(blur: BlurRegion, side: 'left' | 'right', idSuffix: string): BlurRegion {
  const offsetX = side === 'right' ? 0.5 : 0;
  return {
    ...blur,
    id: `${blur.id}-${idSuffix}`,
    x: Number((offsetX + blur.x * 0.5).toFixed(4)),
    w: Number((blur.w * 0.5).toFixed(4)),
    points: blur.points
      ? blur.points.map((pt) => ({
          x: Number((offsetX + pt.x * 0.5).toFixed(4)),
          y: pt.y,
        }))
      : undefined,
  };
}

/**
 * Combines two sequential manga scans into one side-by-side double-page spread.
 * Manga default is Right-to-Left (firstPage on the Right half, secondPage on the Left half).
 */
export async function stitchTwoPagesIntoWideSpread(
  firstPage: MangaPageItem,
  secondPage: MangaPageItem,
  rtlReadingOrder = true
): Promise<{
  blob: Blob;
  width: number;
  height: number;
  blurs: BlurRegion[];
  name: string;
  stitchedSourceNames: string[];
}> {
  const [imgA, imgB] = await Promise.all([
    loadHtmlImage(firstPage.url),
    loadHtmlImage(secondPage.url),
  ]);

  const rightImg = rtlReadingOrder ? imgA : imgB;
  const leftImg = rtlReadingOrder ? imgB : imgA;
  const rightSource = rtlReadingOrder ? firstPage : secondPage;
  const leftSource = rtlReadingOrder ? secondPage : firstPage;

  const targetH = Math.min(
    1800,
    Math.max(1080, rightImg.naturalHeight || rightSource.height, leftImg.naturalHeight || leftSource.height)
  );
  const leftW = Math.round((leftImg.naturalWidth / Math.max(1, leftImg.naturalHeight)) * targetH);
  const rightW = Math.round((rightImg.naturalWidth / Math.max(1, rightImg.naturalHeight)) * targetH);
  const totalW = Math.max(2, leftW + rightW);

  const canvas = document.createElement('canvas');
  canvas.width = totalW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Unable to create stitch canvas.');

  ctx.fillStyle = '#09090b';
  ctx.fillRect(0, 0, totalW, targetH);
  ctx.drawImage(leftImg, 0, 0, leftW, targetH);
  ctx.drawImage(rightImg, leftW, 0, rightW, targetH);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error('Failed to encode stitched spread image.'));
      },
      'image/webp',
      0.92
    );
  });

  canvas.width = 0;
  canvas.height = 0;

  const remappedBlurs: BlurRegion[] = [
    ...leftSource.blurs.map((b, i) => remapBlurHalf(b, 'left', `L${i}`)),
    ...rightSource.blurs.map((b, i) => remapBlurHalf(b, 'right', `R${i}`)),
  ];

  const baseA = firstPage.name.replace(/\.[^/.]+$/, '');
  const baseB = secondPage.name.replace(/\.[^/.]+$/, '');
  const shortB = baseB.match(/(p?\d+)$/i)?.[1] ?? baseB.slice(-10);

  return {
    blob,
    width: totalW,
    height: targetH,
    blurs: remappedBlurs,
    name: `${baseA} + ${shortB} (Spread).webp`,
    stitchedSourceNames: [firstPage.name, secondPage.name],
  };
}
