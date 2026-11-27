/**
 * Benchlight's same-origin site actions.
 *
 * Each action is a named capability with a purpose, a JSON Schema for its
 * arguments, an effect class and a handler. The runtime publishes exactly these
 * to the model (filtered by the manifest's actions.agentTools), validates the
 * arguments before the handler runs, and asks the visitor before a write.
 *
 * The site's own buttons call the same functions, so a click and a tool call
 * cannot drift apart.
 */
import {
  bookBench,
  buildPeerRequest,
  buildTicket,
  cancelBooking,
  checkParts,
  findFaults,
  formatTicket,
  getGuide,
  planSession,
  siteSnapshot,
} from "./engine.js";

/**
 * @param {import("../runtime/agentic-runtime.js").AgenticRuntime} runtime
 * @param {{data: object, state: object, onChange?: (kind: string, payload?: object) => void, onTicket?: (ticket: object) => void}} deps
 */
export function registerBenchlightActions(runtime, deps) {
  const { data, state, onChange = () => {}, onTicket = () => {} } = deps;

  const register = (def) => runtime.registerAction(def);

  register({
    name: "get_site_state",
    description:
      "Read the bench state in this browser: venue, opening hours, the selected guide, the visitor's bookings and the open slots with remaining places.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: {
        include_slots: { type: "boolean", description: "Include the slot list (default true)." },
      },
      additionalProperties: false,
    },
    execute: (args) => {
      const snapshot = siteSnapshot(state, data);
      return {
        ok: true,
        ...snapshot,
        open_slots: args.include_slots === false ? [] : snapshot.open_slots,
        note: "Bookings live only in this browser tab. Nothing is sent to a server.",
      };
    },
  });

  register({
    name: "find_faults",
    description:
      "Match a plain-language fault report against Benchlight's published repair guides. Returns the best matches with safety class, difficulty and whether the item can be booked.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 2, description: "The item and what it does, in the visitor's words." },
        limit: { type: "integer", minimum: 1, maximum: 5 },
      },
      required: ["query"],
      additionalProperties: false,
    },
    execute: (args) => {
      const result = findFaults(data, args.query, { limit: args.limit ?? 3 });
      if (result.matches.length > 0) state.selected_guide_id = result.matches[0].id;
      onChange("find_faults", result);
      return { ok: true, ...result, selected_guide_id: state.selected_guide_id };
    },
  });

  register({
    name: "get_guide",
    description:
      "Read one published guide: the safety class and note, stop reason, professional referral, checks, tools, parts and base bench minutes.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: { guide_id: { type: "string", description: "A guide id returned by find_faults." } },
      required: ["guide_id"],
      additionalProperties: false,
    },
    execute: (args) => {
      const guide = getGuide(data, args.guide_id);
      if (!guide) {
        return {
          ok: false,
          reason: `No guide with id "${args.guide_id}".`,
          available: data.guides.map((g) => g.id),
        };
      }
      state.selected_guide_id = guide.id;
      onChange("get_guide", guide);
      return { ok: true, guide };
    },
  });

  register({
    name: "plan_session",
    description:
      "Plan bench time for a guide at a stated skill level. Computes minutes, tools and parts, and returns a referral instead of a plan for a stop-class item.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: {
        guide_id: { type: "string" },
        skill_level: { type: "string", enum: ["first_time", "confident", "experienced"] },
      },
      required: ["guide_id"],
      additionalProperties: false,
    },
    execute: (args) => {
      const plan = planSession(data, args);
      onChange("plan_session", plan);
      return plan;
    },
  });

  register({
    name: "check_parts",
    description:
      "Check the parts shelf by SKU or by a name/fit fragment. Returns real stock counts, shelf letters and any out-of-stock or unknown part numbers.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: {
        skus: { type: "array", items: { type: "string" }, maxItems: 8 },
        query: { type: "string", minLength: 2 },
      },
      additionalProperties: false,
    },
    execute: (args) => ({ ok: true, ...checkParts(data, args) }),
  });

  register({
    name: "prepare_part_request",
    description:
      "Build the outbound donor-part request for a partner co-op from shelf data only: part numbers, part names, the appliance model and the coarse region. Never includes the visitor record.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: {
        skus: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 6 },
        appliance_model: { type: "string" },
      },
      required: ["skus"],
      additionalProperties: false,
    },
    execute: (args) => {
      const payload = buildPeerRequest(data, args);
      return {
        ok: true,
        payload,
        note: "Send exactly this payload to the partner tool. It contains no visitor fields.",
      };
    },
  });

  register({
    name: "book_bench",
    description:
      "Book one safe or caution item into an open bench slot and create the ticket. Refuses stop-class items, full slots and missing names. Writing changes the bench list in this browser.",
    effect: "write",
    inputSchema: {
      type: "object",
      properties: {
        guide_id: { type: "string" },
        slot_id: { type: "string", description: "An open slot id from get_site_state." },
        name: { type: "string", minLength: 2, maxLength: 40, description: "First name for the bench list." },
        skill_level: { type: "string", enum: ["first_time", "confident", "experienced"] },
        appliance_model: { type: "string", maxLength: 60 },
        notes: { type: "string", maxLength: 240 },
      },
      required: ["guide_id", "slot_id", "name"],
      additionalProperties: false,
    },
    execute: (args) => {
      const result = bookBench(state, data, args);
      if (result.ok) {
        state.selected_guide_id = args.guide_id;
        onChange("book_bench", result);
      }
      return result;
    },
  });

  register({
    name: "cancel_booking",
    description: "Cancel one of the visitor's bookings by ticket id. Writing: the runtime asks first.",
    effect: "write",
    inputSchema: {
      type: "object",
      properties: { ticket_id: { type: "string", description: "A ticket id such as BL-001." } },
      required: ["ticket_id"],
      additionalProperties: false,
    },
    execute: (args) => {
      const result = cancelBooking(state, args.ticket_id);
      if (result.ok) onChange("cancel_booking", result);
      return result;
    },
  });

  register({
    name: "get_ticket",
    description:
      "Build the printable bench ticket for a booking: ticket id, slot, minutes, tools, parts to pull, checks and the stop-class referral if one applies.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: { ticket_id: { type: "string", description: "Defaults to the most recent booking." } },
      additionalProperties: false,
    },
    execute: (args) => {
      const bookings = state.bookings.filter((b) => b.status === "booked");
      const booking = args.ticket_id
        ? state.bookings.find((b) => b.ticket_id.toLowerCase() === String(args.ticket_id).toLowerCase())
        : bookings[bookings.length - 1];
      if (!booking) {
        return {
          ok: false,
          reason: args.ticket_id
            ? `No booking with ticket id "${args.ticket_id}" in this browser.`
            : "There is no booking yet. Book a slot first.",
        };
      }
      if (booking.status !== "booked") {
        return { ok: false, reason: `Ticket ${booking.ticket_id} is ${booking.status}.`, ticket: buildTicket(data, booking) };
      }
      const ticket = buildTicket(data, booking);
      onTicket(ticket);
      return { ok: true, ticket, printable: formatTicket(ticket) };
    },
  });
}
