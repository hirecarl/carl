/** A retried uninstall may run after the workspace has reinstalled. Preserve newer rows. */
export function clearWorkspaceHistory(
  storage: DurableObjectStorage,
  key: string,
  now: number,
  reinstalledAt: number | undefined,
  remove: (until: number) => void,
) {
  const until = reinstalledAt === undefined ? now : reinstalledAt - 1;
  storage.transactionSync(() => {
    storage.kv.put(key, until);
    remove(until);
  });
}
