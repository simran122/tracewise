/**
 * Which browser tabs of a run show a look-only site (an environment's "other sites", e.g. Grafana or Sentry), so
 * clicking, typing and scripts there are refused. Every action that changes a page names its tab, so the mark
 * follows the tab: opening a look-only site marks it, opening one of the app's URLs clears it, and back/forward in a
 * tab that ever showed a look-only site keeps it marked (its history may lead there).
 */
export class LookOnlyTabs {
  private readonly lookOnly = new Map<string, Set<number>>();
  private readonly visited = new Map<string, Set<number>>();

  opened(runId: string, tabId: number, lookOnly: boolean): void {
    if (lookOnly) {
      this.set(this.lookOnly, runId).add(tabId);
      this.set(this.visited, runId).add(tabId);
    } else {
      this.lookOnly.get(runId)?.delete(tabId);
    }
  }

  /** Back / forward: a tab that ever showed a look-only site is treated as showing one. */
  movedInHistory(runId: string, tabId: number): void {
    if (this.visited.get(runId)?.has(tabId)) this.set(this.lookOnly, runId).add(tabId);
  }

  isLookOnly(runId: string, tabId: number): boolean {
    return this.lookOnly.get(runId)?.has(tabId) ?? false;
  }

  forgetRun(runId: string): void {
    this.lookOnly.delete(runId);
    this.visited.delete(runId);
  }

  private set(map: Map<string, Set<number>>, runId: string): Set<number> {
    const existing = map.get(runId);
    if (existing) return existing;
    const created = new Set<number>();
    map.set(runId, created);
    return created;
  }
}
