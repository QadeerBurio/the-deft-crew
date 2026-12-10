// services/jobsWeb/resumeCopy.js — the HTML of a tdc resume sent from the jobs site (models/JobApplicationResumeCopy.js):
// the same renderer, template, colours and fonts as the PDF the app sends (utils/resumeRender.js, as the public resume
// page draws it: services/publicResume.js), with the student's contact details (the employer gets them with any
// application), noindex, and a print button so the employer can save it as a PDF.
const render = require("../../utils/resumeRender");
const { fontCss } = require("../publicResume");

const HEAD = '<meta name="robots" content="noindex, nofollow">\n<meta name="referrer" content="no-referrer">\n<style>@media print { .tdc-print { display: none !important; } }</style>\n';
const BAR = '<div class="tdc-print" style="position:sticky;top:0;z-index:5;display:flex;justify-content:flex-end;gap:8px;padding:8px 12px;background:#111;"><button onclick="window.print()" style="font:600 14px -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Arial,sans-serif;background:#F9C349;color:#111;border:0;border-radius:10px;padding:8px 14px;cursor:pointer;">save as PDF / print</button></div>';

function html(resume) {
  const base = render.templateOf(resume.template);
  const library = render.LIBRARY.some((t) => t.id === base.id);
  const { look } = render.customise(base.look, resume.customStyles || {}, { library, resume });
  const css = fontCss(look, resume);
  const opts = css ? { fontCss: css } : {};
  const page = render.renderResumeHTML(resume, resume.template, resume.customStyles || {}, false, opts);
  return page.replace(/<head>\r?\n/, (m) => `${m}${HEAD}`).replace(/<body([^>]*)>/, (m) => `${m}${BAR}`);
}

module.exports = { html };
