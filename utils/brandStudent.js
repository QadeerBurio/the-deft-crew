// What a brand may see about a student (feat/brand-privacy): first name and university, nothing else. Never the full
// name, e-mail, roll number, phone or photo. Used by every brand-facing reply (reward lookup and redemptions, offer
// claims and scans, promo codes, offer details); admins and the student themself are not affected.
const firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "Student";

/** the university name from a user (university populated, or the free-text universityName) */
function universityOf(user) {
  const u = user?.university;
  if (u && typeof u === "object" && typeof u.name === "string" && u.name.trim()) return u.name.trim();
  return String(user?.universityName || "").trim() || null;
}

/** { name: first name, university } or null */
function brandStudent(user) {
  if (!user) return null;
  return { name: firstName(user.name), university: universityOf(user) };
}

// populate()/select() for the user fields a brand reply needs: name for the first name, university for its name
const BRAND_STUDENT_SELECT = "name university universityName";
const brandStudentPopulate = (path) => ({ path, select: BRAND_STUDENT_SELECT, populate: { path: "university", select: "name" } });

module.exports = { firstName, universityOf, brandStudent, BRAND_STUDENT_SELECT, brandStudentPopulate };
