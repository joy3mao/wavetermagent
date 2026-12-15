// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

export const AgentIconColors = {
    blue: "#60a5fa",
    green: "#34d399",
    yellow: "#fbbf24",
    purple: "#c084fc",
    rose: "#fb7185",
    cyan: "#22d3ee",
    orange: "#fb923c",
} as const;

export function getAgentIconColor(name: string): string | undefined {
    if (Object.prototype.hasOwnProperty.call(AgentIconColors, name)) {
        return AgentIconColors[name as keyof typeof AgentIconColors];
    }
    return undefined;
}
