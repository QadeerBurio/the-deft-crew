// tests/resume-coach-v3/fixture.js — the owner's fresher case (13 Dec), used by the gate test and the live check:
// BBA at Indus, a React food delivery app "delivered within 15 minutes", a Canva assignment "grew user base by 1",
// "Comkincia", "businesses toper", an empty 3rd project, target social media. Fictional person, example.com email.
'use strict';
const before = () => ({
  personalInfo: { firstName: "Sana", lastName: "Malik", email: "sana.malik@example.com", phone: "+92 300 1112223", city: "Karachi" },
  settings: { track: "fresher" },
  targetJob: { jobTitle: "social media marketing intern" },
  targetJobs: [{ jobTitle: "social media marketing intern" }],
  education: [{ institution: "Indus University", degree: "BBA", startDate: new Date("2022-09-01"), endDate: new Date("2026-06-01"), description: "businesses toper" }],
  projects: [
    { name: "Food delivery app", technologies: ["React"], description: "Made a food delivery app in React, delivered within 15 minutes" },
    { name: "Canva assignment", technologies: ["Canva"], description: "Made posts in Canva for the assignment, grew user base by 1" },
    { name: "Project 3", technologies: [], description: "" },
  ],
  skills: [{ name: "Comkincia", group: "technical" }, { name: "Team work", group: "technical" }, { name: "Canva", group: "tools" }],
  professionalSummary: { summary: "" },
});
// the same student after the coach: claims dropped or explained, spelling fixed, the empty project filled, skills grouped
const after = () => ({
  ...before(),
  education: [{ institution: "Indus University", degree: "BBA", startDate: new Date("2022-09-01"), endDate: new Date("2026-06-01"), description: "Top of class in the BBA programme" }],
  projects: [
    { name: "Food delivery app", technologies: ["Figma", "Canva"], description: "Designed the menu and checkout screens of a class food delivery app in Figma\nPlanned the app's launch posts for Instagram in Canva" },
    { name: "Canva assignment", technologies: ["Canva"], description: "Designed 6 Instagram posts in Canva for a class social media assignment\nWrote captions aimed at university students for each post" },
    { name: "Brand analysis", technologies: ["Microsoft Excel"], description: "Compared the Instagram content of two local cafes in Microsoft Excel for a marketing class\nPresented 3 content ideas to the class" },
  ],
  skills: [{ name: "Communication", group: "soft" }, { name: "Teamwork", group: "soft" }, { name: "Canva", group: "tools" }, { name: "Figma", group: "tools" }, { name: "Microsoft Excel", group: "tools" }, { name: "Content Creation", group: "technical" }, { name: "Social Media Management", group: "technical" }],
  professionalSummary: { summary: "BBA student at Indus University and top of class, aiming for a social media marketing internship. Designed Instagram posts in Canva and wrote captions for a class campaign." },
});
module.exports = { before, after };
