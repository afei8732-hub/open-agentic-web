/**
 * Guided demo planner.
 *
 * A deterministic, clearly-labelled stand-in for a language model, so the site
 * is useful with no key and no network. It is not an LLM and does not pretend to
 * be one: it routes the visitor's request through the same published agent
 * network and the same registered site actions, then writes its answer from the
 * real tool results. Nothing here is canned output for a fixed question — the
 * pipeline is chosen from the words in the request, and every number, slot,
 * stock level and guide name comes from a tool result.
 *
 * When a visitor adds a key, the runtime swaps this planner for their
 * OpenAI-compatible router and nothing else changes.
 */

const HELP = `I can help you get an item ready for the bench. I work from Benchlight's published guides, the parts shelf and the bench schedule, and I keep your details in this browser.

Try one of these:
- "My kettle K-1200 stays cold."
- "The toaster won't heat and the lever sticks. Book me in, I'm Sam."
- "Is the blender jar gasket in stock? If not, ask the Parts Co-op for a donor."
- "A microwave that sparks."
- "Show my tickets."

Nothing is sent anywhere unless you approve a partner lookup. With no key, I follow a scripted triage plan; add your own key in Settings for free-form conversation.`;

/**
 * @param {object[]} messages
 * @returns {{current: string, prior: object[], calls: Array<{name: string, args: object}>, results: Map<string, any>}}
 */
function readConversation(messages) {
  let lastUser = -1;
  messages.forEach((m, i) => {
    if (m.role === "user") lastUser = i;
  });
  const current = lastUser >= 0 ? String(messages[lastUser].content || "") : "";
  const prior = messages.slice(0, Math.max(0, lastUser));
  const calls = [];
  const namesById = new Map();
  const results = new Map();
  messages.slice(lastUser + 1).forEach((m) => {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        let args = {};
        try {
          args = JSON.parse(call.function.arguments || "{}");
        } catch {
          args = {};
        }
        calls.push({ name: call.function.name, args });
        namesById.set(call.id, call.function.name);
      }
    }
    if (m.role === "tool") {
      const name = namesById.get(m.tool_call_id);
      if (!name) return;
      try {
        const parsed = JSON.parse(m.content);
        // The runtime wraps site actions as {status, effect, result}; the
        // planner reasons over the site's own return value.
        results.set(name, parsed && typeof parsed === "object" && "result" in parsed ? parsed.result : parsed);
      } catch {
        results.set(name, { raw: m.content });
      }
    }
  });
  return { current, prior, calls, results };
}

/**
 * @param {string} text
 * @param {Array<{name: string}>} tools
 * @returns {boolean}
 */
function hasTool(tools, name) {
  return tools.some((t) => t.name === name);
}

/**
 * @param {object} result
 * @returns {string}
 */
function moneyFreeList(items, render) {
  return items.map(render).join("; ");
}

/**
 * @param {object} info
 * @returns {string}
 */
function formatParts(parts) {
  if (!parts || parts.length === 0) return "no parts from the shelf";
  return moneyFreeList(parts, (p) => `${p.sku} (${p.name}) on shelf ${p.shelf}, ${p.stock} in stock`);
}

/**
 * Plan the tool pipeline for one turn from the visitor's words and the tools the
 * runtime actually exposes.
 * @param {string} text
 * @param {Array<{name: string}>} tools
 * @param {Set<string>} done
 * @returns {Array<{name: string, args: object}>}
 */
