// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

let guestFocused = false;

export function setWebviewGuestFocused(focused: boolean) {
    guestFocused = focused;
}

export function isWebviewGuestFocused(): boolean {
    return guestFocused;
}
