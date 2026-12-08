// Expressions for build step arguments and parametric component conditions:
// "@hall.roof_y + 1", "@level:L2", "@grid:B", loop/parameter variables,
// arithmetic (+ - * / % ^), comparisons (== != < <= > >=), logic (&& || !),
// string/boolean literals and math helpers.

import type { AnchorValue, Scope, VariableValue } from './types.ts';

const cache = new Map<string, Node>();
const TOKEN = /\s*(?:(\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)|'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"|([A-Za-z_][A-Za-z0-9_]*)|(@[A-Za-z0-9_-]+)|(==|!=|<=|>=|&&|\|\||[+\-*/%^(),.:<>!]))/y;
const FUNCTIONS: Record<string, (args: number[]) => number> = {
  min: args => Math.min(...args),
  max: args => Math.max(...args),
  abs: args => Math.abs(args[0]),
  round: args => Math.round(args[0]),
  floor: args => Math.floor(args[0]),
  ceil: args => Math.ceil(args[0]),
  sqrt: args => Math.sqrt(args[0]),
  sign: args => Math.sign(args[0]),
  clamp: ([value, low, high]) => Math.min(high, Math.max(low, value)),
  sin: args => Math.sin(args[0]),
  cos: args => Math.cos(args[0]),
  atan2: args => Math.atan2(args[0], args[1]),
  hypot: args => Math.hypot(...args),
  pi: () => Math.PI,
};

/** One token of an expression. */
interface Token {
  number?: number;
  string?: string;
  name?: string;
  reference?: string;
  symbol?: string;
}

/** The parsed shape of an expression. */
type Node =
  | { type: 'number'; value: number }
  | { type: 'string'; value: string }
  | { type: 'boolean'; value: boolean }
  | { type: 'reference'; kind: 'part' | 'datum'; subject: string; name: string }
  | { type: 'variable'; name: string }
  | { type: 'call'; name: string; args: Node[] }
  | { type: 'unary'; operator: string; argument: Node }
  | { type: 'binary'; operator: string; left: Node; right: Node };

function unescapeString(raw: string): string {
  return raw.replace(/\\(.)/g, '$1');
}

export function parse(text: string): Node {
  let ast = cache.get(text);
  if (ast) return ast;
  const tokens: Token[] = [];
  const pattern = new RegExp(TOKEN.source, 'y');
  let position = 0;
  while (position < text.length) {
    pattern.lastIndex = position;
    const match = pattern.exec(text);
    if (!match) throw new Error(`Invalid expression "${text}" at character ${position + 1}.`);
    position = pattern.lastIndex;
    const [, number, singleStr, doubleStr, name, reference, symbol] = match;
    if (number !== undefined) tokens.push({ number: Number(number) });
    else if (singleStr !== undefined) tokens.push({ string: unescapeString(singleStr) });
    else if (doubleStr !== undefined) tokens.push({ string: unescapeString(doubleStr) });
    else if (name !== undefined) tokens.push({ name });
    else if (reference !== undefined) tokens.push({ reference: reference.slice(1) });
    else if (symbol !== undefined) tokens.push({ symbol });
  }
  let index = 0;
  const peek = () => tokens[index];
  const next = () => tokens[index++];

  function atom(): Node {
    const token = next();
    if (!token) throw new Error(`Invalid expression "${text}": it ends unexpectedly.`);
    if (token.number !== undefined) return { type: 'number', value: token.number };
    if (token.string !== undefined) return { type: 'string', value: token.string };
    if (token.reference) {
      const separator = next();
      const member = next();
      if (separator?.symbol !== '.' && separator?.symbol !== ':') {
        throw new Error(`Invalid expression "${text}": "@${token.reference}" must name an anchor, as in "@${token.reference}.top_y".`);
      }
      // A grid axis is numbered by default, so "@grid:1" names one as well as "@grid:B" does.
      const numbered = separator.symbol === ':' && member?.number !== undefined && Number.isInteger(member.number);
      if (!member?.name && !numbered) throw new Error(`Invalid expression "${text}": "@${token.reference}${separator.symbol}" needs a name after it.`);
      return { type: 'reference', kind: separator.symbol === '.' ? 'part' : 'datum', subject: token.reference, name: numbered ? String(member.number) : member.name! };
    }
    if (token.name) {
      if (token.name === 'pi' && peek()?.symbol !== '(') return { type: 'number', value: Math.PI };
      if ((token.name === 'true' || token.name === 'false') && peek()?.symbol !== '(') {
        return { type: 'boolean', value: token.name === 'true' };
      }
      if (peek()?.symbol !== '(') return { type: 'variable', name: token.name };
      if (!Object.hasOwn(FUNCTIONS, token.name)) throw new Error(`Invalid expression "${text}": unknown function ${token.name}.`);
      next();
      const args: Node[] = [];
      if (peek()?.symbol !== ')') {
        do {
          args.push(logicalOr());
          if (peek()?.symbol !== ',') break;
          next();
        } while (true);
      }
      if (next()?.symbol !== ')') throw new Error(`Invalid expression "${text}": missing ")".`);
      return { type: 'call', name: token.name, args };
    }
    if (token.symbol === '(') {
      const node = logicalOr();
      if (next()?.symbol !== ')') throw new Error(`Invalid expression "${text}": missing ")".`);
      return node;
    }
    throw new Error(`Invalid expression "${text}": unexpected "${token.symbol}".`);
  }

  function power(): Node {
    const base = atom();
    if (peek()?.symbol !== '^') return base;
    next();
    return { type: 'binary', operator: '^', left: base, right: unary() };
  }

  function unary(): Node {
    const token = peek();
    if (token?.symbol !== '-' && token?.symbol !== '+' && token?.symbol !== '!') return power();
    next();
    return { type: 'unary', operator: token.symbol!, argument: token.symbol === '!' ? unary() : power() };
  }

  function product(): Node {
    let node = unary();
    while (['*', '/', '%'].includes(peek()?.symbol ?? '')) {
      node = { type: 'binary', operator: next()!.symbol!, left: node, right: unary() };
    }
    return node;
  }

  function sum(): Node {
    let node = product();
    while (['+', '-'].includes(peek()?.symbol ?? '')) {
      node = { type: 'binary', operator: next()!.symbol!, left: node, right: product() };
    }
    return node;
  }

  function comparison(): Node {
    let node = sum();
    while (['<', '<=', '>', '>='].includes(peek()?.symbol ?? '')) {
      node = { type: 'binary', operator: next()!.symbol!, left: node, right: sum() };
    }
    return node;
  }

  function equality(): Node {
    let node = comparison();
    while (['==', '!='].includes(peek()?.symbol ?? '')) {
      node = { type: 'binary', operator: next()!.symbol!, left: node, right: comparison() };
    }
    return node;
  }

  function logicalAnd(): Node {
    let node = equality();
    while (peek()?.symbol === '&&') {
      node = { type: 'binary', operator: next()!.symbol!, left: node, right: equality() };
    }
    return node;
  }

  function logicalOr(): Node {
    let node = logicalAnd();
    while (peek()?.symbol === '||') {
      node = { type: 'binary', operator: next()!.symbol!, left: node, right: logicalAnd() };
    }
    return node;
  }

  ast = logicalOr();
  if (index < tokens.length) throw new Error(`Invalid expression "${text}": unexpected input near the end.`);
  cache.set(text, ast);
  return ast;
}

const requireNumber = (value: VariableValue, text: string): number => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    throw new Error(`Invalid expression "${text}": the reference is a point [${value.join(', ')}]. Use a component such as center_x, or pass the reference as a whole position.`);
  }
  throw new Error(`Invalid expression "${text}": expected a number, got ${JSON.stringify(value)}.`);
};

