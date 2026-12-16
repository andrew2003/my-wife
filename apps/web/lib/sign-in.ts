import { SignInErrorCodeSchema, type SignInErrorCode } from "@my-wife/contracts";

const CODE_KEYS = {
  "identity.not_allowed": "signin.error.not_allowed",
  "identity.account_unavailable": "signin.error.account_unavailable",
  "identity.sign_in_cancelled": "signin.error.google",
  "identity.sign_in_failed": "signin.error.google",
} as const satisfies Record<SignInErrorCode, string>;

export type SignInErrorKey =
  (typeof CODE_KEYS)[SignInErrorCode] | "signin.error.unavailable" | null;

/** The alert line of the sign-in card, from the `?error=` code and the service state. */
export function signInErrorKey(
  param: string | string[] | undefined,
  unavailable: boolean,
): SignInErrorKey {
  if (unavailable) return "signin.error.unavailable";
  const value = Array.isArray(param) ? param[0] : param;
  if (value === undefined) return null;
  const code = SignInErrorCodeSchema.safeParse(value);
  return code.success ? CODE_KEYS[code.data] : "signin.error.google";
}
