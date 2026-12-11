import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';

import { appError, err, ok, type Result } from '@unified-mpc/domain';
import type { CanonicalSourceIdentity } from '@unified-mpc/workspace';
import ts from 'typescript';

import { symbolEvidenceId } from './symbol-evidence.js';


/**
 * Slice 1 of the Code Intelligence subsystem (#131).
 *
 * Extraction only: one admitted tree, the identity Unified already resolved
 * (`resolveCanonicalSourceIdentity`), and one deterministic record per file. No
 * graph queries, no storage, no capability lane — see
 * `docs/superpowers/specs/2026-11-28-code-intelligence-slice-1-design.md`.
 *
 * Three properties carry the slice:
 *
 * - a record carries the identity it was extracted under and a fingerprint of the
 *   bytes read, so what it claims about a tree is always comparable; the extractor
 *   cannot tell whether the bytes handed to it belong to that identity;
 * - a file that fails to parse is a record with `parseError`, never a dropped
 *   file, because "no symbols" and "not read" must stay distinguishable;
 * - the same tree and identity produce byte-identical output, so downstream
 *   fingerprints mean something.
 */

export type StructuralLanguage = 'typescript' | 'javascript';

export type StructuralSymbolKind =
  | 'class'
  | 'function'
  | 'method'
  | 'interface'
  | 'type'
  | 'enum'
  | 'const'
  | 'variable';

export interface StructuralSymbol {
  readonly name: string;
  readonly kind: StructuralSymbolKind;
  /** 1-based, inclusive. */
  readonly startLine: number;
  readonly endLine: number;
  /** Dotted owner chain, e.g. `Outer.inner`. Empty for top level. */
  readonly container: string;
  readonly exported: boolean;
  /**
   * Symbol-level evidence id (#131): names this declaration under the record's
   * identity + path, stable across line moves, changed by renames, shared by
   * overloads. Optional because a generation written before ids were stamped
   * has no such field; the extractor always sets it.
   */
  readonly evidenceId?: string;
}

/**
 * One call site, by the name it calls.
 *
 * `callee` is the final identifier of the callee expression, so `a.b()` and `b()` both
 * record `b`. Resolving that name to a declaration needs provenance this slice does not
 * have, so a hit is a lead, not a proof — see `callersOf`.
 */
export interface StructuralCall {
  /** The called name as written; never empty, never a computed key. */
  readonly callee: string;
  /** 1-based line of the call expression. */
  readonly startLine: number;
}

/**
 * One `extends` or `implements` clause, by the type name it names.
 *
 * Like a call site, the name is stored as written and not resolved: `A.B` records `B`,
 * and a relationship hit is a lead, not proof of which declaration was meant.
 */
export interface StructuralHeritage {
  readonly relation: 'extends' | 'implements';
  /** The named type's final identifier; never empty. */
  readonly name: string;
  /** 1-based line of the clause entry. */
  readonly startLine: number;
}

/**
 * One identifier the file uses, by the name as written.
 *
 * One entry per distinct name, at its first line: a use-site list is for "does this file
 * mention `X`", and repeating `X` for every occurrence would multiply the record without
 * answering a different question. Call sites are recorded separately and keep their lines.
 */
export interface StructuralReference {
  /** The identifier text; never empty. */
  readonly name: string;
  /** 1-based line of the first use in the file. */
  readonly startLine: number;
}

export interface StructuralImport {
  /** The specifier as written, un-resolved. */
  readonly specifier: string;
  readonly kind: 'static' | 'dynamic' | 'require' | 're-export';
  readonly startLine: number;
}

