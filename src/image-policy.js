import sharp from 'sharp';
import { AppError } from './http-errors.js';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_SIDE = 2048;
export const MAX_IMAGE_JSON_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4096;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const invalidImage = () => new AppError('INVALID_IMAGE', 'Seleccioná una imagen JPEG o PNG válida, de hasta 2 MB y 2048 píxeles por lado.', 400);

export async function validateImage(input) {
  if (typeof input !== 'string' || input.length > MAX_IMAGE_JSON_BYTES) throw invalidImage();
  const match = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(input);
  if (!match || match[2].length % 4 !== 0) throw invalidImage();
  const [, format, encoded] = match;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== encoded) throw invalidImage();
  const png = bytes.subarray(0, 8).equals(PNG_MAGIC);
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if ((format === 'png' && !png) || (format === 'jpeg' && !jpeg)) throw invalidImage();
  try {
    const source = sharp(bytes, { autoOrient: true, failOn: 'warning', limitInputPixels: MAX_SIDE ** 2, limitInputChannels: 4, ignoreIcc: true });
    const details = await source.metadata();
    if (details.format !== format || !details.width || !details.height ||
        details.width > MAX_SIDE || details.height > MAX_SIDE || (details.pages ?? 1) !== 1) throw invalidImage();
    // Decode the pixels, strip file metadata (including GPS/EXIF) and send only a normalized still.
    const normalized = await source.flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer();
    if (normalized.length > MAX_IMAGE_BYTES) throw invalidImage();
    return { buffer: normalized, mimeType: 'image/jpeg', extension: 'jpg' };
  } catch {
    throw invalidImage();
  }
}
