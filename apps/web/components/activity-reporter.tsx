"use client";

import { useEffect } from "react";
import { ACTIVITY_MIN_INTERVAL_MS, sendWebActivity, watchWebActivity } from "../lib/web-activity";

/** Reports that the signed-in user is using the app, for the late-night reminder. */
export function ActivityReporter() {
  useEffect(
    () =>
      watchWebActivity({
        target: window,
        isVisible: () => document.visibilityState === "visible",
        now: () => Date.now(),
        send: sendWebActivity,
        minIntervalMs: ACTIVITY_MIN_INTERVAL_MS,
      }),
    [],
  );
  return null;
}
