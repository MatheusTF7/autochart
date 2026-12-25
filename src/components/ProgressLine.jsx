// A thin bar: filled to `value` (0 to 100), or sweeping when there is no
// number yet, so a wait never looks like nothing is happening.
export default function ProgressLine({ value = null, label }) {
  const known = Number.isFinite(value);
  return (
    <span
      className={"progress-line" + (known ? "" : " is-indeterminate")}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={known ? value : undefined}
    >
      <i style={known ? { width: `${value}%` } : undefined} />
    </span>
  );
}
