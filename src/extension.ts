import * as vscode from 'vscode';

// Define the exact colors from extension_colors.md
const COLOR_ROOT = '#834506';
const COLOR_PENULTIMATE = '#5c7f39';
const COLOR_GREEN = '#a1c729';
const COLOR_BRACKETS = '#a66522';

// 10 shades of yellow to reuse for yellow nodes
const YELLOW_SHADES = [
    '#e1bd1e',
    '#dcb010',
    '#e8c82e',
    '#d1ad1e',
    '#f1cd1e',
    '#e1b515',
    '#ebd53b',
    '#c4a414',
    '#ebd02d',
    '#e9c324'
];

interface NodeOccurrence {
    name: string;
    line: number;
    start: number; // relative to line start
    end: number;   // relative to line start
}

interface GroupOccurrence {
    line: number;
    start: number; // relative to line start
    end: number;   // relative to line start
    brackets: { start: number; end: number }[]; // opening '[' and closing ']'
    nodes: NodeOccurrence[];
}

interface ArrowOccurrence {
    line: number;
    start: number;
    end: number;
}

interface ParsedFlowLine {
    lineIndex: number;
    lineText: string;
    elements: {
        isGroup: boolean;
        start: number;
        end: number;
        nodes: NodeOccurrence[];
        brackets?: { start: number; end: number }[];
    }[];
    arrows: ArrowOccurrence[];
    errors: {
        start: number;
        end: number;
        message: string;
    }[];
}

export function activate(context: vscode.ExtensionContext) {
    const diagnosticCollection = vscode.languages.createDiagnosticCollection('graflow');
    const decorator = new GraflowDecorator();

    // Trigger update on activation for all open documents
    vscode.window.visibleTextEditors.forEach(editor => {
        updateDiagnosticsAndDecorations(editor.document, editor, diagnosticCollection, decorator);
    });

    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(editor => {
            if (editor) {
                updateDiagnosticsAndDecorations(editor.document, editor, diagnosticCollection, decorator);
            }
        }),
        vscode.workspace.onDidChangeTextDocument(event => {
            const editor = vscode.window.visibleTextEditors.find(e => e.document === event.document);
            updateDiagnosticsAndDecorations(event.document, editor, diagnosticCollection, decorator);
        }),
        vscode.workspace.onDidCloseTextDocument(document => {
            diagnosticCollection.delete(document.uri);
        }),
        diagnosticCollection,
        decorator
    );
}

export function deactivate() {}

function updateDiagnosticsAndDecorations(
    document: vscode.TextDocument,
    editor: vscode.TextEditor | undefined,
    diagnosticCollection: vscode.DiagnosticCollection,
    decorator: GraflowDecorator
) {
    const isGraflow = document.languageId === 'graflow' || document.fileName.endsWith('.graflow');
    const isMarkdown = document.languageId === 'markdown' || document.fileName.endsWith('.md');

    if (!isGraflow && !isMarkdown) {
        return;
    }

    const diagnostics: vscode.Diagnostic[] = [];
    const decorationRuns: DecorationRun[] = [];

    if (isGraflow) {
        // Parse the entire document as Graflow
        const lines: string[] = [];
        for (let i = 0; i < document.lineCount; i++) {
            lines.push(document.lineAt(i).text);
        }
        const result = parseGraflowContent(lines, 0);

        // Add diagnostics
        result.errors.forEach(err => {
            const range = new vscode.Range(err.line, err.start, err.line, err.end);
            diagnostics.push(new vscode.Diagnostic(range, err.message, vscode.DiagnosticSeverity.Error));
        });

        if (editor) {
            decorationRuns.push({
                editor,
                parsedLines: result.parsedLines,
                lineOffset: 0
            });
        }
    } else if (isMarkdown) {
        // Find ```graflow code blocks in Markdown
        const text = document.getText();
        const codeBlockRegex = /```graflow\r?\n([\s\S]*?)```/g;
        let match;

        while ((match = codeBlockRegex.exec(text)) !== null) {
            const blockContent = match[1];
            const blockStartChar = match.index + match[0].indexOf('\n') + 1;
            const blockStartLine = document.positionAt(blockStartChar).line;

            const lines = blockContent.split(/\r?\n/);
            // Ignore the trailing empty line if esbuild/split left one before the closing ```
            if (lines.length > 0 && lines[lines.length - 1] === '') {
                lines.pop();
            }

            const result = parseGraflowContent(lines, blockStartLine);

            // Add diagnostics inside markdown code block
            result.errors.forEach(err => {
                const range = new vscode.Range(err.line, err.start, err.line, err.end);
                diagnostics.push(new vscode.Diagnostic(range, `[Graflow Linter] ${err.message}`, vscode.DiagnosticSeverity.Error));
            });

            if (editor) {
                decorationRuns.push({
                    editor,
                    parsedLines: result.parsedLines,
                    lineOffset: blockStartLine
                });
            }
        }
    }

    diagnosticCollection.set(document.uri, diagnostics);

    if (editor && decorationRuns.length > 0) {
        decorator.applyDecorations(editor, decorationRuns);
    } else if (editor) {
        decorator.clearDecorations(editor);
    }
}

