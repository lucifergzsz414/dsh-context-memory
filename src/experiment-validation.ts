type Reject = (reason: string, missingKey?: string) => never;
const invalid: Reject = reason => { throw Error(reason); };

// The adapters also accept objects directly. Inspect their fields without invoking getters.
function dataKeys(value: object, ignoreLength = false): string[] | undefined {
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.getOwnPropertySymbols(descriptors).length) return;
  const keys = Object.keys(descriptors);
  for (const key of keys) {
    if (ignoreLength && key === 'length') continue;
    const field = descriptors[key]!;
    if (!field.enumerable || !Object.hasOwn(field, 'value')) return;
  }
  return keys;
}

/** Closed shape for a record already checked by object(). */
export function fields(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = [], reject = invalid): void {
  for (const key of required) {
    if (!Object.hasOwn(value, key)) reject('required field missing', key);
  }
  if (Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) reject('unexpected field');
}

/** Boundary checks for JSON-shaped data; errors never echo payloads. */
export function object(value: unknown, required?: readonly string[], optional?: readonly string[], reject = invalid): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return reject('plain data object required');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return reject('plain data object required');
  if (!dataKeys(value)) return reject('only enumerable string data fields allowed');
  const record = value as Record<string, unknown>;
  if (required) fields(record, required, optional, reject);
  return record;
}

export function dataText(value: unknown, nonblank: boolean, reject = invalid): string {
  if (typeof value !== 'string' || (nonblank && !value.trim())) return reject('string with required content expected');
  return value;
}

export function text(value: unknown): string {
  return dataText(value, true);
}

export function integer(value: unknown, min = 0, max = 1_000_000_000, reject = invalid): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return reject('safe integer in declared range required');
  return value;
}

export function dataArray(value: unknown, minimum: number, reject = invalid): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < minimum) return reject('dense array required');
  const keys = dataKeys(value, true);
  const length = value.length;
  // Index keys are enumerated numerically, with the array's own length field after them.
  if (keys?.length !== length + 1 || keys.some((key, i) => key !== (i === length ? 'length' : String(i)))) return reject('dense array required');
  return value;
}

export function array(value: unknown): unknown[] {
  return dataArray(value, 0);
}
