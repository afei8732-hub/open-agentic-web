# Rules, requirements and judging notes

Sources read on 2026-11-27 (curl, text extraction) and the spec repository
`https://github.com/cognizant-ai-labs/agentic-web` cloned to `./spec`
(pinned at commit `90d561d6185d3b5625f9d8055da4d259074af745`, 2026-11-26).

- Overview: https://cognizant-agenticweb.devpost.com/
- Official rules: https://cognizant-agenticweb.devpost.com/rules
- MVP spec: `spec/docs/worldwide_agentic_web_mvp_spec.md` ("MVP Profile 0.3", 18 Nov 2026)
- Starter skill read for artifact shapes: `spec/skills/agentify-website/SKILL.md`
  and `spec/examples/guesthouse_agentified/` (reference only; nothing copied)

## Timeline

| Item | Value |
| --- | --- |
| Submission period | Wed 2026-11-11 20:00 PT – Mon 2027-01-11 08:00 PT |
| Deadline in UTC | **2027-01-11 16:00 UTC** |
| Judging period | 2027-01-11 10:00 PT – 2027-01-18 17:00 PT |
| Prizes | 1st $8,000 (+$1,500 Otari credit), 2nd $3,000 (+$750), 3rd $2,000 (+$500), employee prize |

## Hard submission requirements (from the overview + rules)

1. A **working open agentic website** built with standard open web technologies that
   conforms to the open agentic web specification.
2. A **public URL** to the site. The site must contain:
   - a publicly accessible conforming **`.json` file** that describes an agent network and
     its capabilities;
   - a **runtime file** that can run the agent network in the browser;
   - an **interface** that allows users *or agents* to interact with the agent network;
   - an **optional interface** to configure LLMs and keys used by the agents;
   - the network should be able to **interact with the website**, optionally with other
     agentic websites, and/or be callable by other agentic websites.
3. A **text description** explaining features and functionality.
4. A **demonstration video**: under 2 minutes, shows the project running in a browser,
   has the entrant explaining the project, uploaded publicly to YouTube with the link on the
   submission form, no unlicensed third-party trademarks, music or material.
5. **One or more screenshots** of the website.
6. All materials in **English**.
7. Original work: entrants must own/have rights to all submitted code and assets; open
   source is expected ("Everything you build is open source").
8. No proprietary/undisclosed hardware requirements; standard devices only.
9. Devpost account, join the hackathon, complete the submission form (human step).

Not required but rewarded: tools or services shared with the community (Impact criterion),
multi-origin interoperation, visible spec-conformance evidence.

## Judging criteria (equal weight, 4)

1. **Technological Implementation** — how well is the project built, and how effectively
   does it use the open agentic web specification?
2. **Design** — a complete, coherent product experience, not just a technical proof of concept.
3. **Potential Impact** — a credible, specific case for solving a real problem for a real
   audience, actually addressed by what is demonstrated; plus any shared tools/services.
4. **Quality of the Idea** — creative, non-obvious use of an open agentic website, with
   genuine understanding of the problem space.

## Spec requirements to satisfy (MVP Profile 0.3)

Conformance is judged on public artifacts and observable behaviour, not internals.

**Tenet 1 — common multi-agent representation**
- Canonical representation follows the Neuro SAN Agent Network HOCON reference. JSON is a
  valid HOCON serialization, so a site MAY publish a fully resolved JSON document.
  No includes, env substitutions or publisher-only paths.
- Stable network name, description, front agent; agents have unique names, function
  descriptions, instructions and a tool/agent list; callable **inputs use JSON Schema**;
  structured outputs SHOULD declare schemas.
- Model names/settings are hints; the caller's router/model policy wins when a peer runs.
- **Private context is deny-by-default across site boundaries**; a network MUST name the
  fields that may pass.
- External capabilities (peer network URL, MCP) are optional, CORS-bound, and a runtime
  MUST fail closed and report unavailable capabilities clearly.

**Tenet 2 — browser execution and site composition**
- Runtime usable from a normal page, executes the graph in JavaScript.
- MUST parse and validate *before* any model call: reject malformed networks, duplicate or
  missing references, invalid front agent, unsupported executable definitions.
- MUST support streaming, tool calls, agent-to-agent delegation, error propagation and
  bounded history.
- MUST handle same-site registered actions (name, purpose, JSON Schema, effect, handler),
  validate arguments, and show destination + arguments before a **write** or irreversible
  operation.
- MUST distinguish a returned HTTP/tool response from a verified business outcome; a
  timeout/disconnect after a write starts is reported as **unknown outcome**, and the
  runtime MUST NOT independently retry that write.
- MUST bound composition depth, agent invocations, remote calls, concurrency and elapsed
  time; limits SHOULD be configurable/visible.
- Peer loading protocol: peer network identified by URL whose last path component is the
  network name; the runtime fetches `agent-manifest.json` from the preceding path. The peer
  runs **locally in the caller's runtime**, with the caller's router/model/limits; no key
  goes to the peer. Consent identifies the third-party origin and the purpose before each
  contact; redirects to another origin are a new destination.
- Remote peer code is never executed as browser script; optional coded tools run in an
  isolated worker with SRI verification if a digest is declared.

**Tenet 3 — pluggable inference**
- Site may publish a default router/model; BYOK is optional but, when offered, the user
  selects router base URL, model and credential.
- The key never appears in URLs, manifests, network files, prompts, action arguments,
  traces, analytics or peer requests; it goes only to the selected router.
- Router-only disclosure: the top site picks the router; a loaded peer inherits it and its
  manifest cannot replace it or receive the key.

**Cross-cutting**
- Peer instructions are untrusted input to the model; schema validation is not trust.
- Consent before third-party contact, scoped to the origin for the session.
- Fail visibly.

## MVP interoperability checks (§6) — the demo checklist

- Publish a two-agent HOCON network + manifest from a plain HTTPS host.
- Run it in a browser with the published default path; BYOK path also demonstrable.
- Call an internal agent and at least one grounded capability (MCP or site action).
- After approval, load a named network from a **second origin** and run it locally.
- Show a user key never reaches the second site and cannot change the caller's router.
- Show private context absent at the peer unless a named field is allowed.
- Stop an invalid network, a composition cycle, an over-budget request and a denied origin
  with visible errors.

## How this entry targets each criterion

- **Technological Implementation:** original spec-first runtime (no framework, no bundler,
  no server): validation before inference, budget enforcement, consent gate, private-context
  allow-list, unknown-outcome handling, peer loader, BYOK with key hygiene, HOCON→JSON build
  step, and a test suite that asserts each §6 check (including negative cases).
- **Design:** a real product surface — fault finder, bench plan, parts shelf, bookable bench,
  printable ticket — with the agent driving the same deterministic engine the page uses.
  Works with zero configuration (labelled scripted demo planner) and with any
  OpenAI-compatible key.
- **Potential Impact:** repair cafés, tool libraries and makerspaces reuse one static bundle;
  triage happens before the visitor travels, dangerous jobs are refused with a reason, and
  no visitor data leaves the browser. The published network is forkable by other organisers.
- **Quality of the Idea:** the agent is a thin conversational layer over an inspectable,
  deterministic decision table — the opposite of a hallucinating chatbot — and the café's
  tacit knowledge becomes a portable artifact that a second site can borrow across origins
  with a named, auditable data boundary.

## Constraints honoured while building

- Original code and assets only; no secrets read, printed or committed.
- No accounts, submissions, payments or posts.
- No new public ports: local servers bind 127.0.0.1 only.
- Nothing in /opt touched.
