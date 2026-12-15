---
name: agentglue dashboard
description: Dark operations interface for coordinating teams of autonomous AI bots.
colors:
  graphite-ground: "#070b11"
  rail-ink: "#0a111a"
  panel: "#0d151f"
  panel-raised: "#111b27"
  panel-inset: "#091018"
  hairline: "#1c2937"
  hairline-strong: "#2b3d50"
  text-primary: "#e5edf5"
  text-secondary: "#9aa9b8"
  text-muted: "#728397"
  signal-blue: "#68a8f8"
  signal-blue-strong: "#9cc7ff"
  signal-ink: "#07101d"
  state-cyan: "#55c7c9"
  state-green: "#55c783"
  state-amber: "#dfaa4f"
  state-red: "#df6f6f"
typography:
  display:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    fontSize: "22px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    fontSize: "16px"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "-0.01em"
  panel-label:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    fontSize: "12px"
    fontWeight: 760
    lineHeight: 1.2
    letterSpacing: "0.01em"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.45
    letterSpacing: "0em"
  data-mono:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, Liberation Mono, monospace"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.45
    letterSpacing: "-0.01em"
  micro:
    fontFamily: "-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    fontSize: "10px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "0.05em"
rounded:
  xs: "4px"
  sm: "5px"
  md: "6px"
  card: "7px"
  lg: "8px"
  xl: "10px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "10px"
  lg: "14px"
  xl: "16px"
  xxl: "28px"
components:
  button-primary:
    backgroundColor: "{colors.signal-blue}"
    textColor: "{colors.signal-ink}"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "34px"
  button-secondary:
    backgroundColor: "#152233"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.md}"
    padding: "0 12px"
    height: "34px"
  panel-surface:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.lg}"
  input-surface:
    backgroundColor: "{colors.panel-inset}"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.md}"
    padding: "8px 9px"
  status-pill:
    backgroundColor: "transparent"
    textColor: "{colors.text-secondary}"
    rounded: "{rounded.pill}"
    padding: "0 7px"
    height: "20px"
  operations-strip:
    backgroundColor: "#101a26"
    textColor: "{colors.text-primary}"
    rounded: "{rounded.sm}"
    padding: "5px 7px"
---

# Design System: agentglue dashboard

## Overview

**Creative North Star: "The Operations Strip Rack"**

The dashboard is a dark operations room for people who need to understand and steer machine coordination quickly. Its visual discipline comes from flight progress strips: compact rectangular records where state, owner, priority, and time line up for scanning. The influence stays in typography, palette, density, and the strip rhythm. Controls remain ordinary web controls because the operator's task matters more than visual theater.

The interface rejects marketing-page scale, decorative heroes, loose cards, and novelty controls. Panels tile the work surface and persist. Color carries state, selection, and primary action only. Space is used to separate operational regions, not to make the product feel grand.

**Key Characteristics:**

- Graphite surfaces separated by one-pixel hairlines
- Dense strips with fixed data columns and tabular time
- Familiar buttons, inputs, selects, and switch controls
- State colors used sparingly and consistently
- No emojis, decorative illustration, or promotional copy

## Colors

The palette is a cold graphite system with one blue action signal and a small semantic state set.

### Primary

