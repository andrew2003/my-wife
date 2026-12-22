"use client";

import { useState } from "react";
import { createSignOut, type SignOutState } from "../lib/account";

/** The state and the action of a "Sign out" button. */
export function useSignOut(): [SignOutState, () => void] {
  const [state, setState] = useState<SignOutState>("idle");
  const run = createSignOut(setState, (url) => window.location.assign(url));
  return [state, () => void run()];
}