function pipeline(text, tools, done, results, context = {}) {
  const t = text.toLowerCase();
  const agent = context.agent || "";
  const wantsBooking = /\b(book|reserve|slot|appointment|sign me up|put me in|saturday)\b/.test(t);
  const wantsPeer = /\b(donor|co-?op|partshare|partner|source|another site|second-hand)\b/.test(t);
  const wantsShelf = /\b(stock|shelf|in stock|part|parts|gasket|element|filter|belt|sku|spare)\b/.test(t);
  const wantsTickets = /\b(ticket|tickets|booking|bookings|reservation|reservations)\b/.test(t);
  const asksList = /\b(show|list|my|status|what)\b/.test(t);
  const asksHow = /\b(how long|how much time|time|plan|prepare|what should|check|steps|tools|fix|repair|why|help)\b/.test(t);
  const faultLike = text.trim().length > 3 && !/^(hi|hello|hey|help|thanks|thank you)[.!]?$/.test(t.trim());

  const steps = [];
  const add = (name, args) => {
    if (hasTool(tools, name) && !done.has(name)) steps.push({ name, args });
  };

  // The shelf agent receives a donor request from the front desk. It does the
  // shelf check, builds the outbound payload from shelf data and asks the
  // partner network — nothing else.
  const donorSkus = [...new Set((text.match(/\b[A-Z]{2,4}-[A-Z0-9]{1,}(?:-[A-Z0-9]+)*\b/g) || []))];
  const donorAsk = /\b(donor|co-?op|partshare)\b/i.test(t);
  const shelfAgent = agent === "shelf_keeper" || !hasTool(tools, "website_find_faults");
  if (donorAsk && donorSkus.length > 0 && shelfAgent && hasTool(tools, "website_prepare_part_request")) {
    add("website_check_parts", { skus: donorSkus });
    const shelf = results.get("website_check_parts");
    const wanted = shelf?.out_of_stock?.length ? shelf.out_of_stock : donorSkus;
    if (shelf) {
      const modelToken = (text.match(/\b[A-Z]{1,2}-?\d{1,4}\b/) || [])[0] || "";
      add("website_prepare_part_request", { skus: wanted, appliance_model: modelToken });
    }
    const request = results.get("website_prepare_part_request");
    const peerTool = tools.find((tool) => tool.name.startsWith("ask_"));
    if (request?.payload && peerTool && !done.has(peerTool.name)) {
      steps.push({ name: peerTool.name, args: request.payload });
    }
    return steps;
  }

  // The front desk cannot reach the partner link itself; it delegates the
  // shelf work. Hand a pure parts/donor question to the shelf agent instead of
  // trying to answer it at the front desk.
  if (donorAsk && donorSkus.length > 0 && hasTool(tools, "shelf_keeper") && !done.has("shelf_keeper")) {
    return [{ name: "shelf_keeper", args: { request: text } }];
  }

  if (hasTool(tools, "website_get_site_state") && (wantsTickets || wantsBooking) && !faultLike) {
    add("website_get_site_state", {});
    return steps;
  }

  const fault = faultLike && !(wantsShelf && !wantsBooking && !asksHow && !/cold|heat|broken|leak|spark|won|not |flicker|weak|rubs|swollen/.test(t));

  if (fault) {
    add("website_find_faults", { query: text, limit: 3 });
    const found = results.get("website_find_faults");
    const match = found?.matches?.[0];
    if (found && match) {
      add("website_get_guide", { guide_id: match.guide_id });
      const guide = results.get("website_get_guide")?.guide;
      if (!guide) return steps;
      if (guide.safety === "stop") return steps;
      add("website_plan_session", {
        guide_id: guide.id,
        skill_level: "confident",
      });
      const plan = results.get("website_plan_session");
      if (plan?.ok && plan.bookable) {
        add("website_check_parts", { skus: plan.parts.map((p) => p.sku) });
        const shelf = results.get("website_check_parts");
        if (wantsPeer && shelf && shelf.out_of_stock?.length) {
          const modelToken = (text.match(/\b[A-Z]{1,2}-?\d{1,4}\b/) || [])[0] || "";
          add("website_prepare_part_request", {
            skus: shelf.out_of_stock,
            appliance_model: modelToken,
          });
          const request = results.get("website_prepare_part_request");
          const peerTool = tools.find((tool) => tool.name.startsWith("ask_"));
          if (request?.payload && peerTool) {
            steps.push({ name: peerTool.name, args: request.payload });
          } else if (hasTool(tools, "shelf_keeper") && !done.has("shelf_keeper")) {
            const modelToken = (text.match(/\b[A-Z]{1,2}-?\d{1,4}\b/) || [])[0] || "";
            steps.push({
              name: "shelf_keeper",
              args: { request: `Donor lookup for ${shelf.out_of_stock.join(", ")}${modelToken ? ` on a ${modelToken}` : ""}.` },
            });
          }
        }
        if (wantsBooking) {
          add("website_get_site_state", {});
          const state = results.get("website_get_site_state");
          if (state?.open_slots?.length) {
            const open = state.open_slots.find((s) => s.booked < s.capacity);
            if (open) {
              add("website_book_bench", {
                guide_id: guide.id,
                slot_id: open.id,
                name: "__visitor_name__",
                skill_level: "confident",
                appliance_model: guide.models?.[0]?.label || "",
              });
              const booked = results.get("website_book_bench");
              if (booked?.ok) add("website_get_ticket", { ticket_id: booked.booking.ticket_id });
            }
          }
        }
      }
      return steps;
    }
  }

  if (wantsShelf) {
    add("website_check_parts", { query: text });
    return steps;
  }
  if (wantsTickets && asksList) {
    add("website_get_site_state", {});
    return steps;
  }
  if (wantsPeer) {
    add("website_check_parts", { query: text });
    return steps;
  }
  return steps;
}

