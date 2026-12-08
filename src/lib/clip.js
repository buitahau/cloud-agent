// src/lib/clip.js
/** First `max` bytes of the UTF-8 text, never ending in half a character. */
export const clipBytes = (text, max) => new TextDecoder().decode(Buffer.from(text).subarray(0, max), { stream: true });
