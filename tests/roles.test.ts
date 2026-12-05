import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Analyzer } from '../src/analyzer.js';
import { parseCaption, parseCatalog, parseGlossary } from '../src/glossary.js';
import { Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { reviewView, roleReview } from '../src/review-view.js';
import { analyzeRolesWithLanguages, RoleCueIndex, splitClauses } from '../src/roles.js';
import { segment } from '../src/text.js';
import { quantities, compareQuantities } from '../src/quantities.js';
import { TermMatcher } from '../src/glossary.js';
import type { Caption, CatalogEntry, SegmentAnalysis } from '../src/model.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const workspaceRoot = join(here, '..', '..');
const samplePath = (name: string) => join(workspaceRoot, 'samples', name + '.json');

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const glossary = parseGlossary(readJson(samplePath('glossary')));
const roleCatalogRaw = readJson(samplePath('catalog-roles'));
const roleCatalog = parseCatalog(roleCatalogRaw, glossary) as CatalogEntry[];
const roleProduct = roleCatalog[0];
const roleAnalyzer = new Analyzer(glossary, roleCatalog);

const legacyCatalog = parseCatalog(readJson(samplePath('catalog')), glossary);
const legacyAnalyzer = new Analyzer(glossary, legacyCatalog);

const roleSwap = parseCaption(readJson(samplePath('role-swap')));
const roleCorrect = parseCaption(readJson(samplePath('role-correct')));
const roleReorderEs = parseCaption(readJson(samplePath('role-reorder-es')));

function scan(text: string, language: 'zh' | 'en' | 'es'): SegmentAnalysis {
  const sentences = segment(text, language);
  const matcher = new TermMatcher(glossary);
  const terms = matcher.analyze(sentences, language);
  return {
    sentences,
    mentions: terms.matches,
    ambiguities: terms.ambiguities,
    quantities: sentences.flatMap(s => quantities(s, language)),
  };
}

function caption(overrides: Partial<Caption> = {}): Caption {
  return {
    productId: roleProduct.id,
    sourceLanguage: 'zh',
    sourceText: roleCorrect.sourceText,
    targetLanguage: 'en',
    targetText: roleCorrect.targetText,
    ...overrides,
  };
}

function findingBySlot(findings: import('../src/model.js').Finding[], code: string, slot: string) {
  return findings.find(f => f.code === code && f.roleSlot === slot)!;
}

function setupWorkflow(t: { after: (fn: () => void) => void }, engine = roleAnalyzer) {
  const path = mkdtempSync(join(tmpdir(), 'market-lingo-roles-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const store = new Store(join(path, 'state.json'));
  const workflow = new Workflow(store, engine, () => '2026-12-05T10:00:00.000Z');
  return { store, workflow, path: store.path, dir: path };
}

// ---------------------------------------------------------------------------
// 目录与兼容
// ---------------------------------------------------------------------------

test('带角色的目录解析出角色名称与多语种表达，旧无角色目录保持原结构', () => {
  const roles = roleProduct.quantities.filter(q => q.cues && q.cues.length > 0);
  assert.equal(roles.length, 2);
  assert.deepEqual(roles.map(q => q.slot), ['package-per-box', 'minimum-order']);
  assert.equal(roles[0].label, '每盒包装数量');
  const zhCues = roles[0].cues!.filter(c => c.language === 'zh').map(c => c.text);
  const enCues = roles[0].cues!.filter(c => c.language === 'en').map(c => c.text);
  const esCues = roles[0].cues!.filter(c => c.language === 'es').map(c => c.text);
  assert.ok(zhCues.includes('每盒'));
  assert.ok(enCues.includes('per box'));
  assert.ok(esCues.includes('por caja'));
  assert.ok(roles[1].cues!.some(c => c.language === 'en' && c.text === 'moq'));

  // 旧目录（samples/catalog.json）的数量约束没有 cues。
  const legacyProduct = legacyCatalog[0];
  assert.ok(legacyProduct.quantities.every(q => q.cues === undefined));
  const report = legacyAnalyzer.analyze(parseCaption(readJson(samplePath('correct'))));
  assert.equal(report.roleAnalysis, undefined);
  assert.equal(report.findings.filter(f => f.severity === 'blocking').length, 0);
  // 旧目录报告指纹与加入角色功能前保持一致，保证旧报告/发布记录可读可比。
  assert.equal(report.fingerprint, '0928e1f72c74007713fcf6005a34977ebe6293e5c4a3f36420119539f09d4dba');
});

test('目录支持 expressions 别名写法并拒绝非法角色表达', () => {
  const raw = JSON.parse(JSON.stringify(roleCatalogRaw));
  raw[0].quantities[0].expressions = raw[0].quantities[0].cues;
  delete raw[0].quantities[0].cues;
  const parsed = parseCatalog(raw, glossary);
  assert.equal(parsed[0].quantities[0].cues?.length, 12);

  const badLanguage = JSON.parse(JSON.stringify(roleCatalogRaw));
  badLanguage[0].quantities[0].cues[0].language = 'fr';
  assert.throws(() => parseCatalog(badLanguage, glossary), /语言不受支持/);

  const duplicate = JSON.parse(JSON.stringify(roleCatalogRaw));
  duplicate[0].quantities[0].cues.push({ language: 'zh', text: '每盒' });
  assert.throws(() => parseCatalog(duplicate, glossary), /重复/);

  const emptyCues = JSON.parse(JSON.stringify(roleCatalogRaw));
  emptyCues[0].quantities.forEach((q: any) => { q.cues = []; });
  const parsedEmpty = parseCatalog(emptyCues, glossary);
  assert.ok(parsedEmpty[0].quantities.every((q: any) => Array.isArray(q.cues) && q.cues.length === 0));
  const reportWithoutRoles = new Analyzer(glossary, parsedEmpty).analyze(roleCorrect);
  assert.equal(reportWithoutRoles.roleAnalysis, undefined);
});

test('旧文案报告（无 roleAnalysis）在审阅视图中仍可读', t => {
  const { workflow } = setupWorkflow(t, legacyAnalyzer);
  const doc = workflow.create('legacy-doc', parseCaption(readJson(samplePath('correct'))));
  const view = reviewView(doc);
  assert.equal(view.quantityRoles, null);
  assert.ok(view.findings.length >= 0);
  assert.deepEqual(view.quantities.source.map(q => q.normalized), [24, 200]);
  // 直接调用角色视图也返回 null 而不是抛错。
  assert.equal(roleReview(doc), null);
});

// ---------------------------------------------------------------------------
// 正常角色绑定与单位等值
// ---------------------------------------------------------------------------

test('中文每盒/起订角色与英文同序正确译文全部绑定且核验通过', () => {
  const report = roleAnalyzer.analyze(roleCorrect);
  assert.equal(report.findings.length, 0);
  const ra = report.roleAnalysis!;
  const src = Object.fromEntries(ra.sourceBindings.map(b => [b.role, b]));
  const tgt = Object.fromEntries(ra.targetBindings.map(b => [b.role, b]));
  assert.equal(src['package-per-box'].status, 'bound');
  assert.equal(src['package-per-box'].quantity.text, '十二双');
  assert.equal(src['package-per-box'].quantity.normalized, 24);
  assert.equal(src['minimum-order'].quantity.text, '二十四双');
  assert.equal(src['minimum-order'].quantity.normalized, 48);
  assert.equal(tgt['package-per-box'].quantity.text, '12 pairs');
  assert.equal(tgt['minimum-order'].quantity.text, '24 pairs');
  assert.deepEqual(ra.checks.map(c => c.status), ['ok', 'ok']);
  for (const binding of [...ra.sourceBindings, ...ra.targetBindings]) {
    assert.equal(binding.basis, 'clause');
    assert.ok(binding.cues.length >= 1);
  }
  // 位置可回溯：引用原文区间与原文一致。
  const q = ra.sourceBindings[0].quantity;
  assert.equal(roleCorrect.sourceText.slice(q.start, q.end), q.text);
});

test('双换算为件的英文等值写法通过角色核验', () => {
  const c = caption({
    targetText: 'Winter cotton socks, 24 pieces per box, minimum order 48 pieces. Length 200 mm.',
  });
  const report = roleAnalyzer.analyze(c);
  assert.equal(report.findings.filter(f => f.severity === 'blocking').length, 0);
  const checks = Object.fromEntries(report.roleAnalysis!.checks.map(c => [c.slot, c]));
  assert.equal(checks['package-per-box'].status, 'ok');
  assert.equal(checks['minimum-order'].status, 'ok');
});

test('西语改写句段打乱顺序并使用 par/cm 等价值单位仍通过', () => {
  const report = roleAnalyzer.analyze(roleReorderEs);
  assert.equal(report.findings.filter(f => f.severity === 'blocking').length, 0);
  const ra = report.roleAnalysis!;
  // 译文把起订量小句放到了包装量之前，角色仍按周围说法绑定而非顺序。
  assert.deepEqual(ra.targetBindings.map(b => [b.quantity.text, b.role]), [
    ['24 pares', 'minimum-order'],
    ['12 pares', 'package-per-box'],
  ]);
  assert.deepEqual(ra.checks.map(c => c.status), ['ok', 'ok']);
});

test('带角色的长度约束支持中文厘米与西语米的单位换算', () => {
  const lengthCatalog: CatalogEntry[] = [{
    ...roleProduct,
    id: 'silk-role-length',
    requiredConcepts: ['silk', 'scarf'],
    allowedConcepts: ['silk', 'scarf', 'gift-box'],
    quantities: [{
      slot: 'length-role',
      label: '围巾长度角色',
      kind: 'length',
      value: 1200,
      cues: [
        { language: 'zh', text: '长度' },
        { language: 'en', text: 'length' },
        { language: 'es', text: 'longitud' },
      ],
    }],
  }];
  const analyzer = new Analyzer(glossary, lengthCatalog);
  const c: Caption = {
    productId: 'silk-role-length',
    sourceLanguage: 'zh',
    sourceText: '丝绸围巾，长度120厘米。',
    targetLanguage: 'es',
    targetText: 'Bufanda de seda, longitud 1,2 m.',
  };
  const report = analyzer.analyze(c);
  assert.equal(report.findings.filter(f => f.severity === 'blocking').length, 0,
    report.findings.map(f => f.message).join('\n'));
  const check = report.roleAnalysis!.checks[0];
  assert.equal(check.status, 'ok');
  assert.equal(check.source[0].quantity.normalized, 1200);
  assert.equal(check.target[0].quantity.normalized, 1200);
});

// ---------------------------------------------------------------------------
// 交换数值：核心缺陷场景
// ---------------------------------------------------------------------------

test('译文交换两个角色数值时角色校对定位两项交换，旧按值比较保持沉默', () => {
  const report = roleAnalyzer.analyze(roleSwap);
  const roleFindings = report.findings.filter(f => f.code === 'quantity-role-cross-mismatch');
  assert.equal(roleFindings.length, 2);
  assert.ok(roleFindings.every(f => f.severity === 'blocking'));
  const pkg = findingBySlot(report.findings, 'quantity-role-cross-mismatch', 'package-per-box');
  const moq = findingBySlot(report.findings, 'quantity-role-cross-mismatch', 'minimum-order');
  assert.deepEqual(pkg.source.map(s => roleSwap.sourceText.slice(s.start, s.end)), ['十二双']);
  assert.deepEqual(pkg.target.map(s => roleSwap.targetText.slice(s.start, s.end)), ['24 pairs']);
  assert.deepEqual(moq.source.map(s => roleSwap.sourceText.slice(s.start, s.end)), ['二十四双']);
  assert.deepEqual(moq.target.map(s => roleSwap.targetText.slice(s.start, s.end)), ['12 pairs']);
  assert.deepEqual(pkg.related.sort(), ['minimum-order', 'package-per-box']);
  assert.ok(pkg.message.includes('互换'));
  // 规范化多重集两侧都是 {24,48}，旧逻辑无法发现交换。
  assert.equal(report.findings.some(f => f.code === 'quantity-changed'), false);
  assert.equal(report.findings.some(f => f.code === 'quantity-missing'), false);

  const view = roleReview({ revision: { caption: roleSwap, report }, id: 'x', version: 1 } as any);
  assert.ok(view);
  const pkgTarget = view!.targetBindings.find(b => b.role === 'package-per-box')!;
  assert.equal(pkgTarget.quote, '24 pairs');
  assert.equal(pkgTarget.quantity.normalized, 48);
});

test('原文自身两个正确数值放错角色位置也被目录核验阻断', () => {
  const c = caption({
    sourceText: '冬季棉袜子，每盒二十四双、至少订购十二双。长度20厘米。',
    targetText: 'Winter cotton socks, 24 pairs per box, minimum order 12 pairs. Length 200 mm.',
  });
  const report = roleAnalyzer.analyze(c);
  const catalogBad = report.findings.filter(f => f.code === 'quantity-role-catalog-mismatch');
  assert.equal(catalogBad.length, 2);
  const slots = catalogBad.map(f => f.roleSlot).sort();
  assert.deepEqual(slots, ['minimum-order', 'package-per-box']);
  const pkg = catalogBad.find(f => f.roleSlot === 'package-per-box')!;
  assert.deepEqual(pkg.source.map(s => c.sourceText.slice(s.start, s.end)), ['二十四双']);
  assert.ok(pkg.message.includes('放错了承诺位置'));
  // 译文忠实复制了原文的（错误）角色位置，因此不存在译文间角色不一致。
  assert.equal(report.findings.some(f => f.code === 'quantity-role-cross-mismatch'), false);
});

// ---------------------------------------------------------------------------
// 不确定性：无角色说法 / 多角色冲突 / 拆句对应后归属不明
// ---------------------------------------------------------------------------

test('数量未说明业务角色时标记 unbound，且不按数值最接近目录角色消除', () => {
  const c = caption({
    sourceText: '冬季棉袜子，十二双。长度20厘米。',
    targetText: 'Winter cotton socks, 12 pairs. Length 200 mm.',
  });
  const report = roleAnalyzer.analyze(c);
  const unbound = report.findings.filter(f => f.code === 'quantity-role-unbound'
    && f.source.some(s => c.sourceText.slice(s.start, s.end) === '十二双'));
  assert.equal(unbound.length, 1);
  assert.equal(unbound[0].severity, 'blocking');
  const sourceBinding = report.roleAnalysis!.sourceBindings.find(b => b.quantity.text === '十二双')!;
  assert.equal(sourceBinding.status, 'unbound');
  assert.equal(sourceBinding.role, null);
  // 24 恰好等于 package-per-box 的目录值，但角色层不得据此自动归属。
  assert.equal(sourceBinding.quantity.normalized, 24);
  assert.ok(report.findings.some(f => f.code === 'quantity-role-missing' && f.roleSlot === 'package-per-box'));
});

test('一个数字关联多个冲突角色说法时标记 ambiguous 并保留全部候选文本', () => {
  const c = caption({
    sourceText: '冬季棉袜子，每盒至少订购十二双。长度20厘米。',
    targetText: 'Winter cotton socks, 12 pairs. Length 200 mm.',
  });
  const report = roleAnalyzer.analyze(c);
  const conflict = report.findings.find(f => f.code === 'quantity-role-conflict')!;
  assert.ok(conflict);
  assert.equal(conflict.severity, 'blocking');
  assert.deepEqual(conflict.related.sort(), ['minimum-order', 'package-per-box']);
  const quotes = conflict.source.map(s => c.sourceText.slice(s.start, s.end));
  assert.ok(quotes.includes('十二双'));
  assert.ok(quotes.some(q => q.includes('每盒')));
  assert.ok(quotes.some(q => q.includes('至少订购')));
  const binding = report.roleAnalysis!.sourceBindings[0];
  assert.equal(binding.status, 'ambiguous');
  assert.equal(binding.role, null);
  assert.deepEqual(binding.candidates.sort(), ['minimum-order', 'package-per-box']);
  assert.deepEqual(binding.candidateLabels.sort(), ['最低订购数量', '每盒包装数量']);
});

test('小句无角色说法而拆句对应上下文含多个角色时标记 uncertain', () => {
  const c = caption({
    sourceText: '冬季棉袜子，每盒十二双、至少订购二十四双，赠品两双。长度20厘米。',
    targetText: 'Winter cotton socks, 12 pairs per box, minimum order 24 pairs. Length 200 mm.',
  });
  const report = roleAnalyzer.analyze(c);
  const uncertain = report.findings.find(f => f.code === 'quantity-role-uncertain')!;
  assert.ok(uncertain);
  assert.equal(uncertain.severity, 'blocking');
  assert.deepEqual(uncertain.related.sort(), ['minimum-order', 'package-per-box']);
  const binding = report.roleAnalysis!.sourceBindings.find(b => b.quantity.text === '两双')!;
  assert.equal(binding.status, 'uncertain');
  assert.equal(binding.role, null);
  assert.ok(binding.cues.length >= 2);
});

test('拆句对应组内唯一角色可借上下文确定归属（basis=context）', () => {
  const sourceText = '每盒十二双。';
  const targetText = '12 pairs. Per box.';
  const source = scan(sourceText, 'zh');
  const target = scan(targetText, 'en');
  const alignment = {
    pairs: [{ source: [0], target: [0, 1], similarity: 0.9, cost: 0 }],
    score: 0,
  };
  const analysis = analyzeRolesWithLanguages({
    catalog: roleProduct,
    sourceText,
    targetText,
    sourceLanguage: 'zh',
    targetLanguage: 'en',
    source,
    target,
    alignment,
  });
  const qBinding = analysis.targetBindings.find(b => b.quantity.text === '12 pairs')!;
  assert.equal(qBinding.status, 'bound');
  assert.equal(qBinding.role, 'package-per-box');
  assert.equal(qBinding.basis, 'context');
});

test('小句切分识别顿号逗号分号且保留原始位置', () => {
  const sentences = segment('每盒十二双、至少订购二十四双；长度20厘米。', 'zh');
  const clauses = splitClauses('每盒十二双、至少订购二十四双；长度20厘米。', sentences[0]);
  assert.deepEqual(clauses.map(c => c.text), ['每盒十二双', '至少订购二十四双', '长度20厘米']);
  for (const clause of clauses) {
    assert.equal('每盒十二双、至少订购二十四双；长度20厘米。'.slice(clause.start, clause.end), clause.text);
  }
});

test('角色说法匹配器支持多语言词形与原始区间', () => {
  const index = new RoleCueIndex(roleProduct.quantities
    .filter(q => q.cues)
    .map(q => ({ slot: q.slot, label: q.label ?? q.slot, kind: q.kind, value: q.value, cues: q.cues! })));
  const en = index.find('We offer 24 pairs per box and a minimum order of 48 pairs.', 'en');
  assert.ok(en.some(c => c.role === 'package-per-box' && c.text.toLowerCase() === 'per box'));
  assert.ok(en.some(c => c.role === 'minimum-order' && c.text.toLowerCase() === 'minimum order'));
  const es = index.find('24 pares por pedido mínimo, 12 pares por caja.', 'es');
  assert.ok(es.some(c => c.role === 'minimum-order' && c.text.includes('pedido mínimo')));
  assert.ok(es.some(c => c.role === 'package-per-box' && c.text === 'por caja'));
});

// ---------------------------------------------------------------------------
// 重复数量与排他绑定
// ---------------------------------------------------------------------------

test('同一译文数字不能同时满足两个不同角色：单数字译文报告角色缺失', () => {
  // 两个角色的目录规范值刻意相同（都是 24），数值无法区分承诺，只能靠角色说法。
  const equalRoles: CatalogEntry[] = [{
    ...roleProduct,
    id: 'sock-equal-roles',
    quantities: [
      { slot: 'package-per-box', label: '每盒包装数量', kind: 'count', value: 24, cues: roleProduct.quantities[0].cues },
      { slot: 'minimum-order', label: '最低订购数量', kind: 'count', value: 24, cues: roleProduct.quantities[1].cues },
    ],
  }];
  const analyzer = new Analyzer(glossary, equalRoles);
  const c: Caption = {
    productId: 'sock-equal-roles',
    sourceLanguage: 'zh',
    sourceText: '冬季棉袜子，每盒十二双、至少订购十二双。',
    targetLanguage: 'en',
    // 译文只有一个带包装角色的数字，起订角色没有任何数量。
    targetText: 'Winter cotton socks, 12 pairs per box.',
  };
  const report = analyzer.analyze(c);
  const targetBindings = report.roleAnalysis!.targetBindings;
  assert.equal(targetBindings.length, 1);
  assert.equal(targetBindings[0].role, 'package-per-box');
  const missingMoq = report.findings.find(f => f.code === 'quantity-role-missing' && f.roleSlot === 'minimum-order');
  assert.ok(missingMoq);
  assert.equal(missingMoq.severity, 'blocking');
  const moqCheck = report.roleAnalysis!.checks.find(c => c.slot === 'minimum-order')!;
  assert.equal(moqCheck.status, 'target-missing');
  assert.equal(moqCheck.target.length, 0);
  // 包装角色核验仍然通过，没有把唯一数字重复算给起订角色。
  const pkgCheck = report.roleAnalysis!.checks.find(c => c.slot === 'package-per-box')!;
  assert.equal(pkgCheck.status, 'ok');
});

test('同一角色重复出现多次时每次绑定都独立核验且可配对', () => {
  const c = caption({
    sourceText: '冬季棉袜子，每盒十二双，每盒十二双。长度20厘米。',
    targetText: 'Winter cotton socks, 12 pairs per box, 12 pairs per box. Length 200 mm.',
  });
  const report = roleAnalyzer.analyze(c);
  const pkg = report.roleAnalysis!.checks.find(c => c.slot === 'package-per-box')!;
  assert.equal(pkg.source.length, 2);
  assert.equal(pkg.target.length, 2);
  assert.equal(pkg.status, 'ok');
  // 起订角色在本篇未出现，仍按目录要求阻断。
  assert.ok(report.findings.some(f => f.code === 'quantity-role-missing' && f.roleSlot === 'minimum-order'));
});

test('重复数量的旧配对逻辑仍保证一个译文值不被两个原文值复用', () => {
  const left = quantities(segment('2 pairs and 2 pairs', 'en')[0], 'en');
  const right = quantities(segment('4 pieces', 'en')[0], 'en');
  const result = compareQuantities(left, right);
  assert.equal(result.confirmed.length, 1);
  assert.equal(result.missing.length, 1);
});

// ---------------------------------------------------------------------------
// 工作流：审阅、发布阻断、修订解决角色冲突、版本比较
// ---------------------------------------------------------------------------

test('角色交换问题在工作流中阻断发布，修订为角色明确文案后可发布并可比较', t => {
  const { workflow } = setupWorkflow(t);
  const created = workflow.create('role-doc', roleSwap);
  const fp1 = created.revision.report.fingerprint;
  assert.ok(created.revision.report.findings.some(f => f.code === 'quantity-role-cross-mismatch'));
  workflow.requestReview('role-doc', 1, fp1);
  assert.throws(
    () => workflow.publish('role-doc', { version: 1, fingerprint: fp1, reviewer: '复核人' }),
    /未解决/,
  );
  const revised = workflow.revise('role-doc', 1, roleCorrect);
  assert.equal(revised.revision.version, 2);
  assert.equal(revised.revision.report.findings.filter(f => f.severity === 'blocking').length, 0);
  const fp2 = revised.revision.report.fingerprint;
  workflow.requestReview('role-doc', 2, fp2);
  for (const finding of revised.revision.report.findings) {
    if (finding.severity === 'warning') {
      workflow.acceptWarning('role-doc', {
        version: 2, fingerprint: fp2, findingId: finding.id,
        reviewer: '复核人', reason: '已核对角色归属',
      });
    }
  }
  const publication = workflow.publish('role-doc', { version: 2, fingerprint: fp2, reviewer: '复核人' });
  assert.equal(publication.version, 2);
  assert.equal(publication.text, roleCorrect.targetText);
  const view = reviewView(workflow.get('role-doc'));
  assert.ok(view.quantityRoles);
  assert.ok(view.quantityRoles!.checks.every((c: any) => c.status === 'ok'));
  const comparison = workflow.compare('role-doc', 1, 2);
  assert.ok(comparison.removed.some(f => f.code === 'quantity-role-cross-mismatch'));
  assert.ok(comparison.before.report.roleAnalysis);
});

test('歧义角色只能通过修订文案解决，人工接受不能绕过阻断', t => {
  const { workflow } = setupWorkflow(t);
  const ambiguous: Caption = {
    productId: roleProduct.id,
    sourceLanguage: 'zh',
    sourceText: '冬季棉袜子，每盒至少订购十二双。长度20厘米。',
    targetLanguage: 'en',
    targetText: 'Winter cotton socks, 12 pairs. Length 200 mm.',
  };
  const doc = workflow.create('ambiguous-doc', ambiguous);
  const fp = doc.revision.report.fingerprint;
  const conflict = doc.revision.report.findings.find(f => f.code === 'quantity-role-conflict')!;
  workflow.requestReview('ambiguous-doc', 1, fp);
  assert.throws(() => workflow.acceptWarning('ambiguous-doc', {
    version: 1, fingerprint: fp, findingId: conflict.id, reviewer: '复核人', reason: '强行接受',
  }), /必须修正文案/);
  assert.throws(() => workflow.publish('ambiguous-doc', { version: 1, fingerprint: fp, reviewer: '复核人' }), /未解决/);
  const fixed: Caption = {
    ...ambiguous,
    sourceText: roleCorrect.sourceText,
    targetText: roleCorrect.targetText,
  };
  const revised = workflow.revise('ambiguous-doc', 1, fixed);
  assert.equal(revised.revision.report.findings.filter(f => f.severity === 'blocking').length, 0);
});

// ---------------------------------------------------------------------------
// CLI 冒烟：roles 命令输出角色视图
// ---------------------------------------------------------------------------

test('CLI roles 命令展示绑定与核验结果', t => {
  const dir = mkdtempSync(join(tmpdir(), 'market-lingo-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const corpusDir = join(dir, 'corpus');
  const statePath = join(dir, 'state.json');
  mkdirSync(corpusDir, { recursive: true });
  writeFileSync(join(corpusDir, 'glossary.json'), readFileSync(samplePath('glossary')));
  writeFileSync(join(corpusDir, 'catalog.json'), readFileSync(samplePath('catalog-roles')));
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const run = (args: string[]) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  run(['create', '--id', 'cli-role', '--input', samplePath('role-swap'),
    '--corpus', corpusDir, '--state', statePath]);
  const output = JSON.parse(run(['roles', '--id', 'cli-role', '--corpus', corpusDir, '--state', statePath]));
  assert.deepEqual(output.roles.map((r: any) => r.slot), ['package-per-box', 'minimum-order']);
  const swapChecks = output.checks.filter((c: any) => c.status === 'cross-value-mismatch');
  assert.equal(swapChecks.length, 2);
  assert.ok(existsSync(statePath));
});