export interface SourceStructuralRecord {
  /** Repo-relative, `/`-separated. Never absolute. */
  readonly path: string;
  readonly identity: CanonicalSourceIdentity;
  /** `sha256:<hex>` of the file contents that produced this record. */
  readonly fingerprint: string;
  readonly language: StructuralLanguage;
  readonly symbols: readonly StructuralSymbol[];
  readonly imports: readonly StructuralImport[];
  /**
   * Call sites in source order, identical `(callee, line)` pairs collapsed.
   *
   * Optional because a generation written before call sites were recorded has no such
   * field, and "absent" must stay distinguishable from `[]` ("looked, calls nothing").
   * The extractor always sets it; a reader that finds it missing is looking at an older
   * generation and says so instead of inventing an empty list.
   */
  readonly calls?: readonly StructuralCall[];
  /**
   * `extends` / `implements` clauses, in line then relation then name order.
   *
   * Optional for the same reason as `calls`: a generation written before heritage was
   * recorded has no field, and absence must stay distinguishable from "no clause".
   */
  readonly heritage?: readonly StructuralHeritage[];
  /**
   * True when at least one heritage clause named its supertype through an expression
   * with no written identifier — `extends mixin(Base)`, `extends (B as Any)` — so
   * `heritage` is incomplete for this file rather than empty.
   *
   * Absent on a generation written before this flag existed; `heritage` present but
   * flag absent means "no unnamed clause was seen", which older records cannot claim.
   */
  readonly heritageUnresolved?: boolean;
  /**
   * Identifier names the file uses, one entry each at its first line.
   *
   * Optional for the same reason as `calls`: absence marks a generation written before
   * references were recorded, and `[]` means the file was looked at and mentions no name.
   */
  readonly references?: readonly StructuralReference[];
  /** Present only when the file could not be parsed; the record still exists. */
  readonly parseError?: string;
}

export interface ExtractStructuralOptions {
  readonly repositoryRoot: string;
  readonly identity: CanonicalSourceIdentity;
  /** Repo-relative paths; an absolute path or one escaping the root is refused. */
  readonly files: readonly string[];
  /**
   * Checked before each file is read. An aborted extraction writes nothing: no record
   * is stored until every file has been read, so the refusal leaves the store untouched.
   */
  readonly signal?: AbortSignal;
}

const SCRIPT_KINDS: Readonly<Record<string, { readonly language: StructuralLanguage; readonly kind: ts.ScriptKind }>> = {
  '.ts': { language: 'typescript', kind: ts.ScriptKind.TS },
  '.mts': { language: 'typescript', kind: ts.ScriptKind.TS },
  '.cts': { language: 'typescript', kind: ts.ScriptKind.TS },
  '.tsx': { language: 'typescript', kind: ts.ScriptKind.TSX },
  '.js': { language: 'javascript', kind: ts.ScriptKind.JS },
  '.mjs': { language: 'javascript', kind: ts.ScriptKind.JS },
  '.cjs': { language: 'javascript', kind: ts.ScriptKind.JS },
  '.jsx': { language: 'javascript', kind: ts.ScriptKind.JSX },
};

function refuse(file: string, reason: string): Result<never> {
  return err(appError('INVALID_INPUT', `structural extraction refused ${file}: ${reason}`));
}

/**
 * `ignoreBOM` keeps a leading U+FEFF in the decoded text, so re-encoding it gives
 * the bytes back exactly: the fingerprint is sha256 of the file as read, and a
 * BOM-prefixed file cannot share a fingerprint with its BOM-less twin.
 * `fatal` refuses invalid bytes instead of substituting U+FFFD.
 */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** `undefined` when the bytes are not valid UTF-8, never a U+FFFD-substituted string. */
function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}

/** `a/b`, never `a\b` and never an absolute path. */
function toPosix(relativePath: string): string {
  return relativePath.split(path.sep).join('/').replace(/^\.\//, '');
}

/**
 * Why `candidate` is not a file under `root`, or `undefined` when it is.
 *
 * Compared by path *segment*: `relative === '..'` and `..${sep}` escape, but a
 * legal `..foo.ts` merely starts with two dots. The root itself is not a file in
 * the root, so it gets its own reason instead of "outside the root".
 */
function containmentFailure(root: string, candidate: string): string | undefined {
  const relative = path.relative(root, candidate);
  if (relative.length === 0) return 'the path is the admitted repository root, not a file in it';
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) {
    return 'the path is outside the admitted repository root';
  }
  return undefined;
}

