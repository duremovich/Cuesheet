/**
 * Tells the row or cue id we put in the URL ourselves from one that came from elsewhere (a
 * link, back/forward). The router applies a write some time later, so with quick steps
 * (↓↓) an earlier write can arrive after a later one was made: taken for a jump, it would
 * pull you back to the row you just left.
 */
export class UrlWrites {
  private last: string | null;
  /** Written, not seen in the URL yet. */
  private readonly inFlight = new Set<string>();

  constructor(initial: string | null) {
    this.last = initial;
  }

  /** The id we last wrote or adopted. */
  get current(): string | null {
    return this.last;
  }

  wrote(id: string | null): void {
    this.last = id;
    if (id !== null) this.inFlight.add(id);
  }

  /** The URL now has `id`: whether we wrote it. One we didn't is adopted as `current`. */
  arrived(id: string | null): boolean {
    if (id === this.last) {
      this.inFlight.clear();
      return true;
    }
    if (id !== null && this.inFlight.delete(id)) return true;
    this.last = id;
    return false;
  }
}
