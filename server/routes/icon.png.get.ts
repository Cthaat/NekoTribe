import { defineEventHandler, setResponseHeader } from 'h3';
import sharp from 'sharp';

// The public icon never depends on a post attachment or a user's avatar.
const mark = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 128 128">
  <rect width="128" height="128" rx="30" fill="#16394a"/>
  <path d="M22 56 24 22 50 37Q64 34 78 37L104 22 106 56Q116 106 64 106T22 56Z" fill="#81ead0"/>
  <path d="M26 29 30 48 43 39M102 29 98 48 85 39" fill="#16394a"/>
  <path d="M43 64v7m42-7v7M54 81q5 8 10 0 5 8 10 0" fill="none" stroke="#16394a" stroke-width="6" stroke-linecap="round"/>
</svg>`;
let image: Promise<Buffer> | undefined;

export default defineEventHandler(async event => {
  setResponseHeader(event, 'Content-Type', 'image/png');
  setResponseHeader(event, 'Cache-Control', 'public, max-age=86400');
  image ??= sharp(Buffer.from(mark)).png().toBuffer().catch(error => {
    image = undefined;
    throw error;
  });
  return await image;
});
