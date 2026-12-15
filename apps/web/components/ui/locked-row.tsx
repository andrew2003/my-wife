import type { ReactNode } from "react";
import { Button } from "./buttons";
import { cx } from "./cx";

export interface LockedRowProps {
  locked: boolean;
  onToggle: () => void;
  onDelete?: () => void;
  editLabel: string;
  lockLabel: string;
  deleteLabel: string;
  className?: string;
  children: ReactNode;
}

/**
 * A row on a sheet. Every field inside is disabled while the row is locked; the Edit button
 * opens it and turns into Lock. Delete stays disabled while locked. A new row starts open.
 */
export function LockedRow({
  locked,
  onToggle,
  onDelete,
  editLabel,
  lockLabel,
  deleteLabel,
  className,
  children,
}: LockedRowProps) {
  return (
    <div className={cx("mw-locked-row", className)} data-locked={locked ? "true" : "false"}>
      <fieldset className="mw-row-fields" disabled={locked}>
        {children}
      </fieldset>
      <div className="mw-row-actions">
        <Button aria-pressed={!locked} variant={locked ? "default" : "primary"} onClick={onToggle}>
          {locked ? editLabel : lockLabel}
        </Button>
        {onDelete ? (
          <Button variant="danger" disabled={locked} onClick={onDelete}>
            {deleteLabel}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
