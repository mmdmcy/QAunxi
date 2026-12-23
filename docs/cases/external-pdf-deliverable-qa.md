# Case: External PDF Deliverable QA

Derived from a review of a client-facing findings PDF, generalized so it applies to any external document.

## What Went Wrong (class of failures)

An agent produced a client-facing PDF and repeatedly forced the user to do visual and editorial QA. Failures clustered into these classes:

1. Internal meta in the client document (SDK notes, quality gates, repository or reproducibility paths, the recipient's brand where it adds nothing).
2. Incomplete self-QA: only the complained example was fixed; siblings kept the same bug.
3. Layout waste: forced page breaks, empty half pages, appendix intro isolated on its own page.
4. Unreadable baked-in panel text after PDF downscale; captions that showed raw scores without saying what is true.
5. Comparison bias: mostly failure examples for one side, without clear both-good / A-wins / B-wins balance.
6. Style noise: stray bold through early sections and punctuation the requester had asked to avoid.
7. Wrong channel: defensive methodology explained inside the PDF instead of (or as well as) to the user in chat.

## Generalized Rules

| Rule | Check |
|---|---|
| Audience-facing only | Forbidden internal phrases / path dumps / brand lines unless requested |
| Render-before-handoff | Every PDF page rendered and inspected by the agent |
| Fix the class | One visual bug => all similar figures in the same pass |
| Pack the page | Flow text under previous section; pair half-height figures |
| Readable panels | Side text must stay legible after page fit; no tiny baked captions |
| Verdict captions | State ground truth and right / half / wrong per system |
| Balanced appendix | Include both-good, A-better, and B-better cases |
| Style | Body copy follows the requester's style rules (no stray bold, no punctuation they asked to avoid) |
| Channel split | Caveats to user in chat; PDF stays clean |

## How To Run With QAunxi

From the QAunxi checkout:

```bash
# structural document QA (local, deterministic)
node dist/cli.js review --documents /path/to/deliverable-dir-or-pdf --report

# confirm learned standards are active
node dist/cli.js codex memory list
```

Example document target rules for a client PDF folder:

```json
{
  "mode": "document-qa",
  "profile": "document",
  "targets": [
    {
      "id": "client-pdf",
      "kind": "document",
      "path": "./deliverable",
      "allowedExtensions": [".pdf"],
      "requireA4": true,
      "forbiddenText": [
        "Reproducibility",
        "SDK version",
        "Gates passed",
        "internal-model-name",
        "/home/"
      ],
      "render": "samples"
    }
  ]
}
```

Always pair that with a full page-render pass. Structural text rules will not catch whitespace or tiny panel typography by themselves.

## Keeping The Lessons

Turn the rules that matter to you into learned standards with `qaunxi codex memory add "..."` (one short rule each, for example "Before delivering a PDF, render every page and check whitespace, page breaks and captions."), so later sessions are reminded of them.
