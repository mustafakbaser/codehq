// Renders every raster icon from the SVG sources: `node public/generate-icons.js`.
import fs from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

const publicDirectory = import.meta.dirname;
const read = (name) => fs.readFile(path.join(publicDirectory, name));
const render = (svg, size, name) => sharp(svg, { density: 72 * (size / 32) })
  .resize(size, size)
  .png()
  .toFile(path.join(publicDirectory, name));

const logo = await read('logo.svg');
for (const size of [32, 64, 128, 256, 512]) {
  await render(logo, size, `logo-${size}.png`);
}
await render(await read('favicon.svg'), 32, 'favicon.png');

const icon = await read('icons/icon-template.svg');
for (const size of [72, 96, 128, 144, 152, 192, 384, 512]) {
  await render(icon, size, `icons/icon-${size}x${size}.png`);
  await fs.writeFile(path.join(publicDirectory, `icons/icon-${size}x${size}.svg`), icon);
}
