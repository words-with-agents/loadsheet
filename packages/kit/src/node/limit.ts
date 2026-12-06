/** Runs tasks given to it at most `limit` at a time, in the order they are given. */
export const limiter = (limit: number) => {
  interface Waiter {
    resolve: () => void;
    next?: Waiter;
  }
  let active = 0;
  let first: Waiter | undefined;
  let last: Waiter | undefined;
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active < limit) active += 1;
    else {
      await new Promise<void>((resolve) => {
        const waiter: Waiter = { resolve };
        if (last) last.next = waiter;
        else first = waiter;
        last = waiter;
      });
    }
    try {
      return await task();
    } finally {
      if (first) {
        const waiter = first;
        first = waiter.next;
        if (!first) last = undefined;
        waiter.resolve();
      } else active -= 1;
    }
  };
};
