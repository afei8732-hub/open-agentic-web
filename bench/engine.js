/**
 * Benchlight deterministic bench engine.
 *
 * Everything a visitor can learn or do on this site is computed here, from
 * data/benchlight.data.json. The agent runtime never invents a number: it calls
 * these functions through registered site actions, so the chat, the page and the
 * printed ticket all agree.
 *
 * No DOM, no network, no randomness beyond the booking id seed. Imported by the
 * browser page and by the Node tests.
 */

/** @typedef {"safe" | "caution" | "stop"} SafetyClass */

const SAFETY_ORDER = { safe: 0, caution: 1, stop: 2 };

/**
 * Normalise text for keyword matching.
 * @param {string} text
 * @returns {string}
 */
export function normalise(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Split a query into matchable tokens, dropping very short fillers.
 * @param {string} query
 * @returns {string[]}
 */
function tokens(query) {
  return normalise(query)
    .split(" ")
    .filter((t) => t.length > 2);
}

/**
 * Build a printable ticket for a booking. Pure; used by the page and the tests.
 * @param {object} data Benchlight dataset.
 * @param {object} booking A booking returned by bookBench.
 * @returns {object}
 */
export function buildTicket(data, booking) {
  const guide = data.guides.find((g) => g.id === booking.guide_id);
  const slot = data.slots.find((s) => s.id === booking.slot_id);
  const parts = (guide?.parts || []).map((sku) => {
    const part = data.parts.find((p) => p.sku === sku);
    return {
      sku,
      name: part?.name || sku,
      shelf: part?.shelf || "?",
      stock: part?.stock ?? 0,
    };
  });
  return {
    ticket_id: booking.ticket_id,
    created_at: booking.created_at,
    site: data.site.name,
    venue: data.site.venue,
    region: data.site.region,
    guide_id: booking.guide_id,
    title: guide?.title || booking.guide_id,
    appliance: guide?.appliance || "",
    safety: guide?.safety || "stop",
    safety_note: guide?.safety_note || "",
    stop_reason: guide?.stop_reason || "",
    professional_hint: guide?.professional_hint || "",
    minutes: booking.minutes,
    skill_level: booking.skill_level,
    tools: guide?.tools || [],
    parts,
    steps: guide?.steps || [],
    slot: slot ? { day: slot.day, time: slot.time } : null,
    visitor: { name: booking.name || "", notes: booking.notes || "" },
    status: booking.status,
    checks: ["Plug removed before opening", "Test with water or a low setting", "Both brakes / guards checked before release"],
  };
}

/**
 * Serialise a ticket as the plain-text version the visitor can copy or print.
 * @param {object} ticket
 * @returns {string}
 */
export function formatTicket(ticket) {
  const lines = [
    `${ticket.site} — ${ticket.ticket_id}`,
    `${ticket.venue} · ${ticket.region}`,
    "",
    `Item: ${ticket.title}${ticket.appliance ? ` (${ticket.appliance})` : ""}`,
    `Bench time: ${ticket.minutes} min · Skill: ${ticket.skill_level}`,
    `Slot: ${ticket.slot ? `${ticket.slot.day} ${ticket.slot.time}` : "not booked"}`,
    `Safety: ${ticket.safety}`,
  ];
  if (ticket.safety_note) lines.push(`  ${ticket.safety_note}`);
  if (ticket.stop_reason) lines.push(`  STOP: ${ticket.stop_reason}`);
  if (ticket.professional_hint) lines.push(`  Referral: ${ticket.professional_hint}`);
  lines.push("", "Parts to pull:");
  if (ticket.parts.length === 0) lines.push("  none");
  for (const p of ticket.parts) lines.push(`  ${p.sku} · ${p.name} · shelf ${p.shelf} · stock ${p.stock}`);
  lines.push("", "Bring:");
  lines.push(ticket.tools.length ? `  ${ticket.tools.join(", ")}` : "  nothing — this item is a referral");
  lines.push("", "Bench steps:");
  ticket.steps.forEach((s, i) => lines.push(`  ${i + 1}. ${s}`));
  lines.push("", "Before you leave the bench:");
  for (const c of ticket.checks) lines.push(`  [ ] ${c}`);
  if (ticket.visitor.name) lines.push("", `Visitor: ${ticket.visitor.name}`);
  if (ticket.visitor.notes) lines.push(`Notes: ${ticket.visitor.notes}`);
  lines.push("", "This ticket is a plan made on the visitor's device, not an official repair or safety certificate.");
  return lines.join("\n");
}

/**
 * Find the guides that best match a free-text fault description.
 * @param {object} data
 * @param {string} query
 * @param {{limit?: number}} [options]
 * @returns {{matches: Array<object>, query: string}}
 */
export function findFaults(data, query, options = {}) {
  const limit = options.limit ?? 3;
  const q = normalise(query);
  const qTokens = tokens(query);
  const scored = [];

  for (const guide of data.guides) {
    const haystacks = [
      { text: normalise(guide.title), weight: 4 },
      { text: normalise(guide.appliance), weight: 3 },
      { text: guide.symptoms.map(normalise).join(" "), weight: 3 },
      { text: normalise(guide.safety_note || ""), weight: 1 },
    ];
    let score = 0;
    const reasons = [];
    for (const { text, weight } of haystacks) {
      if (!text) continue;
      if (q && text.includes(q)) {
        score += weight * 4;
        reasons.push("phrase");
      }
      for (const token of qTokens) {
        if (text.includes(token)) {
          score += weight;
          reasons.push(token);
        }
      }
    }
    if (score > 0) {
      scored.push({
        guide_id: guide.id,
        title: guide.title,
        appliance: guide.appliance,
        safety: guide.safety,
        difficulty: guide.difficulty,
        base_minutes: guide.base_minutes,
        score,
        matched: [...new Set(reasons)].slice(0, 6),
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || SAFETY_ORDER[a.safety] - SAFETY_ORDER[b.safety]);
  return { query: String(query || ""), matches: scored.slice(0, limit) };
}

/**
 * Look up one guide.
 * @param {object} data
 * @param {string} guideId
 * @returns {object | null}
 */
export function getGuide(data, guideId) {
  const guide = data.guides.find((g) => g.id === guideId);
  if (!guide) return null;
  const models = data.models.filter((m) => m.known_faults.includes(guide.id));
  const parts = guide.parts.map((sku) => {
    const part = data.parts.find((p) => p.sku === sku);
    return part
      ? { sku, name: part.name, stock: part.stock, shelf: part.shelf, note: part.note }
      : { sku, name: sku, stock: 0, shelf: "?", note: "not in the shelf list" };
  });
  return {
    id: guide.id,
    title: guide.title,
    appliance: guide.appliance,
    safety: guide.safety,
    safety_note: guide.safety_note,
    stop_reason: guide.stop_reason || "",
    professional_hint: guide.professional_hint || "",
    difficulty: guide.difficulty,
    base_minutes: guide.base_minutes,
    tools: guide.tools,
    steps: guide.steps,
    parts,
    models: models.map((m) => ({ id: m.id, brand: m.brand, model: m.model, label: `${m.brand} ${m.model}`, notes: m.notes })),
  };
}

/**
 * Plan a bench session: time, tools, parts and a safety decision.
 * A "stop" guide never becomes a bench plan; it returns a referral instead.
 * @param {object} data
 * @param {{guide_id: string, skill_level?: string}} input
 * @returns {object}
 */
export function planSession(data, input) {
  const guide = data.guides.find((g) => g.id === input.guide_id);
  if (!guide) {
    return { ok: false, reason: `No guide with id "${input.guide_id}".`, code: "unknown_guide" };
  }
  const skill = data.skill_levels.find((s) => s.id === (input.skill_level || "confident"));
  if (!skill) {
    return {
      ok: false,
      reason: `Unknown skill level "${input.skill_level}". Use one of: ${data.skill_levels.map((s) => s.id).join(", ")}.`,
      code: "unknown_skill",
    };
  }
  const parts = guide.parts.map((sku) => {
    const part = data.parts.find((p) => p.sku === sku);
    return { sku, name: part?.name || sku, stock: part?.stock ?? 0, shelf: part?.shelf || "?" };
  });
  const missing = parts.filter((p) => p.stock === 0).map((p) => p.sku);

  if (guide.safety === "stop") {
    const recycling = data.recycling.find((r) => normalise(guide.appliance).includes(normalise(r.item)));
    return {
      ok: true,
      bookable: false,
      guide_id: guide.id,
      title: guide.title,
      safety: "stop",
      stop_reason: guide.stop_reason,
      professional_hint: guide.professional_hint,
      minutes: 0,
      tools: guide.tools,
      parts,
      missing_parts: missing,
      steps: guide.steps,
      referral: recycling || null,
    };
  }

  const minutes = Math.max(10, Math.round((guide.base_minutes * skill.factor) / 5) * 5);
  return {
    ok: true,
    bookable: true,
    guide_id: guide.id,
    title: guide.title,
    safety: guide.safety,
    safety_note: guide.safety_note,
    skill_level: skill.id,
    skill_label: skill.label,
    minutes,
    difficulty: guide.difficulty,
    tools: guide.tools,
    parts,
    missing_parts: missing,
    steps: guide.steps,
  };
}

/**
 * Check the parts shelf. Accepts SKUs or a free-text name fragment.
 * @param {object} data
 * @param {{skus?: string[], query?: string}} input
 * @returns {object}
 */
export function checkParts(data, input = {}) {
  const requested = Array.isArray(input.skus) ? input.skus.filter(Boolean) : [];
  const q = normalise(input.query || "");
  let items = data.parts;
  if (requested.length) {
    items = data.parts.filter((p) => requested.some((sku) => normalise(sku) === normalise(p.sku)));
  } else if (q) {
    items = data.parts.filter(
      (p) => normalise(p.name).includes(q) || normalise(p.sku).includes(q) || normalise(p.fits.join(" ")).includes(q),
    );
  }
  const rows = items.map((p) => ({
    sku: p.sku,
    name: p.name,
    stock: p.stock,
    shelf: p.shelf,
    fits: p.fits,
    note: p.note,
  }));
  const unknown = requested.filter((sku) => !data.parts.some((p) => normalise(p.sku) === normalise(sku)));
  return {
    items: rows,
    in_stock: rows.filter((r) => r.stock > 0).length,
    out_of_stock: rows.filter((r) => r.stock === 0).map((r) => r.sku),
    unknown_skus: unknown,
  };
}

/**
 * Everything the page shows about the parts shelf, grouped by shelf letter.
 * @param {object} data
 * @returns {Array<{shelf: string, parts: Array<object>}>}
 */
export function shelfLayout(data) {
  const groups = new Map();
  for (const part of data.parts) {
    const key = part.shelf.charAt(0);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(part);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([shelf, parts]) => ({ shelf, parts }));
}

/**
 * Build the outbound part request for a partner site.
 *
 * This is the only object Benchlight is allowed to send across an origin
 * boundary, and it is built from shelf data, never from the visitor record.
 * @param {object} data
 * @param {{skus: string[], appliance_model?: string}} input
 * @returns {object}
 */
export function buildPeerRequest(data, input) {
  const skus = [...new Set((input.skus || []).filter(Boolean))];
  const parts = skus
    .map((sku) => data.parts.find((p) => normalise(p.sku) === normalise(sku)))
    .filter(Boolean)
    .map((p) => ({ sku: p.sku, name: p.name }));
  return {
    part_numbers: parts.map((p) => p.sku),
    part_names: parts.map((p) => p.name),
    appliance_model: input.appliance_model || "",
    region: data.site.region,
  };
}

/**
 * Start an empty in-page booking session. Bookings live only in this browser.
 * @returns {{bookings: object[], draft: object, selected_guide_id: string | null}}
 */
export function createSessionState() {
  return { bookings: [], draft: {}, selected_guide_id: null };
}

/**
 * Create a ticket id that is stable for one booking and obviously not personal.
 * @param {{bookings: object[]}} state
 * @returns {string}
 */
export function nextTicketId(state) {
  const n = state.bookings.length + 1;
  return `BL-${String(n).padStart(3, "0")}`;
}

/**
 * Book a bench slot. Validates the guide, the slot, capacity, the safety class
 * and the visitor's details before anything is written.
 * @param {object} state
 * @param {object} data
 * @param {{guide_id: string, slot_id: string, name?: string, notes?: string, skill_level?: string, appliance_model?: string}} input
 * @param {{now?: () => Date}} [env]
 * @returns {object}
 */
export function bookBench(state, data, input, env = {}) {
  const now = env.now ? env.now() : new Date();
  const guide = data.guides.find((g) => g.id === input.guide_id);
  if (!guide) {
    return { ok: false, reason: `No guide with id "${input.guide_id}".`, field: "guide_id" };
  }
  if (guide.safety === "stop") {
    return {
      ok: false,
      reason: `This bench does not take "${guide.title}". ${guide.stop_reason}`,
      field: "guide_id",
      referral: guide.professional_hint,
    };
  }
  const slot = data.slots.find((s) => s.id === input.slot_id);
  if (!slot) {
    return {
      ok: false,
      reason: `No slot with id "${input.slot_id}". Open slots: ${data.slots.map((s) => s.id).join(", ")}.`,
      field: "slot_id",
    };
  }
  const taken = state.bookings.filter((b) => b.slot_id === slot.id && b.status === "booked").length;
  if (taken >= slot.capacity) {
    return { ok: false, reason: `Slot ${slot.day} ${slot.time} is full.`, field: "slot_id" };
  }
  const name = String(input.name || "").trim();
  if (name.length < 2) {
    return {
      ok: false,
      reason: "A first name is needed for the bench list. No contact details are stored.",
      field: "name",
    };
  }
  const skill = data.skill_levels.find((s) => s.id === (input.skill_level || "confident"));
  if (!skill) {
    return {
      ok: false,
      reason: `Unknown skill level "${input.skill_level}".`,
      field: "skill_level",
    };
  }
  const plan = planSession(data, { guide_id: guide.id, skill_level: skill.id });
  const booking = {
    ticket_id: nextTicketId(state),
    guide_id: guide.id,
    slot_id: slot.id,
    name,
    notes: String(input.notes || "").trim().slice(0, 240),
    skill_level: skill.id,
    minutes: plan.minutes,
    appliance_model: input.appliance_model || "",
    status: "booked",
    created_at: now.toISOString(),
  };
  state.bookings.push(booking);
  state.draft = {};
  return { ok: true, booking, plan, slot };
}

/**
 * Cancel a booking by id in this browser session.
 * @param {object} state
 * @param {string} ticketId
 * @returns {object}
 */
export function cancelBooking(state, ticketId) {
  const booking = state.bookings.find((b) => b.ticket_id === normalise(ticketId).toUpperCase().replace(/\s+/g, "-"));
  const fallback = state.bookings.find((b) => b.ticket_id === ticketId);
  const target = booking || fallback;
  if (!target) return { ok: false, reason: `No booking ${ticketId} in this browser.` };
  if (target.status !== "booked") return { ok: false, reason: `${target.ticket_id} is already ${target.status}.` };
  target.status = "cancelled";
  return { ok: true, booking: target };
}

/**
 * A compact, model-friendly view of the page state.
 * @param {object} state
 * @param {object} data
 * @returns {object}
 */
export function siteSnapshot(state, data) {
  return {
    site: data.site.name,
    venue: data.site.venue,
    region: data.site.region,
    opens: data.site.opens,
    selected_guide_id: state.selected_guide_id,
    bookings: state.bookings.map((b) => ({
      ticket_id: b.ticket_id,
      guide_id: b.guide_id,
      slot_id: b.slot_id,
      status: b.status,
      minutes: b.minutes,
    })),
    open_slots: data.slots.map((s) => ({
      id: s.id,
      day: s.day,
      time: s.time,
      capacity: s.capacity,
      booked: state.bookings.filter((b) => b.slot_id === s.id && b.status === "booked").length,
    })),
    stopped_items: data.guides.filter((g) => g.safety === "stop").map((g) => g.appliance),
  };
}
