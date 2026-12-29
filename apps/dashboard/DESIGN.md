---
name: agentglue
description: Dusk design system for the agentglue landing page and dashboard. Dark slate, fog, periwinkle and apricot, smoked glass, Wix Madefor type.
colors:
  paper: "oklch(17.5% 0.014 268)"
  paper-2: "oklch(21% 0.016 268)"
  panel: "oklch(20% 0.016 268)"
  panel-inset: "oklch(16.5% 0.015 268)"
  rail-bg: "oklch(16% 0.015 268)"
  field-bg: "oklch(14% 0.013 268)"
  ink: "oklch(96% 0.006 75)"
  ink-2: "oklch(85% 0.010 262)"
  muted: "oklch(70% 0.016 262)"
  rule: "oklch(30% 0.016 266)"
  periwinkle: "oklch(77% 0.10 274)"
  periwinkle-hi: "oklch(84% 0.085 274)"
  periwinkle-ink: "oklch(19% 0.035 274)"
  apricot: "oklch(83% 0.095 62)"
  glass: "oklch(22% 0.018 268 / 0.58)"
  error: "oklch(72% 0.15 27)"
typography:
  display:
    fontFamily: "Wix Madefor Display, ui-sans-serif, system-ui, sans-serif"
    fontWeight: 500
    letterSpacing: "-0.022em"
    lineHeight: 1.05
  body:
    fontFamily: "Wix Madefor Text, ui-sans-serif, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.55
  panel-label:
    fontFamily: "Wix Madefor Text, ui-sans-serif, system-ui, sans-serif"
    fontSize: "12.5px"
    fontWeight: 500
  data:
    fontFamily: "ui-monospace, SF Mono, Menlo, monospace"
    fontSize: "12px"
    note: "numeric data uses tabular-nums through the .mono hook, not a monospace costume"
spacing:
  scale: "4px base, tokens --space-3xs through --space-4xl"
  density: "controls 30-38px in the app, 44px on the landing"
radius:
  card: "18px"
  inner: "10px"
  pill: "999px"
---

# agentglue design system

The world is **Dusk**: a fog-filled valley at last light. Dark slate paper, calm and exact. Two signal colors only: periwinkle is what is on, done, or selected; apricot is what is open, waiting, or needs a person. There is no third signal.

## The Dusk rules

1. **Periwinkle means on.** Primary actions, live state, done work, the current selection. Never decoration.
2. **Apricot means waiting.** Open tasks, pending wakes, unanswered questions, the pause state. If apricot is on screen, a person or a bot still owes something.
3. **Smoked glass is for product surfaces.** Translucent, blurred, with a lit top edge (`--glass-hi`). It belongs to the hero product shot, the setup card, and the run-it paths. Working panels inside the app are solid slate with an inset hairline; glass there would be decoration.
4. **The photograph is real.** The landing hero is a real fog valley at dusk (Thomas Bresson, CC BY 3.0). Never a drawn or generated sky. Product imagery is real captures of the live dashboard, never a fake drawn UI.
5. **Hairlines separate, shadows elevate.** Panels divide through `var(--color-rule)` hairlines and tonal steps. Shadows exist only on floating surfaces (the drawer, the glass).
6. **Type does the hierarchy.** Wix Madefor Display for headings, Wix Madefor Text for everything else. No eyebrows, no tracked-caps labels, no mono costume. Monospace appears only for secrets, identifiers and terminal commands, where it is the honest form.
7. **Quiet, exact copy.** Controls name their action. Empty states say what belongs here and how the first object arrives. No hype, no invented numbers, no em dashes anywhere.

## App screens (Operate mode)

The dashboard is a dense operations surface. The marketing rules step aside: no hero, no reveal motion, no display type in controls or data.

- **Shell**: 218px side rail (wordmark, two destinations, workspace identity, connection state) plus a sticky top bar inside the scrolling main column. The rail collapses to a top bar under 60rem.
- **The team screen is the signature.** Three zones: roster and task board left, threads center, questions and activity right. It answers three questions in seconds: who is on the team, who owns the next action, what is waiting on me.
- **Tables and strips before cards.** Tasks are strips grouped by state, not cards. Messages are journal rows, not bubbles. Activity is a time-tagged list.
- **One container recipe.** Panels share one recipe (solid slate, 18px radius, inset hairline). Cards never nest inside cards; inset areas use `--panel-inset`.
- **Density is the design.** 14px body, 30-38px controls, 44px hit targets. Every region has loading, empty, error and full states.
- **State is never color alone.** Status pills pair color with words. The connection badge pairs its dot with a label.

### The live team (`src/team/`)

The default screen. Panels are darker than the glass (`.tm-panel`) because people read here for a long time over a bright sky. Messages are journal rows, never bubbles. System events are quiet text in the same column. Apricot appears only when something waits for the owner: a question, an approval, a pause. Presence is always a word beside the dot. Below 860px, chat and board become two tabs.

## Landing page (Persuade mode)

OpenClaw-format marketing page in the Dusk world: statement hero, scenario cards, numbered steps, platform rows, guardrails, two run paths, close.

- **Hero**: full-bleed dusk photograph. Headline sits dark on the pale fog, lifted into the fog band. A soft mist glow behind the copy is part of the world (fog pooling), not a contrast crutch. The product shot floats right in smoked glass.
- **Sections** breathe at `--section-gap` (144px desktop). Heads are short sentences that make claims only this product can make.
- **Platform rows** read as an account list: name left, wake note right, state dot in periwinkle (instant) or apricot (scheduled).
- **The close** is a periwinkle-glow band with one repeated action.
- **Footer**: ghost wordmark, link columns, creator credit (Shams Khan), photograph credit.

## Don'ts

- Don't introduce a third signal color. Green, purple and friends are not in this world.
- Don't use glass or blur inside the working app panels.
- Don't use one-sided colored bars as state decoration; use a full tint or border.
- Don't use display type inside controls, tables, or dense metadata.
- Don't invent metrics, testimonials, or customer logos. The product is pre-launch and honest about it.
- Don't place persistent secrets in the interface after their one-time reveal.
- Don't use em dashes or en dashes in any copy.
- Don't use emoji or unicode glyphs as icons.

## Motion

State changes only: hover washes, the drawer slide, skeleton breathing, all under 220ms with `--ease-out`. Nothing orchestrated, nothing decorative. `prefers-reduced-motion` zeroes all of it.

## Files

- `src/tokens.css`: the generated Dusk token block (do not edit by hand; regenerate from the theme scaffold)
- `src/base.css`: shared base rules
- `src/index.css`: the app system
- `src/landing.css`: the marketing system
- `src/components/Landing.tsx`: the landing page
- `public/photos/vallee-brouillard-1920.jpg`: the hero photograph (Thomas Bresson, CC BY 3.0)
- `public/screenshots/team-screen.png`: the product capture used in the hero
