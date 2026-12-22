/** A full-width switch row of Settings: label, note and the track on the right. */
export function Switch({
  label,
  note,
  checked,
  busy = false,
  onToggle,
}: {
  label: string;
  note: string;
  checked: boolean;
  busy?: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-busy={busy}
      disabled={busy}
      className="settings-switch"
      onClick={onToggle}
    >
      <span className="settings-switch-text">
        <span className="settings-switch-label">{label}</span>
        <span className="settings-switch-note">{note}</span>
      </span>
      <span aria-hidden="true" className="settings-switch-track">
        <span className="settings-switch-thumb" />
      </span>
    </button>
  );
}
