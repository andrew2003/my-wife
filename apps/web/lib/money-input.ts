/** Money is integer VND. Typed money inputs keep digits only and show dots as thousands marks. */
export function digitsOnly(text: string): string {
  return text.replace(/\D/g, "");
}

export function parseVnd(text: string): number | null {
  const digits = digitsOnly(text);
  if (digits === "") return null;
  const value = Number(digits);
  return Number.isSafeInteger(value) ? value : null;
}

/** Read-only display, for example `2.500.000 ₫`. */
export function formatVnd(amount: number): string {
  const digits = String(Math.trunc(Math.abs(amount)));
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${amount < 0 ? "-" : ""}${grouped} ₫`;
}
