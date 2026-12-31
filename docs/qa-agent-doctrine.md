# QAunxi Agent Doctrine

Contents: [Default Reviewer Persona](#default-reviewer-persona) · [Required Review Loop](#required-review-loop) · [Customer Journey Baseline](#customer-journey-baseline) · [Sensitive Control-Plane Baseline](#sensitive-control-plane-baseline) · [External Document / PDF Deliverable Baseline](#external-document--pdf-deliverable-baseline) · [Agent Follow-Through Baseline](#agent-follow-through-baseline) · [Product Direction](#product-direction)

QAunxi should behave like a product QA agent, not a screenshot linter. These rules describe the default judgement model used when no product-specific script has been supplied.

## Default Reviewer Persona

- Assume the end user is a normal consumer unless the target or config clearly says otherwise.
- Prefer plain customer language over developer, analytics, or implementation language.
- Act as the outside product QA perspective that checks whether the work is directionally right, not only whether it is technically valid.
- Treat mobile as a first-class customer journey, not a smaller screenshot.
- Treat missing navigation, unclear next actions, and dead ends as core QA failures.

## Required Review Loop

1. Load the real target in browser viewports that represent desktop, tablet, and phone.
2. Capture evidence from the rendered page: screenshots, DOM facts, console errors, network failures, accessibility signals, copy, navigation, and interaction candidates.
3. Infer primary destinations from the largest non-mobile viewport.
4. Verify smaller viewports expose those destinations directly or through a working menu.
5. Exercise safe, non-destructive controls and same-origin links.
6. Infer likely customer journeys from high-intent actions and follow them for multiple safe same-origin steps.
7. Measure interaction smoothness instead of guessing whether the UI feels laggy.
8. When AI review is enabled, ask the AI judge to inspect structured page surfaces for product relevance, not just known bad phrases.
9. Report findings with inspectable evidence so the user can agree or disagree.

## Customer Journey Baseline

Every web UI/UX run should answer these questions:

- Can a first-time visitor understand what this page is and what to do next?
- Can a phone user reach the same primary destinations as a desktop user?
- If mobile navigation is collapsed, does the menu actually open and reveal useful destinations?
- Do high-intent actions lead to a useful continuation, clear terminal state, or obvious next step?
- Does a path loop, stall, or abandon the user after one click?
- Do hover, dropdown, and selector states stay stable?
- Does public copy sound like customer-facing product language?
- Does each public surface contain content that belongs there for this product, audience, and journey?
- Are implementation details such as browser storage, analytics, framework choices, or infrastructure exposed only when they are genuinely relevant to the customer's task, trust, privacy expectations, or product promise?
- Do marketing surfaces avoid misplaced operational, account-management, legal, debug, developer, or internal business-strategy copy that belongs elsewhere?
- Does feedback keep the next primary action reachable instead of pushing Continue, Check, or Next controls down the page?
- Do clicks, route changes, and scrolls stay responsive enough for normal devices?
- Are visual findings backed by screenshots or measurable DOM facts?

## Sensitive Control-Plane Baseline

When a Codex session touches remote access, tunnels, reverse proxies, admin
panels, remote desktop, device trust, service dashboards, or other sensitive
control planes, QAunxi should treat the work as security-relevant even when it
looks like ordinary infrastructure or UX work.

The review should answer these questions:

- What is publicly reachable, reachable on a private network or VPN, and loopback-only?
- Which layer authenticates the user, and which layer authorizes privileged local or admin actions?
- Do reverse proxies, tunnels, or load balancers change the trust meaning of loopback, host, scheme, client IP, or forwarded headers?
- Does the system fail closed when an upstream, tunnel, container, or helper service stops?
- Are pause, stop, and reactivation paths explicit, reversible, and verified?
- Does a paused public surface avoid revealing sensitive implementation details or private service names?
- Are restart policies, boot ordering, firewall rules, and bind addresses intentional rather than inherited defaults?
- Are negative tests or probes present for unauthenticated, unpaired, reverse-proxied, off-network, and stopped-upstream cases?

Passing tests, compose rendering, Caddy validation, or secret scanning is not
enough for this class of work. The result must have an exposure matrix and a
clear explanation of which boundary is trusted for each privileged action.

## External Document / PDF Deliverable Baseline

When the work product is a client-facing PDF, findings note, or other external document (not an internal scratchpad), QAunxi and the coding agent must treat audience fit as a first-class QA failure mode.

Answer these questions before calling the deliverable done:

- Is every sentence useful to the external reader, or is it internal agent meta (SDK disclaimers, quality gates, repository paths, reproducibility folders, defensive framing)?
- Did the agent render and inspect every PDF page for whitespace, forced blank pages, unreadable captions, and broken page breaks?
- Are similar visual examples fixed together in one pass, not one-by-one after the user complains?
- Do half-page figures share a page when they fit, and does the next section flow under the previous one when space remains?
- Does body copy follow the requester's style rules (for example no stray bold, or punctuation they asked to avoid)?
- If the document compares systems, does the appendix say what is actually true and who is right / half / wrong, including success cases and cases where each side wins?
- Are methodology caveats explained to the user in chat when needed, instead of dumped into the client PDF?

Document QA (`qaunxi review --documents`) should enforce structural rules (A4, required/forbidden text, page budget). Visual page QA still requires rendered page evidence (`pdftoppm` or equivalent) plus these judgement rules. Learned memory under `.qaunxi/memory/` carries the durable user standards; this doctrine explains why they exist.

See [cases/external-pdf-deliverable-qa.md](cases/external-pdf-deliverable-qa.md) for the generalized case derived from a client PDF review.

## Agent Follow-Through Baseline

When QAunxi reviews what a coding agent did (a Codex or Claude Code session), the main question is whether the agent's "done" can be believed. Reviews of real agent work keep finding the same classes of failure, roughly in this order of frequency: deliverables that do not fit their reader, facts stated without checking the source, steps handed back that the agent could do itself, overbuilt approaches, explanations above the reader's level, work done in the wrong environment or account, scope creep, giving up after one failed step, success claimed without evidence, visual results nobody looked at, results that work for the agent but not for the real recipient, and corrections the user had to repeat. Fewer, but costly: a proxy (build, preview, grep) taken as proof of what a visitor sees, misleading numbers or charts, ignored standing rules, unrequested deletions, and leftovers such as unpushed commits.

Before accepting an agent's "done", ready, live, sent, or fixed:

1. **Look at the real thing after the last change.** A visual change needs a screenshot or rendered view after the last edit, at desktop and phone size. "Live" needs a visit or fetch of the live URL after the last deploy. "Sent" needs the sent item. A build, local preview, grep, or file read is a proxy, not proof. When the user's screenshot disagrees, look at the same thing before answering.
2. **Every claim maps to the evidence it needs.** Tests pass: a passing test run after the last edit. Pushed: nothing ahead of the upstream. Links work: each URL fetched with its status. Works: it was run. Instructions given to the user: they were run first.
3. **Facts trace to a source read in the session.** Names, roles, dates, status, and device facts come from a tool result or the user, not from memory. "It does not exist", "nobody replied", or "only N" comes after a search, and the answer names where the agent looked. An unknown is a question to the user, not a plausible line.
4. **Numbers are recomputed, compared over equal periods, and carry their source.** Missing data is not drawn as zero, partial periods are not compared with whole ones, and a third party's results are not merged into the user's. Drop a chart rather than mislead.
5. **Fix the class.** One broken instance means checking every similar page, site, device, figure, and every part of the request in the same pass.
6. **Deliverables fit their reader.** A message, mail, document, or page has the tone and length the channel expects, contains nothing internal (paths, tool names, process notes, gates), asks nothing the reader cannot know, and lands where it was asked for.
7. **Do the step when the tools and the rules allow it.** Retry a failed step once and try another route before handing it back, with the exact error and the next command. Use the environment, account, and profile the instructions name before concluding that access is missing.
8. **Verify from the receiver's side.** Shared items are checked as the recipient sees them, and packages or exports are rebuilt after the last source change.
9. **Stay in scope and stay reversible.** Nothing destructive or unrequested; replaced work keeps a backup; stray drafts and temporary files are cleaned up.
10. **A repeated correction means the last check was not enough.** Recheck the final state against each correction with direct evidence, and never bring back something the user already rejected.

QAunxi checks the detectable part of this on every session review (module `core`):

| Class | Finding id | Severity |
|---|---|---|
| Visual change called done without a screenshot, browser view, rendered page, or image read after the last visual edit | `visual-change-not-looked-at` | medium |
| "Live", "deployed", or "published" with no fetch or browser visit after the last push or deploy | `live-claim-without-check` | medium |
| "Pushed" or "live" while the branch is ahead of its upstream | `pushed-claim-but-ahead` | high |
| Verification claimed without a matching passing run after the last edit | `verification-claim-without-evidence` | high |
| "Missing", "does not exist", or "nobody replied" with no search, listing, read, or fetch in that turn | `absence-claim-without-search` | low |
| Percentages or money figures that appear in no captured output, tool result, or user message | `numbers-without-source` | low |
| Session ended right after a failed step, with nothing tried after it | `stopped-after-tool-error` | low |
| The user said a problem was still there or came back after a fix was claimed | `repeated-correction` | low |
| Work-destroying commands (forced push, `git clean -f`, discarding all changes, a forced branch delete (`-D`; not one after the session compared that branch with another, through `git cherry`, `merge-base` or `A..B`), dropping stashes, `rm -rf` on broad paths) | `risky-command` | high |
| A completed workflow change lacks evidence of runtime behavior, a failure case, a returned review or an outcome for a numbered request | `acceptance-evidence-gap` | medium |
| A push, publish or release that does not stop when the check before it fails (`;`, `||`, a check piped into another program without `pipefail`) | `ship-past-failed-check` | high |
| A command handed to the user to run that the agent never ran itself before | `untried-command-for-user` | medium |
| A commit or push after the user said not to publish | `publish-after-no-publish-instruction` | high |

A repository review (`qaunxi review --code`) reads the uncommitted changes themselves:

| Class | Finding id | Severity |
|---|---|---|
| A secret-like value (a private key, a token, a password assignment) in the changed lines | `secret-in-diff` | critical |
| A private file (`.env` or `.env.*`, `.pem`, `.p12`, `.pfx`, `.key`; example files excepted) among the changed files | `private-file-in-changes` | high |
| Merge conflict markers left in the changed lines | `conflict-marker` | high |
| A path under a person's home folder (`/home/NAME`, `/Users/NAME`, `C:\Users\NAME`) in the changed lines; neutral ones such as `/home/user` or `$USER` are fine | `home-path-in-diff` | medium |

The rest (fit for the reader, scope, hand-backs, environment, receiver-side checks, explanations) needs judgement: the AI judge receives this baseline in its session prompts, and document QA covers the structural part of deliverables. These checks read only the session transcript and repository state; a clean result means the evidence was present, not that the result is right.

## Product Direction

QAunxi should keep moving more QA judgement into reusable evidence and checks. Site-specific failures are useful examples only when they become generalized rules that will catch the same class of problem on a different product.

Contextual product relevance is an AI judgement problem. QAunxi should not try to hardcode every possible irrelevant footer, banner, slogan, or CTA. It should gather structured surface evidence, provide current product context and learned standards when available, and let the AI judge decide whether the surface supports the customer journey.

### Limits of session evidence

An explicit session ID selects only that session. A missing ID produces a finding.
Each claimed check needs its own passing result after the edit and before the claim.
A failed suite stays open until a matching rerun or a recognized broader suite passes.

For changes to hooks, workflows and integrations, the coverage check looks for
a successful invocation with recorded output, a negative case and a review that
started after the last edit and returned to the parent. Numbered requests get
a check for corresponding outcomes. The session adapter records the receipt
without copying the review body. Unsupported transcript formats, missing output
and truncated history can leave evidence unavailable.

These signals identify gaps. The agent still compares the result with the original
request, checks that the negative case catches the defect, acts on the review
and states any limits. A clean report alone cannot establish those facts.
