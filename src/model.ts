export type Language = 'zh' | 'en' | 'es';

export const languages: readonly Language[] = ['zh', 'en', 'es'];

export interface Span {
  start: number;
  end: number;
}

export interface Token extends Span {
  surface: string;
  key: string;
  kind: 'word' | 'han' | 'number' | 'punctuation';
}

export interface Sentence extends Span {
  index: number;
  text: string;
  tokens: Token[];
}

export interface Phrase {
  text: string;
  language: Language;
}

export interface Concept {
  id: string;
  label: string;
  phrases: Phrase[];
  category: 'material' | 'product' | 'property' | 'packaging' | 'shipping';
  required: boolean;
  incompatible: string[];
}

export interface Glossary {
  version: string;
  concepts: Concept[];
}

export interface CatalogEntry {
  id: string;
  title: string;
  requiredConcepts: string[];
  allowedConcepts: string[];
  quantities: ExpectedQuantity[];
}

export type QuantityKind = 'count' | 'length' | 'mass' | 'duration';

export interface RoleCue {
  language: Language;
  /** 文案中标识该数量角色（业务承诺）的连续说法，如“每盒”“至少订购”“per box” */
  text: string;
}

export interface ExpectedQuantity {
  slot: string;
  kind: QuantityKind;
  /** 目录登记的规范值（已换算到基本单位，如双按 2 件、打按 12 件） */
  value: number;
  /** 运营可读的承诺名称，缺省时回退到 slot */
  label?: string;
  /**
   * 允许的多语种角色说法。存在非空 cues 时该约束成为“带角色的数量”，
   * 分析器会结合周围业务说法把文案数量绑定到该角色；缺省则保持旧的无角色按值核对行为。
   */
  cues?: RoleCue[];
}

export interface Quantity extends Span {
  kind: QuantityKind;
  unit: string;
  value: number;
  normalized: number;
  text: string;
}

export interface Mention extends Span {
  concept: string;
  text: string;
  tokenStart: number;
  tokenEnd: number;
}

export interface TermAnalysis {
  matches: Mention[];
  ambiguities: TermAmbiguity[];
}

export interface TermAmbiguity extends Span {
  text: string;
  concepts: string[];
}

export interface SegmentAnalysis {
  sentences: Sentence[];
  mentions: Mention[];
  ambiguities: TermAmbiguity[];
  quantities: Quantity[];
}

export interface SegmentPair {
  source: number[];
  target: number[];
  similarity: number;
  cost: number;
}

export interface Alignment {
  pairs: SegmentPair[];
  score: number;
}

export type IssueCode =
  | 'missing-term'
  | 'unexpected-term'
  | 'ambiguous-term'
  | 'incompatible-term'
  | 'quantity-missing'
  | 'quantity-unexpected'
  | 'quantity-changed'
  | 'quantity-role-unbound'
  | 'quantity-role-conflict'
  | 'quantity-role-uncertain'
  | 'quantity-role-catalog-mismatch'
  | 'quantity-role-cross-mismatch'
  | 'quantity-role-missing'
  | 'unaligned-source'
  | 'unaligned-target'
  | 'weak-alignment'
  | 'catalog-source-mismatch';

export interface Finding {
  id: string;
  code: IssueCode;
  severity: 'warning' | 'blocking';
  message: string;
  source: Span[];
  target: Span[];
  related: string[];
  /** 数量角色问题对应的目录角色 slot */
  roleSlot?: string;
}

export interface Caption {
  productId: string;
  sourceLanguage: Language;
  sourceText: string;
  targetLanguage: Language;
  targetText: string;
}

export interface AnalysisReport {
  fingerprint: string;
  glossaryVersion: string;
  source: SegmentAnalysis;
  target: SegmentAnalysis;
  alignment: Alignment;
  findings: Finding[];
  /** 仅当商品目录包含带角色说法（cues）的数量约束时存在；旧目录报告没有此字段 */
  roleAnalysis?: RoleAnalysis;
}

/** 目录中一个带业务角色的数量承诺 */
export interface RoleDefinition {
  slot: string;
  label: string;
  kind: QuantityKind;
  value: number;
  cues: RoleCue[];
}

/** 在原文中实际匹配到的角色说法片段 */
export interface RoleCueSpan extends Span {
  role: string;
  label: string;
  language: Language;
  text: string;
}

/** 一个数量表达与目录角色的绑定结果；非 bound 状态都表示需要运营核对的不确定性 */
export type RoleBindingStatus = 'bound' | 'unbound' | 'ambiguous' | 'uncertain';