/**
 * Compose the final message from the tool results of this turn.
 * @param {object[]} messages
 * @param {Array<{name: string}>} tools
 * @param {Map<string, any>} results
 * @param {{peerTools?: Array<{name: string, network?: string, origin?: string}>}} context
 * @returns {string}
 */
function compose(messages, tools, results, context) {
  const { current } = readConversation(messages);
  const guide = results.get("website_get_guide")?.guide;
  const plan = results.get("website_plan_session");
  const shelf = results.get("website_check_parts");
  const booking = results.get("website_book_bench");
  const ticket = results.get("website_get_ticket");
  const state = results.get("website_get_site_state");
  const peer = [...results.entries()].find(([name]) => name.startsWith("ask_"));
  const found = results.get("website_find_faults");
  const request = results.get("website_prepare_part_request");

  if (peer) {
    const [, value] = peer;
    const shared = value?.shared_fields || request?.payload || {};
    return [
      `The shelf could not cover this, so I asked the partner site and it ran here in your browser.`,
      "",
      `**${value?.peer || "Partner"} says:** ${String(value?.text || value?.reason || "no answer").trim()}`,
      "",
      `I sent only the allow-listed fields: ${Object.keys(shared).join(", ") || "none"}. Your name, contact details and notes stayed in this tab, and the partner site never saw your model key.`,
      "",
      "Approve the lookup on a second visit too — consent is per session, not permanent.",
    ].join("\n");
  }

  const delegated = results.get("shelf_keeper");
  if (delegated?.text) {
    // The shelf agent already explains the peer call, the fields it sent and
    // the privacy boundary; relay it without repeating the same paragraphs.
    const lines = [String(delegated.text).trim()];
    if (ticket?.ticket) {
      lines.push(
        "",
        `**Bench ticket ${ticket.ticket.ticket_id}** · ${ticket.ticket.slot?.day || ""} ${ticket.ticket.slot?.time || ""} · ${ticket.ticket.minutes} min`,
        `Bring: ${ticket.ticket.tools.join(", ")}`,
        `Parts to pull: ${ticket.ticket.parts.map((p) => `${p.sku} on shelf ${p.shelf}`).join("; ") || "none"}.`,
      );
    }
    return lines.join("\n");
  }

  if (guide && guide.safety === "stop") {
    return [
      `I stopped this one before any bench work.`,
      "",
      `**${guide.title}** is a **stop-class** item at Benchlight. ${guide.stop_reason}`,
      "",
      `What to do instead: ${guide.professional_hint}`,
      "",
      guide.steps?.length ? `The referral note for the ticket: ${guide.steps[guide.steps.length - 1]}` : "",
      "",
      "I have not created a ticket, and I did not check parts for a job this bench cannot take.",
    ].filter(Boolean).join("\n");
  }

  if (booking?.ok && ticket) {
    const t = ticket.ticket || ticket;
    return [
      `Bench ticket **${t.ticket_id}** is booked.`,
      "",
      `**${t.title}** · ${t.slot ? `${t.slot.day} at ${t.slot.time}` : "slot to confirm"} · ${t.minutes} minutes · safety ${t.safety}`,
      "",
      `Parts to pull: ${formatParts(t.parts)}.`,
      "",
      `Bring: ${t.tools.join(", ") || "nothing for this one"}.`,
      "",
      `Private note: ${t.visitor.name ? `the bench list has "${t.visitor.name}"` : "no name on file"}; everything else stays in this browser. You can print the full steps from the ticket panel.`,
    ].join("\n");
  }
  if (booking && !booking.ok) {
    return [
      `I could not book that: ${booking.reason}`,
      "",
      "Nothing was written. Give me a slot id and a first name (or set your name in Settings) and I will try again.",
    ].join("\n");
  }

  if (plan && plan.ok && plan.bookable) {
    const partsLine = plan.parts.length
      ? `Parts to pull: ${formatParts(plan.parts)}${plan.missing_parts.length ? `. **Out of stock:** ${plan.missing_parts.join(", ")}` : ""}.`
      : "No parts from the shelf for this job.";
    const alternatives = found?.matches?.slice(1, 3) || [];
    return [
      `**${plan.title}** is a ${plan.safety} job for the bench: budget **${plan.minutes} minutes** at "${plan.skill_label}".`,
      "",
      `First checks: ${plan.steps.slice(0, 3).join(" ")}`,
      "",
      partsLine,
      "",
      `Bring: ${plan.tools.join(", ")}.`,
      "",
      alternatives.length
        ? `If that is not it, the other close matches were ${alternatives.map((m) => `“${m.title}”`).join(" and ")}.`
        : "",
      "",
      `The schedule has an open slot — say "book it" and I will put this on the bench list.`,
    ].filter(Boolean).join("\n");
  }

  if (plan && plan.ok && !plan.bookable) {
    return [
      `I stopped this one: **${plan.title}** is stop-class at this bench. ${plan.stop_reason}`,
      "",
      `What to do instead: ${plan.professional_hint}`,
      plan.referral ? `Where it goes: ${plan.referral.where}. ${plan.referral.note}` : "",
      "",
      "No ticket was created.",
    ].filter(Boolean).join("\n");
  }

  if (shelf && shelf.items) {
    if (shelf.items.length === 0) {
      return `The shelf search for “${current}” found nothing. Ask me for a part name or SKU, or describe the fault and I will look up the guide.`;
    }
    const lines = shelf.items.map(
      (p) => `- **${p.sku}** ${p.name} — shelf ${p.shelf}, ${p.stock > 0 ? `${p.stock} in stock` : "**out of stock**"}`,
    );
    return [
      `Shelf check for “${current}”:`,
      "",
      ...lines,
      "",
      shelf.out_of_stock?.length
        ? `${shelf.out_of_stock.join(", ")} is out of stock. Ask me to check the partner co-op for a donor part and I will request only the part number and appliance model.`
        : "All of these are on the shelf today.",
    ].join("\n");
  }

  if (state) {
    if (state.open_slots) {
      const lines = state.open_slots.map((s) => `- ${s.id}: ${s.day} ${s.time} (${s.capacity - s.booked} left)`);
      return [
        state.bookings.length
          ? `You have ${state.bookings.length} booking(s) in this browser: ${state.bookings.map((b) => `${b.ticket_id} (${b.guide_id}, ${b.status})`).join(", ")}.`
          : "There are no bookings in this browser yet.",
        "",
        "Open bench slots:",
        ...lines,
        "",
        "Tell me the item and I will plan it before booking.",
      ].join("\n");
    }
    return `This browser has ${state.bookings.length} booking(s). Ask me to plan a repair and I will add one.`;
  }

  if (found && found.matches?.length === 0) {
    return `I could not match “${current}” to a published guide. Tell me the appliance and what it does (for example "kettle stays cold" or "vacuum has weak suction"). If it involves gas, a microwave or a battery, say so first: those are stop-class here.`;
  }

  return `${HELP}\n\nYou said: “${current}”. I could not route that to a guide, so nothing was changed.`;
}