function valuesEqual(left: VariableValue, right: VariableValue): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, i) => valuesEqual(item as VariableValue, right[i] as VariableValue));
  }
  return false;
}

function run(node: Node, scope: Scope, text: string): VariableValue {
  switch (node.type) {
    case 'number': return node.value;
    case 'string': return node.value;
    case 'boolean': return node.value;
    case 'reference': {
      const name = `@${node.subject}${node.kind === 'part' ? '.' : ':'}${node.name}`;
      const value: AnchorValue | undefined = node.kind === 'part' ? scope.reference(node.subject, node.name) : scope.datum(node.subject, node.name);
      if (value === undefined) throw new Error(`Unknown reference "${name}" in "${text}".`);
      return value;
    }
    case 'variable': {
      const value = scope.variable(node.name);
      if (value === undefined) throw new Error(`Unknown name "${node.name}" in "${text}". Loop variables must be declared with "var".`);
      return value;
    }
    case 'call': return FUNCTIONS[node.name](node.args.map(argument => requireNumber(run(argument, scope, text), text)));
    case 'unary': {
      if (node.operator === '!') return !run(node.argument, scope, text);
      const value = requireNumber(run(node.argument, scope, text), text);
      return node.operator === '-' ? -value : value;
    }
    default: {
      if (node.operator === '&&') return Boolean(run(node.left, scope, text)) && Boolean(run(node.right, scope, text));
      if (node.operator === '||') return Boolean(run(node.left, scope, text)) || Boolean(run(node.right, scope, text));
      if (node.operator === '==') return valuesEqual(run(node.left, scope, text), run(node.right, scope, text));
      if (node.operator === '!=') return !valuesEqual(run(node.left, scope, text), run(node.right, scope, text));
      const left = requireNumber(run(node.left, scope, text), text);
      const right = requireNumber(run(node.right, scope, text), text);
      switch (node.operator) {
        case '<': return left < right;
        case '<=': return left <= right;
        case '>': return left > right;
        case '>=': return left >= right;
        case '+': return left + right;
        case '-': return left - right;
        case '*': return left * right;
        case '/': return left / right;
        case '%': return left % right;
        default: return left ** right;
      }
    }
  }
}

/** Evaluates a string expression to a number, boolean, string, or point/material variable. */
export function evaluate(text: string, scope: Scope): VariableValue {
  if (typeof text !== 'string') return text;
  const value = run(parse(text), scope, text);
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`Invalid expression "${text}": the result is not a finite number.`);
  return value;
}

const WHOLE_TEMPLATE = /^\{\{([^{}]+)\}\}$/;

/** Evaluates an optional `when` condition for a step. */
export function evaluateCondition(condition: unknown, evaluateFn: (text: string) => unknown): boolean {
  if (condition === undefined) return true;
  if (typeof condition === 'boolean') return condition;
  if (typeof condition === 'number') return condition !== 0;
  if (typeof condition === 'string') {
    const trimmed = condition.trim();
    if (!trimmed) return false;
    const match = WHOLE_TEMPLATE.exec(trimmed);
    const expr = match ? match[1].trim() : trimmed.replace(/^=\s*/, '');
    return Boolean(evaluateFn(expr));
  }
  throw new Error(`when condition must be a boolean or expression string, got ${JSON.stringify(condition)}.`);
}
