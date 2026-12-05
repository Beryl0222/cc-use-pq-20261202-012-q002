import {
  type Alignment,
  type CatalogEntry,
  type Language,
  type QuantityKind,
  type RoleAnalysis,
  type RoleBinding,
  type RoleCheck,
  type RoleCueSpan,
  type RoleDefinition,
  type RoleIssue,
  type SegmentAnalysis,
  type Sentence,
  type Span,
  type ExpectedQuantity,
  compareSpans,
  contains,
} from './model.js';
import { equivalent } from './quantities.js';

const clauseSeparator = /[，,、；;。！？!?]/u;
/** 上下文唯一角色说法与数量之间允许的最大间隔（UTF-16 字符） */
const contextProximityGap = 96;

function escapeRegExp(pattern: string): string {
  return pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 目录中带角色说法的数量约束；无 cues 的旧约束不进入角色流程 */
export function roleDefinitions(catalog: CatalogEntry): RoleDefinition[] {
  return catalog.quantities
    .filter((quantity): quantity is ExpectedQuantity & { cues: RoleDefinition['cues'] } =>
      Array.isArray(quantity.cues) && quantity.cues.length > 0)
    .map(quantity => ({
      slot: quantity.slot,
      label: quantity.label || quantity.slot,
      kind: quantity.kind,
      value: quantity.value,
      cues: quantity.cues,
    }));
}

interface CompiledCue {
  role: RoleDefinition;
  expression: RegExp;
}

/** 按目录登记的多语种角色说法编译匹配器，匹配始终作用于原始字符串以保留位置 */
export class RoleCueIndex {
  private readonly patterns = new Map<Language, CompiledCue[]>();

  constructor(private readonly roles: RoleDefinition[]) {
    for (const role of roles) {
      for (const cue of role.cues) {
        let list = this.patterns.get(cue.language);
        if (!list) {
          list = [];
          this.patterns.set(cue.language, list);
        }
        list.push({ role, expression: compileCue(cue.text, cue.language) });
      }
    }
    for (const list of this.patterns.values()) {
      list.sort((a, b) => b.expression.source.length - a.expression.source.length);
    }
  }

  find(text: string, language: Language): RoleCueSpan[] {
    const patterns = this.patterns.get(language) ?? [];
    const found: RoleCueSpan[] = [];
    for (const { role, expression } of patterns) {
      const re = new RegExp(expression.source, expression.flags);
      for (const match of text.matchAll(re)) {
        const start = match.index!;
        const end = start + match[0].length;
        found.push({
          start,
          end,
          text: match[0],
          role: role.slot,
          label: role.label,
          language,
        });
      }
    }
    found.sort(compareSpans);
    // 同一角色的多个词形可能命中同一区间，去重保留一条。
    const unique: RoleCueSpan[] = [];
    for (const cue of found) {
      if (unique.some(item => item.role === cue.role && item.start === cue.start && item.end === cue.end)) {
        continue;
      }
      unique.push(cue);
    }
    return unique;
  }
}

function compileCue(form: string, language: Language): RegExp {
  const body = escapeRegExp(form).replace(/ /g, '\\s+');
  const hanStart = language === 'zh' && /^\p{Script=Han}/u.test(form);
  const hanEnd = language === 'zh' && /\p{Script=Han}$/u.test(form);
  let source = body;
  // 非汉字开头/结尾的说法加词界，避免在更长单词内部命中；中文按子串语义匹配。
  if (!hanStart) {
    source = '(?<![\\p{L}\\p{M}0-9])' + source;
  }
  if (!hanEnd) {
    source += '(?![\\p{L}\\p{M}])';
  }
  return new RegExp(source, 'giu');
}

interface Clause extends Span {
  text: string;
}

/** 在句段内部按逗号、顿号、分号和句末标点切出小句；冒号不切（常用来引出数量） */
export function splitClauses(text: string, sentence: Sentence): Clause[] {
  const body = text.slice(sentence.start, sentence.end);
  const clauses: Clause[] = [];
  let cursor = 0;
  const pushClause = (end: number) => {
    let start = cursor;
    while (start < end && /\s/u.test(body[start])) {
      start++;
    }
    while (end > start && /\s/u.test(body[end - 1])) {
      end--;
    }
    const clauseText = body.slice(start, end);
    // 跳过句末引号等纯标点残余，保证小句对应实际业务片段。
    if (end > start && /[\p{L}\p{N}]/u.test(clauseText)) {
      clauses.push({
        start: sentence.start + start,
        end: sentence.start + end,
        text: clauseText,
      });
    }
    cursor = end;
  };
  for (let i = 0; i < body.length; i++) {
    if (clauseSeparator.test(body[i])) {
      pushClause(i);
      cursor = i + 1;
    }
  }
  pushClause(body.length);
  return clauses;
}

function distinctRoles(cues: RoleCueSpan[]): string[] {
  return [...new Set(cues.map(cue => cue.role))];
}

function labelsOf(roles: RoleDefinition[], slots: string[]): string[] {
  return slots.map(slot => roles.find(role => role.slot === slot)?.label ?? slot);
}

function findSentence(analysis: SegmentAnalysis, span: Span): Sentence | undefined {
  return analysis.sentences.find(sentence => contains(sentence, span))
    ?? analysis.sentences.find(sentence => sentence.start < span.end && span.start < sentence.end);
}

interface SideBindingResult {
  bindings: RoleBinding[];
  cues: RoleCueSpan[];
}

type PairMap = Map<number, Alignment['pairs'][number]>;

function bindSide(
  text: string,
  language: Language,
  analysis: SegmentAnalysis,
  cueIndex: RoleCueIndex,
  roles: RoleDefinition[],
  pairOf: PairMap,
  side: 'source' | 'target',
  activeKinds: ReadonlySet<QuantityKind>,
): SideBindingResult {
  const allCues = cueIndex.find(text, language);
  const bindings: RoleBinding[] = [];
  for (const quantity of analysis.quantities) {
    // 角色流程只裁决“存在对应角色定义”的单位类别；其他类别（如无角色的长度规格）
    // 继续由旧的目录数值核对与句段数量比较处理，避免把明确规格误报为角色缺失。
    if (!activeKinds.has(quantity.kind)) {
      continue;
    }
    const sentence = findSentence(analysis, quantity);
    const clauses = sentence ? splitClauses(text, sentence) : [];
    const clause = clauses.find(item => contains(item, quantity))
      ?? clauses.find(item => item.start < quantity.end && quantity.start < item.end)
      ?? null;
    const clauseText = clause ? text.slice(clause.start, clause.end) : '';
    const localCues = clause ? allCues.filter(cue => contains(clause, cue)) : [];
    const localSlots = distinctRoles(localCues);

    if (localSlots.length === 1) {
      const slot = localSlots[0];
      const role = roles.find(item => item.slot === slot)!;
      bindings.push({
        quantity,
        status: 'bound',
        role: slot,
        roleLabel: role.label,
        basis: 'clause',
        clause,
        clauseText,
        cues: localCues,
        candidates: [],
        candidateLabels: [],
      });
      continue;
    }
    if (localSlots.length > 1) {
      bindings.push({
        quantity,
        status: 'ambiguous',
        role: null,
        roleLabel: null,
        basis: null,
        clause,
        clauseText,
        cues: localCues,
        candidates: localSlots,
        candidateLabels: labelsOf(roles, localSlots),
      });
      continue;
    }

    // 数量所在小句没有角色说法：扩大到拆句对应组（同一侧的对齐句段）寻找上下文。
    const pair = sentence ? pairOf.get(sentence.index) : undefined;
    const contextIndices = pair ? (side === 'source' ? pair.source : pair.target) : [];
    const contextSentences = contextIndices
      .map(index => analysis.sentences[index])
      .filter((item): item is Sentence => Boolean(item));
    const contextCues = allCues.filter(cue =>
      contextSentences.some(sentenceSpan => contains(sentenceSpan, cue)));
    const contextSlots = distinctRoles(contextCues);

    if (contextSlots.length === 1) {
      const slot = contextSlots[0];
      const role = roles.find(item => item.slot === slot)!;
      const roleCues = contextCues.filter(cue => cue.role === slot);
      const nearestGap = roleCues.reduce((best, cue) => {
        const gap = Math.max(0, Math.max(quantity.start - cue.end, cue.start - quantity.end));
        return Math.min(best, gap);
      }, Infinity);
      // 上下文唯一角色且说法足够近才绑定；距离过远仍呈现不确定性，不按位置猜测。
      if (nearestGap <= contextProximityGap) {
        bindings.push({
          quantity,
          status: 'bound',
          role: slot,
          roleLabel: role.label,
          basis: 'context',
          clause,
          clauseText,
          cues: roleCues,
          candidates: [],
          candidateLabels: [],
        });
        continue;
      }
    }
    if (contextSlots.length > 1) {
      bindings.push({
        quantity,
        status: 'uncertain',
        role: null,
        roleLabel: null,
        basis: null,
        clause,
        clauseText,
        cues: contextCues,
        candidates: contextSlots,
        candidateLabels: labelsOf(roles, contextSlots),
      });
      continue;
    }
    bindings.push({
      quantity,
      status: 'unbound',
      role: null,
      roleLabel: null,
      basis: null,
      clause,
      clauseText,
      cues: [],
      candidates: [],
      candidateLabels: [],
    });
  }
  bindings.sort((a, b) => compareSpans(a.quantity, b.quantity));
  return { bindings, cues: allCues };
}

interface RoleRecon {
  check: RoleCheck;
  matched: [RoleBinding, RoleBinding][];
  unmatchedSource: RoleBinding[];
  unmatchedTarget: RoleBinding[];
  sourceValueBad: RoleBinding[];
}

function nonBoundSameKind(bindings: RoleBinding[], kind: string): RoleBinding[] {
  return bindings.filter(binding => binding.quantity.kind === kind && binding.status !== 'bound');
}

function buildRecon(role: RoleDefinition, source: RoleBinding[], target: RoleBinding[]): RoleRecon {
  const sourceBound = source.filter(binding => binding.status === 'bound' && binding.role === role.slot);
  const targetBound = target.filter(binding => binding.status === 'bound' && binding.role === role.slot);
  const sourceValueBad = sourceBound.filter(binding =>
    !equivalent(binding.quantity.normalized, role.value));

  // 同一角色内部按规范值做排他配对：一个译文数量最多配对一个原文数量。
  const usedTarget = new Set<number>();
  const matched: [RoleBinding, RoleBinding][] = [];
  for (const left of sourceBound) {
    const index = targetBound.findIndex((right, i) =>
      !usedTarget.has(i) && equivalent(right.quantity.normalized, left.quantity.normalized));
    if (index >= 0) {
      usedTarget.add(index);
      matched.push([left, targetBound[index]]);
    }
  }
  const matchedSource = new Set(matched.map(pair => pair[0]));
  const unmatchedSource = sourceBound.filter(binding => !matchedSource.has(binding));
  const unmatchedTarget = targetBound.filter((_, index) => !usedTarget.has(index));

  let status: RoleCheck['status'] = 'ok';
  if (sourceBound.length === 0) {
    status = 'source-missing';
  } else if (targetBound.length === 0) {
    status = 'target-missing';
  } else if (unmatchedSource.length || unmatchedTarget.length) {
    status = 'cross-value-mismatch';
  } else if (sourceValueBad.length) {
    status = 'source-value-mismatch';
  }
  return {
    check: {
      slot: role.slot,
      label: role.label,
      kind: role.kind,
      expected: role.value,
      source: sourceBound,
      target: targetBound,
      status,
      swapWith: [],
    },
    matched,
    unmatchedSource,
    unmatchedTarget,
    sourceValueBad,
  };
}

/** 检测两个角色之间是否发生整组数值互换（仅提示，不自动消除异常） */
function annotateSwaps(recons: RoleRecon[]): void {
  for (const recon of recons) {
    if (recon.check.status !== 'cross-value-mismatch') {
      continue;
    }
    for (const other of recons) {
      if (other === recon || other.check.status !== 'cross-value-mismatch') {
        continue;
      }
      // 每对角色只判定一次，避免双向循环重复登记互换伙伴。
      if (recon.check.slot >= other.check.slot) {
        continue;
      }
      const aSource = recon.unmatchedSource[0]?.quantity.normalized;
      const aTarget = recon.unmatchedTarget[0]?.quantity.normalized;
      const bSource = other.unmatchedSource[0]?.quantity.normalized;
      const bTarget = other.unmatchedTarget[0]?.quantity.normalized;
      if (aSource === undefined || aTarget === undefined || bSource === undefined || bTarget === undefined) {
        continue;
      }
      if (equivalent(aSource, bTarget) && equivalent(aTarget, bSource)) {
        recon.check.swapWith.push(other.check.slot);
        other.check.swapWith.push(recon.check.slot);
      }
    }
  }
}

function bindingIssue(binding: RoleBinding, side: 'source' | 'target'): RoleIssue {
  const q = binding.quantity;
  const sideName = side === 'source' ? '原文' : '译文';
  if (binding.status === 'unbound') {
    return {
      code: 'quantity-role-unbound',
      severity: 'blocking',
      message: `${sideName}数量表达“${q.text}”只有数值和单位，周围没有可识别的业务角色说法（如“每盒/每包”“至少订购/最低起订”），无法确定它属于哪项承诺；请在文案中写明角色，或在目录中登记该说法`,
      source: side === 'source' ? [q] : [],
      target: side === 'target' ? [q] : [],
      related: [],
    };
  }
  if (binding.status === 'ambiguous') {
    const cueText = binding.cues.map(cue => `“${cue.text}”（${cue.label}）`).join('、');
    return {
      code: 'quantity-role-conflict',
      severity: 'blocking',
      message: `${sideName}数量“${q.text}”同时关联多个冲突的数量角色：${binding.candidateLabels.join(' / ')}；周围说法 ${cueText} 无法唯一确定归属，不能按数值就近选择，请改写句段明确每项数量对应的承诺`,
      source: side === 'source' ? [q, ...binding.cues] : [],
      target: side === 'target' ? [q, ...binding.cues] : [],
      related: binding.candidates,
    };
  }
  return {
    code: 'quantity-role-uncertain',
    severity: 'blocking',
    message: `${sideName}数量“${q.text}”所在小句缺少直接的角色说明，拆句对应上下文中同时出现 ${binding.candidateLabels.join(' / ')} 等角色说法，归属无法确定；请调整句段或补充业务说法后重新分析`,
    source: side === 'source' ? [q, ...binding.cues] : [],
    target: side === 'target' ? [q, ...binding.cues] : [],
    related: binding.candidates,
  };
}

function roleLabelOf(roles: RoleDefinition[], slot: string): string {
  return roles.find(role => role.slot === slot)?.label ?? slot;
}

function roleIssues(
  roles: RoleDefinition[],
  role: RoleDefinition,
  recon: RoleRecon,
  sourceBindings: RoleBinding[],
  targetBindings: RoleBinding[],
): RoleIssue[] {
  const issues: RoleIssue[] = [];
  const check = recon.check;
  for (const binding of recon.sourceValueBad) {
    issues.push({
      code: 'quantity-role-catalog-mismatch',
      severity: 'blocking',
      message: `角色“${role.label}”（${role.slot}）目录规范值为 ${role.value}，但原文绑定的数量“${binding.quantity.text}”规范化为 ${binding.quantity.normalized}；两个数量可能都是正确值却放错了承诺位置`,
      source: [binding.quantity],
      target: [],
      related: [role.slot],
      roleSlot: role.slot,
    });
  }
  if (check.status === 'source-missing') {
    const evidence = nonBoundSameKind(sourceBindings, role.kind).map(binding => binding.quantity);
    issues.push({
      code: 'quantity-role-missing',
      severity: 'blocking',
      message: `原文没有可明确绑定到角色“${role.label}”的数量表达（目录要求规范值 ${role.value}）；相近数量未按数值自动归属，请补充“${role.label}”的业务说法`,
      source: evidence,
      target: [],
      related: [role.slot],
      roleSlot: role.slot,
    });
    return issues;
  }
  if (check.status === 'target-missing') {
    const evidence = nonBoundSameKind(targetBindings, role.kind).map(binding => binding.quantity);
    const sourceText = check.source.map(binding => binding.quantity.text).join('、');
    issues.push({
      code: 'quantity-role-missing',
      severity: 'blocking',
      message: `译文缺少角色“${role.label}”的明确数量表达（原文对应“${sourceText}”）；不能让其他译文数字同时顶替该承诺，请补写角色说法与数量`,
      source: [],
      target: evidence,
      related: [role.slot],
      roleSlot: role.slot,
    });
    return issues;
  }
  if (check.status === 'cross-value-mismatch') {
    const sourceSpans = recon.unmatchedSource.map(binding => binding.quantity);
    const targetSpans = recon.unmatchedTarget.map(binding => binding.quantity);
    const sourceText = recon.unmatchedSource
      .map(binding => `“${binding.quantity.text}”（规范 ${binding.quantity.normalized}）`)
      .join('、') || check.source.map(binding => `“${binding.quantity.text}”`).join('、');
    const targetText = recon.unmatchedTarget
      .map(binding => `“${binding.quantity.text}”（规范 ${binding.quantity.normalized}）`)
      .join('、') || check.target.map(binding => `“${binding.quantity.text}”`).join('、');
    const swapHint = check.swapWith.length
      ? `；数值疑似与角色 ${check.swapWith.map(slot => `“${roleLabelOf(roles, slot)}”`).join('、')} 互换`
      : '';
    issues.push({
      code: 'quantity-role-cross-mismatch',
      severity: 'blocking',
      message: `角色“${role.label}”的数量在原文与译文中绑定不一致：原文 ${sourceText}，译文 ${targetText}（已按单位换算比较）${swapHint}；请核对交换数值或单位等值写法`,
      source: sourceSpans.length ? sourceSpans : check.source.map(binding => binding.quantity),
      target: targetSpans.length ? targetSpans : check.target.map(binding => binding.quantity),
      related: [role.slot, ...check.swapWith],
      roleSlot: role.slot,
    });
  }
  return issues;
}

export interface RoleAnalysisInput {
  catalog: CatalogEntry;
  sourceText: string;
  targetText: string;
  sourceLanguage: Language;
  targetLanguage: Language;
  source: SegmentAnalysis;
  target: SegmentAnalysis;
  alignment: Alignment;
}

export function analyzeRolesWithLanguages(input: RoleAnalysisInput): RoleAnalysis {
  const { catalog, sourceText, targetText, sourceLanguage, targetLanguage, source, target, alignment } = input;
  const roles = roleDefinitions(catalog);
  const activeKinds = new Set<QuantityKind>(roles.map(role => role.kind));
  const cueIndex = new RoleCueIndex(roles);
  const sourcePairOf: PairMap = new Map();
  const targetPairOf: PairMap = new Map();
  for (const pair of alignment.pairs) {
    for (const index of pair.source) {
      sourcePairOf.set(index, pair);
    }
    for (const index of pair.target) {
      targetPairOf.set(index, pair);
    }
  }
  const sourceSide = bindSide(sourceText, sourceLanguage, source, cueIndex, roles, sourcePairOf, 'source', activeKinds);
  const targetSide = bindSide(targetText, targetLanguage, target, cueIndex, roles, targetPairOf, 'target', activeKinds);

  const recons = roles.map(role => buildRecon(role, sourceSide.bindings, targetSide.bindings));
  annotateSwaps(recons);

  const issues: RoleIssue[] = [];
  for (const binding of sourceSide.bindings) {
    if (binding.status !== 'bound') {
      issues.push(bindingIssue(binding, 'source'));
    }
  }
  for (const binding of targetSide.bindings) {
    if (binding.status !== 'bound') {
      issues.push(bindingIssue(binding, 'target'));
    }
  }
  for (const recon of recons) {
    const role = roles.find(item => item.slot === recon.check.slot)!;
    issues.push(...roleIssues(roles, role, recon, sourceSide.bindings, targetSide.bindings));
  }

  return {
    active: true,
    roles,
    sourceCues: sourceSide.cues,
    targetCues: targetSide.cues,
    sourceBindings: sourceSide.bindings,
    targetBindings: targetSide.bindings,
    checks: recons.map(recon => recon.check),
    issues,
  };
}