export interface RoleBinding {
  quantity: Quantity;
  status: RoleBindingStatus;
  /** status=bound 时的角色 slot */
  role: string | null;
  roleLabel: string | null;
  /** clause：同一小句内找到角色说法；context：借助拆句对应组的上下文唯一确定 */
  basis: 'clause' | 'context' | null;
  /** 数量所在小句区间（用于审阅展示周围业务说法） */
  clause: Span | null;
  clauseText: string;
  /** 参与判断的角色说法证据 */
  cues: RoleCueSpan[];
  /** ambiguous/uncertain 时的候选角色 slot */
  candidates: string[];
  candidateLabels: string[];
}

export type RoleCheckStatus =
  | 'ok'
  | 'source-value-mismatch'
  | 'cross-value-mismatch'
  | 'source-missing'
  | 'target-missing';

/** 单个目录角色在原文/译文中的绑定与核验结果 */
export interface RoleCheck {
  slot: string;
  label: string;
  kind: QuantityKind;
  expected: number;
  source: RoleBinding[];
  target: RoleBinding[];
  status: RoleCheckStatus;
  /** 数值疑似与本角色互换的其他角色 slot */
  swapWith: string[];
}

/** 角色校对产生的结构化问题（分析器会转成 Finding） */
export interface RoleIssue {
  code: IssueCode;
  severity: Finding['severity'];
  message: string;
  source: Span[];
  target: Span[];
  related: string[];
  roleSlot?: string;
}

export interface RoleAnalysis {
  active: true;
  roles: RoleDefinition[];
  sourceCues: RoleCueSpan[];
  targetCues: RoleCueSpan[];
  sourceBindings: RoleBinding[];
  targetBindings: RoleBinding[];
  checks: RoleCheck[];
  issues: RoleIssue[];
}

export interface Decision {
  findingId: string;
  disposition: 'accepted' | 'resolved';
  reviewer: string;
  reason: string;
  at: string;
}

export interface DraftRevision {
  version: number;
  caption: Caption;
  report: AnalysisReport;
  createdAt: string;
  decisions: Decision[];
}

export interface Publication {
  documentId: string;
  version: number;
  productId: string;
  language: Language;
  text: string;
  reportFingerprint: string;
  publishedAt: string;
  reviewer: string;
}

export type DocumentStatus = 'editing' | 'review' | 'published';

export interface CaptionDocument {
  id: string;
  revision: DraftRevision;
  history: DraftRevision[];
  status: DocumentStatus;
  publications: Publication[];
  updatedAt: string;
}

export interface State {
  schemaVersion: 1;
  sequence: number;
  documents: CaptionDocument[];
}

export interface AuditEntry {
  sequence: number;
  action: string;
  documentId: string;
  version: number;
  time: string;
}

export class DomainError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export function fail(code: string, message: string): never {
  throw new DomainError(code, message);
}

export function isLanguage(value: unknown): value is Language {
  return languages.includes(value as Language);
}

export function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('INVALID_INPUT', context + ' 必须是对象');
  }
  return value as Record<string, unknown>;
}

export function asText(value: unknown, context: string, max = 20000): string {
  if (typeof value !== 'string') {
    fail('INVALID_INPUT', context + ' 必须是文本');
  }
  if (!value.trim() || value.length > max || value.includes('\u0000')) {
    fail('INVALID_INPUT', context + ' 为空、过长或含无效字符');
  }
  return value;
}

export function asId(value: unknown, context: string): string {
  const id = asText(value, context, 100);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) {
    fail('INVALID_INPUT', context + ' 包含不支持的字符');
  }
  return id;
}

export function asArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    fail('INVALID_INPUT', context + ' 必须是数组');
  }
  return value;
}

export function asBoolean(value: unknown, context: string): boolean {
  if (typeof value !== 'boolean') {
    fail('INVALID_INPUT', context + ' 必须是布尔值');
  }
  return value;
}

export function asPositive(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail('INVALID_INPUT', context + ' 必须是正有限数');
  }
  return value;
}

export function asLanguage(value: unknown, context: string): Language {
  if (!isLanguage(value)) {
    fail('INVALID_INPUT', context + ' 语言不受支持');
  }
  return value;
}

export function spanOf(value: Span): Span {
  return { start: value.start, end: value.end };
}

export function contains(outer: Span, inner: Span): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

export function overlaps(left: Span, right: Span): boolean {
  return left.start < right.end && right.start < left.end;
}

export function compareSpans(left: Span, right: Span): number {
  return left.start - right.start || left.end - right.end;
}

export function checkUnique<T>(items: T[], key: (item: T) => string, context: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const id = key(item);
    if (seen.has(id)) {
      fail('INVALID_INPUT', context + ' 重复: ' + id);
    }
    seen.add(id);
  }
}

export function flatUnique(values: string[]): string[] {
  return [...new Set(values)];
}
