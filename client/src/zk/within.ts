/** `work`, or an error once `ms` have passed: an RPC request that never answers must not hold the service. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no answer in time")), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}
