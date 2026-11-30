/** Small square marks on the four corners of a framed block or button. */
export function Corners({ className = 'bg-maker', size = 6 }: { className?: string; size?: number }) {
  const s = { width: size, height: size };
  return (
    <span aria-hidden className="pointer-events-none absolute inset-0">
      <span className={`absolute -left-px -top-px ${className}`} style={s} />
      <span className={`absolute -right-px -top-px ${className}`} style={s} />
      <span className={`absolute -bottom-px -left-px ${className}`} style={s} />
      <span className={`absolute -bottom-px -right-px ${className}`} style={s} />
    </span>
  );
}

/** "+" registration marks at the ends of a rule, like a print sheet. */
export function Crosshairs() {
  return (
    <span aria-hidden className="pointer-events-none absolute inset-0 font-mono text-sm leading-none text-neutral-500">
      <span className="absolute -left-2 -top-2">+</span>
      <span className="absolute -right-2 -top-2">+</span>
      <span className="absolute -bottom-2 -left-2">+</span>
      <span className="absolute -bottom-2 -right-2">+</span>
    </span>
  );
}

export function Status({ live }: { live: boolean }) {
  return (
    <span className={`tag ${live ? 'text-maker' : 'text-queue'}`}>
      <span className={`tag-dot ${live ? 'bg-maker' : 'bg-queue'}`} /> {live ? 'Live' : 'In development'}
    </span>
  );
}
