# ADR 0023: The locked design canvas is the visual contract

Status: accepted (2026-12-15). Owner decision after the review of the first web redesign.

## Context

The first redesign passed every automated test and was still rejected: the screens did not look like the approved design, and the gaps in the design had been filled by invention. No gate compared a screen with its design.

## Decision

1. The design canvas the owner locked on 2026-12-15 fixes the look, the regions, the wording and the states of every screen. `docs/spec/60-web.md` describes the behaviour. A private copy of the canvas lives outside git.
2. A web change is merged only after a visual parity review of the built screen against its artboard at three widths, in light and dark, in both languages. This review is a required gate in addition to the code review.
3. Every screen has a data table (`docs/web-data-map.md`) that maps each displayed value to a gateway route and a contract schema. A missing route is fixed in the backend first. The web uses contract types only.
4. The sample data on the canvas is the single seed for the demo reset and the end-to-end tests.
5. An automated test checks that every route the web calls exists at the gateway and that its response validates against its schema.

## Consequences

- Web work is cut into one screen per issue with a measurable definition of done.
- Anything not on the canvas is a question to the owner, never a guess.
- Changing the canvas after the lock needs an owner decision recorded in `docs/decisions.md`.