/**
 * A donor-stock answer for the peer network, read from that network's own
 * published instructions. This is the same data an LLM would see.
 * @param {object[]} messages
 * @param {object} [network]
 * @returns {string}
 */
function composePeer(messages, network) {
  const system = messages.find((m) => m.role === "system")?.content || "";
  // The public donor list lives in the lookup agent's published instructions;
  // the front agent may only delegate to it, so read the whole network.
  const corpus = [system, ...(network?.tools || []).map((agent) => agent.instructions || "")].join("\n");
  const request = messages.filter((m) => m.role === "user").pop()?.content || "";
  let wanted = [];
  try {
    const parsed = JSON.parse(request);
    wanted = parsed.part_numbers || [];
  } catch {
    wanted = (request.match(/[A-Z]{3}-[A-Z0-9-]+/g) || []).filter((v, i, a) => a.indexOf(v) === i);
  }
  const rows = [];
  for (const line of corpus.split("\n")) {
    if (!line.includes("|")) continue;
    const cells = line.split("|").map((c) => c.trim());
    if (cells.length < 5 || /^-+$/.test(cells[1])) continue;
    if (cells[0] === "Part") continue;
    rows.push(cells);
  }
  const hits = rows.filter((row) => wanted.some((sku) => row[0].includes(sku)));
  const sharedLine = system.split("\n").find((line) => line.startsWith("SHARED_FIELDS:")) || "";
  const shared = sharedLine.replace("SHARED_FIELDS:", "").trim();
  if (hits.length === 0) {
    return `No donor part matches ${wanted.join(", ") || "that request"} in the co-op's public donor list. I received only ${shared || "no extra fields"}.`;
  }
  return [
    `Donor matches for ${wanted.join(", ")}:`,
    "",
    ...hits.map((row) => `- **${row[0]}** from a ${row[1]} (${row[2]}), held at ${row[3]}; ${row[4]} available.`),
    "",
    `I received only ${shared || "no extra fields"}; the visitor's name and contact details were not sent to this site.`,
  ].join("\n");
}

