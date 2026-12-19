/**
 * Facts a screen computes for its companion remark. The shell renders the companion panel, so a
 * screen publishes its facts here and the panel reads them. `undefined` means the screen has not
 * decided yet (the panel keeps showing the typing dots); `null` means it has no facts to state
 * (the panel asks for the remark without facts and the service answers with its fallback).
 */
export type RemarkFacts = Record<string, string | number>;

/** Screens whose remark needs facts from the screen; the panel waits for them. */
const FACT_SCREENS: readonly string[] = ["schedule", "budget", "routines"];

export function screenNeedsFacts(screen: string): boolean {
  return FACT_SCREENS.includes(screen);
}

const facts = new Map<string, RemarkFacts | null>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function publishRemarkFacts(screen: string, value: RemarkFacts | null): void {
  facts.set(screen, value);
  emit();
}

export function clearRemarkFacts(screen: string): void {
  facts.delete(screen);
  emit();
}

export function readRemarkFacts(screen: string): RemarkFacts | null | undefined {
  return facts.get(screen);
}

export function subscribeRemarkFacts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
