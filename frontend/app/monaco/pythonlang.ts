// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 monaco-editor 的 IMonarchLanguage 类型
 * [OUTPUT]: 导出 PythonLanguage（Monarch 语法定义）
 * [POS]: monaco 的 Python 分词器，由 monaco-env 的 loadMonaco 注册并替换内置版本。内置版本把 f""" 当成单行字符串并在行尾 @popall，导致其后全部三引号配对错位；这里用独立状态处理三引号、字符串前缀与 PEP 701 的嵌套 f-string 表达式
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import type * as MonacoTypes from "monaco-editor";

const FStringPrefix = "(?:[fF][rR]?|[rR][fF])";
const PlainStringPrefix = "(?:[uU]|[rR][bB]?|[bB][rR]?)?";

function prefixed(prefix: string, quote: string): RegExp {
    return new RegExp(prefix + quote);
}

export const PythonLanguage: MonacoTypes.languages.IMonarchLanguage = {
    defaultToken: "",
    tokenPostfix: ".python",

    // prettier-ignore
    keywords: [
        "False", "None", "True", "_", "and", "as", "assert", "async", "await", "break", "case", "class", "continue",
        "def", "del", "elif", "else", "except", "exec", "finally", "for", "from", "global", "if", "import", "in", "is",
        "lambda", "match", "nonlocal", "not", "or", "pass", "print", "raise", "return", "try", "type", "while", "with",
        "yield",

        "int", "float", "long", "complex", "hex", "abs", "all", "any", "apply", "basestring", "bin", "bool", "buffer",
        "bytearray", "callable", "chr", "classmethod", "cmp", "coerce", "compile", "delattr", "dict", "dir", "divmod",
        "enumerate", "eval", "execfile", "file", "filter", "format", "frozenset", "getattr", "globals", "hasattr",
        "hash", "help", "id", "input", "intern", "isinstance", "issubclass", "iter", "len", "locals", "list", "map",
        "max", "memoryview", "min", "next", "object", "oct", "open", "ord", "pow", "property", "reversed", "range",
        "raw_input", "reduce", "reload", "repr", "round", "self", "set", "setattr", "slice", "sorted", "staticmethod",
        "str", "sum", "super", "tuple", "unichr", "unicode", "vars", "xrange", "zip",

        "__dict__", "__methods__", "__members__", "__class__", "__bases__", "__name__", "__mro__", "__subclasses__",
        "__init__", "__import__",
    ],

    brackets: [
        { open: "{", close: "}", token: "delimiter.curly" },
        { open: "[", close: "]", token: "delimiter.bracket" },
        { open: "(", close: ")", token: "delimiter.parenthesis" },
    ],

    tokenizer: {
        root: [{ include: "@expr" }, [/[,:;]/, "delimiter"], [/[{}[\]()]/, "@brackets"]],

        expr: [
            { include: "@whitespace" },
            { include: "@numbers" },
            { include: "@strings" },
            [/@[a-zA-Z_]\w*/, "tag"],
            [/[a-zA-Z_]\w*/, { cases: { "@keywords": "keyword", "@default": "identifier" } }],
        ],

        whitespace: [
            [/\s+/, "white"],
            [/#.*$/, "comment"],
        ],

        numbers: [
            [/0[xX][\da-fA-F_]+/, "number.hex"],
            [/0[bB][01_]+/, "number.binary"],
            [/0[oO][0-7_]+/, "number.octal"],
            [/(?:\d[\d_]*)?\.\d[\d_]*(?:[eE][+-]?\d+)?[jJ]?/, "number.float"],
            [/\d[\d_]*\.?(?:[eE][+-]?\d+)?[jJ]?/, "number"],
        ],

        // Triple quotes must be tried before single quotes, and f-prefixes before plain prefixes.
        strings: [
            [prefixed(FStringPrefix, '"""'), "string.escape", "@fTripleDblString"],
            [prefixed(FStringPrefix, "'''"), "string.escape", "@fTripleSglString"],
            [prefixed(FStringPrefix, '"'), "string.escape", "@fDblString"],
            [prefixed(FStringPrefix, "'"), "string.escape", "@fSglString"],
            [prefixed(PlainStringPrefix, '"""'), "string", "@tripleDblString"],
            [prefixed(PlainStringPrefix, "'''"), "string", "@tripleSglString"],
            [prefixed(PlainStringPrefix, '"'), "string.escape", "@dblString"],
            [prefixed(PlainStringPrefix, "'"), "string.escape", "@sglString"],
        ],

        // A triple-quoted string spans lines, so no rule here may leave the state at end of line.
        tripleDblString: [
            [/[^"\\]+/, "string"],
            [/\\./, "string"],
            [/"""/, "string", "@pop"],
            [/"/, "string"],
            [/\\$/, "string"],
        ],
        tripleSglString: [
            [/[^'\\]+/, "string"],
            [/\\./, "string"],
            [/'''/, "string", "@pop"],
            [/'/, "string"],
            [/\\$/, "string"],
        ],

        // A single-quoted string ends at its quote, or at end of line when unterminated.
        dblString: [
            [/[^"\\]+$/, "string", "@pop"],
            [/[^"\\]+/, "string"],
            [/\\./, "string"],
            [/"/, "string.escape", "@pop"],
            [/\\$/, "string"],
        ],
        sglString: [
            [/[^'\\]+$/, "string", "@pop"],
            [/[^'\\]+/, "string"],
            [/\\./, "string"],
            [/'/, "string.escape", "@pop"],
            [/\\$/, "string"],
        ],

        fTripleDblString: [
            [/\{\{|\}\}/, "string"],
            [/\{/, "string.escape", "@fExpr"],
            [/[^"\\{}]+/, "string"],
            [/\\./, "string"],
            [/"""/, "string.escape", "@pop"],
            [/["}]/, "string"],
            [/\\$/, "string"],
        ],
        fTripleSglString: [
            [/\{\{|\}\}/, "string"],
            [/\{/, "string.escape", "@fExpr"],
            [/[^'\\{}]+/, "string"],
            [/\\./, "string"],
            [/'''/, "string.escape", "@pop"],
            [/['}]/, "string"],
            [/\\$/, "string"],
        ],
        fDblString: [
            [/\{\{|\}\}/, "string"],
            [/\{/, "string.escape", "@fExpr"],
            [/[^"\\{}]+$/, "string", "@pop"],
            [/[^"\\{}]+/, "string"],
            [/\\./, "string"],
            [/"/, "string.escape", "@pop"],
            [/\}/, "string"],
            [/\\$/, "string"],
        ],
        fSglString: [
            [/\{\{|\}\}/, "string"],
            [/\{/, "string.escape", "@fExpr"],
            [/[^'\\{}]+$/, "string", "@pop"],
            [/[^'\\{}]+/, "string"],
            [/\\./, "string"],
            [/'/, "string.escape", "@pop"],
            [/\}/, "string"],
            [/\\$/, "string"],
        ],

        // The expression of a replacement field. PEP 701 (Python 3.12) allows any expression here,
        // including strings that reuse the enclosing quote, so strings push their own states.
        fExpr: [
            [/\}/, "string.escape", "@pop"],
            [/![ars](?=\s*[:}])/, "string"],
            // a top-level colon starts the format spec; colons inside brackets belong to the expression
            [/:/, { token: "string", switchTo: "@fSpec" }],
            [/[([{]/, "@brackets", "@fNested"],
            { include: "@expr" },
        ],
        fNested: [
            [/[)\]}]/, "@brackets", "@pop"],
            [/[([{]/, "@brackets", "@fNested"],
            [/[,:;]/, "delimiter"],
            { include: "@expr" },
        ],
        fSpec: [
            [/\{/, "string.escape", "@fExpr"],
            [/\}/, "string.escape", "@pop"],
            [/[^{}]+/, "string"],
        ],
    },
};