/**
 * Create a planner bound to one network definition.
 * @param {{network: object, privateContext?: object}} options
 */
export function createDemoPlanner({ network, privateContext = {} }) {
  const networkName = network?.name || "";
  const isPeer = /partshare|part-?share|co-?op/i.test(networkName);

  return {
    id: "demo-planner",
    label: "Guided demo planner (no key)",
    /** @param {{messages: object[], tools: Array<{name: string}>, onDelta?: (text: string) => void, context?: object}} input */
    async complete({ messages, tools, onDelta, context = {} }) {
      if (isPeer) {
        const text = composePeer(messages, network);
        onDelta?.(text);
        return { text, tool_calls: [] };
      }

      const { calls, results } = readConversation(messages);
      const done = new Set(calls.map((c) => c.name));
      const next = pipeline(readConversation(messages).current, tools, done, results, context);
      if (next.length > 0) {
        const step = next[0];
        let args = { ...step.args };
        if (args.name === "__visitor_name__") {
          const fromText = (readConversation(messages).current.match(/\b(?:i'?m|i am|name is|call me)\s+([A-Z][a-z]{1,20})/) || [])[1];
          const name = privateContext.visitor_name || fromText || "";
          if (!name) {
            const text =
              "I can book that, but I need a first name for the bench list. Add your name in Settings (it stays in this browser) or tell me: \"I'm Sam, book it\".";
            onDelta?.(text);
            return { text, tool_calls: [] };
          }
          args.name = name;
        }
        const call = {
          id: `call_${calls.length + 1}_${Date.now().toString(36)}`,
          type: "function",
          function: { name: step.name, arguments: JSON.stringify(args) },
        };
        return { text: "", tool_calls: [call] };
      }

      const text = compose(messages, tools, results, context);
      onDelta?.(text);
      return { text, tool_calls: [] };
    },
  };
}
