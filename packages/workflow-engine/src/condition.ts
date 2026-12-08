import type { CONDITION_OPERATORS } from '@studio/node-registry';

type Operator = (typeof CONDITION_OPERATORS)[number];

function asNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function asText(v: unknown): string {
  if (v === null || v === undefined) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** Evaluate a condition node. Values are already template-resolved; no code is evaluated. */
export function evaluateCondition(left: unknown, operator: Operator, right: unknown): boolean {
  switch (operator) {
    case 'exists':
      return left !== undefined && left !== null && left !== '' && !(typeof left === 'string' && /^\{\{.*\}\}$/.test(left));
    case 'not_exists':
      return !evaluateCondition(left, 'exists', right);
    case 'equals': {
      const a = asNumber(left);
      const b = asNumber(right);
      return a !== null && b !== null ? a === b : asText(left) === asText(right);
    }
    case 'not_equals':
      return !evaluateCondition(left, 'equals', right);
    case 'greater_than':
    case 'less_than': {
      const a = asNumber(left);
      const b = asNumber(right);
      if (a === null || b === null) return false;
      return operator === 'greater_than' ? a > b : a < b;
    }
    case 'contains':
      if (Array.isArray(left)) return left.map(asText).includes(asText(right));
      return asText(left).toLowerCase().includes(asText(right).toLowerCase());
  }
}
