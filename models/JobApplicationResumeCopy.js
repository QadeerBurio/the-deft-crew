// models/JobApplicationResumeCopy.js — "send my tdc resume" from the jobs site (feat/jobs-public-api). The app makes
// the PDF on the phone; a browser can't, so the server keeps a copy of the resume as it was when the student applied,
// drawn by the same renderer as the app's PDF (utils/resumeRender.js), and the application's resumeUrl points to it:
// GET /api/application-resume/<token> (a 32-byte random token, like the Cloudinary links employers open today).
// Deleted with the student's account (services/accountDeletion.js) and 2 years after the application (TTL).
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;
const schema = new mongoose.Schema({
  applicationId: { type: ObjectId, ref: "JobApplication", required: true, unique: true },
  userId: { type: ObjectId, ref: "User", required: true },
  resumeId: { type: ObjectId, ref: "Resume", required: true },
  token: { type: String, required: true, unique: true },
  html: { type: String, required: true },
  createdAt: { type: Date, default: () => new Date() },
  retainUntil: { type: Date, required: true },
});
schema.index({ userId: 1 });
schema.index({ retainUntil: 1 }, { expireAfterSeconds: 0 });
module.exports = mongoose.models.JobApplicationResumeCopy || mongoose.model("JobApplicationResumeCopy", schema);
