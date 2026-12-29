import { createRequire } from 'node:module';

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
/** A PNG of at most 512x512 and 1 MiB: what the shrinking step would leave as it is. */
const smallPng = data => data.length >= 24 && data.length <= 1048576 && data.subarray(0, 8).equals(PNG) && data.subarray(12, 16).toString('ascii') === 'IHDR' && data.readUInt32BE(16) <= 512 && data.readUInt32BE(20) <= 512;

/** The longest side of a picture sent to be looked at. What the provider bills is pixels (deepseek-flash, its vision guide,
 * read 2026-12-29: it shrinks any picture to about 1300x1300 pixels, at most 1024 tokens, and with `detail: 'low'` to
 * 512x512, so a larger one needs `high`). The gateway charges the flat price of a call either way. */
export const PICTURE_SIDE = 1024;
/** A picture more than twice as long as wide (a phone's screenshot, a long chat) keeps as many pixels as the provider
 * takes instead: within PICTURE_SIDE its writing would be too small to read. */
const LONG = { ratio: 2, pixels: 1300 * 1300, side: 8000 };
/** A sticker, or a look the provider makes small itself. */
const SMALL_SIDE = 512;
/** The longest side a picture of this size is shrunk to. */
export function sideFor(width, height) {
  const ratio = Math.max(width, height) / Math.min(width, height);
  return ratio > LONG.ratio ? Math.min(LONG.side, Math.floor(Math.sqrt(LONG.pixels * ratio))) : PICTURE_SIDE;
}

/** Pictures for the vision provider: re-encoded by the image runtime (sharp) to a JPEG of at most `sideFor` its size
 * (`small`: 512x512), never enlarged, first frame only. -> { data, mime, detail } (`detail`: what to ask the provider
 * for). No runtime: fails, unless `allowRawSmallPng` (content.json, written only by the staging fixtures, never by the
 * production setup) lets a small PNG through as it is. */
export function createNormalizeImage({ sharpModule, allowRawSmallPng = false, load = createRequire(import.meta.url) }) {
  let sharp;
  return async (data, { small = false } = {}) => {
    const detail = small ? 'low' : 'high';
    try { sharp ||= load(sharpModule); }
    catch (error) { if (allowRawSmallPng === true && error?.code === 'MODULE_NOT_FOUND' && smallPng(data)) return { data, mime: 'image/png', detail }; throw error; }
    const options = { limitInputPixels: 40000000, animated: false, page: 0, pages: 1 };
    let side = SMALL_SIDE;
    if (!small) { const { width, height } = await sharp(data, options).metadata(); side = sideFor(width, height); }
    const image = await sharp(data, options).rotate().resize(side, side, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 85 }).toBuffer();
    return { data: image, mime: 'image/jpeg', detail };
  };
}
