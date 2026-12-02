// api/src/mcp/schema.js
//
// Minimal schema builder for MCP tool inputs: produces JSON Schema for
// tools/list and validates/strips arguments on tools/call. Dependency-free on
// purpose (keeps package.json / package-lock.json untouched).
//
//   s.string().min(2).describe('...')     s.number().int().min(1).max(100).optional()
//   s.enum(['A', 'B'])  s.boolean()  s.array(s.string()).min(1)  s.object({ ... })

export class ValidationError extends Error {}

class S {
  constructor(type, extra = {}) {
    this.type = type;
    this.isOptional = false;
    this.desc = undefined;
    Object.assign(this, extra);
  }
  clone(patch) { return Object.assign(Object.create(Object.getPrototypeOf(this)), this, patch); }
  optional() { return this.clone({ isOptional: true }); }
  describe(d) { return this.clone({ desc: d }); }
  min(n) { return this.clone({ minV: n }); }
  max(n) { return this.clone({ maxV: n }); }
  int() { return this.clone({ isInt: true }); }
  positive() { return this.clone({ isPositive: true }); }

  toJSON() {
    let j;
    switch (this.type) {
      case 'string':
        j = { type: 'string' };
        if (this.minV !== undefined) j.minLength = this.minV;
        if (this.maxV !== undefined) j.maxLength = this.maxV;
        break;
      case 'number':
        j = { type: this.isInt ? 'integer' : 'number' };
        if (this.minV !== undefined) j.minimum = this.minV;
        if (this.maxV !== undefined) j.maximum = this.maxV;
        if (this.isPositive) j.exclusiveMinimum = 0;
        break;
      case 'boolean': j = { type: 'boolean' }; break;
      case 'enum': j = { type: 'string', enum: this.values }; break;
      case 'array':
        j = { type: 'array', items: this.item.toJSON() };
        if (this.minV !== undefined) j.minItems = this.minV;
        if (this.maxV !== undefined) j.maxItems = this.maxV;
        break;
      case 'object': j = objectSchema(this.shape); break;
      default: throw new Error(`unknown schema type ${this.type}`);
    }
    if (this.desc) j.description = this.desc;
    return j;
  }

  parse(v, path = 'value') {
    if (v === undefined || v === null) {
      if (this.isOptional) return undefined;
      throw new ValidationError(`${path} is required`);
    }
    switch (this.type) {
      case 'string': {
        if (typeof v === 'number') v = String(v);
        if (typeof v !== 'string') throw new ValidationError(`${path} must be a string`);
        if (this.minV !== undefined && v.length < this.minV) throw new ValidationError(`${path} must be at least ${this.minV} characters`);
        if (this.maxV !== undefined && v.length > this.maxV) throw new ValidationError(`${path} must be at most ${this.maxV} characters`);
        return v;
      }
      case 'number': {
        if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) v = Number(v);
        if (typeof v !== 'number' || !Number.isFinite(v)) throw new ValidationError(`${path} must be a number`);
        if (this.isInt && !Number.isInteger(v)) throw new ValidationError(`${path} must be a whole number`);
        if (this.minV !== undefined && v < this.minV) throw new ValidationError(`${path} must be >= ${this.minV}`);
        if (this.maxV !== undefined && v > this.maxV) throw new ValidationError(`${path} must be <= ${this.maxV}`);
        if (this.isPositive && v <= 0) throw new ValidationError(`${path} must be greater than 0`);
        return v;
      }
      case 'boolean': {
        if (v === 'true') return true;
        if (v === 'false') return false;
        if (typeof v !== 'boolean') throw new ValidationError(`${path} must be true or false`);
        return v;
      }
      case 'enum': {
        if (!this.values.includes(v)) throw new ValidationError(`${path} must be one of: ${this.values.join(', ')}`);
        return v;
      }
      case 'array': {
        if (!Array.isArray(v)) throw new ValidationError(`${path} must be an array`);
        if (this.minV !== undefined && v.length < this.minV) throw new ValidationError(`${path} needs at least ${this.minV} entr${this.minV === 1 ? 'y' : 'ies'}`);
        if (this.maxV !== undefined && v.length > this.maxV) throw new ValidationError(`${path} allows at most ${this.maxV} entries`);
        return v.map((x, i) => this.item.parse(x, `${path}[${i}]`));
      }
      case 'object': return parseShape(this.shape, v, path);
      default: throw new Error(`unknown schema type ${this.type}`);
    }
  }
}

function objectSchema(shape) {
  const properties = {};
  const required = [];
  for (const [k, sch] of Object.entries(shape || {})) {
    properties[k] = sch.toJSON();
    if (!sch.isOptional) required.push(k);
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}

// Validates known keys and drops unknown ones.
export function parseShape(shape, v, path = 'arguments') {
  if (v === undefined || v === null) v = {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new ValidationError(`${path} must be an object`);
  const out = {};
  for (const [k, sch] of Object.entries(shape || {})) {
    const p = sch.parse(v[k], path === 'arguments' ? k : `${path}.${k}`);
    if (p !== undefined) out[k] = p;
  }
  return out;
}

export function shapeToJsonSchema(shape) {
  return objectSchema(shape);
}

export const s = {
  string: () => new S('string'),
  number: () => new S('number'),
  boolean: () => new S('boolean'),
  enum: (values) => new S('enum', { values }),
  array: (item) => new S('array', { item }),
  object: (shape) => new S('object', { shape }),
};
