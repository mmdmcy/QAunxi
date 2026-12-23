import { describe, it } from "node:test";
import { expect } from "./expect.ts";
import { evaluateWebEvidence } from "../checks/webChecks.ts";
import type { BrowserEvidence, ChecksConfig, WebTargetConfig } from "../core/types.ts";

describe("evaluateWebEvidence", () => {
  it("names undersized tap targets in finding evidence", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        tinyTapTargets: 1,
        tinyTapTargetDetails: [
          {
            label: "Privacy",
            tag: "a",
            href: "/privacy",
            width: 47,
            height: 20
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:tiny-tap-targets"
    );

    expect(finding?.evidence).toContain('a href=/privacy "Privacy" is 47x20px');
  });

  it("flags janky scroll performance", () => {
    const evidence = buildEvidence({
      performance: {
        scrollTested: true,
        cpuThrottleRate: 4,
        scrollDistance: 1600,
        durationMs: 1400,
        frameCount: 42,
        averageFps: 30,
        worstFrameMs: 124,
        longFramesOver50Ms: 4
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:scroll-jank"
    );

    expect(finding?.category).toBe("performance");
  });

  it("keeps isolated scroll frame stalls below high severity", () => {
    const evidence = buildEvidence({
      performance: {
        scrollTested: true,
        cpuThrottleRate: 4,
        scrollDistance: 1600,
        durationMs: 1400,
        frameCount: 60,
        averageFps: 41,
        worstFrameMs: 200,
        longFramesOver50Ms: 2
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:scroll-jank"
    );

    expect(finding?.severity).toBe("medium");
  });

  it("flags overlapping text evidence", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        textOverlaps: [
          {
            scrollY: 120,
            firstText: "learn",
            secondText: "ExampleLearn",
            firstRect: { x: 20, y: 10, width: 60, height: 28 },
            secondRect: { x: 30, y: 15, width: 90, height: 30 },
            overlapWidth: 50,
            overlapHeight: 23
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:text-overlap"
    );

    expect(finding?.evidence?.[0]).toContain('"learn" overlaps "ExampleLearn"');
  });

  it("flags visually muted images", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        imageCount: 1,
        mutedImages: [
          {
            src: "https://example.com/dragon.png",
            alt: "Mascot",
            width: 180,
            height: 180,
            opacity: 0.45,
            filter: "grayscale(1)",
            mixBlendMode: "normal"
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:muted-images"
    );

    expect(finding?.evidence?.[0]).toContain('"Mascot"');
  });

  it("flags duplicate large visuals in one section", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        duplicateVisuals: [
          {
            src: "https://example.com/ai-mascot.webp",
            occurrenceCount: 2,
            sectionLabel: "Pro AI coach",
            items: [
              {
                sourceType: "background",
                label: "section",
                tag: "div",
                x: 0,
                y: 1200,
                width: 420,
                height: 500
              },
              {
                sourceType: "img",
                label: "ExampleLearn AI coach mascot",
                tag: "img",
                x: 80,
                y: 1240,
                width: 260,
                height: 260
              }
            ]
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:duplicate-visuals"
    );

    expect(finding?.category).toBe("visual");
    expect(finding?.evidence?.[0]).toContain("appears 2 times");
  });

  it("flags large heavy visual effects", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        heavyEffects: [
          {
            label: "Main navigation",
            tag: "nav",
            position: "fixed",
            areaRatio: 0.08,
            filter: "none",
            backdropFilter: "blur(16px)",
            animationName: "none",
            transitionDuration: "0.25s"
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:heavy-effects"
    );

    expect(finding?.category).toBe("performance");
  });

  it("flags customer-facing internal jargon", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        confusingCopy: [
          {
            phrase: "local guest progress",
            category: "technical",
            snippet: "Local guest progress keeps data in this browser."
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:confusing-copy"
    );

    expect(finding?.category).toBe("content");
  });

  it("flags weak free-first conversion copy", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        confusingCopy: [
          {
            phrase: "sign up later",
            category: "business",
            snippet: "ExampleLearn first, sign up later."
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:confusing-copy"
    );

    expect(finding?.evidence?.[0]).toContain("sign up later");
  });

  it("flags product copy that narrows a multi-language roadmap to one demo language", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        confusingCopy: [
          {
            phrase: "single-language positioning",
            category: "business",
            snippet: "Learn Greek faster with ExampleLearn. Next languages are on the roadmap."
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:confusing-copy"
    );

    expect(finding?.category).toBe("content");
    expect(finding?.evidence?.[0]).toContain("single-language positioning");
  });

  it("flags account management copy in marketing footers", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        confusingCopy: [
          {
            phrase: "account-management footer copy",
            category: "business",
            snippet: "ExampleLearn: export your data or delete your account from your profile."
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:confusing-copy"
    );

    expect(finding?.evidence?.[0]).toContain("account-management footer copy");
  });

  it("flags unbalanced image layout", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        layoutImbalances: [
          {
            imageAlt: "Mascot",
            imageSrc: "https://example.com/dragon.png",
            imageRect: { x: 120, y: 400, width: 120, height: 120 },
            containerRect: { x: 20, y: 360, width: 350, height: 600 },
            imageAreaRatio: 0.07,
            emptyAreaRatio: 0.93
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:layout-imbalance"
    );

    expect(finding?.evidence?.[0]).toContain('"Mascot" occupies 7%');
  });

  it("flags safe interaction failures", () => {
    const evidence = buildEvidence({
      interactionExploration: {
        attempted: [
          {
            label: "Start free lesson",
            tag: "button",
            action: "click",
            ok: false,
            beforeUrl: "https://example.com",
            changedUrl: false,
            changedText: false,
            error: "button is detached"
          }
        ],
        hoverStabilityIssues: [],
        skipped: []
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:auto-interaction-failures"
    );

    expect(finding?.category).toBe("flow");
  });

  it("does not flag theme toggles as inert when text is unchanged", () => {
    const evidence = buildEvidence({
      interactionExploration: {
        attempted: [
          {
            label: "Switch to dark theme",
            tag: "button",
            action: "click",
            ok: true,
            beforeUrl: "https://example.com/practice",
            afterUrl: "https://example.com/practice",
            changedUrl: false,
            changedText: false
          }
        ],
        hoverStabilityIssues: [],
        skipped: []
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:inert-interactions"
    );

    expect(finding).toBeUndefined();
  });

  it("flags interactions that push the primary action down", () => {
    const evidence = buildEvidence({
      interactionExploration: {
        attempted: [
          {
            label: "Athens",
            tag: "button",
            action: "click",
            ok: true,
            beforeUrl: "https://example.com/practice",
            afterUrl: "https://example.com/practice",
            changedUrl: false,
            changedText: true,
            primaryActionShift: {
              labelBefore: "Check",
              labelAfter: "Continue",
              tag: "button",
              beforeY: 620,
              afterY: 760,
              deltaY: 140,
              beforeHeight: 56,
              afterHeight: 56
            }
          }
        ],
        hoverStabilityIssues: [],
        skipped: []
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:primary-action-shift"
    );

    expect(finding?.severity).toBe("high");
    expect(finding?.evidence?.[0]).toContain("delta 140px");
  });

  it("flags when no obvious customer journey entry can be inferred", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        interactionCandidates: [
          {
            index: 0,
            label: "Privacy",
            tag: "a",
            href: "/privacy",
            x: 20,
            y: 760,
            width: 80,
            height: 32
          }
        ]
      },
      customerJourneyExploration: {
        journeys: [],
        skipped: []
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:no-obvious-customer-journey-entry"
    );

    expect(finding?.severity).toBe("high");
    expect(finding?.evidence?.[0]).toContain("Privacy");
  });

  it("flags autonomous customer journeys that reach a dead end", () => {
    const evidence = buildEvidence({
      customerJourneyExploration: {
        journeys: [
          {
            entryLabel: "Start free lesson",
            entryTag: "button",
            inferredGoal: "try the product",
            ok: false,
            endedReason: "dead-end",
            steps: [
              {
                stepNumber: 1,
                actionLabel: "Start free lesson",
                actionTag: "button",
                beforeUrl: "https://example.com",
                afterUrl: "https://example.com/lesson",
                title: "Lesson",
                h1: ["Lesson"],
                changedUrl: true,
                changedText: true,
                textSample: "Lesson content",
                availableActions: [],
                continuationActions: [],
                pageErrors: []
              }
            ]
          }
        ],
        skipped: []
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:autonomous-customer-journey-breakdown"
    );

    expect(finding?.severity).toBe("high");
    expect(finding?.evidence?.[0]).toContain('"Start free lesson"');
  });

  it("flags menu hover layout shifts", () => {
    const evidence = buildEvidence({
      interactionExploration: {
        attempted: [],
        hoverStabilityIssues: [
          {
            triggerLabel: "English",
            triggerTag: "button",
            optionLabel: "Nederlands",
            movedElements: 2,
            maxDeltaX: 0,
            maxDeltaY: 9,
            maxSizeDelta: 0,
            evidence: ['"Hero heading" moved 0px x, 9px y, size delta 0px']
          }
        ],
        skipped: []
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:hover-layout-shift"
    );

    expect(finding?.severity).toBe("high");
    expect(finding?.evidence?.[0]).toContain('"English" option "Nederlands"');
  });

  it("flags cluttered duplicated navigation selectors", () => {
    const evidence = buildEvidence({
      dom: {
        ...baseDom(),
        navigationClutter: [
          {
            containerTag: "nav",
            containerLabel: "Home English Nederlands English",
            duplicateLabels: ["english"],
            localeControlCount: 3,
            localeControlLabels: ["English", "Nederlands", "English"],
            nativeSelectorLabels: ["Language EnglishNederlands"],
            localeControlWidthRatio: 0.22,
            containerWidth: 390,
            viewportWidth: 390
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:navigation-selector-clutter"
    );

    expect(finding?.category).toBe("visual");
    expect(finding?.evidence?.[0]).toContain("repeated selector labels: english");
  });

  it("flags missing mobile navigation when desktop exposes primary destinations", () => {
    const desktop = buildEvidence({
      viewport: { name: "desktop", width: 1440, height: 1000 },
      dom: {
        ...baseDom(),
        navigationItems: [
          navItem("Learn"),
          navItem("Practice"),
          navItem("Pricing"),
          navItem("Profile")
        ]
      }
    });
    const mobile = buildEvidence({
      dom: {
        ...baseDom(),
        navigationItems: []
      }
    });

    const finding = evaluateWebEvidence(target, [desktop, mobile], checks).find(
      (item) => item.id === "web:mobile:mobile-navigation-unreachable"
    );

    expect(finding?.severity).toBe("high");
    expect(finding?.evidence?.[0]).toContain("learn, practice, pricing, profile");
  });

  it("does not flag missing mobile links when an obvious menu toggle exists", () => {
    const desktop = buildEvidence({
      viewport: { name: "desktop", width: 1440, height: 1000 },
      dom: {
        ...baseDom(),
        navigationItems: [
          navItem("Learn"),
          navItem("Practice"),
          navItem("Pricing")
        ]
      }
    });
    const mobile = buildEvidence({
      dom: {
        ...baseDom(),
        navigationItems: [navItem("Menu", { isMenuToggle: true })],
        menuToggleCandidates: [
          {
            label: "Menu",
            tag: "button",
            x: 340,
            y: 16,
            width: 44,
            height: 44,
            revealedLabels: ["learn", "practice", "pricing"]
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [desktop, mobile], checks).find(
      (item) => item.id === "web:mobile:mobile-navigation-unreachable"
    );

    expect(finding).toBeUndefined();
  });

  it("matches repeated mobile menu labels to primary destinations", () => {
    const desktop = buildEvidence({
      viewport: { name: "desktop", width: 1440, height: 1000 },
      dom: {
        ...baseDom(),
        navigationItems: [
          navItem("Learn"),
          navItem("Practice"),
          navItem("Pricing"),
          navItem("Leaderboard"),
          navItem("Profile")
        ]
      }
    });
    const mobile = buildEvidence({
      dom: {
        ...baseDom(),
        navigationItems: [navItem("Menu", { isMenuToggle: true })],
        menuToggleCandidates: [
          {
            label: "Menu",
            tag: "button",
            x: 340,
            y: 16,
            width: 44,
            height: 44,
            revealedLabels: [
              "learn learn",
              "practice practice",
              "pricing pricing",
              "leaderboard leaderboard",
              "profile profile"
            ]
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [desktop, mobile], checks).find(
      (item) => item.id === "web:mobile:mobile-menu-missing-primary-destinations"
    );

    expect(finding).toBeUndefined();
  });

  it("flags mobile menu toggles that do not reveal primary destinations", () => {
    const desktop = buildEvidence({
      viewport: { name: "desktop", width: 1440, height: 1000 },
      dom: {
        ...baseDom(),
        navigationItems: [
          navItem("Learn"),
          navItem("Practice"),
          navItem("Pricing")
        ]
      }
    });
    const mobile = buildEvidence({
      dom: {
        ...baseDom(),
        navigationItems: [navItem("Menu", { isMenuToggle: true })],
        menuToggleCandidates: [
          {
            label: "Menu",
            tag: "button",
            x: 340,
            y: 16,
            width: 44,
            height: 44,
            revealedLabels: []
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [desktop, mobile], checks).find(
      (item) => item.id === "web:mobile:mobile-menu-does-not-reveal-navigation"
    );

    expect(finding?.severity).toBe("high");
    expect(finding?.evidence?.[2]).toContain("none detected");
  });

  it("flags mobile menus that reveal only part of the primary journey", () => {
    const desktop = buildEvidence({
      viewport: { name: "desktop", width: 1440, height: 1000 },
      dom: {
        ...baseDom(),
        navigationItems: [
          navItem("Learn"),
          navItem("Practice"),
          navItem("Pricing"),
          navItem("Leaderboard")
        ]
      }
    });
    const mobile = buildEvidence({
      dom: {
        ...baseDom(),
        navigationItems: [navItem("Menu", { isMenuToggle: true })],
        menuToggleCandidates: [
          {
            label: "Menu",
            tag: "button",
            x: 340,
            y: 16,
            width: 44,
            height: 44,
            revealedLabels: ["learn"]
          }
        ]
      }
    });

    const finding = evaluateWebEvidence(target, [desktop, mobile], checks).find(
      (item) => item.id === "web:mobile:mobile-menu-missing-primary-destinations"
    );

    expect(finding?.severity).toBe("medium");
    expect(finding?.evidence?.[2]).toContain("practice, pricing, leaderboard");
  });

  it("flags janky click transition performance", () => {
    const evidence = buildEvidence({
      interactionExploration: {
        attempted: [
          {
            label: "Pricing",
            tag: "a",
            href: "/pricing",
            action: "click",
            ok: true,
            beforeUrl: "https://example.com",
            afterUrl: "https://example.com/pricing",
            changedUrl: true,
            changedText: true,
            transitionPerformance: {
              tested: true,
              cpuThrottleRate: 4,
              durationMs: 1200,
              frameCount: 30,
              averageFps: 25,
              worstFrameMs: 190,
              longFramesOver50Ms: 5
            }
          }
        ],
        hoverStabilityIssues: [],
        skipped: []
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:click-transition-jank"
    );

    expect(finding?.severity).toBe("high");
    expect(finding?.evidence?.[0]).toContain('"Pricing" averaged 25.0 FPS');
  });

  it("does not flag borderline click timing as janky", () => {
    const evidence = buildEvidence({
      interactionExploration: {
        attempted: [
          {
            label: "Practice",
            tag: "a",
            href: "/practice",
            action: "click",
            ok: true,
            beforeUrl: "https://example.com",
            afterUrl: "https://example.com/practice",
            changedUrl: true,
            changedText: true,
            transitionPerformance: {
              tested: true,
              cpuThrottleRate: 4,
              durationMs: 1200,
              frameCount: 62,
              averageFps: 46,
              worstFrameMs: 233,
              longFramesOver50Ms: 2
            }
          }
        ],
        hoverStabilityIssues: [],
        skipped: []
      }
    });

    const finding = evaluateWebEvidence(target, [evidence], checks).find(
      (item) => item.id === "web:mobile:click-transition-jank"
    );

    expect(finding).toBeUndefined();
  });
});

const target: WebTargetConfig = {
  id: "web",
  kind: "web",
  url: "https://example.com",
  requiredText: [],
  interactions: []
};

const checks: ChecksConfig = {
  viewports: [],
  minTapTargetSize: 32,
  maxConsoleErrors: 0,
  maxFailedRequests: 0,
  maxSafeInteractions: 0,
  maxJourneySeeds: 0,
  maxJourneySteps: 1,
  maxHoverCandidates: 0,
  maxMenuToggles: 0,
  maxVisualScrollScreenshots: 8
};

function buildEvidence(overrides: Partial<BrowserEvidence> = {}): BrowserEvidence {
  return {
    targetId: "web",
    viewport: { name: "mobile", width: 390, height: 844, isMobile: true },
    screenshotPath: "/tmp/screenshot.png",
    consoleEvents: [],
    pageErrors: [],
    flowErrors: [],
    failedRequests: [],
    riskyResponses: [],
    dom: baseDom(),
    visual: {
      width: 390,
      height: 844,
      uniqueColorBuckets: 10,
      entropy: 1,
      mostlyBlank: false,
      darkRatio: 0,
      lightRatio: 0
    },
    performance: {
      scrollTested: false,
      cpuThrottleRate: 1,
      scrollDistance: 0,
      durationMs: 0,
      frameCount: 0,
      averageFps: 0,
      worstFrameMs: 0,
      longFramesOver50Ms: 0
    },
    interactionExploration: {
      attempted: [],
      hoverStabilityIssues: [],
      skipped: []
    },
    customerJourneyExploration: {
      journeys: [
        {
          entryLabel: "Start",
          entryTag: "button",
          inferredGoal: "try the product",
          ok: true,
          endedReason: "progressed",
          steps: []
        }
      ],
      skipped: []
    },
    durationMs: 1,
    ...overrides
  };
}

function baseDom(): BrowserEvidence["dom"] {
  return {
    title: "Example",
    finalUrl: "https://example.com",
    h1: [],
    textLength: 0,
    visibleTextSample: "",
    imageCount: 0,
    imagesMissingAlt: 0,
    buttonCount: 0,
    unnamedButtons: 0,
    inputCount: 0,
    unlabeledInputs: 0,
    tinyTapTargets: 0,
    tinyTapTargetDetails: [],
    textOverlaps: [],
    mutedImages: [],
    duplicateVisuals: [],
    heavyEffects: [],
    layoutImbalances: [],
    navigationClutter: [],
    navigationItems: [],
    menuToggleCandidates: [],
    confusingCopy: [],
    copySurfaces: [],
    interactionCandidates: [],
    hasHorizontalOverflow: false,
    documentWidth: 390,
    viewportWidth: 390
  };
}

function navItem(label: string, overrides: Partial<BrowserEvidence["dom"]["navigationItems"][number]> = {}): BrowserEvidence["dom"]["navigationItems"][number] {
  return {
    label,
    normalizedLabel: label.toLowerCase(),
    tag: "a",
    href: `/${label.toLowerCase()}`,
    x: 0,
    y: 0,
    width: 80,
    height: 40,
    isLocaleControl: false,
    isMenuToggle: false,
    isBrandLike: false,
    ...overrides
  };
}
