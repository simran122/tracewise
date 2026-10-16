/**
 * Runs `task` for every item with at most `limit` in flight, preserving input order in the results.
 * Settles every task (like Promise.allSettled) so one failure does not hide the others.
 */
export const mapWithConcurrency = async <TItem, TResult>(
  items: readonly TItem[],
  limit: number,
  task: (item: TItem, index: number) => Promise<TResult>,
): Promise<PromiseSettledResult<TResult>[]> => {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
  const results: PromiseSettledResult<TResult>[] = new Array<PromiseSettledResult<TResult>>(items.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < items.length) {
      const index = cursor++;
      const item = items[index] as TItem;
      try {
        results[index] = { status: "fulfilled", value: await task(item, index) };
      } catch (reason: unknown) {
        results[index] = { status: "rejected", reason };
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};
