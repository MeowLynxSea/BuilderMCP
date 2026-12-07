// Scalar expressions for build step arguments: "@hall.roof_y + 1",
// "@level:L2", "@grid:B", loop variables and + - * / % ^ with a few helpers.
// A reference may resolve to a point [x, y, z], which is only valid as the
// whole result of a position argument.

const cache = new Map();
const TOKEN = /\s*(?:(\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|(@[A-Za-z0-9_-]+)|([+\-*/%^(),.:]))/y;
const FUNCTIONS = {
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

export function parse(text) {
  let ast = cache.get(text);
  if (ast) return ast;
  const tokens = [];
  const pattern = new RegExp(TOKEN.source, 'y');
  let position = 0;
  while (position < text.length) {
    pattern.lastIndex = position;
    const match = pattern.exec(text);
    if (!match) throw new Error(`Invalid expression "${text}" at character ${position + 1}.`);
    position = pattern.lastIndex;
    const [token, number, name, reference, symbol] = match;
    if (number) tokens.push({ number: Number(number) });
    else if (name) tokens.push({ name });
    else if (reference) tokens.push({ reference: reference.slice(1) });
    else if (symbol) tokens.push({ symbol });
  }
  let index = 0;
  const peek = () => tokens[index];
  const next = () => tokens[index++];

  function atom() {
    const token = next();
    if (!token) throw new Error(`Invalid expression "${text}": it ends unexpectedly.`);
    if (token.number !== undefined) return { type: 'number', value: token.number };
    if (token.reference) {
      const separator = next();
      const member = next();
      if (separator?.symbol !== '.' && separator?.symbol !== ':') {
        throw new Error(`Invalid expression "${text}": "@${token.reference}" must name an anchor, as in "@${token.reference}.top_y".`);
      }
      // A grid axis is numbered by default, so "@grid:1" names one as well as "@grid:B" does.
      const numbered = separator.symbol === ':' && member?.number !== undefined && Number.isInteger(member.number);
      if (!member?.name && !numbered) throw new Error(`Invalid expression "${text}": "@${token.reference}${separator.symbol}" needs a name after it.`);
      return { type: 'reference', kind: separator.symbol === '.' ? 'part' : 'datum', subject: token.reference, name: numbered ? String(member.number) : member.name };
    }
    if (token.name) {
      if (token.name === 'pi' && peek()?.symbol !== '(') return { type: 'number', value: Math.PI };
      if (peek()?.symbol !== '(') return { type: 'variable', name: token.name };
      if (!Object.hasOwn(FUNCTIONS, token.name)) throw new Error(`Invalid expression "${text}": unknown function ${token.name}.`);
      next();
      const args = [];
      if (peek()?.symbol !== ')') {
        do {
          args.push(sum());
          if (peek()?.symbol !== ',') break;
          next();
        } while (true);
      }
      if (next()?.symbol !== ')') throw new Error(`Invalid expression "${text}": missing ")".`);
      return { type: 'call', name: token.name, args };
    }
    if (token.symbol === '(') {
      const node = sum();
      if (next()?.symbol !== ')') throw new Error(`Invalid expression "${text}": missing ")".`);
      return node;
    }
    throw new Error(`Invalid expression "${text}": unexpected "${token.symbol}".`);
  }

  function power() {
    const base = atom();
    if (peek()?.symbol !== '^') return base;
    next();
    return { type: 'binary', operator: '^', left: base, right: unary() };
  }

  function unary() {
    const token = peek();
    if (token?.symbol !== '-' && token?.symbol !== '+') return power();
    next();
    return { type: 'unary', operator: token.symbol, argument: power() };
  }

  function product() {
    let node = unary();
    while (['*', '/', '%'].includes(peek()?.symbol)) {
      node = { type: 'binary', operator: next().symbol, left: node, right: unary() };
    }
    return node;
  }

  function sum() {
    let node = product();
    while (['+', '-'].includes(peek()?.symbol)) {
      node = { type: 'binary', operator: next().symbol, left: node, right: product() };
    }
    return node;
  }

  ast = sum();
  if (index < tokens.length) throw new Error(`Invalid expression "${text}": unexpected input near the end.`);
  cache.set(text, ast);
  return ast;
}

const requireNumber = (value, text) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    throw new Error(`Invalid expression "${text}": the reference is a point [${value.join(', ')}]. Use a component such as center_x, or pass the reference as a whole position.`);
  }
  return value;
};

function run(node, scope, text) {
  switch (node.type) {
    case 'number': return node.value;
    case 'reference': {
      const name = `@${node.subject}${node.kind === 'part' ? '.' : ':'}${node.name}`;
      const value = node.kind === 'part' ? scope.reference(node.subject, node.name) : scope.datum(node.subject, node.name);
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
      const value = requireNumber(run(node.argument, scope, text), text);
      return node.operator === '-' ? -value : value;
    }
    default: {
      const left = requireNumber(run(node.left, scope, text), text);
      const right = requireNumber(run(node.right, scope, text), text);
      switch (node.operator) {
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

/** Evaluates a string expression to a number, or to a point for position arguments. */
export function evaluate(text, scope) {
  if (typeof text !== 'string') return text;
  const value = run(parse(text), scope, text);
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`Invalid expression "${text}": the result is not a finite number.`);
  return value;
}
