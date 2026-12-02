// Renders every raster icon from the SVG sources in public/: `npm run icons`.
import fs from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

const publicDirectory = path.join(import.meta.dirname, '..', 'public');

const OUTPUTS = [
  ...[32, 64, 128, 256, 512].map((size) => ['logo.svg', size, `logo-${size}.png`]),
  ['favicon.svg', 32, 'favicon.png'],
  ...[192, 512].map((size) => ['logo.svg', size, `icons/icon-${size}x${size}.png`]),
  ...[192, 512].map((size) => ['icons/icon-maskable.svg', size, `icons/icon-maskable-${size}x${size}.png`]),
  // iOS rounds the corners itself and shows transparency as black.
  ['icons/icon-maskable.svg', 180, 'icons/apple-touch-icon.png'],
  ['icons/badge.svg', 96, 'icons/badge-96x96.png'],
];

for (const [source, size, output] of OUTPUTS) {
  const svg = await fs.readFile(path.join(publicDirectory, source));
  const { width = size } = await sharp(svg).metadata();
  // Drawn at the output size rather than enlarged from the SVG's own.
  await sharp(svg, { density: (72 * size) / width })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toFile(path.join(publicDirectory, output));
}
