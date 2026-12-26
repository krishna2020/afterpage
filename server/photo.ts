import sharp from 'sharp';

// Upright JPEG, longest side 1500 px. Re-encoding also drops EXIF data such as location.
export const normalisePhoto = (input: Uint8Array) =>
  sharp(input).rotate().resize(1500, 1500, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();

export async function thumbnail(jpeg: Buffer) {
  const b = await sharp(jpeg).resize(200, 200, { fit: 'inside' }).jpeg({ quality: 70 }).toBuffer();
  return `data:image/jpeg;base64,${b.toString('base64')}`;
}
