# ADR 0028: `late_start` and `routine_missed` fault types

Status: accepted (2026-12-15). Implements issue #625 (`docs/spec/12-rules.md`, section 2).

## Context

The spec lists `late_start` and `routine_missed` as fault types with the defaults `fault.weight.late_start` = 2 and `fault.weight.routine_missed` = 1 (`02-defaults.md`). The contracts knew only `heartbeat_lost`, `camera_off`, `no_face`, `tab_away`, `wake_late` and `bedtime_missed`, and a committed routine has its own weight that the global key cannot express.

## Decision

1. `FaultTypeSchema` gains `late_start` (new `BlockFaultTypeSchema`) and `routine_missed` (added to `RoutineFaultTypeSchema`).
2. The settings registry gains `fault.weight.late_start` (default 2) and `fault.weight.routine_missed` (default 1).
3. The `fault.detected` payload gains an optional non-negative integer `weight`: the per-routine weight (`routine.commit.<routine>`). When present it wins over the global weight and is stored as the weight snapshot.
4. `heartbeat_lost` stays a fault type (a `camera_off` reason) and keeps its weight key.

## Consequences

- Additive and backward compatible: existing events stay valid.
- Producers (`monitor`, `schedule`) emit the new types in later issues.
