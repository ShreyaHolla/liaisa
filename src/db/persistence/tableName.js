// The snapshot table name is placed in SQL text (identifiers cannot be bound parameters), so it is checked first.
export const DEFAULT_TABLE = 'liaisa_snapshots';
export const TABLE_PATTERN = /^[a-z][a-z0-9_]{0,40}$/;
export const isValidTable = (name) => typeof name === 'string' && TABLE_PATTERN.test(name);