interface DecorationRun {
    editor: vscode.TextEditor;
    parsedLines: ParsedFlowLine[];
    lineOffset: number;
}

class GraflowDecorator {
    private decorationTypes = new Map<string, vscode.TextEditorDecorationType>();
    private yellowNodeAssignments = new Map<string, string>();

    constructor() {}

    private getDecorationType(color: string, isBold: boolean = false): vscode.TextEditorDecorationType {
        const key = `${color}-${isBold}`;
        if (!this.decorationTypes.has(key)) {
            const dec = vscode.window.createTextEditorDecorationType({
                color: color,
                fontWeight: isBold ? 'bold' : 'normal'
            });
            this.decorationTypes.set(key, dec);
        }
        return this.decorationTypes.get(key)!;
    }

    public clearDecorations(editor: vscode.TextEditor) {
        this.decorationTypes.forEach(dec => {
            editor.setDecorations(dec, []);
        });
    }

    public applyDecorations(editor: vscode.TextEditor, runs: DecorationRun[]) {
        // Collect all ranges per color/decoration type
        const decorationRanges = new Map<string, vscode.Range[]>();

        const getRangesList = (key: string) => {
            if (!decorationRanges.has(key)) {
                decorationRanges.set(key, []);
            }
            return decorationRanges.get(key)!;
        };

        runs.forEach(run => {
            const { parsedLines, lineOffset } = run;

            // 1. Build Global graph analysis for this set of lines to find:
            // - firstSeenLine of each node name
            // - hasSourceOnNewLine (seen on line L, source on line > L)
            // - isTargetInOtherLine (target on line L', where L' != currentLine)
            const firstSeenLine = new Map<string, number>();
            const sourceLines = new Map<string, Set<number>>();
            const targetLines = new Map<string, Set<number>>();
            const allNodeNames = new Set<string>();

            // Parse all connections to analyze roles
            parsedLines.forEach(line => {
                const L = line.lineIndex; // absolute line index in file
                const elements = line.elements;

                // Build edges for this line
                for (let i = 0; i < elements.length; i++) {
                    const nodes = elements[i].nodes;
                    nodes.forEach(node => {
                        const name = node.name;
                        allNodeNames.add(name);

                        if (!firstSeenLine.has(name) || L < firstSeenLine.get(name)!) {
                            firstSeenLine.set(name, L);
                        }

                        // Determine if it acts as source in this step
                        if (i < elements.length - 1) {
                            if (!sourceLines.has(name)) {
                                sourceLines.set(name, new Set());
                            }
                            sourceLines.get(name)!.add(L);
                        }

                        // Determine if it acts as target in this step
                        if (i > 0) {
                            if (!targetLines.has(name)) {
                                targetLines.set(name, new Set());
                            }
                            targetLines.get(name)!.add(L);
                        }
                    });
                }
            });

            // Classify nodes
            const yellowNodes = new Set<string>();
            const greenNodes = new Set<string>();

            allNodeNames.forEach(name => {
                const firstL = firstSeenLine.get(name) ?? 0;
                const sLines = sourceLines.get(name) ?? new Set();
                const tLines = targetLines.get(name) ?? new Set();

                // Yellow check: Is it a source on any line greater than firstSeenLine?
                let hasSourceOnNewLine = false;
                sLines.forEach(sL => {
                    if (sL > firstL) {
                        hasSourceOnNewLine = true;
                    }
                });

                if (hasSourceOnNewLine) {
                    yellowNodes.add(name);
                } else if (tLines.size > 0) {
                    // It is a target somewhere. If it's a target, default to green globally
                    greenNodes.add(name);
                }
            });

            // Assign unique yellow shades to yellow nodes
            let yellowCount = 0;
            yellowNodes.forEach(name => {
                if (!this.yellowNodeAssignments.has(name)) {
                    const shade = YELLOW_SHADES[yellowCount % YELLOW_SHADES.length];
                    this.yellowNodeAssignments.set(name, shade);
                    yellowCount++;
                }
            });

            // 2. Color each occurrence
            parsedLines.forEach(line => {
                const L = line.lineIndex;
                const elements = line.elements;
                const m = elements.length;

                // Color arrows
                line.arrows.forEach(arrow => {
                    const range = new vscode.Range(L, arrow.start, L, arrow.end);
                    getRangesList('#808080-false').push(range); // Gray for arrows
                });

                // Color elements
                for (let i = 0; i < m; i++) {
                    const el = elements[i];

                    // Bracket styling
                    if (el.isGroup && el.brackets) {
                        el.brackets.forEach(b => {
                            const range = new vscode.Range(L, b.start, L, b.end);
                            getRangesList(`${COLOR_BRACKETS}-true`).push(range);
                        });
                    }

                    // Node styling
                    el.nodes.forEach(node => {
                        const name = node.name;
                        const range = new vscode.Range(L, node.start, L, node.end);

                        // If node is yellow globally
                        if (yellowNodes.has(name)) {
                            const shade = this.yellowNodeAssignments.get(name) || COLOR_ROOT;
                            getRangesList(`${shade}-true`).push(range);
                            return;
                        }

                        // Check if it is a target in any line other than L
                        const tLines = targetLines.get(name) ?? new Set();
                        let isTargetInOtherLine = false;
                        tLines.forEach(tL => {
                            if (tL !== L) {
                                isTargetInOtherLine = true;
                            }
                        });

                        if (isTargetInOtherLine) {
                            // Target in other line overrides root/intermediate color -> Green
                            getRangesList(`${COLOR_GREEN}-true`).push(range);
                        } else {
                            // Apply local positioning coloring
                            if (i === m - 1) {
                                // Leaf/Destination -> Green
                                getRangesList(`${COLOR_GREEN}-true`).push(range);
                            } else {
                                // Root and Intermediate -> Gradient from COLOR_ROOT (#8e6134) to COLOR_PENULTIMATE (#5c7f39)
                                const denom = m - 2;
                                const factor = denom > 0 ? i / denom : 0.0;
                                const gradColor = interpolateColor(COLOR_ROOT, COLOR_PENULTIMATE, factor);
                                getRangesList(`${gradColor}-true`).push(range);
                            }
                        }
                    });
                }
            });
        });

        // Apply collected ranges to their respective decoration types
        // Also clear any decoration types that weren't used in this run
        this.decorationTypes.forEach((dec, key) => {
            const ranges = decorationRanges.get(key) || [];
            editor.setDecorations(dec, ranges);
        });

        // Initialize any newly created decoration types from this run
        decorationRanges.forEach((ranges, key) => {
            if (!this.decorationTypes.has(key)) {
                const parts = key.split('-');
                const color = parts[0];
                const isBold = parts[1] === 'true';
                const dec = this.getDecorationType(color, isBold);
                editor.setDecorations(dec, ranges);
            }
        });
    }

