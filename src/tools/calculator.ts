import type { Tool } from './types';

/**
 * Safe arithmetic evaluator (recursive descent). No eval / Function.
 * Supports + - * / % ^, parentheses, unary +/-, constants pi/e and
 * functions sqrt abs sin cos tan asin acos atan ln log log10 log2 exp floor ceil round min max pow.
 */
const FUNCS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt, abs: Math.abs, sin: Math.sin, cos: Math.cos, tan: Math.tan,
  asin: Math.asin, acos: Math.acos, atan: Math.atan, ln: Math.log, log: Math.log10,
  log10: Math.log10, log2: Math.log2, exp: Math.exp, floor: Math.floor, ceil: Math.ceil,
  round: Math.round, min: Math.min, max: Math.max, pow: Math.pow,
};
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };

type Tok = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) { out.push({ t: 'num', v: parseFloat(num[0]) }); i += num[0].length; continue; }
    const id = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(src.slice(i));
    if (id) { out.push({ t: 'id', v: id[0].toLowerCase() }); i += id[0].length; continue; }
    if (src.startsWith('**', i)) { out.push({ t: 'op', v: '^' }); i += 2; continue; }
    if ('+-*/%^(),×÷'.includes(c)) { out.push({ t: 'op', v: c === '×' ? '*' : c === '÷' ? '/' : c }); i++; continue; }
    throw new Error(`unexpected character "${c}"`);
  }
  return out;
}

export function evaluate(expression: string): number {
  if (expression.length > 500) throw new Error('expression too long');
  const toks = tokenize(expression);
  let p = 0;
  let depth = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => peek()?.t === 'op' && peek()!.v === v;
  const expect = (v: string) => { if (!isOp(v)) throw new Error(`expected "${v}"`); p++; };

  const expr = (): number => {
    let v = term();
    while (isOp('+') || isOp('-')) v = (toks[p++].v === '+') ? v + term() : v - term();
    return v;
  };
  const term = (): number => {
    let v = unary();
    while (isOp('*') || isOp('/') || isOp('%')) {
      const op = toks[p++].v;
      const r = unary();
      if (op === '*') v *= r;
      else if (op === '/') { if (r === 0) throw new Error('division by zero'); v /= r; }
      else v %= r;
    }
    return v;
  };
  const unary = (): number => {
    if (isOp('-')) { p++; return -unary(); }
    if (isOp('+')) { p++; return unary(); }
    return power();
  };
  const power = (): number => {
    const base = primary();
    if (isOp('^')) { p++; return Math.pow(base, unary()); } // right-assoc
    return base;
  };
  const primary = (): number => {
    const tk = peek();
    if (!tk) throw new Error('unexpected end of expression');
    if (tk.t === 'num') { p++; return tk.v; }
    if (tk.t === 'id') {
      p++;
      if (tk.v in FUNCS) {
        expect('(');
        if (++depth > 50) throw new Error('nesting too deep');
        const args = [expr()];
        while (isOp(',')) { p++; args.push(expr()); }
        expect(')');
        depth--;
        return FUNCS[tk.v](...args);
      }
      if (tk.v in CONSTS) return CONSTS[tk.v];
      throw new Error(`unknown identifier "${tk.v}"`);
    }
    if (isOp('(')) {
      p++;
      if (++depth > 50) throw new Error('nesting too deep');
      const v = expr();
      expect(')');
      depth--;
      return v;
    }
    throw new Error(`unexpected "${tk.v}"`);
  };

  const v = expr();
  if (p !== toks.length) throw new Error(`unexpected "${toks[p].v}"`);
  if (!Number.isFinite(v)) throw new Error('result is not a finite number');
  return v;
}

export const calculatorTool: Tool = {
  name: 'calculator',
  description: 'Evaluate an arithmetic expression exactly. Supports + - * / % ^, parentheses, sqrt, sin, cos, tan, ln, log, exp, min, max, round, pi, e.',
  parameters: {
    type: 'object',
    properties: { expression: { type: 'string', description: 'e.g. "(2+3)*4^2 / sqrt(16)"' } },
    required: ['expression'],
  },
  async run(args) {
    const expression = String(args.expression ?? '');
    const result = evaluate(expression);
    return { expression, result: Number(result.toPrecision(15)) };
  },
};
