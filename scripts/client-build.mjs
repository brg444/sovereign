import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as esbuild from "esbuild";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "dist", "client");
const stageDir = path.join(root, "dist", "client-pkg");

const PEER_EXTERNALS = [
  "@arkade-os/sdk",
  "@noble/curves",
  "@noble/hashes",
  "@scure/base",
  "nostr-tools",
];

const FORBIDDEN_PATTERNS = [
  { label: "node:* import", re: /["']node:[a-z0-9_/-]+["']/ },
  { label: "process.* access", re: /\bprocess\./ },
  { label: "localStorage access", re: /\blocalStorage\b/ },
  { label: "__SOVEREIGN_APP__ global", re: /__SOVEREIGN_APP__/ },
  { label: "TokenizedPool artifact", re: /SovereignTokenizedPool/ },
  { label: "HashpricePosition artifact", re: /HashpricePosition/ },
];

/**
 * Emit in-memory `.d.ts` files for `client/index.ts` and roll every relative internal
 * declaration file into a single self-contained `dist/client/index.d.ts` with zero `.ts` imports.
 */
function buildRolledUpDts(entryAbs) {
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
    strict: true,
    skipLibCheck: true,
    resolveJsonModule: true,
    allowImportingTsExtensions: true,
    declaration: true,
    emitDeclarationOnly: true,
    verbatimModuleSyntax: false,
  };

  const program = ts.createProgram([entryAbs], options);
  const emitted = new Map();
  const emitResult = program.emit(undefined, (fileName, text) => {
    emitted.set(path.resolve(fileName), text);
  }, undefined, true);

  const diagnostics = ts.getPreEmitDiagnostics(program).concat(emitResult.diagnostics);
  const errors = diagnostics.filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (errors.length) {
    const formatted = ts.formatDiagnosticsWithColorAndContext(errors, {
      getCanonicalFileName: (f) => f,
      getCurrentDirectory: () => root,
      getNewLine: () => "\n",
    });
    throw new Error(`TypeScript declaration emit failed:\n${formatted}`);
  }

  const dtsPathOf = (tsFile) => tsFile.replace(/\.ts$/, ".d.ts");
  const resolveRelative = (fromDts, spec) => {
    const base = path.resolve(path.dirname(fromDts), spec.replace(/\.(ts|js|mjs|cjs)$/, ""));
    for (const candidate of [`${base}.d.ts`, path.join(base, "index.d.ts")]) {
      if (emitted.has(candidate)) return candidate;
    }
    return null;
  };

  // Topological traversal from `client/index.d.ts` over internal relative modules only.
  const entryDts = dtsPathOf(entryAbs);
  if (!emitted.has(entryDts)) throw new Error(`Missing emitted declaration for ${entryDts}`);

  const visited = new Set();
  const ordered = [];
  const externalImports = new Map(); // pkg -> Map<localName, { imported: string; isTypeOnly: boolean }>
  const externalNamespaceImports = new Map(); // pkg -> Set<localName>

  function visit(dtsFile) {
    if (visited.has(dtsFile)) return;
    visited.add(dtsFile);
    const text = emitted.get(dtsFile);
    if (!text) return;
    const sf = ts.createSourceFile(dtsFile, text, ts.ScriptTarget.ES2022, true);
    for (const stmt of sf.statements) {
      let spec = null;
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        spec = stmt.moduleSpecifier.text;
      } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        spec = stmt.moduleSpecifier.text;
      }
      if (!spec) continue;
      if (spec.startsWith(".")) {
        const target = resolveRelative(dtsFile, spec);
        if (target) visit(target);
      } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
        const clause = stmt.importClause;
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          let map = externalImports.get(spec);
          if (!map) {
            map = new Map();
            externalImports.set(spec, map);
          }
          for (const el of clause.namedBindings.elements) {
            const imported = el.propertyName ? el.propertyName.text : el.name.text;
            const local = el.name.text;
            map.set(local, { imported, isTypeOnly: clause.isTypeOnly || el.isTypeOnly });
          }
        } else if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          let set = externalNamespaceImports.get(spec);
          if (!set) {
            set = new Set();
            externalNamespaceImports.set(spec, set);
          }
          set.add(clause.namedBindings.name.text);
        }
      }
    }
    ordered.push(dtsFile);
  }

  visit(entryDts);

  // Collect the exact set of symbols publicly exported by `client/index.ts`.
  const entrySf = ts.createSourceFile(entryDts, emitted.get(entryDts), ts.ScriptTarget.ES2022, true);
  const publicExports = new Set();
  for (const stmt of entrySf.statements) {
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        publicExports.add(el.name.text);
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      stmt.name
    ) {
      publicExports.add(stmt.name.text);
    } else if (
      ts.isVariableStatement(stmt) &&
      stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    ) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) publicExports.add(decl.name.text);
      }
    }
  }

  // Emit declarations in topological order, deduplicating names and keeping `export` only on public symbols.
  const declaredNames = new Set();
  const bodyChunks = [];

  for (const dtsFile of ordered) {
    const text = emitted.get(dtsFile);
    const sf = ts.createSourceFile(dtsFile, text, ts.ScriptTarget.ES2022, true);
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt)) continue;
      if (ts.isExportDeclaration(stmt)) continue;

      let name = null;
      if (
        ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)
      ) {
        name = stmt.name?.text ?? null;
      } else if (ts.isVariableStatement(stmt)) {
        const first = stmt.declarationList.declarations[0];
        if (first && ts.isIdentifier(first.name)) name = first.name.text;
      }

      if (!name) continue;
      if (declaredNames.has(name)) {
        throw new Error(`Duplicate declaration symbol "${name}" while rolling up ${path.relative(root, dtsFile)}`);
      }
      declaredNames.add(name);

      let raw = text.slice(stmt.getStart(sf), stmt.getEnd()).trim();
      // Rewrite any inline `import("./...").Foo` emitted by tsc into plain `Foo`
      raw = raw.replace(/import\(["'][^"']+["']\)\./g, "");
      const isPublic = publicExports.has(name);
      if (isPublic) {
        if (!raw.startsWith("export ")) raw = `export ${raw}`;
      } else {
        raw = raw.replace(/^export\s+declare\s+/, "declare ").replace(/^export\s+/, "");
      }
      bodyChunks.push(raw);
    }
  }

  const headerLines = ["// Generated by scripts/client-build.mjs — do not edit by hand."];
  for (const [pkg, names] of externalNamespaceImports.entries()) {
    for (const local of names) {
      headerLines.push(`import type * as ${local} from "${pkg}";`);
    }
  }
  for (const [pkg, map] of externalImports.entries()) {
    const specs = [...map.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([local, info]) => (info.imported === local ? local : `${info.imported} as ${local}`));
    if (specs.length) {
      headerLines.push(`import type { ${specs.join(", ")} } from "${pkg}";`);
    }
  }

  const result = `${headerLines.join("\n")}\n\n${bodyChunks.join("\n\n")}\n`;
  if (/from\s+["']\.\/|from\s+["']\.\.\/|\.ts["']/.test(result)) {
    throw new Error("Rolled-up index.d.ts still contains relative or .ts imports!");
  }
  return result;
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// 1. Build option-only ESM browser bundle (peer dependencies externalized).
const bundlePath = path.join(outDir, "index.js");
await esbuild.build({
  entryPoints: [path.join(root, "client", "index.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  outfile: bundlePath,
  external: PEER_EXTERNALS,
  sourcemap: false,
  minify: false,
  treeShaking: true,
  logLevel: "info",
});

// 2. Enforce zero Node / browser-global / pool-artifact leaks in the client bundle.
const bundleSource = readFileSync(bundlePath, "utf8");
for (const check of FORBIDDEN_PATTERNS) {
  if (check.re.test(bundleSource)) {
    throw new Error(`Client bundle failed safety guard: matched ${check.label}`);
  }
}

// 3. Emit single rolled-up index.d.ts.
const dtsPath = path.join(outDir, "index.d.ts");
const dts = buildRolledUpDts(path.join(root, "client", "index.ts"));
writeFileSync(dtsPath, dts, "utf8");

// 4. Stage & pack `@arkade-os/sovereign-client` tarball cleanly (dist/ stays gitignored).
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(path.join(stageDir, "dist", "client"), { recursive: true });
cpSync(path.join(root, "client", "package.json"), path.join(stageDir, "package.json"));
cpSync(bundlePath, path.join(stageDir, "dist", "client", "index.js"));
cpSync(dtsPath, path.join(stageDir, "dist", "client", "index.d.ts"));

const packOut = execFileSync("pnpm", ["pack", "--pack-destination", stageDir], {
  cwd: stageDir,
  encoding: "utf8",
}).trim();
const tgzLine = packOut.split(/\r?\n/).filter(Boolean).pop() ?? "";

const jsKb = (statSync(bundlePath).size / 1024).toFixed(1);
const dtsKb = (statSync(dtsPath).size / 1024).toFixed(1);
console.log(`Built dist/client/index.js (${jsKb} KB) + dist/client/index.d.ts (${dtsKb} KB)`);
console.log(`Packed ${tgzLine}`);
