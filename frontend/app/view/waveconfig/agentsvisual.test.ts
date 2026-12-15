// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";
import { effectiveEnabled, formatEnv, parseEnv } from "./agentsvisual";

describe("agent environment editor", () => {
    it("parses KEY=VALUE lines, keeping later = in the value and dropping malformed lines", () => {
        const text =
            "HTTPS_PROXY=http://proxy:8080\n  NO_PROXY = localhost,127.0.0.1 \nTOKEN=a=b=c\nnot a pair\n=novalue\n\n";
        expect(parseEnv(text)).toEqual({
            HTTPS_PROXY: "http://proxy:8080",
            NO_PROXY: "localhost,127.0.0.1",
            TOKEN: "a=b=c",
        });
    });

    it("round-trips through the text form", () => {
        const env = { A: "1", B: "x=y" };
        expect(parseEnv(formatEnv(env))).toEqual(env);
        expect(formatEnv(null)).toBe("");
    });
});

describe("effectiveEnabled", () => {
    const base = { "display:name": "A" };
    it("prefers an explicit setting, then the backend's verdict, then on", () => {
        expect(effectiveEnabled({ ...base, enabled: false }, { installed: true, enabled: true })).toBe(false);
        expect(effectiveEnabled({ ...base, enabled: true }, { installed: false, enabled: false })).toBe(true);
        expect(effectiveEnabled({ ...base, type: "claude" }, { installed: false, enabled: false })).toBe(false);
        expect(effectiveEnabled(base, null)).toBe(true);
    });
});