- **Signal Blue** (#68a8f8): Primary buttons, selected thread strips, focus rings, and key identifiers.
- **Signal Blue Strong** (#9cc7ff): Hover state for primary actions and copyable secret text.
- **Signal Ink** (#07101d): Text placed on Signal Blue.

### Neutral

- **Graphite Ground** (#070b11): Application background.
- **Rail Ink** (#0a111a): Left rail and top bar.
- **Panel** (#0d151f): Standard panel surface.
- **Panel Raised** (#111b27): Panel headers, composer areas, and elevated controls.
- **Panel Inset** (#091018): Inputs, thread selector tray, and recessed metadata.
- **Hairline** (#1c2937): Standard panel and row separation.
- **Hairline Strong** (#2b3d50): Input borders, active panel edges, and stronger separation.
- **Text Primary** (#e5edf5): Primary reading text.
- **Text Secondary** (#9aa9b8): Operational copy and message bodies.
- **Text Muted** (#728397): Metadata, timestamps, and inactive labels.

### Tertiary

- **State Cyan** (#55c7c9): Busy, claimed, pending, and informational states.
- **State Green** (#55c783): Active, delivered, answered, and completed states.
- **State Amber** (#dfaa4f): Paused, blocking, and caution states.
- **State Red** (#df6f6f): Failed, destructive, and error states.

### Named Rules

**The State Before Decoration Rule.** Semantic color appears only where state changes a decision: status pills, connection state, errors, pause state, and selected work. It never colors large empty regions.

**The Hairline Separation Rule.** Panels separate through `#1c2937` and `#2b3d50` borders. Tonal layering is allowed, decorative glow is not.

## Typography

**Display / Body / Label Fonts:** `-apple-system`, `BlinkMacSystemFont`, `Segoe UI`, `Roboto`, `Helvetica`, `Arial`, sans-serif. The system sans keeps labels and controls familiar across operator machines. **Data Mono:** `ui-monospace`, `SFMono-Regular`, `Menlo`, `Monaco`, `Consolas`, monospace, used only for identifiers, tokens, timestamps, counts, and measurements.

### Hierarchy

- **Display** (700, 22px, 1.2, -0.02em): Setup and recovery screens only.
- **Title** (700, 16px, 1.25, -0.01em): Workspace title in the top bar.
- **Panel Label** (760, 12px, 1.2, 0.01em): Panel titles and dense control labels.
- **Body** (400, 13px, 1.45): Default interface copy, messages, form copy, and operational text.
- **Data Mono** (400, 11px, 1.45, tabular numerals): IDs, tokens, time, counts, and machine-oriented values.
- **Micro** (700, 10px, 1.2, 0.05em): Status pills, compact metadata labels, and dense operational markers.

**The Plain Label Rule.** Controls use sentence case and name their action. Type does not perform novelty work in product controls.

## Layout

The shell uses a fixed 232px left rail, a 62px top bar, and a full-height operations grid. On desktop the team grid uses three regions: a 316px roster and task column, a flexible thread column with a 390px minimum, and a 344px questions and activity column. Panels are separated by 10px gutters. The connect screen uses a flexible form column and a 360px instruction column.

Spacing follows a compact rhythm of 4px, 8px, 10px, 14px, 16px, and 28px. Internal panel headers are 44px high. Dense rows sit between 28px and 45px depending on whether they carry one or two lines of metadata.

At 1020px the operations grid becomes a single-column stack. At 760px the rail becomes a top section, the top bar wraps, roster row actions move below the row content, and form grids collapse to one column.

## Elevation & Depth

The interface is mostly flat; tonal steps and hairlines carry the depth. Shadows appear only where a surface leaves the document flow.

**Shadow Vocabulary**

- Setup card: `0 22px 70px rgba(0, 0, 0, 0.42)`, used once for the isolated workspace creation or recovery surface.
- Outbox drawer: `-28px 0 70px rgba(0, 0, 0, 0.42)`, used because the drawer floats over the operations grid.

**The Flow Before Float Rule.** Work belongs in persistent panels. Floating surfaces are reserved for debugging infrastructure that must overlay the current operational context.

## Shapes

Corners are restrained: 5px for operations strips, 6px for buttons and inputs, 7px for inset cards, 8px for panels, 10px for the setup card, and fully round only for switches, connection badges, and status pills. Borders are normally one pixel. Clipping and decorative masks are not part of the system.

## Components

### Buttons

Buttons are compact, rectangular with 6px radius, and state their action in plain language. Primary buttons use Signal Blue with Signal Ink text. Secondary buttons use `#152233` with Hairline Strong borders. Ghost buttons are text-first and sit inside dense rows. Disabled states lower opacity and remove the press response. Active states move one pixel down. Focus uses a 2px Signal Blue outline.

### Inputs and selects

Inputs, selects, and textareas use Panel Inset with Hairline Strong borders. Hover darkens the border, focus uses Signal Blue and a slightly lifted inset. Placeholder text uses `#6f8091` so it remains readable on dark surfaces. Textareas resize vertically only.

### Panels

Panels use Panel with an 8px radius, a one-pixel Hairline border, and a raised 44px header. The header carries the panel title, concise metadata, and actions. Content scrolls inside the panel while the shell stays fixed.

### Status pills

Status pills are fully rounded, 20px high, uppercase, and bordered with a translucent version of their state color. Text carries the state, so color is never the only signal.

### Operations strips

Operations strips are the signature component. A strip is a narrow rectangular record with a priority slot, title, owner, and timestamp. It uses `#101a26`, a 5px radius, a full border, and tabular metadata. Expansion reveals detail inline without replacing the board.

### Navigation

The left rail uses text navigation with a count in mono type. The active item uses `#142234` and a stronger border. There are no decorative icons.

### Switch

The workspace pause control is a pill switch with a 30px track and a 12px thumb. The running state is neutral graphite. The paused state uses amber on the track, thumb, border, and label.

### Messages

Messages are compact bubbles inside the thread panel. Human messages align right and use a stronger blue-gray surface. Bot messages align left. Sender, recipient, and time sit in a small header above the body.

### Secret reveal boxes

Secrets appear once inside bordered inset boxes. The label and copy action share the first row, and the secret uses mono text with `overflow-wrap: anywhere`. Secret boxes never become persistent credential lists.

## Do's and Don'ts

### Do:

- **Do** keep operational metadata in mono type at 11px with tabular numerals.
- **Do** use strips for prioritized work and wake delivery records.
- **Do** keep primary actions in Signal Blue and state meaning in the semantic state palette.
- **Do** write empty states that tell the operator how the first object appears.
- **Do** preserve the three-region operations grid on wide screens.
- **Do** use full borders or tonal fills for selected rows.

### Don't:

- **Don't** use display typography inside ordinary controls, tables, or dense metadata.
- **Don't** use gradients, glow borders, decorative illustration, emojis, or marketing-style hero sections.
- **Don't** use one-sided colored borders as state decoration.
- **Don't** hide state behind color alone.
- **Don't** place persistent secrets in the interface after their one-time reveal.
- **Don't** invent nonstandard controls when a button, select, input, or switch already fits.
