// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

import { beforeAll, describe, expect, it } from "vitest";
import { PythonLanguage } from "./pythonlang";

// Drives Monaco's own Monarch compiler and lexer, which need no DOM. The deep module paths are
// loaded through variables because Monaco ships no type declarations for them.
const MonarchCompilePath = "monaco-editor/esm/vs/editor/standalone/common/monarch/monarchCompile.js";
const MonarchLexerPath = "monaco-editor/esm/vs/editor/standalone/common/monarch/monarchLexer.js";

type Tok = { text: string; type: string };

let makeTokenizer: (languageId: string, language: any) => any;

const StubServices = {
    languageService: { languageIdCodec: null, isRegisteredLanguageId: () => false },
    themeService: {},
    configurationService: {
        getValue: () => 20000,
        onDidChangeConfiguration: () => ({ dispose() {} }),
    },
};

function tokenize(source: string, language: any = PythonLanguage): Tok[] {
    const tokenizer = makeTokenizer("python", language);
    let state = tokenizer.getInitialState();
    const out: Tok[] = [];
    for (const line of source.split("\n")) {
        const result = tokenizer.tokenize(line, true, state);
        state = result.endState;
        result.tokens.forEach((tok: any, idx: number) => {
            const end = idx + 1 < result.tokens.length ? result.tokens[idx + 1].offset : line.length;
            const text = line.slice(tok.offset, end);
            if (text.trim() !== "") {
                out.push({ text, type: tok.type });
            }
        });
    }
    return out;
}

function typeOf(tokens: Tok[], text: string): string {
    const tok = tokens.find((t) => t.text.includes(text));
    return tok?.type;
}

const MultiLineFString = ['q = f"""', "SELECT 1", "FROM {table}", '"""', "x = 1", 'doc = """xxx"""', "y = 2"].join(
    "\n"
);

describe("python tokenizer", () => {
    beforeAll(async () => {
        const { compile } = await import(/* @vite-ignore */ MonarchCompilePath);
        const { MonarchTokenizer } = await import(/* @vite-ignore */ MonarchLexerPath);
        makeTokenizer = (languageId, language) =>
            new MonarchTokenizer(
                StubServices.languageService,
                StubServices.themeService,
                languageId,
                compile(languageId, language),
                StubServices.configurationService
            );
    });

    it("keeps triple-quote pairing after a multi-line f-string", () => {
        const tokens = tokenize(MultiLineFString);
        expect(typeOf(tokens, "SELECT 1")).toBe("string.python");
        expect(typeOf(tokens, "table")).toBe("identifier.python");
        expect(tokens.find((t) => t.text === "x").type).toBe("identifier.python");
        expect(typeOf(tokens, "xxx")).toBe("string.python");
        expect(tokens.find((t) => t.text === "y").type).toBe("identifier.python");
    });

    it("handles a plain docstring spanning lines", () => {
        const tokens = tokenize(["def f():", '    """doc "quoted"', "    more", '    """', "    return 1"].join("\n"));
        expect(typeOf(tokens, "more")).toBe("string.python");
        expect(typeOf(tokens, "return")).toBe("keyword.python");
    });

    it("handles PEP 701 quote reuse and nested f-strings", () => {
        const tokens = tokenize(['a = f"{d["key"]} {f"{n:>{w}}"}"', "b = 1"].join("\n"));
        expect(typeOf(tokens, "key")).toBe("string.python");
        expect(tokens.find((t) => t.text === "d").type).toBe("identifier.python");
        expect(tokens.find((t) => t.text === "w").type).toBe("identifier.python");
        expect(tokens.find((t) => t.text === "b").type).toBe("identifier.python");
    });

    it("handles prefixes and quotes inside triple f-strings", () => {
        const tokens = tokenize(['s = rb"""raw "x" bytes"""', 't = F"""say "hi" {name!r}"""', "z = 3"].join("\n"));
        expect(typeOf(tokens, "raw")).toBe("string.python");
        expect(tokens.find((t) => t.text === "name").type).toBe("identifier.python");
        expect(tokens.find((t) => t.text === "z").type).toBe("identifier.python");
    });

    it("ends an unterminated single-line string at end of line", () => {
        const tokens = tokenize(['a = "oops', "b = 2"].join("\n"));
        expect(tokens.find((t) => t.text === "b").type).toBe("identifier.python");
    });
});