    public dispose() {
        this.decorationTypes.forEach(dec => dec.dispose());
        this.decorationTypes.clear();
    }
}

// Helper to interpolate between two hex colors
function interpolateColor(color1: string, color2: string, factor: number): string {
    const r1 = parseInt(color1.substring(1, 3), 16);
    const g1 = parseInt(color1.substring(3, 5), 16);
    const b1 = parseInt(color1.substring(5, 7), 16);

    const r2 = parseInt(color2.substring(1, 3), 16);
    const g2 = parseInt(color2.substring(3, 5), 16);
    const b2 = parseInt(color2.substring(5, 7), 16);

    const r = Math.round(r1 + (r2 - r1) * factor);
    const g = Math.round(g1 + (g2 - g1) * factor);
    const b = Math.round(b1 + (b2 - b1) * factor);

    const rHex = r.toString(16).padStart(2, '0');
    const gHex = g.toString(16).padStart(2, '0');
    const bHex = b.toString(16).padStart(2, '0');

    return `#${rHex}${gHex}${bHex}`;
}

// Parse a list of Graflow lines and return flows, arrows, and errors
function parseGraflowContent(lines: string[], startLineIndex: number): {
    parsedLines: ParsedFlowLine[];
    errors: { line: number; start: number; end: number; message: string }[];
} {
    const parsedLines: ParsedFlowLine[] = [];
    const errors: { line: number; start: number; end: number; message: string }[] = [];
    let inMultiLineComment = false;

    for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        const lineIndex = startLineIndex + i;

        // Handle multi-line comment state
        if (inMultiLineComment) {
            const endIdx = lineText.indexOf('*/');
            if (endIdx !== -1) {
                inMultiLineComment = false;
                // Parse rest of the line if there's anything after comment end
                const remaining = lineText.substring(endIdx + 2);
                if (remaining.trim().length > 0) {
                    // For simplicity, if we have content after block comment, we parse it as code,
                    // but offset the column index.
                    parseCodePart(remaining, lineIndex, endIdx + 2, parsedLines, errors);
                }
            }
            continue;
        }

        // Check if a multi-line comment starts on this line
        const startIdx = lineText.indexOf('/*');
        if (startIdx !== -1) {
            const endIdx = lineText.indexOf('*/', startIdx + 2);
            if (endIdx !== -1) {
                // Self-contained in one line. Strip and parse remaining if any.
                // We'll just parse parts before and after.
                const before = lineText.substring(0, startIdx);
                const after = lineText.substring(endIdx + 2);
                let lineCode = before;
                if (after.trim().length > 0) {
                    lineCode += ' '.repeat(endIdx + 2 - before.length) + after;
                }
                parseCodePart(lineCode, lineIndex, 0, parsedLines, errors);
            } else {
                inMultiLineComment = true;
                const before = lineText.substring(0, startIdx);
                if (before.trim().length > 0) {
                    parseCodePart(before, lineIndex, 0, parsedLines, errors);
                }
            }
            continue;
        }

        // Parse regular line
        parseCodePart(lineText, lineIndex, 0, parsedLines, errors);
    }

    return { parsedLines, errors };
}

