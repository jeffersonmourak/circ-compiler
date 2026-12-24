// Why a tool input does not match its schema, in words a caller can act on.
//
// The registry refuses an input that does not match the tool's inputSchema.
// "Does not match" alone leaves an agent to guess, so this names the place,
// says what belongs there, and repeats what arrived. It reads the same
// keywords the tool schemas use and no others: type, properties, required,
// additionalProperties, items, minItems, maxItems, const, enum, anyOf, oneOf.

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

const kindOf = (value: unknown): string => (value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value === 'object' ? 'an object' : typeof value === 'string' ? 'a string' : typeof value === 'number' ? 'a number' : typeof value === 'boolean' ? 'a boolean' : typeof value);
const A: Record<string, string> = { string: 'a string', number: 'a number', boolean: 'a boolean', array: 'an array', object: 'an object', null: 'null' };

/** A value as it arrived, cut short. */
export function shown(value: unknown): string {
  let text: string;
  try { text = JSON.stringify(value) ?? String(value); } catch { text = String(value); }
  return text.length > 96 ? `${text.slice(0, 93)}...` : text;
}

interface Problem { path: string; text: string; expected?: string }

const here = (path: string) => (path === '' ? 'The input' : path);
const join = (path: string, key: string) => (path === '' ? key : `${path}.${key}`);

/** The option of a oneOf/anyOf a value was most likely meant for: the one
 *  whose `kind`-style constant it carries, else the one of its own type. */
function likely(options: unknown[], value: unknown): { option: unknown; note?: string } | null {
  const objects = options.filter(isPlainObject);
  if (isPlainObject(value)) {
    // A property that is a constant in every object option tells them apart.
    const shapes = objects.filter((option) => isPlainObject(option.properties));
    const keys = shapes.length ? Object.keys(shapes[0]!.properties as object).filter((key) => shapes.every((option) => isPlainObject((option.properties as Record<string, unknown>)[key]) && 'const' in ((option.properties as Record<string, unknown>)[key] as object))) : [];
    for (const key of keys) {
      const consts = shapes.map((option) => ((option.properties as Record<string, Record<string, unknown>>)[key]!).const);
      const at = consts.indexOf(value[key]);
      if (at >= 0) return { option: shapes[at] };
      return { option: null, note: `${key} must be one of ${consts.map((item) => JSON.stringify(item)).join(', ')}; received ${shown(value[key])}` };
    }
  }
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const same = objects.find((option) => option.type === type);
  return same ? { option: same } : objects.length ? { option: objects[0] } : null;
}

function find(schema: unknown, value: unknown, path: string, expected: string | undefined): Problem | null {
  if (!isPlainObject(schema)) return { path, text: `${here(path)} is not a property this tool takes`, expected };
  const described = typeof schema.description === 'string' ? schema.description : expected;
  const fail = (text: string): Problem => ({ path, text, expected: described });

  for (const keyword of ['anyOf', 'oneOf'] as const) {
    const options = schema[keyword];
    if (!Array.isArray(options)) continue;
    const matching = options.filter((option) => find(option, value, path, described) === null).length;
    if (matching === 1 || (keyword === 'anyOf' && matching > 1)) return null;
    if (matching > 1) return fail(`${here(path)} matches more than one of the shapes allowed here; received ${shown(value)}`);
    const guess = likely(options, value);
    if (guess?.note) return fail(`${here(path)}: ${guess.note}`);
    const inner = guess?.option ? find(guess.option, value, path, described) : null;
    return inner ?? fail(`${here(path)} matches none of the shapes allowed here; received ${shown(value)}`);
  }

  if ('const' in schema && value !== schema.const) return fail(`${here(path)} must be ${JSON.stringify(schema.const)}; received ${shown(value)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return fail(`${here(path)} must be one of ${schema.enum.map((item) => JSON.stringify(item)).join(', ')}; received ${shown(value)}`);

  const wrongType = (type: string): Problem => {
    // The commonest slip: the JSON for an array or object sent as text.
    if (typeof value === 'string' && (type === 'array' || type === 'object')) {
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch { parsed = undefined; }
      if (type === 'array' ? Array.isArray(parsed) : isPlainObject(parsed)) return fail(`${here(path)} must be ${A[type]}, but it arrived as a string holding JSON text. Pass the ${type} itself, not text; received ${shown(value)}`);
    }
    return fail(`${here(path)} must be ${A[type] ?? type}; received ${kindOf(value)}, ${shown(value)}`);
  };

  switch (schema.type) {
    case undefined: return 'const' in schema || Array.isArray(schema.enum) ? null : fail(`${here(path)} has no type this tool can check`);
    case 'null': return value === null ? null : wrongType('null');
    case 'string': return typeof value === 'string' ? null : wrongType('string');
    case 'number': return typeof value === 'number' && Number.isFinite(value) ? null : wrongType('number');
    case 'boolean': return typeof value === 'boolean' ? null : wrongType('boolean');
    case 'array': {
      if (!Array.isArray(value)) return wrongType('array');
      if (typeof schema.minItems === 'number' && value.length < schema.minItems) return fail(`${here(path)} must hold at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}; it holds ${value.length}`);
      if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return fail(`${here(path)} may hold at most ${schema.maxItems} items; it holds ${value.length}`);
      if (!('items' in schema)) return null;
      for (let index = 0; index < value.length; index += 1) { const inner = find(schema.items, value[index], `${path}[${index}]`, described); if (inner) return inner; }
      return null;
    }
    case 'object': {
      if (!isPlainObject(value)) return wrongType('object');
      const properties = isPlainObject(schema.properties) ? schema.properties : null;
      const required = Array.isArray(schema.required) ? schema.required : [];
      const missing = required.filter((key) => typeof key !== 'string' || !(key in value));
      if (missing.length) return fail(`${here(path)} is missing ${missing.map((key) => JSON.stringify(key)).join(', ')}; received ${shown(value)}`);
      if (!properties) return null;
      const known = Object.keys(properties);
      const extra = Object.keys(value).filter((key) => !(key in properties));
      if (extra.length) return fail(`${here(path)} has ${extra.length === 1 ? 'a property' : 'properties'} this tool does not take, ${extra.map((key) => JSON.stringify(key)).join(', ')}; it takes ${known.map((key) => JSON.stringify(key)).join(', ')}`);
      for (const [key, item] of Object.entries(value)) { const inner = find(properties[key], item, join(path, key), described); if (inner) return inner; }
      return null;
    }
    default: return fail(`${here(path)} has no type this tool can check`);
  }
}

/** True when the value matches the schema. */
export function matchesSchema(schema: unknown, value: unknown): boolean { return find(schema, value, '', undefined) === null; }

/** Why the value does not match the schema, or null when it does: the place,
 *  what belongs there, what arrived, and the nearest description of the shape. */
export function schemaProblem(schema: unknown, value: unknown): string | null {
  const problem = find(schema, value, '', undefined);
  if (!problem) return null;
  return `${problem.text}.${problem.expected ? ` Expected: ${problem.expected}` : ''}`;
}
