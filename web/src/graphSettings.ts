const listeners = new Set<() => void>();

/** Ask the graph settings panel to open, and to scroll into view when it is off screen. */
export function openGraphSettings() {
  for (const listener of listeners) listener();
}

export function onOpenGraphSettings(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