function parseCodePart(
    lineText: string,
    lineIndex: number,
    startColOffset: number,
    parsedLines: ParsedFlowLine[],
    errors: { line: number; start: number; end: number; message: string }[]
) {
    // Character-by-character scan to find line comments outside parenthesis/brackets
    let codeLength = lineText.length;
    let pDepth = 0;
    let bDepth = 0;
    for (let j = 0; j < lineText.length; j++) {
        const c = lineText[j];
        if (c === '(') pDepth++;
        else if (c === ')') pDepth--;
        else if (c === '[') bDepth++;
        else if (c === ']') bDepth--;
        else if ((c === '#' || (c === '/' && lineText[j + 1] === '/')) && pDepth === 0 && bDepth === 0) {
            codeLength = j;
            break;
        }
    }

    const codePart = lineText.substring(0, codeLength);
    const trimmed = codePart.trim();
    if (trimmed.length === 0) {
        return; // empty or comment only
    }

    const lineErrors: { start: number; end: number; message: string }[] = [];
    const elements: ParsedFlowLine['elements'] = [];
    const arrows: ArrowOccurrence[] = [];

    // Check overall parentheses/brackets balance on this line
    let balanceP = 0;
    let balanceB = 0;
    for (let j = 0; j < codePart.length; j++) {
        if (codePart[j] === '(') balanceP++;
        else if (codePart[j] === ')') balanceP--;
        else if (codePart[j] === '[') balanceB++;
        else if (codePart[j] === ']') balanceB--;
    }

    if (balanceP !== 0) {
        lineErrors.push({
            start: startColOffset,
            end: startColOffset + codePart.length,
            message: "Linha com parênteses '(' e ')' desbalanceados."
        });
    }
    if (balanceB !== 0) {
        lineErrors.push({
            start: startColOffset,
            end: startColOffset + codePart.length,
            message: "Linha com colchetes '[' e ']' desbalanceados."
        });
    }

    // Split line into elements using '->' outside brackets and parentheses
    const elementRanges: { start: number; end: number }[] = [];
    let startIdx = 0;
    let parenDepth = 0;
    let bracketDepth = 0;

    for (let j = 0; j < codePart.length; j++) {
        const char = codePart[j];
        if (char === '(') parenDepth++;
        else if (char === ')') parenDepth--;
        else if (char === '[') bracketDepth++;
        else if (char === ']') bracketDepth--;
        else if (char === '-' && codePart[j + 1] === '>') {
            if (parenDepth === 0 && bracketDepth === 0) {
                elementRanges.push({ start: startIdx, end: j });
                arrows.push({
                    line: lineIndex,
                    start: startColOffset + j,
                    end: startColOffset + j + 2
                });
                startIdx = j + 2;
                j++; // skip '>'
            }
        }
    }
    elementRanges.push({ start: startIdx, end: codePart.length });

    // Parse each element
    elementRanges.forEach(range => {
        const elText = codePart.substring(range.start, range.end);
        const trimmedEl = elText.trim();

        if (trimmedEl.length === 0) {
            lineErrors.push({
                start: startColOffset + range.start,
                end: startColOffset + range.end,
                message: "Sintaxe inválida: elemento vazio ou setas consecutivas '->'."
            });
            return;
        }

        const elStart = startColOffset + range.start + elText.indexOf(trimmedEl);
        const elEnd = elStart + trimmedEl.length;

        // Check if it is a group
        if (trimmedEl.startsWith('[')) {
            if (!trimmedEl.endsWith(']')) {
                lineErrors.push({
                    start: elStart,
                    end: elEnd,
                    message: "Grupo inválido: colchete de fechamento ']' esperado no final."
                });
                return;
            }

            const groupNodes: NodeOccurrence[] = [];
            const innerText = trimmedEl.substring(1, trimmedEl.length - 1);
            const innerStartOffset = elStart + 1;

            // Split group items by commas outside parentheses
            const items: { text: string; start: number; end: number }[] = [];
            let itemStart = 0;
            let pCount = 0;

            for (let k = 0; k < innerText.length; k++) {
                const char = innerText[k];
                if (char === '(') pCount++;
                else if (char === ')') pCount--;
                else if (char === ',' && pCount === 0) {
                    items.push({
                        text: innerText.substring(itemStart, k),
                        start: innerStartOffset + itemStart,
                        end: innerStartOffset + k
                    });
                    itemStart = k + 1;
                }
            }
            items.push({
                text: innerText.substring(itemStart),
                start: innerStartOffset + itemStart,
                end: innerStartOffset + innerText.length
            });

            items.forEach(item => {
                const nodeText = item.text.trim();
                if (nodeText.length === 0) {
                    lineErrors.push({
                        start: item.start,
                        end: item.end,
                        message: "Elemento de grupo vazio ou vírgulas extras."
                    });
                    return;
                }

                const nodeStart = item.start + item.text.indexOf(nodeText);
                const nodeEnd = nodeStart + nodeText.length;
                parseAndValidateNode(nodeText, nodeStart, nodeEnd, groupNodes, lineErrors);
            });

            elements.push({
                isGroup: true,
                start: elStart,
                end: elEnd,
                nodes: groupNodes,
                brackets: [
                    { start: elStart, end: elStart + 1 },
                    { start: elEnd - 1, end: elEnd }
                ]
            });
        } else {
            // Single node
            const nodes: NodeOccurrence[] = [];
            parseAndValidateNode(trimmedEl, elStart, elEnd, nodes, lineErrors);
            if (nodes.length > 0) {
                elements.push({
                    isGroup: false,
                    start: elStart,
                    end: elEnd,
                    nodes: nodes
                });
            }
        }
    });

    // Report if line contains errors
    lineErrors.forEach(err => {
        errors.push({
            line: lineIndex,
            start: err.start,
            end: err.end,
            message: err.message
        });
    });

    parsedLines.push({
        lineIndex,
        lineText,
        elements,
        arrows,
        errors: lineErrors
    });
}