function languageFor(file: string): { readonly language: StructuralLanguage; readonly kind: ts.ScriptKind } | undefined {
  // The table is the extraction gate: an extension without a row cannot be extracted,
  // so the shared pattern and this table must grow together, not silently disagree.
  return SCRIPT_KINDS[path.extname(file).toLowerCase()];
}

/**
 * Code-unit order. `localeCompare` would make the output depend on the process
 * locale (ICU puts `äpple` before `zebra` in `en`, after it in `sv_SE`), which
 * contradicts the contract's "nothing reads the environment".
 */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function lineOf(source: ts.SourceFile, position: number): number {
  return source.getLineAndCharacterOfPosition(position).line + 1;
}

function hasExportModifier(node: ts.Node): boolean {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
}

function declaredName(node: ts.NamedDeclaration): string {
  const name = node.name;
  if (name === undefined) return '';
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : name.getText();
}

/** Named ancestors from the file inwards, e.g. `Outer.inner`. */
function containerOf(node: ts.Node, source: ts.SourceFile): string {
  const names: string[] = [];
  for (let current = node.parent; current !== undefined && current !== source; current = current.parent) {
    if (
      ts.isClassDeclaration(current) ||
      ts.isInterfaceDeclaration(current) ||
      ts.isEnumDeclaration(current) ||
      ts.isModuleDeclaration(current)
    ) {
      const name = declaredName(current);
      if (name.length > 0) names.push(name);
    } else if (ts.isFunctionDeclaration(current)) {
      const name = declaredName(current);
      if (name.length > 0) names.push(name);
    }
  }
  return names.reverse().join('.');
}

function symbolFor(
  node: ts.Node,
  kind: StructuralSymbolKind,
  name: string,
  source: ts.SourceFile,
  exported: boolean,
): StructuralSymbol {
  return {
    name,
    kind,
    startLine: lineOf(source, node.getStart(source)),
    endLine: lineOf(source, node.getEnd()),
    container: containerOf(node, source),
    exported,
  };
}

