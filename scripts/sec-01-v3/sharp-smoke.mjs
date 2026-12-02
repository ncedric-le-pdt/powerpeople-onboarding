// Exercises the exact sharp operations the application uses, on this machine.
// Run from a directory whose node_modules contains sharp. Writes nothing outside
// memory; exits 1 on the first failure.
import { createRequire } from "node:module";
import { arch, platform } from "node:os";
const sharp = createRequire(`${process.cwd()}/`)("sharp");

const fail = (message) => {
  console.error(`FAIL ${message}`);
  process.exit(1);
};
const flat = (width, height) => sharp({ create: { width, height, channels: 3, background: "#8899aa" } });

console.log(`node ${process.version} ${platform()}/${arch()} sharp libvips ${sharp.versions.vips}`);

const jpeg = await flat(1200, 900).withMetadata({ orientation: 6 }).jpeg({ quality: 85 }).toBuffer();
const normalized = await sharp(jpeg, { limitInputPixels: 50_000_000 })
  .rotate()
  .resize({ width: 2400, height: 2400, fit: "inside", withoutEnlargement: true })
  .flatten({ background: "#ffffff" })
  .toColourspace("srgb")
  .jpeg({ quality: 85, chromaSubsampling: "4:4:4", mozjpeg: true })
  .toBuffer();
const meta = await sharp(normalized).metadata();
if (meta.format !== "jpeg" || meta.width !== 900 || meta.height !== 1200) fail("rotate/resize/mozjpeg output unexpected");

const png = await flat(800, 600).png({ progressive: true }).toBuffer();
if ((await sharp(png).metadata()).format !== "png") fail("png round trip");

// The pixel limit must refuse before decoding.
const big = await flat(8000, 8000).png().toBuffer(); // 64 MP
let refused = false;
try {
  await sharp(big, { limitInputPixels: 50_000_000 }).resize(100).toBuffer();
} catch {
  refused = true;
}
if (!refused) fail("limitInputPixels did not refuse a 64 MP image");

// Worst accepted case: 50 MP interlaced PNG, four at once.
const worst = await flat(10000, 5000).png({ progressive: true }).toBuffer();
let peak = 0;
const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
await Promise.all(
  Array.from({ length: 4 }, () =>
    sharp(worst, { limitInputPixels: 50_000_000 }).rotate().resize({ width: 2400, height: 2400, fit: "inside" }).jpeg().toBuffer(),
  ),
);
clearInterval(sampler);
console.log(`peak RSS, 4 parallel 50 MP interlaced PNG: ${Math.round(peak / 1e6)} MB`);
console.log("OK");
