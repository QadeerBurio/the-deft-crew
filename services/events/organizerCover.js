// services/events/organizerCover.js
// Event Creator Portal (Phase 1): an organizer's cover image. The server checks the file (JPEG, PNG or WebP by its own
// bytes, at most 5 MB) and uploads it to Cloudinary with the project's API key (a signed upload) into the workspace's
// own folder, TDC_EventCovers/ws_<workspace id>. Never the admin web's unsigned preset. A draft only accepts a cover
// from its own workspace's folder (organizerContent.isOwnCover).
//   looksLikeImage(buffer, mime)   the file's first bytes match its type
//   upload(buffer, workspaceId)    { url, publicId }; throws CoverError (503 when Cloudinary isn't configured)
const { coverFolder } = require("./organizerContent");

const MAX_BYTES = 5 * 1024 * 1024;
const MIME = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
class CoverError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

function looksLikeImage(buf, mime) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (mime === "image/jpeg") return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === "image/png") return buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === "image/webp") return buf.slice(0, 4).toString("latin1") === "RIFF" && buf.slice(8, 12).toString("latin1") === "WEBP";
  return false;
}

async function upload(buffer, workspaceId) {
  const { cloudinary, hasCloudinary } = require("../../config/cloudinary");
  if (!hasCloudinary) throw new CoverError(503, "UPLOADS_UNAVAILABLE", "Image uploads aren't available right now. Try again later.");
  const result = await new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({
      folder: coverFolder(workspaceId),
      resource_type: "image",
      allowed_formats: ["jpg", "png", "webp"],
      transformation: [{ width: 1600, height: 1600, crop: "limit", quality: "auto" }],
      overwrite: false,
      unique_filename: true,
    }, (err, res) => (err ? reject(err) : resolve(res)));
    stream.end(buffer);
  });
  return { url: result.secure_url, publicId: result.public_id };
}

module.exports = { MAX_BYTES, MIME, CoverError, looksLikeImage, upload };
