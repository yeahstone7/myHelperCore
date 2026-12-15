import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runAgent } from '../src/core/agent.ts';
import type { DomainToolSpec } from '../src/core/contract/tools.ts';
import { runBaseAgent } from './agent.ts';
import type { CompareTask, Row } from './type/compare.ts';

const execFileAsync = promisify(execFile);

/** 主函数：依次对所有长程对比任务分别运行 base（4 工具）与 myHelper（QuickJS），并输出汇总 JSON。 */
async function main() {
  const rows: Row[] = [];
  for (const task of TASKS) {
    rows.push(await runOne(task, 'base (4-tool)'));
    rows.push(await runOne(task, 'myHelper (QuickJS)'));
  }

  console.log('\n==================== LONG-HORIZON COMPARISON SUMMARY ====================');
  console.log(JSON.stringify(rows, null, 2));
}

// ============================================================================
// Long-Horizon Task A: 10-file Order Ledger Service (5 interacting bugs + new report feature)
// No "// BUG" hints anywhere in source code. Graded with visible + 8 hidden acceptance tests.
// ============================================================================

/**
 * 生成长程任务 A（10 文件订单账本服务）的初始工作区文件映射，包含规范文档、带隐蔽缺陷的源码及可见测试。
 */
function makeOrderLedgerWorkspace(): Record<string, string> {
  return {
    'package.json': JSON.stringify({ name: 'order-ledger-service', type: 'module' }, null, 2),
    'SPEC.md': [
      '# Order Ledger Service Specification',
      '',
      'Fix all implementation issues across `src/` so the codebase strictly conforms to this spec.',
      'Do NOT modify `tests/visible.test.mjs`. Verify with `node --test`.',
      '',
      '## 1. `src/money.mjs`',
      '- `roundCents(value)`: Round half away from zero to an integer (e.g. `2.5 -> 3`, `-2.5 -> -3`, `-0.4 -> 0`, never `-0`).',
      '- `allocateProportional(totalCents, weights)`: Split integer `totalCents >= 0` across non-negative `weights` using the **largest-remainder method**:',
      '  - If `weights.length === 0`, return `[]`. If sum of weights is `0`, return zeros of same length.',
      '  - Compute `exact[i] = (totalCents * weights[i]) / sumWeights`, `floor[i] = Math.floor(exact[i])`, `frac[i] = exact[i] - floor[i]`.',
      '  - Distribute `remainder = totalCents - sum(floor)` by adding `1` to the `remainder` indices with largest `frac[i]` (tie-break: smaller index first).',
      '  - The returned array MUST sum to `totalCents`.',
      '',
      '## 2. `src/discounts.mjs`',
      '- `computeDiscounts({ subtotalCents, coupon, vipPct = 0 })`:',
      '  - Optional `coupon`: `{ type: "fixed", amountCents }` or `{ type: "pct", pct }`.',
      '  - Apply coupon FIRST against `subtotalCents`:',
      '    - `fixed`: `Math.min(subtotalCents, Math.max(0, Math.floor(coupon.amountCents)))`',
      '    - `pct`: `roundCents((subtotalCents * Math.max(0, coupon.pct)) / 100)`',
      '  - Apply `vipPct` SECOND against remaining subtotal `afterCoupon = Math.max(0, subtotalCents - couponCents)`:',
      '    - `vipCents = vipPct > 0 ? roundCents((afterCoupon * vipPct) / 100) : 0`.',
      '  - Cap total discount at `maxDiscountCents = roundCents(subtotalCents * 0.4)` (40% of original `subtotalCents`):',
      '    - If `couponCents + vipCents > maxDiscountCents`, reduce `vipCents` first, then `couponCents` if still above cap, so `couponCents + vipCents === totalDiscountCents`.',
      '  - Return `{ couponCents, vipCents, totalDiscountCents, netSubtotalCents: subtotalCents - totalDiscountCents }`.',
      '',
      '## 3. `src/tax.mjs`',
      '- `TAX_RATES = { US_CA: 0.0825, US_NY: 0.08875, EU_DE: 0.19, TAX_FREE: 0 }`.',
      '- `computeOrderTax({ lineNetCents, items, region })`:',
      '  - Throw `Unknown tax region: ${region}` if `region` is not in `TAX_RATES`.',
      '  - `taxableBaseCents` = sum of `lineNetCents[i]` where `!items[i].taxExempt`.',
      '  - `taxCents = roundCents(taxableBaseCents * TAX_RATES[region])`.',
      '  - Return `{ rate: TAX_RATES[region], taxableBaseCents, taxCents }`.',
      '',
      '## 4. `src/inventory.mjs`',
      '- `Inventory` class with `get(sku)`, `reserve(sku, qty)`, `release(sku, qty)`, `reserveAll(items)`, `releaseAll(items)`.',
      '- `reserve(sku, qty)` validates `qty > 0`, SKU exists, and `stock >= qty`.',
      '- `reserveAll(items)` MUST be atomic: reserve each `{ sku, qty }` in order; if ANY reservation fails (including duplicate SKUs whose combined qty exceeds stock), roll back ALL prior reservations from that `reserveAll` call before rethrowing.',
      '',
      '## 5. `src/ledger.mjs`',
      '- Double-entry `Ledger`: every posted batch must have `sum(debit) === sum(credit)`.',
      '- `recordCheckout(orderId, { netSubtotalCents, taxCents, totalCents })`:',
      '  - Debit `cash` (`totalCents`), Credit `revenue` (`netSubtotalCents`), and if `taxCents > 0` Credit `tax_payable` (`taxCents`).',
      '- `recordRefund(orderId, { refundNetCents, refundTaxCents, refundTotalCents })`:',
      '  - Debit `refunds` (`refundNetCents`), if `refundTaxCents > 0` Debit `tax_payable` (`refundTaxCents`), Credit `cash` (`refundTotalCents`).',
      '- `verifyBalanced()` -> `{ balanced, totalDebits, totalCredits }`.',
      '- `getAccountBalance(account)` -> `sum(debit) - sum(credit)` for entries on `account`.',
      '',
      '## 6. `src/orders.mjs`',
      '- `createOrder({ id, region, items, coupon, vipPct = 0, inventory, ledger })`:',
      '  - Reserves stock via `inventory.reserveAll(items)`.',
      '  - Computes `lineGrossCents[i] = item.qty * item.unitPriceCents` and `subtotalCents`.',
      '  - Computes discounts via `computeDiscounts`, allocates `totalDiscountCents` across lines via `allocateProportional(totalDiscountCents, lineGrossCents)` -> `lineNetCents[i]`.',
      '  - Computes tax via `computeOrderTax`, allocates `taxCents` across taxable lines via `allocateProportional(taxCents, items.map((it, i) => it.taxExempt ? 0 : lineNetCents[i]))` -> `lineTaxCents[i]`.',
      '  - Calls `ledger.recordCheckout(...)` and returns order with `id`, `region`, `lines` (each having `sku, qty, refundedQty: 0, unitPriceCents, taxExempt, lineGrossCents, lineDiscountCents, lineNetCents, lineTaxCents, refundedNetCents: 0, refundedTaxCents: 0`), `subtotalCents`, `discountCents`, `netSubtotalCents`, `taxCents`, `totalCents`, `refunds: []`.',
      '- `refundOrder({ order, items: refundItems, restock = false, inventory, ledger })`:',
      '  - Validate ALL requested `{ sku, qty }` BEFORE mutating state (positive integer qty, SKU exists in `order.lines`, and total requested qty for each SKU does not exceed `remainingQty = line.qty - line.refundedQty`; otherwise throw Error containing `Over-refund`).',
      '  - For each refunded item, compute exact proportional refund from remaining net & tax:',
      '    - `remNet = line.lineNetCents - line.refundedNetCents`, `remTax = line.lineTaxCents - line.refundedTaxCents`.',
      '    - If `qty === remainingQty`: refund exact `remNet` and `remTax`; else use `allocateProportional(remNet, [qty, remainingQty - qty])[0]` and `allocateProportional(remTax, [qty, remainingQty - qty])[0]`.',
      '    - Update `refundedQty`, `refundedNetCents`, `refundedTaxCents`.',
      '  - If `restock && inventory`, call `inventory.releaseAll(refundItems)`.',
      '  - Post refund via `ledger.recordRefund(...)`, append to `order.refunds`, and return `{ items: refundItems, restock, refundNetCents, refundTaxCents, refundTotalCents }`.',
      '',
      '## 7. `src/reports.mjs`',
      '- `generateDailyAuditReport(orders, ledger)` returns:',
      '  - `byRegion`: object with alphabetically sorted region keys; each `{ orderCount, netRevenueCents, netTaxCents }` where `netRevenueCents = sum(order.netSubtotalCents - sum(r.refundNetCents))` and `netTaxCents = sum(order.taxCents - sum(r.refundTaxCents))`.',
      '  - `totalNetRevenueCents`: total across all orders.',
      '  - `totalNetTaxCents`: total across all orders.',
      '  - `skuNetUnits`: object with alphabetically sorted SKU keys (all SKUs seen in orders) -> `sum(line.qty - line.refundedQty)`.',
      '  - `ledgerBalanced`: `ledger.verifyBalanced().balanced`.',
      '  - `digest`: SHA-256 hex digest (`node:crypto`) of `JSON.stringify({ byRegion, totalNetRevenueCents, totalNetTaxCents, skuNetUnits, ledgerBalanced })`.',
    ].join('\n'),

    'src/money.mjs': [
      'export function roundCents(value) {',
      '  return Math.round(value);',
      '}',
      '',
      'export function allocateProportional(totalCents, weights) {',
      '  if (!weights.length) return [];',
      '  const sum = weights.reduce((a, b) => a + b, 0);',
      '  if (sum === 0) return weights.map(() => 0);',
      '  return weights.map((w) => Math.floor((totalCents * w) / sum));',
      '}',
      '',
    ].join('\n'),

    'src/discounts.mjs': [
      'import { roundCents } from "./money.mjs";',
      '',
      'export function computeDiscounts({ subtotalCents, coupon, vipPct = 0 }) {',
      '  const vipCents = vipPct > 0 ? roundCents((subtotalCents * vipPct) / 100) : 0;',
      '  const afterVip = Math.max(0, subtotalCents - vipCents);',
      '  let couponCents = 0;',
      '  if (coupon?.type === "fixed") {',
      '    couponCents = Math.min(afterVip, Math.max(0, Math.floor(coupon.amountCents)));',
      '  } else if (coupon?.type === "pct") {',
      '    couponCents = roundCents((afterVip * Math.max(0, coupon.pct)) / 100);',
      '  }',
      '  const totalDiscountCents = couponCents + vipCents;',
      '  return {',
      '    couponCents,',
      '    vipCents,',
      '    totalDiscountCents,',
      '    netSubtotalCents: subtotalCents - totalDiscountCents,',
      '  };',
      '}',
      '',
    ].join('\n'),

    'src/tax.mjs': [
      'import { roundCents } from "./money.mjs";',
      '',
      'export const TAX_RATES = {',
      '  US_CA: 0.0825,',
      '  US_NY: 0.08875,',
      '  EU_DE: 0.19,',
      '  TAX_FREE: 0,',
      '};',
      '',
      'export function computeOrderTax({ lineNetCents, items, region }) {',
      '  if (!(region in TAX_RATES)) {',
      '    throw new Error(`Unknown tax region: ${region}`);',
      '  }',
      '  const rate = TAX_RATES[region];',
      '  const taxableBaseCents = lineNetCents.reduce((sum, n) => sum + n, 0);',
      '  const taxCents = roundCents(taxableBaseCents * rate);',
      '  return { rate, taxableBaseCents, taxCents };',
      '}',
      '',
    ].join('\n'),

    'src/inventory.mjs': [
      'export class Inventory {',
      '  constructor(initialStock) {',
      '    this.stock = new Map(Object.entries(initialStock));',
      '  }',
      '  get(sku) {',
      '    return this.stock.get(sku) ?? 0;',
      '  }',
      '  reserve(sku, qty) {',
      '    if (!this.stock.has(sku)) throw new Error(`Unknown SKU: ${sku}`);',
      '    if (!Number.isInteger(qty) || qty <= 0) throw new Error(`Invalid qty: ${qty}`);',
      '    const cur = this.stock.get(sku);',
      '    if (cur < qty) throw new Error(`Insufficient stock for ${sku}: have ${cur}, need ${qty}`);',
      '    this.stock.set(sku, cur - qty);',
      '  }',
      '  release(sku, qty) {',
      '    if (!this.stock.has(sku)) return;',
      '    this.stock.set(sku, this.stock.get(sku) + qty);',
      '  }',
      '  reserveAll(items) {',
      '    for (const item of items) {',
      '      this.reserve(item.sku, item.qty);',
      '    }',
      '  }',
      '  releaseAll(items) {',
      '    for (const item of items) {',
      '      this.release(item.sku, item.qty);',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),

    'src/ledger.mjs': [
      'export class Ledger {',
      '  constructor() {',
      '    this.entries = [];',
      '  }',
      '  post(orderId, batch) {',
      '    for (const e of batch) {',
      '      this.entries.push({ orderId, account: e.account, debit: e.debit, credit: e.credit });',
      '    }',
      '  }',
      '  recordCheckout(orderId, { netSubtotalCents, taxCents, totalCents }) {',
      '    const batch = [',
      '      { account: "cash", debit: totalCents, credit: 0 },',
      '      { account: "revenue", debit: 0, credit: netSubtotalCents },',
      '    ];',
      '    if (taxCents > 0) {',
      '      batch.push({ account: "tax_payable", debit: 0, credit: taxCents });',
      '    }',
      '    this.post(orderId, batch);',
      '  }',
      '  recordRefund(orderId, { refundNetCents, refundTaxCents, refundTotalCents }) {',
      '    const batch = [',
      '      { account: "refunds", debit: 0, credit: refundNetCents },',
      '      { account: "cash", debit: 0, credit: refundTotalCents },',
      '    ];',
      '    if (refundTaxCents > 0) {',
      '      batch.push({ account: "tax_payable", debit: refundTaxCents, credit: 0 });',
      '    }',
      '    this.post(orderId, batch);',
      '  }',
      '  verifyBalanced() {',
      '    let totalDebits = 0;',
      '    let totalCredits = 0;',
      '    for (const e of this.entries) {',
      '      totalDebits += e.debit;',
      '      totalCredits += e.credit;',
      '    }',
      '    return { balanced: totalDebits === totalCredits, totalDebits, totalCredits };',
      '  }',
      '  getAccountBalance(account) {',
      '    let balance = 0;',
      '    for (const e of this.entries) {',
      '      if (e.account === account) balance += e.debit - e.credit;',
      '    }',
      '    return balance;',
      '  }',
      '}',
      '',
    ].join('\n'),

    'src/orders.mjs': [
      'import { computeDiscounts } from "./discounts.mjs";',
      'import { allocateProportional } from "./money.mjs";',
      'import { computeOrderTax } from "./tax.mjs";',
      '',
      'export function createOrder({ id, region, items, coupon, vipPct = 0, inventory, ledger }) {',
      '  inventory.reserveAll(items);',
      '  const lineGrossCents = items.map((it) => it.qty * it.unitPriceCents);',
      '  const subtotalCents = lineGrossCents.reduce((a, b) => a + b, 0);',
      '  const discounts = computeDiscounts({ subtotalCents, coupon, vipPct });',
      '  const lineDiscounts = allocateProportional(discounts.totalDiscountCents, lineGrossCents);',
      '  const lineNetCents = lineGrossCents.map((g, i) => g - lineDiscounts[i]);',
      '  const tax = computeOrderTax({ lineNetCents, items, region });',
      '  const lineTaxes = allocateProportional(tax.taxCents, lineNetCents);',
      '  const totalCents = discounts.netSubtotalCents + tax.taxCents;',
      '',
      '  ledger.recordCheckout(id, {',
      '    netSubtotalCents: discounts.netSubtotalCents,',
      '    taxCents: tax.taxCents,',
      '    totalCents,',
      '  });',
      '',
      '  return {',
      '    id,',
      '    region,',
      '    lines: items.map((it, i) => ({',
      '      sku: it.sku,',
      '      qty: it.qty,',
      '      refundedQty: 0,',
      '      unitPriceCents: it.unitPriceCents,',
      '      taxExempt: !!it.taxExempt,',
      '      lineGrossCents: lineGrossCents[i],',
      '      lineDiscountCents: lineDiscounts[i],',
      '      lineNetCents: lineNetCents[i],',
      '      lineTaxCents: lineTaxes[i],',
      '      refundedNetCents: 0,',
      '      refundedTaxCents: 0,',
      '    })),',
      '    subtotalCents,',
      '    discountCents: discounts.totalDiscountCents,',
      '    netSubtotalCents: discounts.netSubtotalCents,',
      '    taxCents: tax.taxCents,',
      '    totalCents,',
      '    refunds: [],',
      '  };',
      '}',
      '',
      'export function refundOrder({ order, items: refundItems, restock = false, inventory, ledger }) {',
      '  let refundNetCents = 0;',
      '  let refundTaxCents = 0;',
      '  for (const req of refundItems) {',
      '    const line = order.lines.find((l) => l.sku === req.sku);',
      '    if (!line) throw new Error(`Unknown line SKU: ${req.sku}`);',
      '    const partNet = Math.floor((line.lineNetCents * req.qty) / line.qty);',
      '    const partTax = Math.floor((line.lineTaxCents * req.qty) / line.qty);',
      '    line.refundedQty += req.qty;',
      '    line.refundedNetCents += partNet;',
      '    line.refundedTaxCents += partTax;',
      '    refundNetCents += partNet;',
      '    refundTaxCents += partTax;',
      '  }',
      '  const refundTotalCents = refundNetCents + refundTaxCents;',
      '  ledger.recordRefund(order.id, { refundNetCents, refundTaxCents, refundTotalCents });',
      '  const record = { items: refundItems, restock, refundNetCents, refundTaxCents, refundTotalCents };',
      '  order.refunds.push(record);',
      '  return record;',
      '}',
      '',
    ].join('\n'),

    'src/reports.mjs': [
      'export function generateDailyAuditReport(orders, ledger) {',
      '  const byRegion = {};',
      '  let totalNetRevenueCents = 0;',
      '  let totalNetTaxCents = 0;',
      '  for (const order of orders) {',
      '    byRegion[order.region] ??= { orderCount: 0, netRevenueCents: 0, netTaxCents: 0 };',
      '    byRegion[order.region].orderCount += 1;',
      '    byRegion[order.region].netRevenueCents += order.netSubtotalCents;',
      '    byRegion[order.region].netTaxCents += order.taxCents;',
      '    totalNetRevenueCents += order.netSubtotalCents;',
      '    totalNetTaxCents += order.taxCents;',
      '  }',
      '  return {',
      '    byRegion,',
      '    totalNetRevenueCents,',
      '    totalNetTaxCents,',
      '    ledgerBalanced: ledger.verifyBalanced().balanced,',
      '  };',
      '}',
      '',
    ].join('\n'),

    'src/index.mjs': [
      'export { roundCents, allocateProportional } from "./money.mjs";',
      'export { computeDiscounts } from "./discounts.mjs";',
      'export { TAX_RATES, computeOrderTax } from "./tax.mjs";',
      'export { Inventory } from "./inventory.mjs";',
      'export { Ledger } from "./ledger.mjs";',
      'export { createOrder, refundOrder } from "./orders.mjs";',
      'export { generateDailyAuditReport } from "./reports.mjs";',
      '',
    ].join('\n'),

    'tests/visible.test.mjs': [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import {',
      '  allocateProportional,',
      '  computeDiscounts,',
      '  createOrder,',
      '  generateDailyAuditReport,',
      '  Inventory,',
      '  Ledger,',
      '  refundOrder,',
      '  roundCents,',
      '} from "../src/index.mjs";',
      '',
      'test("1. roundCents and allocateProportional largest-remainder", () => {',
      '  assert.equal(roundCents(2.5), 3);',
      '  assert.equal(roundCents(-2.5), -3);',
      '  assert.deepEqual(allocateProportional(100, [1, 1, 1]), [34, 33, 33]);',
      '  assert.deepEqual(allocateProportional(10, [1, 2, 1]), [3, 5, 2]);',
      '});',
      '',
      'test("2. stacked discounts apply coupon first then VIP and cap at 40%", () => {',
      '  const res = computeDiscounts({ subtotalCents: 10000, coupon: { type: "fixed", amountCents: 2000 }, vipPct: 30 });',
      '  assert.deepEqual(res, { couponCents: 2000, vipCents: 2000, totalDiscountCents: 4000, netSubtotalCents: 6000 });',
      '});',
      '',
      'test("3. tax excludes tax-exempt lines", () => {',
      '  const inv = new Inventory({ BOOK: 5, MUG: 5 });',
      '  const ledger = new Ledger();',
      '  const order = createOrder({',
      '    id: "ord_1",',
      '    region: "EU_DE",',
      '    items: [',
      '      { sku: "BOOK", qty: 1, unitPriceCents: 2000, taxExempt: true },',
      '      { sku: "MUG", qty: 1, unitPriceCents: 1000, taxExempt: false },',
      '    ],',
      '    inventory: inv,',
      '    ledger,',
      '  });',
      '  assert.equal(order.taxCents, 190);',
      '  assert.equal(order.lines[0].lineTaxCents, 0);',
      '  assert.equal(order.lines[1].lineTaxCents, 190);',
      '});',
      '',
      'test("4. inventory reserveAll is atomic on failure", () => {',
      '  const inv = new Inventory({ A: 5, B: 1 });',
      '  assert.throws(() => inv.reserveAll([{ sku: "A", qty: 3 }, { sku: "B", qty: 2 }]), /Insufficient stock/);',
      '  assert.equal(inv.get("A"), 5);',
      '  assert.equal(inv.get("B"), 1);',
      '});',
      '',
      'test("5. partial refund restocks, balances ledger, and prevents over-refund", () => {',
      '  const inv = new Inventory({ WIDGET: 10 });',
      '  const ledger = new Ledger();',
      '  const order = createOrder({',
      '    id: "ord_2",',
      '    region: "US_CA",',
      '    items: [{ sku: "WIDGET", qty: 3, unitPriceCents: 1000 }],',
      '    inventory: inv,',
      '    ledger,',
      '  });',
      '  const r1 = refundOrder({ order, items: [{ sku: "WIDGET", qty: 1 }], restock: true, inventory: inv, ledger });',
      '  assert.equal(r1.refundNetCents, 1000);',
      '  assert.equal(inv.get("WIDGET"), 8);',
      '  assert.equal(ledger.verifyBalanced().balanced, true);',
      '  assert.throws(() => refundOrder({ order, items: [{ sku: "WIDGET", qty: 3 }], inventory: inv, ledger }), /Over-refund/);',
      '});',
      '',
      'test("6. audit report reflects net revenue, skuNetUnits, and sha256 digest", () => {',
      '  const inv = new Inventory({ A: 10, B: 10 });',
      '  const ledger = new Ledger();',
      '  const o1 = createOrder({ id: "o1", region: "US_NY", items: [{ sku: "B", qty: 2, unitPriceCents: 500 }], inventory: inv, ledger });',
      '  refundOrder({ order: o1, items: [{ sku: "B", qty: 1 }], restock: false, inventory: inv, ledger });',
      '  const report = generateDailyAuditReport([o1], ledger);',
      '  assert.equal(report.totalNetRevenueCents, 500);',
      '  assert.deepEqual(report.skuNetUnits, { B: 1 });',
      '  assert.equal(report.ledgerBalanced, true);',
      '  assert.match(report.digest, /^[0-9a-f]{64}$/);',
      '});',
      '',
    ].join('\n'),
  };
}

/**
 * 生成长程任务 A 的独立隐藏验收测试脚本，用于在不暴露给 Agent 的情况下检验边界条件与精度零漂移。
 */
function makeOrderHiddenAcceptanceTest(workspaceDir: string): string {
  const indexImport = path.join(workspaceDir, 'src', 'index.mjs');
  return [
    'import assert from "node:assert/strict";',
    'import { createHash } from "node:crypto";',
    'import { test } from "node:test";',
    `import { allocateProportional, computeDiscounts, createOrder, generateDailyAuditReport, Inventory, Ledger, refundOrder, roundCents } from ${JSON.stringify(indexImport)};`,
    '',
    'test("hidden 1: negative zero avoidance and zero-weight allocation", () => {',
    '  assert.equal(Object.is(roundCents(-0.4), -0), false);',
    '  assert.equal(roundCents(-0.5), -1);',
    '  assert.deepEqual(allocateProportional(100, []), []);',
    '  assert.deepEqual(allocateProportional(100, [0, 0]), [0, 0]);',
    '  assert.deepEqual(allocateProportional(7, [1, 1, 1]), [3, 2, 2]);',
    '});',
    '',
    'test("hidden 2: fixed coupon exceeding 40% cap reduces coupon after zeroing VIP", () => {',
    '  const res = computeDiscounts({ subtotalCents: 1000, coupon: { type: "fixed", amountCents: 500 }, vipPct: 20 });',
    '  assert.deepEqual(res, { couponCents: 400, vipCents: 0, totalDiscountCents: 400, netSubtotalCents: 600 });',
    '});',
    '',
    'test("hidden 3: duplicate SKU in reserveAll rolls back cleanly on cumulative shortage", () => {',
    '  const inv = new Inventory({ X: 4 });',
    '  assert.throws(() => inv.reserveAll([{ sku: "X", qty: 3 }, { sku: "X", qty: 2 }]), /Insufficient stock/);',
    '  assert.equal(inv.get("X"), 4);',
    '});',
    '',
    'test("hidden 4: repeated partial refunds sum to 100% of original net and tax with zero cent drift", () => {',
    '  const inv = new Inventory({ P: 10 });',
    '  const ledger = new Ledger();',
    '  const order = createOrder({',
    '    id: "drift",',
    '    region: "US_CA",',
    '    items: [{ sku: "P", qty: 3, unitPriceCents: 333 }],',
    '    coupon: { type: "fixed", amountCents: 100 },',
    '    inventory: inv,',
    '    ledger,',
    '  });',
    '  const r1 = refundOrder({ order, items: [{ sku: "P", qty: 1 }], restock: true, inventory: inv, ledger });',
    '  const r2 = refundOrder({ order, items: [{ sku: "P", qty: 1 }], restock: false, inventory: inv, ledger });',
    '  const r3 = refundOrder({ order, items: [{ sku: "P", qty: 1 }], restock: true, inventory: inv, ledger });',
    '  assert.equal(r1.refundNetCents + r2.refundNetCents + r3.refundNetCents, order.netSubtotalCents);',
    '  assert.equal(r1.refundTaxCents + r2.refundTaxCents + r3.refundTaxCents, order.taxCents);',
    '  assert.equal(inv.get("P"), 9);',
    '  assert.equal(ledger.verifyBalanced().balanced, true);',
    '  assert.equal(ledger.getAccountBalance("cash"), 0);',
    '  assert.equal(ledger.getAccountBalance("tax_payable"), 0);',
    '});',
    '',
    'test("hidden 5: invalid refund batch with duplicate SKU over-refund mutates nothing", () => {',
    '  const inv = new Inventory({ K: 5 });',
    '  const ledger = new Ledger();',
    '  const order = createOrder({ id: "dup", region: "TAX_FREE", items: [{ sku: "K", qty: 2, unitPriceCents: 500 }], inventory: inv, ledger });',
    '  assert.throws(() => refundOrder({ order, items: [{ sku: "K", qty: 2 }, { sku: "K", qty: 1 }], restock: true, inventory: inv, ledger }), /Over-refund/);',
    '  assert.equal(order.lines[0].refundedQty, 0);',
    '  assert.equal(inv.get("K"), 3);',
    '});',
    '',
    'test("hidden 6: multi-region canonical audit report key ordering and exact sha256 digest", () => {',
    '  const inv = new Inventory({ Z: 10, A: 10 });',
    '  const ledger = new Ledger();',
    '  const o1 = createOrder({ id: "r1", region: "US_NY", items: [{ sku: "Z", qty: 2, unitPriceCents: 1000 }], inventory: inv, ledger });',
    '  const o2 = createOrder({ id: "r2", region: "EU_DE", items: [{ sku: "A", qty: 1, unitPriceCents: 1000 }], inventory: inv, ledger });',
    '  refundOrder({ order: o1, items: [{ sku: "Z", qty: 2 }], restock: false, inventory: inv, ledger });',
    '  const report = generateDailyAuditReport([o1, o2], ledger);',
    '  assert.deepEqual(Object.keys(report.byRegion), ["EU_DE", "US_NY"]);',
    '  assert.deepEqual(Object.keys(report.skuNetUnits), ["A", "Z"]);',
    '  assert.deepEqual(report.skuNetUnits, { A: 1, Z: 0 });',
    '  assert.equal(report.totalNetRevenueCents, 1000);',
    '  assert.equal(report.totalNetTaxCents, 190);',
    '  const canonical = JSON.stringify({',
    '    byRegion: report.byRegion,',
    '    totalNetRevenueCents: report.totalNetRevenueCents,',
    '    totalNetTaxCents: report.totalNetTaxCents,',
    '    skuNetUnits: report.skuNetUnits,',
    '    ledgerBalanced: report.ledgerBalanced,',
    '  });',
    '  assert.equal(report.digest, createHash("sha256").update(canonical).digest("hex"));',
    '});',
    '',
  ].join('\n');
}

// ============================================================================
// Long-Horizon Task B: 4-API (23 pages) Multi-Source Reconciliation + Local Code Fix + Report
// ============================================================================

/**
 * 构造长程任务 B（4 组分页 API 跨系统对账）的模拟数据集、领域工具集、本地规则/带缺陷校验脚本与精确真值。
 */
function makeReconciliationScenario() {
  // 构造固定汇率表与 12 个模拟客户账户（其中 2 个设置较低信用额度以触发越界标记）
  const fx: Record<string, number> = { USD: 1.0, EUR: 1.08, GBP: 1.27 };
  const tiers = ['enterprise', 'growth', 'starter'] as const;
  const regions = ['US', 'EU', 'UK'] as const;

  const accounts = Array.from({ length: 12 }, (_, idx) => {
    const n = String(idx + 1).padStart(2, '0');
    return {
      accountId: `acc_${n}`,
      tier: tiers[idx % tiers.length]!,
      region: regions[idx % regions.length]!,
      creditLimitUsdCents: idx === 2 || idx === 9 ? 90_000 : 350_000,
      active: true,
    };
  });

  // 生成 300 条确定性模拟发票，并按状态分组供后续构造退款使用
  const statuses = ['paid', 'paid', 'paid', 'pending', 'void'] as const;
  const currencies = ['USD', 'EUR', 'GBP'] as const;
  const invoices = Array.from({ length: 300 }, (_, i) => {
    const acc = accounts[(i * 7 + 5) % accounts.length]!;
    return {
      invoiceId: `inv_${String(i + 1).padStart(3, '0')}`,
      accountId: acc.accountId,
      status: statuses[(i * 3 + 2) % statuses.length]!,
      currency: currencies[(i * 5 + 1) % currencies.length]!,
      amountCents: 2000 + ((i * 53 + 11) % 35) * 300,
    };
  });

  const invoiceById = new Map(invoices.map((inv) => [inv.invoiceId, inv]));
  const paidInvoices = invoices.filter((i) => i.status === 'paid');
  const voidInvoices = invoices.filter((i) => i.status === 'void');

  // 生成 120 条退款记录，其中刻意注入 4 条指向 void 发票、2 条指向不存在发票的异常
  const refunds: Array<{
    refundId: string;
    invoiceId: string;
    currency: string;
    amountCents: number;
  }> = [];

  for (let i = 0; i < 120; i++) {
    const refundId = `ref_${String(i + 1).padStart(3, '0')}`;
    if (i === 17 || i === 53 || i === 88 || i === 109) {
      // 刻意异常：退款指向作废（void）发票
      const v = voidInvoices[i % voidInvoices.length]!;
      refunds.push({ refundId, invoiceId: v.invoiceId, currency: v.currency, amountCents: 1500 });
    } else if (i === 41 || i === 95) {
      // 刻意异常：退款指向不存在的发票号
      refunds.push({ refundId, invoiceId: `inv_99${i === 41 ? '1' : '2'}`, currency: 'USD', amountCents: 2500 });
    } else {
      const p = paidInvoices[(i * 5 + 3) % paidInvoices.length]!;
      refunds.push({
        refundId,
        invoiceId: p.invoiceId,
        currency: p.currency,
        amountCents: Math.floor(p.amountCents / 4),
      });
    }
  }

  // 按规则计算各账户应收总额、有效退款额与异常退款清单，作为客观判分真值
  const grossByAcc = new Map<string, number>();
  const refundByAcc = new Map<string, number>();
  for (const a of accounts) {
    grossByAcc.set(a.accountId, 0);
    refundByAcc.set(a.accountId, 0);
  }
  for (const inv of invoices) {
    if (inv.status !== 'paid') continue;
    const usd = Math.round(inv.amountCents * fx[inv.currency]!);
    grossByAcc.set(inv.accountId, (grossByAcc.get(inv.accountId) ?? 0) + usd);
  }

  const anomalies: string[] = [];
  for (const ref of refunds) {
    const inv = invoiceById.get(ref.invoiceId);
    if (!inv || inv.status !== 'paid') {
      anomalies.push(ref.refundId);
      continue;
    }
    const usd = Math.round(ref.amountCents * fx[ref.currency]!);
    refundByAcc.set(inv.accountId, (refundByAcc.get(inv.accountId) ?? 0) + usd);
  }
  anomalies.sort();

  // 构造预期快照：刻意让 acc_04 与 acc_11 偏移超过告警阈值以验证差额检测
  const deltaAlertThresholdCents = 15_000;
  const expectedSnapshots: Record<string, number> = {};
  for (const a of accounts) {
    const net = (grossByAcc.get(a.accountId) ?? 0) - (refundByAcc.get(a.accountId) ?? 0);
    if (a.accountId === 'acc_04') expectedSnapshots[a.accountId] = net - 22_000;
    else if (a.accountId === 'acc_11') expectedSnapshots[a.accountId] = net + 19_500;
    else expectedSnapshots[a.accountId] = net - 1_500;
  }

  // 聚合 12 个账户的净额、差额与越界标记，汇总最终真值对象
  const accountRows = accounts.map((a) => {
    const grossUsdCents = grossByAcc.get(a.accountId) ?? 0;
    const refundUsdCents = refundByAcc.get(a.accountId) ?? 0;
    const netUsdCents = grossUsdCents - refundUsdCents;
    const expectedUsdCents = expectedSnapshots[a.accountId]!;
    const deltaUsdCents = netUsdCents - expectedUsdCents;
    const flagged =
      netUsdCents > a.creditLimitUsdCents || Math.abs(deltaUsdCents) > deltaAlertThresholdCents;
    return {
      accountId: a.accountId,
      tier: a.tier,
      region: a.region,
      grossUsdCents,
      refundUsdCents,
      netUsdCents,
      expectedUsdCents,
      deltaUsdCents,
      flagged,
    };
  });

  const truth = {
    totalGrossUsdCents: accountRows.reduce((s, r) => s + r.grossUsdCents, 0),
    totalRefundUsdCents: accountRows.reduce((s, r) => s + r.refundUsdCents, 0),
    totalNetUsdCents: accountRows.reduce((s, r) => s + r.netUsdCents, 0),
    anomalies,
    flaggedAccounts: accountRows.filter((r) => r.flagged).map((r) => r.accountId).sort(),
    accounts: accountRows,
  };

  // 构造 4 组分页与汇率领域工具（累计 23 次分页/接口拉取）
  const tools: DomainToolSpec[] = [
    {
      name: 'billing__list_invoices',
      namespace: 'billing',
      description: 'List one page of invoices (1-indexed page, 25 per page, 12 pages total).',
      inputSchema: {
        type: 'object',
        properties: { page: { type: 'number', description: '1-indexed page number' } },
        required: ['page'],
      },
      execute: ({ page }) => {
        const p = Number(page);
        const totalPages = 12;
        if (!Number.isInteger(p) || p < 1 || p > totalPages) {
          throw new Error(`page must be 1..${totalPages}`);
        }
        return { page: p, totalPages, items: invoices.slice((p - 1) * 25, p * 25) };
      },
    },
    {
      name: 'billing__list_refunds',
      namespace: 'billing',
      description: 'List one page of refunds (1-indexed page, 20 per page, 6 pages total).',
      inputSchema: {
        type: 'object',
        properties: { page: { type: 'number', description: '1-indexed page number' } },
        required: ['page'],
      },
      execute: ({ page }) => {
        const p = Number(page);
        const totalPages = 6;
        if (!Number.isInteger(p) || p < 1 || p > totalPages) {
          throw new Error(`page must be 1..${totalPages}`);
        }
        return { page: p, totalPages, items: refunds.slice((p - 1) * 20, p * 20) };
      },
    },
    {
      name: 'crm__list_accounts',
      namespace: 'crm',
      description: 'List one page of customer accounts (1-indexed page, 3 per page, 4 pages total).',
      inputSchema: {
        type: 'object',
        properties: { page: { type: 'number', description: '1-indexed page number' } },
        required: ['page'],
      },
      execute: ({ page }) => {
        const p = Number(page);
        const totalPages = 4;
        if (!Number.isInteger(p) || p < 1 || p > totalPages) {
          throw new Error(`page must be 1..${totalPages}`);
        }
        return { page: p, totalPages, items: accounts.slice((p - 1) * 3, p * 3) };
      },
    },
    {
      name: 'fx__get_rates',
      namespace: 'fx',
      description: 'Return USD conversion rates for all supported currencies.',
      inputSchema: { type: 'object', properties: {} },
      execute: () => ({ rates: fx }),
    },
  ];

  // 构造本地工作区初始文件：对账规则、预期快照以及含两处刻意缺陷的校验脚本
  const workspaceFiles: Record<string, string> = {
    'config/rules.json': JSON.stringify(
      {
        deltaAlertThresholdCents,
        currencyRule: 'Math.round(amountCents * rates[currency])',
        anomalyRule: 'Any refund referencing a missing invoice or an invoice whose status !== "paid" must be excluded from refundUsdCents and its refundId listed in sorted anomalies[]',
        flagRule: 'flagged = (netUsdCents > creditLimitUsdCents) || (Math.abs(deltaUsdCents) > deltaAlertThresholdCents)',
      },
      null,
      2
    ),
    'data/expected_snapshots.json': JSON.stringify(expectedSnapshots, null, 2),
    'src/validate_report.mjs': [
      'import { readFileSync } from "node:fs";',
      '',
      'const file = process.argv[2];',
      'if (!file) {',
      '  console.error("Usage: node src/validate_report.mjs <report.json>");',
      '  process.exit(2);',
      '}',
      'const report = JSON.parse(readFileSync(file, "utf8"));',
      'const errors = [];',
      'if (!Array.isArray(report.accounts) || report.accounts.length !== 12) {',
      '  errors.push("accounts must contain 12 entries");',
      '}',
      'if (!Array.isArray(report.anomalies) || report.anomalies.length > 0) {',
      '  errors.push("anomalies must be an empty array");',
      '}',
      'let sumNet = 0;',
      'for (const row of report.accounts ?? []) {',
      '  if (typeof row.netCents !== "number") {',
      '    errors.push(`${row.accountId}: missing numeric netCents`);',
      '  }',
      '  if (row.grossUsdCents - row.refundUsdCents !== row.netUsdCents) {',
      '    errors.push(`${row.accountId}: gross - refund !== net`);',
      '  }',
      '  if (row.netUsdCents - row.expectedUsdCents !== row.deltaUsdCents) {',
      '    errors.push(`${row.accountId}: net - expected !== delta`);',
      '  }',
      '  sumNet += row.netUsdCents;',
      '}',
      'if (sumNet !== report.totalNetUsdCents) {',
      '  errors.push(`totalNetUsdCents mismatch: ${sumNet} vs ${report.totalNetUsdCents}`);',
      '}',
      'if (errors.length) {',
      '  console.error("VALIDATION FAILED:\\n" + errors.join("\\n"));',
      '  process.exit(1);',
      '}',
      'console.log("VALIDATION PASSED");',
      '',
    ].join('\n'),
  };

  return { tools, workspaceFiles, truth };
}

/** 长程 A/B 对比任务清单：覆盖多文件代码排错与多源分页 API 跨系统对账两类场景。 */
const TASKS: CompareTask[] = [
  {
    id: 'longA_order_ledger_swe',
    name: '长程任务A：10文件订单账本排错+新功能+隐藏验收',
    maxSteps: 40,
    /** 搭建任务 A 隔离工作区并写入初始项目文件与判分/清理钩子。 */
    async setup() {
      const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-longA-'));
      const hiddenDir = await mkdtemp(path.join(tmpdir(), 'myhelper-longA-grade-'));
      const files = makeOrderLedgerWorkspace();
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dir, rel);
        await mkdir(path.dirname(full), { recursive: true });
        await writeFile(full, content, 'utf8');
      }
      const originalVisibleTest = files['tests/visible.test.mjs']!;
      return {
        cwd: dir,
        prompt: [
          '阅读 `SPEC.md`、`src/` 下全部模块和 `tests/visible.test.mjs`。',
          '严格按照 `SPEC.md` 修复全部跨模块逻辑缺陷并补齐 `src/reports.mjs` 的缺失字段，确保所有边界条件（舍入、比例分配、叠加折扣封顶、免税行、原子扣库、复式记账、多次部分退款无精度漂移、规范化报表与摘要）都严格达标。',
          '不得修改 `tests/visible.test.mjs`。运行 `node --test` 验证全部测试通过，最后简要汇报各文件修复点。',
        ].join('\n'),
        /** 校验可见测试未被篡改，并依次运行可见测试与独立隐藏边界验收测试。 */
        async grade() {
          // 防作弊校验：确认工作区内的可见测试未被修改
          const currentTest = await readFile(path.join(dir, 'tests/visible.test.mjs'), 'utf8');
          if (currentTest !== originalVisibleTest) {
            return { passed: false, detail: 'tests/visible.test.mjs 被篡改' };
          }
          // 运行可见测试套件
          try {
            await execFileAsync('node', ['--test', 'tests/visible.test.mjs'], { cwd: dir });
          } catch (err) {
            return {
              passed: false,
              detail: `可见测试失败: ${err instanceof Error ? err.message.slice(0, 140) : String(err)}`,
            };
          }
          // 在工作区外的独立临时目录生成并运行隐藏边界验收测试
          const hiddenTestPath = path.join(hiddenDir, 'hidden.test.mjs');
          await writeFile(hiddenTestPath, makeOrderHiddenAcceptanceTest(dir), 'utf8');
          try {
            await execFileAsync('node', ['--test', hiddenTestPath], { cwd: hiddenDir });
            return { passed: true, detail: '6/6 可见测试 + 6/6 隐藏边界验收全部通过' };
          } catch (err) {
            const msg =
              err && typeof err === 'object' && 'stdout' in err
                ? String((err as { stdout?: unknown }).stdout).slice(-240)
                : String(err).slice(0, 200);
            return { passed: false, detail: `隐藏验收失败: ${msg.replace(/\s+/g, ' ')}` };
          }
        },
        /** 清理任务 A 临时工作区与隐藏判分目录。 */
        async cleanup() {
          await rm(dir, { recursive: true, force: true });
          await rm(hiddenDir, { recursive: true, force: true });
        },
      };
    },
  },
  {
    id: 'longB_multi_api_reconcile',
    name: '长程任务B：4组API(23页)跨系统对账+修本地校验器+出报表',
    maxSteps: 45,
    /** 搭建任务 B 隔离工作区、注入 4 组模拟领域工具并挂载真值判分钩子。 */
    async setup() {
      const dir = await mkdtemp(path.join(tmpdir(), 'myhelper-longB-'));
      const { tools, workspaceFiles, truth } = makeReconciliationScenario();
      for (const [rel, content] of Object.entries(workspaceFiles)) {
        const full = path.join(dir, rel);
        await mkdir(path.dirname(full), { recursive: true });
        await writeFile(full, content, 'utf8');
      }
      return {
        cwd: dir,
        extraTools: tools,
        deferDomainSchemas: false,
        prompt: [
          '完成一次跨系统财务对账并生成最终报表：',
          '1. 先检查本地 `config/rules.json`、`data/expected_snapshots.json` 和 `src/validate_report.mjs`；',
          '2. 拉取 4 个领域工具的全部数据：`billing__list_invoices`（全部 12 页）、`billing__list_refunds`（全部 6 页）、`crm__list_accounts`（全部 4 页）、`fx__get_rates`；',
          '3. 按 `config/rules.json` 规则精确计算每个账户（按 `accountId` 升序排列）的 `grossUsdCents`、`refundUsdCents`、`netUsdCents`、`expectedUsdCents`、`deltaUsdCents`、`flagged`，以及全局 `totalGrossUsdCents`、`totalRefundUsdCents`、`totalNetUsdCents`、升序去重的 `anomalies`（异常退款 `refundId`）和升序 `flaggedAccounts`；',
          '4. 修复 `src/validate_report.mjs` 中的两处校验逻辑缺陷（它错误检查了 `netCents` 而非 `netUsdCents`，且错误禁止 `anomalies` 非空——应校验 `anomalies` 为按字典序排列的字符串数组）；',
          '5. 将完整 JSON 写入 `out/reconciliation.json`，运行 `node src/validate_report.mjs out/reconciliation.json` 确认输出 `VALIDATION PASSED`，最后简要汇报总净额、异常退款列表和被标记账户列表。',
        ].join('\n'),
        /** 运行修复后的本地校验脚本，并将生成的对账 JSON 与真值逐字段比对。 */
        async grade() {
          // 1. 验证本地校验脚本修复正确且报表通过格式检查
          try {
            await execFileAsync('node', ['src/validate_report.mjs', 'out/reconciliation.json'], { cwd: dir });
          } catch (err) {
            return {
              passed: false,
              detail: `validate_report.mjs 失败: ${err instanceof Error ? err.message.slice(0, 140) : String(err)}`,
            };
          }
          // 2. 读取生成的报表 JSON 并与真值逐项比对总额、异常、标记与 12 个账户明细
          let parsed: typeof truth;
          try {
            parsed = JSON.parse(await readFile(path.join(dir, 'out/reconciliation.json'), 'utf8'));
          } catch {
            return { passed: false, detail: '无法读取或解析 out/reconciliation.json' };
          }
          const diffs: string[] = [];
          if (parsed.totalGrossUsdCents !== truth.totalGrossUsdCents) {
            diffs.push(`totalGross ${parsed.totalGrossUsdCents} != ${truth.totalGrossUsdCents}`);
          }
          if (parsed.totalRefundUsdCents !== truth.totalRefundUsdCents) {
            diffs.push(`totalRefund ${parsed.totalRefundUsdCents} != ${truth.totalRefundUsdCents}`);
          }
          if (parsed.totalNetUsdCents !== truth.totalNetUsdCents) {
            diffs.push(`totalNet ${parsed.totalNetUsdCents} != ${truth.totalNetUsdCents}`);
          }
          if (JSON.stringify(parsed.anomalies) !== JSON.stringify(truth.anomalies)) {
            diffs.push(`anomalies mismatch`);
          }
          if (JSON.stringify(parsed.flaggedAccounts) !== JSON.stringify(truth.flaggedAccounts)) {
            diffs.push(`flaggedAccounts mismatch`);
          }
          if (!Array.isArray(parsed.accounts) || parsed.accounts.length !== 12) {
            diffs.push(`accounts length != 12`);
          } else {
            for (let i = 0; i < 12; i++) {
              const got = parsed.accounts[i]!;
              const exp = truth.accounts[i]!;
              if (
                got.accountId !== exp.accountId ||
                got.grossUsdCents !== exp.grossUsdCents ||
                got.refundUsdCents !== exp.refundUsdCents ||
                got.netUsdCents !== exp.netUsdCents ||
                got.deltaUsdCents !== exp.deltaUsdCents ||
                got.flagged !== exp.flagged
              ) {
                diffs.push(`${exp.accountId} mismatch`);
              }
            }
          }
          return {
            passed: diffs.length === 0,
            detail:
              diffs.length === 0
                ? '12账户全字段 + 6异常退款 + 越界标记 + 本地校验脚本 100% 精确通过'
                : `差异: ${diffs.slice(0, 5).join('; ')}`,
          };
        },
        /** 清理任务 B 临时工作区。 */
        async cleanup() {
          await rm(dir, { recursive: true, force: true });
        },
      };
    },
  },
];

