/** Conservative browser-source audit: app addresses must use the mount helper, even when assigned before use. */
import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface SourceFinding {
    file: string;
    line: number;
    kind: "url" | "storage";
    value: string;
    code: string;
}

const appAddress =
    /^\/(?:api(?:\/|$)|a(?:\/|$)|ws(?:[/?]|$)|sw\.js|s(?:\/|$)|pub(?:\/|$)|l(?:\/|$)|share(?:[/?]|$)|vendor\/|fonts\/|themes\/|icon[^/]*\.|app-icon\.|manifest\.webmanifest)/;

export function auditBrowserSource(file: string, text: string): SourceFinding[] {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const findings: SourceFinding[] = [];
    const scoped = new Set<string>();

    for (const statement of source.statements) {
        if (
            !ts.isImportDeclaration(statement) ||
            !ts.isStringLiteral(statement.moduleSpecifier) ||
            !/(?:^#pocket\/base-path$|(?:^|\/)base-path\.js$)/.test(statement.moduleSpecifier.text)
        ) {
            continue;
        }

        const bindings = statement.importClause?.namedBindings;

        if (bindings !== undefined && ts.isNamedImports(bindings)) {
            for (const item of bindings.elements) {
                if (
                    ["localStore", "sessionStore"].includes((item.propertyName ?? item.name).text)
                ) {
                    scoped.add(item.name.text);
                }
            }
        }
    }

    const report = (node: ts.Node, kind: SourceFinding["kind"], value: string) => {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

        findings.push({ file, line, kind, value, code: text.split("\n")[line - 1]!.trim() });
    };

    const urlSink = (node: ts.Node): boolean => {
        for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
            if (
                (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
                /^(?:fetch|EventSource|WebSocket|URL|location\.(?:assign|replace)|(?:window|globalThis)\.location\.(?:assign|replace))$/.test(
                    parent.expression.getText(source),
                )
            ) {
                return true;
            }

            if (
                ts.isVariableDeclaration(parent) &&
                /(?:^|[A-Z_])(?:href|src|url)$/i.test(parent.name.getText(source))
            ) {
                return true;
            }

            if (ts.isTemplateSpan(parent)) {
                const template = parent.parent;
                const index = template.templateSpans.indexOf(parent);
                const previous =
                    index === 0 ? template.head : template.templateSpans[index - 1]!.literal;

                if (/\b(?:href|src)\s*=\s*["']?$/.test(previous.text)) {
                    return true;
                }
            }

            if (
                ts.isPropertyAssignment(parent) &&
                /^(?:href|src|url)$/.test(parent.name.getText(source))
            ) {
                return true;
            }

            if (
                ts.isBinaryExpression(parent) &&
                /(?:^|\.)(?:href|src|location)$/.test(parent.left.getText(source))
            ) {
                return true;
            }

            if (ts.isStatement(parent)) {
                break;
            }
        }

        return false;
    };

    const wrapped = (node: ts.Node): boolean => {
        for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
            if (
                ts.isCallExpression(parent) &&
                ts.isIdentifier(parent.expression) &&
                parent.expression.text === "appUrl"
            ) {
                return true;
            }

            if (ts.isStatement(parent)) {
                break;
            }
        }

        return false;
    };

    const visit = (node: ts.Node) => {
        if (
            ts.isStringLiteral(node) ||
            ts.isNoSubstitutionTemplateLiteral(node) ||
            ts.isTemplateExpression(node)
        ) {
            const value = ts.isTemplateExpression(node) ? node.head.text : node.text;

            if (
                (appAddress.test(value) || (value.startsWith("/") && urlSink(node))) &&
                !wrapped(node)
            ) {
                report(node, "url", value);
            }
        }

        if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
            const pieces = ts.isTemplateExpression(node)
                ? [node.head, ...node.templateSpans.map((span) => span.literal)]
                : [node];

            for (const piece of pieces) {
                for (const match of piece.text.matchAll(
                    /\b(?:href|src)\s*=\s*["'](\/[^"']*)["']/g,
                )) {
                    report(piece, "url", match[1]!);
                }
            }
        }

        if (
            ts.isElementAccessExpression(node) &&
            node.argumentExpression !== undefined &&
            ts.isStringLiteral(node.argumentExpression) &&
            ["localStorage", "sessionStorage"].includes(node.argumentExpression.text)
        ) {
            report(node, "storage", node.argumentExpression.text);
        }

        if (ts.isIdentifier(node) && ["localStorage", "sessionStorage"].includes(node.text)) {
            const property =
                ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
            const imported = ts.isImportSpecifier(node.parent);

            if (!imported && (property || !scoped.has(node.text))) {
                report(node, "storage", node.text);
            }
        }

        ts.forEachChild(node, visit);
    };

    visit(source);

    return findings;
}

/** Exact source-line exceptions, not file-wide exclusions: another unsafe use in these files must fail. */
const exceptions = [
    {
        file: "web/entry-presentation.js",
        code: "return globalThis.localStorage === undefined ? undefined : localStore;",
        reason: "Capability probe only; all reads and writes use localStore.",
    },
    {
        file: "web/pip.js",
        code: 'const label = (title ?? `/s/${id}`).replace(/[[\\]]/g, "");',
        reason: "Human-readable Markdown label, not a link target; the target uses appUrl.",
    },
    {
        file: "web/ui.js",
        code: 'if (value.startsWith("/api/") || value.startsWith("/a/")) {',
        reason: "Recognizes logical image paths before returning appUrl(value).",
    },
];

export function unmountedBrowserSource(file: string, text: string): SourceFinding[] {
    // This module implements the scoped storage facade and URL helper themselves.
    if (file === "web/base-path.js") {
        return [];
    }

    return auditBrowserSource(file, text).filter(
        (finding) =>
            !exceptions.some(
                (exception) =>
                    exception.file === file &&
                    exception.code === finding.code &&
                    exception.reason !== "",
            ),
    );
}

export function browserSources(root: string): { file: string; text: string }[] {
    const sources: { file: string; text: string }[] = [];

    const walk = (directory: string) => {
        for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
            const file = `${directory}/${entry.name}`;

            if (entry.isDirectory()) {
                walk(file);
            } else if (file.endsWith(".js")) {
                sources.push({ file, text: readFileSync(join(root, file), "utf8") });
            }
        }
    };

    walk("web");
    walk("src/server/extensions");

    return sources;
}
