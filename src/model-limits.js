// What the model API accepts for photos, and what we allow ourselves per message. One place, so media.js,
// agent.js and brain.js agree.
//
// Where the numbers come from (the vision guide and the errors page of the API docs, read 2026-12-15, for the
// first-party API, which is the one src/brain.js calls with an API key):
//  - "The maximum size per image is 10 MB (base64-encoded) on the first-party API" (5 MB on Amazon Bedrock, which we
//    do not use). We read 10 MB as decimal, the stricter of the two readings.
//  - "The maximum dimensions for each image are 8000x8000 px" (larger images are rejected, not shrunk).
//  - The request as a whole: "Messages API: 128 MB" (413 request_too_large above it).
//  - Above 20 images in one request a stricter pixel limit applies to every image: we never send more than 6.
// Our own caps are below the API's: 6 photos per message, and 40 MB of base64 for all of them together (30 MB of
// photo files). That keeps the upload of one request short enough for the model's 10 second budget and leaves
// the 128 MB request limit far away. It is not a limit of the API.

export const MAX_PHOTOS_PER_MESSAGE = 6;
export const MAX_IMAGE_B64 = 10_000_000; // one image, base64 characters
export const MAX_IMAGE_SIDE = 8000; // px, width or height
export const MAX_IMAGES_B64_TOTAL = 40_000_000; // all images of one request, base64 characters

/** Base64 length of `bytes` bytes. */
export const b64Size = (bytes) => Math.ceil(bytes / 3) * 4;
