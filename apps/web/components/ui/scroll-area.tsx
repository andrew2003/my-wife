import type { ReactNode } from "react";
import { cx } from "./cx";

export interface ScrollAreaProps {
  /** Accessible name, already localized, for example "Items, scroll to see more". */
  label: string;
  /** CSS length the screen chooses; the list scrolls inside it. */
  maxHeight: string;
  className?: string;
  children: ReactNode;
}

/** A list that grows inside its own vertical scroll area; it is focusable for the keyboard. */
export function ScrollArea({ label, maxHeight, className, children }: ScrollAreaProps) {
  return (
    <div
      role="region"
      tabIndex={0}
      aria-label={label}
      className={cx("mw-scroll", className)}
      style={{ maxHeight }}
    >
      {children}
    </div>
  );
}
