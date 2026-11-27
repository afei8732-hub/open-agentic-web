import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  bookBench,
  buildPeerRequest,
  buildTicket,
  cancelBooking,
  checkParts,
  createSessionState,
  findFaults,
  formatTicket,
  getGuide,
  nextTicketId,
  planSession,
  shelfLayout,
  siteSnapshot,
} from "../bench/engine.js";

const data = JSON.parse(await readFile(new URL("../data/benchlight.data.json", import.meta.url), "utf8"));

test("fault matching is deterministic and safety-aware", () => {
  const kettle = findFaults(data, "my kettle K-1200 stays cold");
  assert.equal(kettle.matches[0].guide_id, "kettle_no_heat");
  assert.equal(kettle.matches[0].safety, "caution");

  const microwave = findFaults(data, "microwave sparks when I run it");
  assert.equal(microwave.matches[0].guide_id, "microwave_dead");
  assert.equal(microwave.matches[0].safety, "stop");

  assert.deepEqual(findFaults(data, "quantum flux capacitor").matches, []);
});

test("a stop guide becomes a referral, never a bench plan", () => {
  const plan = planSession(data, { guide_id: "microwave_dead", skill_level: "confident" });
  assert.equal(plan.ok, true);
  assert.equal(plan.bookable, false);
  assert.equal(plan.safety, "stop");
  assert.equal(plan.minutes, 0);
  assert.ok(plan.professional_hint.length > 10);
  const rejected = bookBench(createSessionState(), data, {
    guide_id: "microwave_dead",
    slot_id: "sat-1010",
    name: "Sam",
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /does not take/);
});

test("bench time follows the stated skill level and rounds to five minutes", () => {
  const novice = planSession(data, { guide_id: "kettle_no_heat", skill_level: "first_time" });
  const confident = planSession(data, { guide_id: "kettle_no_heat", skill_level: "confident" });
  const experienced = planSession(data, { guide_id: "kettle_no_heat", skill_level: "experienced" });
  assert.ok(novice.minutes > confident.minutes);
  assert.ok(confident.minutes > experienced.minutes);
  assert.equal(novice.minutes % 5, 0);
  assert.equal(planSession(data, { guide_id: "kettle_no_heat", skill_level: "wizard" }).ok, false);
});

test("parts checks distinguish in-stock, out-of-stock and unknown SKUs", () => {
  const result = checkParts(data, { skus: ["TOA-SWITCH-2", "KET-FUSE-10A", "NOPE-1"] });
  assert.deepEqual(result.out_of_stock, ["TOA-SWITCH-2"]);
  assert.deepEqual(result.unknown_skus, ["NOPE-1"]);
  assert.equal(result.items.find((i) => i.sku === "KET-FUSE-10A").stock > 0, true);
  assert.equal(shelfLayout(data).every((group) => group.parts.length > 0), true);
});

test("the peer payload is built from shelf data, never from a visitor record", () => {
  const payload = buildPeerRequest(data, { skus: ["TOA-SWITCH-2", "KET-FUSE-10A"], appliance_model: "Morningfield T4" });
  assert.deepEqual(Object.keys(payload).sort(), ["appliance_model", "part_names", "part_numbers", "region"]);
  assert.equal(payload.part_numbers.length, 2);
  assert.equal(JSON.stringify(payload).includes("Sam"), false);
  assert.equal(payload.region, data.site.region);
});

test("a booking is validated, capacity-checked and gets a stable ticket", () => {
  const state = createSessionState();
  const slot = data.slots[0];
  const booking = bookBench(state, data, {
    guide_id: "toaster_no_heat",
    slot_id: slot.id,
    name: "Sam",
    skill_level: "confident",
  });
  assert.equal(booking.ok, true);
  assert.equal(booking.booking.ticket_id, "BL-001");
  assert.equal(state.bookings.length, 1);

  const missingName = bookBench(state, data, { guide_id: "toaster_no_heat", slot_id: slot.id, name: "" });
  assert.equal(missingName.ok, false);
  assert.equal(missingName.field, "name");

  const ticket = buildTicket(data, booking.booking);
  assert.equal(ticket.ticket_id, "BL-001");
  assert.equal(ticket.slot.id ?? ticket.slot.day !== undefined, true);
  assert.ok(ticket.checks.length >= 2);
  const printable = formatTicket(ticket);
  assert.match(printable, /BL-001/);
  assert.match(printable, /Bench time/);

  const snapshot = siteSnapshot(state, data);
  assert.equal(snapshot.bookings.length, 1);
  assert.equal(snapshot.open_slots.find((s) => s.id === slot.id).booked, 1);

  const cancelled = cancelBooking(state, "BL-001");
  assert.equal(cancelled.ok, true);
  assert.equal(state.bookings[0].status, "cancelled");
  assert.equal(cancelBooking(state, "BL-404").ok, false);
});

test("slot capacity is enforced", () => {
  const state = createSessionState();
  const slot = data.slots[0];
  for (let i = 0; i < slot.capacity; i += 1) {
    const res = bookBench(state, data, { guide_id: "lamp_dead", slot_id: slot.id, name: `Guest ${i}` });
    assert.equal(res.ok, true, res.reason);
  }
  const over = bookBench(state, data, { guide_id: "lamp_dead", slot_id: slot.id, name: "Guest X" });
  assert.equal(over.ok, false);
  assert.match(over.reason, /full/);
});

test("ticket ids increment and guides expose models", () => {
  const state = createSessionState();
  assert.equal(nextTicketId(state), "BL-001");
  const guide = getGuide(data, "toaster_no_heat");
  assert.ok(guide.models.some((m) => m.model === "T4"));  assert.equal(getGuide(data, "nope"), null);
});