function collectSymbols(source: ts.SourceFile): readonly StructuralSymbol[] {
  const symbols: StructuralSymbol[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node)) {
      symbols.push(symbolFor(node, 'class', declaredName(node), source, hasExportModifier(node)));
    } else if (ts.isFunctionDeclaration(node)) {
      symbols.push(symbolFor(node, 'function', declaredName(node), source, hasExportModifier(node)));
    } else if (ts.isInterfaceDeclaration(node)) {
      symbols.push(symbolFor(node, 'interface', declaredName(node), source, hasExportModifier(node)));
    } else if (ts.isTypeAliasDeclaration(node)) {
      symbols.push(symbolFor(node, 'type', declaredName(node), source, hasExportModifier(node)));
    } else if (ts.isEnumDeclaration(node)) {
      symbols.push(symbolFor(node, 'enum', declaredName(node), source, hasExportModifier(node)));
    } else if (ts.isMethodDeclaration(node)) {
      // A method's export is its class's export, not a modifier of its own.
      const owner = node.parent;
      const exported = ts.isClassDeclaration(owner) ? hasExportModifier(owner) : false;
      symbols.push(symbolFor(node, 'method', declaredName(node), source, exported));
    } else if (ts.isVariableStatement(node)) {
      const exported = hasExportModifier(node);
      const kind: StructuralSymbolKind = (node.declarationList.flags & ts.NodeFlags.Const) !== 0 ? 'const' : 'variable';
      for (const declaration of node.declarationList.declarations) {
        symbols.push(symbolFor(declaration, kind, declaredName(declaration), source, exported));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return symbols.sort(
    (left, right) =>
      left.startLine - right.startLine ||
      compareText(left.container, right.container) ||
      compareText(left.name, right.name),
  );
}

function specifierOf(node: ts.Expression | undefined): string | undefined {
  return node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined;
}

function collectImports(source: ts.SourceFile): readonly StructuralImport[] {
  const imports: StructuralImport[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const specifier = specifierOf(node.moduleSpecifier);
      if (specifier !== undefined) {
        imports.push({ specifier, kind: 'static', startLine: lineOf(source, node.getStart(source)) });
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const specifier = specifierOf(node.moduleSpecifier);
      if (specifier !== undefined) {
        imports.push({ specifier, kind: 're-export', startLine: lineOf(source, node.getStart(source)) });
      }
    } else if (ts.isCallExpression(node)) {
      const specifier = specifierOf(node.arguments[0]);
      const line = lineOf(source, node.getStart(source));
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (specifier !== undefined) imports.push({ specifier, kind: 'dynamic', startLine: line });
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && specifier !== undefined) {
        imports.push({ specifier, kind: 'require', startLine: line });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return imports.sort((left, right) => left.startLine - right.startLine || compareText(left.specifier, right.specifier));
}

/**
 * Call sites, by the name called.
 *
 * Only a bare identifier or one property access is named: `foo()` records `foo` and
 * `a.b()` records `b`. A computed call (`a[key]()`), a call on an expression
 * (`(await f)()`, `f()()`) has no name to record and is skipped rather than guessed at,
 * which is why a missing hit never proves a function is uncalled.
 */
function collectCalls(source: ts.SourceFile): readonly StructuralCall[] {
  const calls: StructuralCall[] = [];
  const seen = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = writtenNameOf(node.expression);
      if (callee !== undefined) {
        const startLine = lineOf(source, node.getStart(source));
        const key = `${String(startLine)}\0${callee}`;
        if (!seen.has(key)) {
          seen.add(key);
          calls.push({ callee, startLine });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls.sort((left, right) => left.startLine - right.startLine || compareText(left.callee, right.callee));
}

/**
 * Identifier uses, one entry per distinct name.
 *
 * A *use* is a name read by the file: an expression, a type annotation, a JSX tag. The
 * name being declared, a member name in `a.b`, an object key, an import/export specifier's
 * local binding and a label are not uses of a free name, so they are skipped. Shorthand
 * `{ x }` is a use: it reads `x`.
 *
 * First line wins, because the question this answers is "does the file mention X", not
 * "how many times". Shadowing is not resolved: a local named `X` and an imported `X` both
 * record `X`, and a hit is a lead rather than a proof of which declaration was meant.
 */
function collectReferences(source: ts.SourceFile): readonly StructuralReference[] {
  const firstLine = new Map<string, number>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && isReferenceUse(node)) {
      const line = lineOf(source, node.getStart(source));
      const seen = firstLine.get(node.text);
      if (seen === undefined || line < seen) firstLine.set(node.text, line);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...firstLine]
    .map(([name, startLine]) => ({ name, startLine }))
    .sort((left, right) => left.startLine - right.startLine || compareText(left.name, right.name));
}

function isReferenceUse(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (parent === undefined) return false;
  // A member name or a key is not a free name; the receiver and the value still are.
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isJsxAttribute(parent) && parent.name === node) return false;
  // `import.meta`'s `meta` and `new.target`'s `target` are keywords with a name shape.
  if (ts.isMetaProperty(parent) && parent.name === node) return false;
  // `<ns:Tag>` / `<a ns:attr>`: both halves of a namespace are syntax, not names.
  if (ts.isJsxNamespacedName(parent)) return false;
  // The name being introduced is a declaration, not a use. Any other identifier in the
  // same node — an initializer, a default value — is a use.
  if (
    ts.isVariableDeclaration(parent) ||
    ts.isParameter(parent) ||
    ts.isBindingElement(parent) ||
    ts.isFunctionDeclaration(parent) ||
    ts.isFunctionExpression(parent) ||
    ts.isClassDeclaration(parent) ||
    ts.isClassExpression(parent) ||
    ts.isInterfaceDeclaration(parent) ||
    ts.isTypeAliasDeclaration(parent) ||
    ts.isTypeParameterDeclaration(parent) ||
    ts.isEnumDeclaration(parent) ||
    ts.isEnumMember(parent) ||
    ts.isModuleDeclaration(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertySignature(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isMethodSignature(parent) ||
    ts.isGetAccessorDeclaration(parent) ||
    ts.isSetAccessorDeclaration(parent)
  ) {
    return (parent as { readonly name?: ts.Node }).name !== node;
  }
  // `x is T` names the parameter being narrowed, not a free name.
  if (ts.isTypePredicateNode(parent) && parent.parameterName === node) return false;
  // Import/export specifiers bind or forward a local name; imports are recorded separately.
  if (
    ts.isImportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isImportEqualsDeclaration(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isNamespaceExport(parent) ||
    ts.isNamespaceExportDeclaration(parent)
  ) {
    return false;
  }
  if (ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) return false;
  return true;
}

/**
 * `extends` and `implements` clauses on classes and interfaces.
 *
 * A clause entry is recorded by its final identifier (`A.B` -> `B`) and its line. Type
 * arguments are not recorded: `Foo<Bar>` names `Foo` as the relationship, and the
 * arguments are a different question. A supertype written as anything else — a mixin
 * call, an `as` assertion — has no name to store, so it is counted as unresolved
 * instead of silently shrinking the list.
 */
function collectHeritage(source: ts.SourceFile): {
  readonly heritage: readonly StructuralHeritage[];
  readonly unresolved: boolean;
} {
  const heritage: StructuralHeritage[] = [];
  let unresolved = false;
  const visit = (node: ts.Node): void => {
    if (ts.isClassLike(node) || ts.isInterfaceDeclaration(node)) {
      for (const clause of node.heritageClauses ?? []) {
        const relation = clause.token === ts.SyntaxKind.ImplementsKeyword ? 'implements' : 'extends';
        for (const type of clause.types) {
          const name = writtenNameOf(type.expression);
          if (name === undefined) {
            unresolved = true;
            continue;
          }
          heritage.push({ relation, name, startLine: lineOf(source, type.getStart(source)) });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return {
    heritage: heritage.sort(
      (left, right) =>
        left.startLine - right.startLine ||
        compareText(left.relation, right.relation) ||
        compareText(left.name, right.name),
    ),
    unresolved,
  };
}

/**
 * The identifier a reader would say was written, for a call target or a supertype:
 * `f` for `f()`, `b` for `a.b()`, `Base` for `pkg.Base`.
 */
function writtenNameOf(expression: ts.Expression): string | undefined {
  // `(Base)` and `(foo())` are the same name inside parentheses.
  if (ts.isParenthesizedExpression(expression)) return writtenNameOf(expression.expression);
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.name)) return expression.name.text;
  return undefined;
}

function parseErrorOf(source: ts.SourceFile): string | undefined {
  // `parseDiagnostics` is the parser's own list; the public `SourceFile` type
  // does not expose it, and building a Program just to read it would need a
  // whole compiler host for one file.
  const diagnostics = (source as unknown as { readonly parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length === 0) return undefined;
  return diagnostics
    .map((diagnostic) => {
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
      return diagnostic.start === undefined ? message : `line ${lineOf(source, diagnostic.start)}: ${message}`;
    })
    .join('; ');
}

/** One record for one admitted file; the caller owns the read and the refusal. */
export function extractStructuralRecord(
  options: { readonly path: string; readonly identity: CanonicalSourceIdentity; readonly contents: string },
): Result<SourceStructuralRecord> {
  const known = languageFor(options.path);
  if (known === undefined) {
    return err(appError('INVALID_INPUT', `structural extraction refused ${options.path}: unsupported language`));
  }
  const source = ts.createSourceFile(options.path, options.contents, ts.ScriptTarget.Latest, true, known.kind);
  const parseError = parseErrorOf(source);
  const heritage = collectHeritage(source);
  const symbols: StructuralSymbol[] = [];
  for (const symbol of collectSymbols(source)) {
    const evidenceId = symbolEvidenceId(options.identity, toPosix(options.path), symbol);
    // Anonymous declarations (empty name, e.g. in a file that does not parse) have no
    // namable evidence id; they stay unstamped rather than refusing the whole record,
    // whose parseError tolerance is the older contract.
    symbols.push(evidenceId.ok ? { ...symbol, evidenceId: evidenceId.value } : symbol);
  }
  return ok({
    path: toPosix(options.path),
    identity: options.identity,
    fingerprint: `sha256:${createHash('sha256').update(options.contents, 'utf8').digest('hex')}`,
    language: known.language,
    symbols,
    imports: collectImports(source),
    calls: collectCalls(source),
    heritage: heritage.heritage,
    heritageUnresolved: heritage.unresolved,
    references: collectReferences(source),
    ...(parseError === undefined ? {} : { parseError }),
  });
}

/**
 * Reads every admitted file once and returns one record each, sorted by path.
 *
 * Containment is enforced, not assumed: a path that resolves outside the root —
 * including through a symlink — or that is not a regular file is refused, and the
 * whole extraction fails rather than returning a partial set the caller did not
 * ask for.
 */
export async function extractStructuralRecords(
  options: ExtractStructuralOptions,
): Promise<Result<readonly SourceStructuralRecord[]>> {
  const realRoot = await realpath(options.repositoryRoot).catch(() => undefined);
  if (realRoot === undefined) {
    return err(appError('INVALID_INPUT', `structural extraction refused the root: ${options.repositoryRoot} is not readable`));
  }

  // Order by the path the record will carry, not by the raw input: `./b.ts`
  // sorts before `a.ts` but its record is `b.ts`, which would break the
  // documented sort. An input that names the same admitted path twice is one
  // file, so it contributes one record.
  const admitted = new Map<string, string>();
  for (const file of options.files) {
    // `path.resolve(root, absolute)` would silently accept an absolute path that
    // points inside the root, which contradicts the documented contract, so an
    // absolute input is refused before resolution.
    if (path.isAbsolute(file)) return refuse(file, 'the path is absolute; only repo-relative paths are admitted');
    const requested = path.resolve(realRoot, file);
    const notInside = containmentFailure(realRoot, requested);
    if (notInside !== undefined) return refuse(file, notInside);
    admitted.set(toPosix(path.relative(realRoot, requested)), requested);
  }

  const ordered = [...admitted].sort((left, right) => compareText(left[0], right[0]));
  const records: SourceStructuralRecord[] = [];
  for (const [admittedPath, requested] of ordered) {
    // Cancellation is observed between files: a generation is one full pass, so a
    // partial record list is never stored, and the refusal names how far it got.
    if (options.signal?.aborted === true) {
      return err(appError(
        'PROCESS_TIMEOUT',
        `structural extraction cancelled after ${records.length} of ${ordered.length} files`,
        true,
        { indexedFiles: records.length, totalFiles: ordered.length },
      ));
    }
    const realFile = await realpath(requested).catch(() => undefined);
    if (realFile === undefined) return refuse(admittedPath, 'the path does not exist');
    const notInside = containmentFailure(realRoot, realFile);
    if (notInside !== undefined) return refuse(admittedPath, `the resolved path: ${notInside}`);
    // `realpath` resolves `..` that a symlink introduced, so the check above must
    // run again on the resolved path — a link inside the tree can still point out.
    const stats = await stat(realFile).catch(() => undefined);
    if (stats === undefined) return refuse(admittedPath, 'the path is not readable');
    if (!stats.isFile()) return refuse(admittedPath, 'the path is not a regular file');

    const bytes = await readFile(realFile).catch(() => undefined);
    if (bytes === undefined) return refuse(admittedPath, 'the path is not readable');
    // `readFile(file, 'utf8')` silently substitutes U+FFFD for invalid bytes, so
    // the fingerprint would describe lossy text and the UTF-8 refusal below could
    // never fire. A fatal decode keeps both honest.
    const contents = decodeUtf8(bytes);
    if (contents === undefined) return refuse(admittedPath, 'the path is not valid UTF-8');

    // The record names the admitted path, not its target: an in-tree symlink must
    // stay visible under the name the caller asked for.
    const record = extractStructuralRecord({ path: admittedPath, identity: options.identity, contents });
    if (!record.ok) return record;
    records.push(record.value);
  }
  return ok(records);
}