function parseAndValidateNode(
    nodeText: string,
    nodeStart: number,
    nodeEnd: number,
    nodesList: NodeOccurrence[],
    errorsList: { start: number; end: number; message: string }[]
) {
    if (nodeText.includes(' ') || nodeText.includes('\t')) {
        errorsList.push({
            start: nodeStart,
            end: nodeEnd,
            message: `Sintaxe inválida: espaços em branco não são permitidos em nós. Seta '->' ausente?`
        });
        return;
    }

    const parenIdx = nodeText.indexOf('(');
    if (parenIdx === -1) {
        // Simple identifier
        if (!/^[a-zA-Z0-9_\.\-@:]+$/.test(nodeText)) {
            errorsList.push({
                start: nodeStart,
                end: nodeEnd,
                message: `Identificador de nó inválido: "${nodeText}". Apenas letras, números, '.', '-', '@', ':' e '_' são permitidos.`
            });
        } else {
            nodesList.push({
                name: nodeText,
                line: -1, // will be populated
                start: nodeStart,
                end: nodeEnd
            });
        }
    } else {
        // Node with metadata: ID(meta)
        const id = nodeText.substring(0, parenIdx).trim();
        const metaPart = nodeText.substring(parenIdx);
        const idStart = nodeStart;
        const idEnd = nodeStart + parenIdx;

        if (!/^[a-zA-Z0-9_\.\-@:]+$/.test(id)) {
            errorsList.push({
                start: idStart,
                end: idEnd,
                message: `Identificador de nó inválido: "${id}". Apenas letras, números, '.', '-', '@', ':' e '_' são permitidos.`
            });
            return;
        }

        if (!metaPart.endsWith(')')) {
            errorsList.push({
                start: idEnd,
                end: nodeEnd,
                message: "Metadados inválidos: caractere de fechamento ')' esperado no final."
            });
            return;
        }

        // Check balanced parens inside metadata
        let pCount = 0;
        let isValid = true;
        for (let k = 0; k < metaPart.length; k++) {
            if (metaPart[k] === '(') pCount++;
            else if (metaPart[k] === ')') pCount--;
            if (pCount < 0) {
                isValid = false;
                break;
            }
        }
        if (pCount !== 0) {
            isValid = false;
        }

        if (!isValid) {
            errorsList.push({
                start: idEnd,
                end: nodeEnd,
                message: "Metadados com parênteses desbalanceados."
            });
        } else {
            // Keep highlight coordinate for the whole node including metadata,
            // but the graph node name is just the ID.
            nodesList.push({
                name: id,
                line: -1,
                start: idStart,
                end: nodeEnd
            });
        }
    }
}
