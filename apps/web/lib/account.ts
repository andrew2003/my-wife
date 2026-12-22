type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** The letter on the avatar button: the first character of the email, upper-cased. */
export function accountInitial(email: string): string {
  const first = email.trim().charAt(0);
  return first ? first.toUpperCase() : "?";
}

/** Ends the session through the gateway; true when the cookie was cleared. */
export async function signOut(doFetch: FetchLike = fetch): Promise<boolean> {
  try {
    const res = await doFetch("/api/auth/sign-out", { method: "POST" });
    return res.ok;
  } catch {
    return false;
  }
}

export type SignOutState = "idle" | "busy" | "failed";

/** The sign-out button: busy, then the start page, which shows sign-in once the cookie is gone. */
export function createSignOut(
  onState: (state: SignOutState) => void,
  leave: (url: string) => void,
  doFetch: FetchLike = fetch,
) {
  return async (): Promise<void> => {
    onState("busy");
    if (await signOut(doFetch)) leave("/");
    else onState("failed");
  };
}
