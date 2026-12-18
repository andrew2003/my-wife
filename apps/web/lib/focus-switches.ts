/** The three switches of the focus screen, kept on this device only (Q-0029). */
export interface FocusSwitches {
  /** Always-on-top small window (Document Picture-in-Picture). */
  pip: boolean;
  /** Sound when time is up. */
  sound: boolean;
  fullscreen: boolean;
}

/** What the canvas draws before the user has chosen: window on, sound on, full screen off. */
export const DEFAULT_FOCUS_SWITCHES: FocusSwitches = { pip: true, sound: true, fullscreen: false };

export const FOCUS_SWITCHES_KEY = "my-wife.focus-switches";

export function loadFocusSwitches(
  storage: Pick<Storage, "getItem"> | undefined = typeof localStorage === "undefined"
    ? undefined
    : localStorage,
): FocusSwitches {
  try {
    const raw = storage?.getItem(FOCUS_SWITCHES_KEY);
    const p = raw ? (JSON.parse(raw) as Partial<FocusSwitches>) : {};
    const flag = (k: keyof FocusSwitches) =>
      typeof p[k] === "boolean" ? (p[k] as boolean) : DEFAULT_FOCUS_SWITCHES[k];
    // Full screen is a request of the browser and is never restored on a new page.
    return { pip: flag("pip"), sound: flag("sound"), fullscreen: false };
  } catch {
    return DEFAULT_FOCUS_SWITCHES;
  }
}

export function saveFocusSwitches(
  storage: Pick<Storage, "setItem"> | undefined,
  value: FocusSwitches,
): void {
  try {
    storage?.setItem(FOCUS_SWITCHES_KEY, JSON.stringify(value));
  } catch {
    // the choice then lasts only for this page
  }
}