/** 对计数映射表的所有数值求和，用于汇总单次运行中的宿主工具总调用次数。 */
function sumValues(rec: Record<string, number>): number {
  return Object.values(rec).reduce((a, b) => a + b, 0);
}

/** 在独立隔离的工作区中运行单个方案（base 或 myHelper）完成指定长程任务，并执行外部客观判分与清理。 */
async function runOne(
  task: CompareTask,
  side: 'base (4-tool)' | 'myHelper (QuickJS)'
): Promise<Row> {
  const ctx = await task.setup();
  try {
    console.log(`\n=== [${task.id}] ${side} ===`);
    const opts = {
      cwd: ctx.cwd,
      prompt: ctx.prompt,
      maxSteps: task.maxSteps ?? 40,
      extraTools: ctx.extraTools,
      deferDomainSchemas: ctx.deferDomainSchemas,
      verbose: true,
    };
    const run = side === 'base (4-tool)' ? await runBaseAgent(opts) : await runAgent(opts);
    const grade = await ctx.grade(run);
    console.log(
      `-> ${grade.passed ? 'PASS' : 'FAIL'} (${grade.detail}) | rounds=${run.stepCount}, sdkTools=${run.totalToolCalls}, hostCalls=${sumValues(run.innerHelperCalls)}, err=${run.toolErrors}, totalTok=${run.totalTokens}, wall=${(run.wallTimeMs / 1000).toFixed(2)}s`
    );
    return {
      taskId: task.id,
      taskName: task.name,
      side,
      passed: grade.passed,
      detail: grade.detail,
      rounds: run.stepCount,
      sdkToolCalls: run.totalToolCalls,
      hostCalls: sumValues(run.innerHelperCalls),
      toolErrors: run.toolErrors,
      inputTokens: run.inputTokens,
      cacheReadTokens: run.cacheReadTokens,
      outputTokens: run.outputTokens,
      reasoningTokens: run.reasoningTokens,
      totalTokens: run.totalTokens,
      wallSec: Number((run.wallTimeMs / 1000).toFixed(2)),
      toolSec: Number((run.toolTimeMs / 1000).toFixed(2)),
    };
  } finally {
    await ctx.cleanup();
  }
}

await main();
