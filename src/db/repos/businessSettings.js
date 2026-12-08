// `business_settings` (one row per business, id = 1). Held in memory; saved through src/db/persistence.
export function createBusinessSettingsStore(scope = {}) {
  let row = null;
  scope.register?.('businessSettings', {
    snapshot: () => ({ row: row ? structuredClone(row) : null }),
    restore(data) { row = data?.row ?? null; },
  });
  return {
    get: () => (row ? structuredClone(row) : null),
    save(data) {
      row = { ...row, ...data, id: 1, ...(scope.businessId === undefined ? {} : { businessId: scope.businessId }), updatedAt: new Date() };
      scope.onChange?.();
      return structuredClone(row);
    },
  };
}
