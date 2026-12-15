// services/events/newEventPush.js — "new event near you" (push targeting phase 3, flag placePushEvents, default off).
// A NEW push: when an event goes live (published and approved) it is announced once, to students with the flag:
//   who      a campus-only event (audience "university"): that university's students only; any other event: students
//            whose effective city (own → university → none, services/place/city.js) is the event's city, else its
//            university's city (aliases); students with no city too; an event with no known city: every student
//   once     per event (models/EventNewPush, unique on the event, claimed before sending: two calls at once send once;
//            an edit, a re-publish or a moderation round-trip never sends again). Nobody reached → the claim is given
//            back (a later trigger may send it).
//   per day  at most one event push per student per Karachi day (models/EventPushDay, unique student + day)
//   how      the engagement gateway: type new_event, budget class "relevant", the student's "events" switch, quiet
//            hours and caps as usual; a tap opens the event (Events, { openEventId }: the app's existing link)
//   night    an event that goes live in quiet hours (23:00–09:00) is held for the next 09:00 (services/push/deferred.js)
//            and checked again then: cancelled, expired or over by morning → nothing
//   copy     "<event name>" / "<date> · <city>" (the city left out when there is none)
//   never    a pending / rejected / cancelled / expired event, an event already over, or with the flag set nowhere (then
//            nothing is read or written at all)
// Triggers (after the reply, never blocking it): an admin creating an event, an organizer draft published the first
// time, an admin moderating an event to approved. Never a CSV import (owner, 15 Dec 2026). Logs counts only.
//   onLive(eventOrId, { now })   → { sent, total, scope, reason? }
//   onLiveLater(eventOrId)       the same in setImmediate (never throws)
const mongoose = require("mongoose");
const flags = require("../../config/featureFlags");
const { dayKey, isQuietHour } = require("../../utils/karachiTime");

const FLAG = "placePushEvents";
const MAX = 10000;
const model = (name) => mongoose.models[name] || require(`../../models/${name}`);
const evModel = () => require("../../models/Event").Event;

function live(event, now) {
  if (!event) return "no_event";
  if (event.status != null && event.status !== "approved") return "not_approved";
  if (event.isExpired) return "expired";
  const end = event.endAt || event.startAt;
  if (end && new Date(end) < now) return "over";
  return null;
}

async function onLive(eventOrId, { now = new Date(), deferred = false } = {}) {
  if (!flags.pilotConfigured(FLAG)) return { sent: 0, total: 0, reason: "flag_off" };
  const id = eventOrId && eventOrId._id && !(eventOrId instanceof mongoose.Types.ObjectId) ? eventOrId._id : eventOrId;
  const event = await evModel().findById(id).lean();
  const bad = live(event, now);
  if (bad) return { sent: 0, total: 0, reason: bad };
  // quiet hours: held for the next 09:00 (services/push/deferred.js: checked again then, sent once)
  if (isQuietHour(now)) {
    if (deferred) return { sent: 0, total: 0, reason: "quiet_hours" };
    await require("../push/deferred").defer("new_event", event._id, { now });
    console.log("[event-push] new event: deferred to the morning");
    return { sent: 0, total: 0, reason: "deferred" };
  }

  const EventNewPush = model("EventNewPush");
  try { await EventNewPush.create({ event: event._id, at: now }); } catch (e) {
    if (e?.code === 11000) return { sent: 0, total: 0, reason: "already_pushed" };
    throw e;
  }

  const base = { role: "student", "pushTokens.0": { $exists: true }, accountStatus: { $nin: ["suspended", "banned", "deactivated"] } };
  let query = base; let scope = "everyone";
  if (event.audience === "university" && event.audienceUniversity) {
    query = { ...base, university: event.audienceUniversity };
    scope = "campus";
  } else {
    const places = require("../place/places");
    const cities = await places.eventCities(event);
    if (cities.length) {
      query = { $and: [base, await require("../place/city").effectiveCityFilter(cities)] };
      scope = "city";
    }
  }
  const students = (await model("User").find(query).select("_id").limit(MAX).lean())
    .filter((s) => flags.isEnabled(FLAG, { id: String(s._id), role: "student" }));

  const city = require("../place/places").cities([event.city])[0] || "";
  const title = String(event.title || "a new event").slice(0, 60);
  const body = [event.date && event.date !== "TBA" ? event.date : "", city].filter(Boolean).join(" · ") || "tap to see it";
  const data = { route: "Events", params: { openEventId: String(event._id) }, eventId: String(event._id) };
  const gateway = require("../engagement/pushGateway");
  const EventPushDay = model("EventPushDay");
  const day = dayKey(now);
  let sent = 0; let capped = 0;
  for (const s of students) {
    try { await EventPushDay.create({ user: s._id, day, event: event._id }); } catch (e) {
      if (e?.code === 11000) { capped += 1; continue; } // already had an event push today
      continue;
    }
    let r = null;
    try { r = await gateway.send(s._id, { type: "new_event", budgetClass: "relevant", pref: "events", title, body, data }); } catch (e) { r = null; }
    if (r?.sent) sent += 1;
    else await EventPushDay.deleteOne({ user: s._id, day }).catch(() => {}); // not sent: today's event push is still free
  }
  if (!sent) await EventNewPush.deleteOne({ event: event._id }).catch(() => {});
  console.log(`[event-push] new event: scope=${scope} students=${students.length} sent=${sent} already_today=${capped}`);
  return { sent, total: students.length, scope };
}

function onLiveLater(eventOrId) {
  if (!flags.pilotConfigured(FLAG)) return;
  setImmediate(() => onLive(eventOrId).catch((e) => console.error(`[event-push] failed: ${e?.name || "Error"}`)));
}

module.exports = { onLive, onLiveLater, FLAG };
