// Renders the PWA icons from the brand mark. Run: node scripts/make-icons.mjs
import { mkdirSync } from "node:fs";
import sharp from "sharp";

const mark = (pad) => `
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <rect width="512" height="512" fill="#176B5B"/>
  <g transform="translate(${pad} ${pad}) scale(${(512 - pad * 2) / 32})">
    <path d="M8 10.5c2.6-.9 5.4-.6 8 1.1 2.6-1.7 5.4-2 8-1.1v10.8c-2.6-.9-5.4-.6-8 1.1-2.6-1.7-5.4-2-8-1.1V10.5Z" fill="none" stroke="#fff" stroke-width="1.7" stroke-linejoin="round"/>
    <path d="M16 11.6v10.8" stroke="#C58B3C" stroke-width="1.7" stroke-linecap="round"/>
  </g>
</svg>`;

mkdirSync("public/icons", { recursive: true });
const jobs = [
  ["icon-512.png", 512, 40], ["icon-192.png", 192, 40], ["apple-touch-icon.png", 180, 40], ["maskable-512.png", 512, 110],
];
for (const [file, size, pad] of jobs) {
  await sharp(Buffer.from(mark(pad))).resize(size, size).png().toFile(`public/icons/${file}`);
  console.log("wrote", file);
}
