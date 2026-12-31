// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 读取 Web 区块模型及浏览器会话名称。
// [OUTPUT]: 提供嵌入式 WebView 和导航操作。
// [POS]: 地址栏识别输入法确认键。裸域名先尝试 HTTP。浏览器标签共享所属 Wave 标签页的网络配置和会话。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { renderHeaderElements } from "@/app/block/blockutil";
import { BlockNodeModel } from "@/app/block/blocktypes";
import { Search, useSearch } from "@/app/element/search";
import { globalStore } from "@/app/store/jotaiStore";
import { getSimpleControlShiftAtom, uxCloseBlock } from "@/app/store/keymodel";
import type { TabModel } from "@/app/store/tab-model";
import { makeORef } from "@/app/store/wos";
import { TabRpcClient } from "@/app/store/wshrpcutil";
import {
    BlockHeaderSuggestionControl,
    SuggestionControlNoData,
    SuggestionControlNoResults,
} from "@/app/suggestion/suggestion";
import { MockBoundary } from "@/app/waveenv/mockboundary";
import { useWaveEnv } from "@/app/waveenv/waveenv";
import { adaptFromReactOrNativeKeyEvent, checkKeyPressed } from "@/util/keyutil";
import { fireAndForget, useAtomValueSafe } from "@/util/util";
import { uiText } from "@/util/ui-language";
import { browserPartition, type BrowserSettings } from "@/util/webpartition";
import clsx from "clsx";
import type { WebviewTag } from "electron";
import { Atom, PrimitiveAtom, atom, useAtomValue, useSetAtom } from "jotai";
import { createRef, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { v7 as uuidv7 } from "uuid";
import { BrowserDevToolsDock } from "./browserdevtoolsdock";
import { BrowserSettingsContent } from "./browsersettingscontent";
import "./webview.scss";
import type { WebViewEnv } from "./webviewenv";
import { setWebviewGuestFocused } from "./webviewfocus";
import { watchWebViewZoom } from "./webviewzoom";

// User agent strings for mobile emulation
const USER_AGENT_IPHONE =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const USER_AGENT_ANDROID =
    "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.43 Mobile Safari/537.36";

let webviewPreloadUrl = null;

function getWebviewPreloadUrl(env: WebViewEnv) {
    if (webviewPreloadUrl == null) {
        webviewPreloadUrl = env.electron.getWebviewPreload();
        console.log("webviewPreloadUrl", webviewPreloadUrl);
    }
    if (webviewPreloadUrl == null) {
        return null;
    }
    return "file://" + webviewPreloadUrl;
}

export class WebViewModel implements ViewModel {
    readonly devToolsTabs = atom<Record<string, number>>({});
    private pendingHttpsFallback = new WeakMap<WebviewTag, { httpUrl: string }>();
    viewType: string;
    blockId: string;
    tabModel: TabModel;
    noPadding?: Atom<boolean>;
    blockAtom: Atom<Block>;
    viewIcon: Atom<string | IconButtonDecl>;
    viewName: Atom<string>;
    viewText: Atom<HeaderElem[]>;
    navigation: Atom<HeaderElem[]>;
    browserSettingsOpen = atom(false);
    guests = new Map<string, WebviewTag>();
    tabBarHost = atom(null) as PrimitiveAtom<HTMLDivElement | null>;
    setTabBarHost = (host: HTMLDivElement | null) => { globalStore.set(this.tabBarHost, host); };
    hideViewName: Atom<boolean>;
    url: PrimitiveAtom<string>;
    homepageUrl: Atom<string>;
    urlInputFocused: PrimitiveAtom<boolean>;
    isLoading: PrimitiveAtom<boolean>;
    urlWrapperClassName: PrimitiveAtom<string>;
    refreshIcon: PrimitiveAtom<string>;
    webviewRef: React.RefObject<WebviewTag>;
    urlInputRef: React.RefObject<HTMLInputElement>;
    nodeModel: BlockNodeModel;
    endIconButtons?: Atom<IconButtonDecl[]>;
    mediaPlaying: PrimitiveAtom<boolean>;
    mediaMuted: PrimitiveAtom<boolean>;
    modifyExternalUrl?: (url: string) => string;
    domReady: PrimitiveAtom<boolean>;
    hideNav: Atom<boolean>;
    searchAtoms?: SearchAtoms;
    typeaheadOpen: PrimitiveAtom<boolean>;
    partitionOverride: PrimitiveAtom<string> | null;
    userAgentType: Atom<string>;
    env: WebViewEnv;
    ctrlShiftUnsubFn: (() => void) | null = null;

    constructor({ blockId, nodeModel, tabModel, waveEnv }: ViewModelInitType) {
        this.nodeModel = nodeModel;
        this.tabModel = tabModel;
        this.viewType = "web";
        this.blockId = blockId;
        this.env = waveEnv;
        this.noPadding = atom(true);
        this.blockAtom = this.env.wos.getWaveObjectAtom<Block>(`block:${blockId}`);
        this.url = atom();
        const defaultUrlAtom = this.env.getSettingsKeyAtom("web:defaulturl");
        this.homepageUrl = atom((get) => {
            const defaultUrl = get(defaultUrlAtom);
            const pinnedUrl = get(this.blockAtom)?.meta?.pinnedurl;
            return this.viewType === "web" ? pinnedUrl?.trim() || defaultUrl?.trim() || "about:blank" : pinnedUrl ?? defaultUrl;
        });
        this.urlWrapperClassName = atom("");
        this.urlInputFocused = atom(false);
        this.isLoading = atom(false);
        this.refreshIcon = atom("rotate-right");
        this.viewIcon = atom("globe");
        const languageAtom = this.env.getSettingsKeyAtom("app:uilanguage");
        this.viewName = atom((get) => this.viewType === "web" ? uiText(get(languageAtom))("Browser") : "Web");
        this.hideViewName = atom((get) => this.viewType !== "web");
        this.urlInputRef = createRef<HTMLInputElement>();
        this.webviewRef = createRef<WebviewTag>();
        this.domReady = atom(false);
        this.hideNav = this.env.getBlockMetaKeyAtom(blockId, "web:hidenav");
        this.typeaheadOpen = atom(false);
        this.partitionOverride = null;
        this.userAgentType = this.env.getBlockMetaKeyAtom(blockId, "web:useragenttype");

        this.mediaPlaying = atom(false);
        this.mediaMuted = atom(false);

        this.viewText = atom((get) => this.viewType === "web"
            ? [{ elemtype: "div", children: [], ref: this.setTabBarHost, className: "wave-browser-tab-host" }]
            : get(this.navigation));
        this.navigation = atom((get) => {
            const homepageUrl = get(this.homepageUrl);
            const metaUrl = get(this.blockAtom)?.meta?.url;
            const currUrl = get(this.url);
            const urlWrapperClassName = get(this.urlWrapperClassName);
            const refreshIcon = get(this.refreshIcon);
            const mediaPlaying = get(this.mediaPlaying);
            const mediaMuted = get(this.mediaMuted);
            const url = currUrl ?? metaUrl ?? homepageUrl ?? "";
            const rtn: HeaderElem[] = [];
            if (get(this.hideNav)) {
                return rtn;
            }

            rtn.push({
                elemtype: "iconbutton",
                icon: "chevron-left",
                click: this.handleBack.bind(this),
                disabled: this.shouldDisableBackButton(),
            });
            rtn.push({
                elemtype: "iconbutton",
                icon: "chevron-right",
                click: this.handleForward.bind(this),
                disabled: this.shouldDisableForwardButton(),
            });
            rtn.push({
                elemtype: "iconbutton",
                icon: "house",
                click: this.handleHome.bind(this),
                disabled: this.shouldDisableHomeButton(),
            });
            const divChildren: HeaderElem[] = [];
            divChildren.push({
                elemtype: "input",
                value: this.viewType === "web" && url === "about:blank" ? "" : url,
                placeholder: this.viewType === "web" ? uiText(get(languageAtom))("Enter an HTTP(S) address") : undefined,
                ref: this.urlInputRef,
                className: "url-input",
                onChange: this.handleUrlChange.bind(this),
                onKeyDown: this.handleKeyDown.bind(this),
                onFocus: this.handleFocus.bind(this),
                onBlur: this.handleBlur.bind(this),
            });
            if (mediaPlaying) {
                divChildren.push({
                    elemtype: "iconbutton",
                    icon: mediaMuted ? "volume-slash" : "volume",
                    click: this.handleMuteChange.bind(this),
                });
            }
            divChildren.push({
                elemtype: "iconbutton",
                icon: refreshIcon,
                click: this.handleRefresh.bind(this),
            });
            rtn.push({
                elemtype: "div",
                className: clsx("block-frame-div-url", urlWrapperClassName),
                onMouseOver: this.handleUrlWrapperMouseOver.bind(this),
                onMouseOut: this.handleUrlWrapperMouseOut.bind(this),
                children: divChildren,
            });
            return rtn;
        });

        this.endIconButtons = atom((get) => {
            if (get(this.hideNav)) {
                return null;
            }
            const url = get(this.url);
            const userAgentType = get(this.userAgentType);
            const buttons: IconButtonDecl[] = [];

            // Add mobile indicator icon if using mobile user agent
            if (userAgentType === "mobile:iphone" || userAgentType === "mobile:android") {
                const mobileIcon = userAgentType === "mobile:iphone" ? "mobile-screen" : "mobile-screen-button";
                const mobileTitle =
                    userAgentType === "mobile:iphone" ? "Mobile User Agent: iPhone" : "Mobile User Agent: Android";
                buttons.push({
                    elemtype: "iconbutton",
                    icon: mobileIcon,
                    title: mobileTitle,
                    noAction: true,
                });
            }

            buttons.push({
                elemtype: "iconbutton",
                icon: "arrow-up-right-from-square",
                title: uiText(get(languageAtom))("Open in External Browser"),
                click: () => {
                    console.log("open external", url);
                    if (url != null && url != "") {
                        const externalUrl = this.modifyExternalUrl?.(url) ?? url;
                        return this.env.electron.openExternal(externalUrl);
                    }
                },
            });

            return buttons;
        });
    }

    dispose() {
        this.ctrlShiftUnsubFn?.();
        this.ctrlShiftUnsubFn = null;
    }

    get viewComponent(): ViewComponent {
        return WebView;
    }

    /**
     * Whether the back button in the header should be disabled.
     * @returns True if the WebView cannot go back or if the WebView call fails. False otherwise.
     */
    shouldDisableBackButton() {
        try {
            return !this.webviewRef.current?.canGoBack();
        } catch (_) {}
        return true;
    }

    /**
     * Whether the forward button in the header should be disabled.
     * @returns True if the WebView cannot go forward or if the WebView call fails. False otherwise.
     */
    shouldDisableForwardButton() {
        try {
            return !this.webviewRef.current?.canGoForward();
        } catch (_) {}
        return true;
    }

    /**
     * Whether the home button in the header should be disabled.
     * @returns True if the current url is the pinned url or the pinned url is not set. False otherwise.
     */
    shouldDisableHomeButton() {
        try {
            const homepageUrl = globalStore.get(this.homepageUrl);
            return !homepageUrl || this.getUrl() === homepageUrl;
        } catch (_) {}
        return true;
    }

    handleHome(e?: React.MouseEvent<HTMLDivElement, MouseEvent>) {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }
        this.loadUrl(globalStore.get(this.homepageUrl), "home");
    }

    setMediaPlaying(isPlaying: boolean) {
        globalStore.set(this.mediaPlaying, isPlaying);
    }

    handleMuteChange(e: React.ChangeEvent<HTMLInputElement>) {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }
        try {
            const newMutedVal = !this.webviewRef.current?.isAudioMuted();
            globalStore.set(this.mediaMuted, newMutedVal);
            this.webviewRef.current?.setAudioMuted(newMutedVal);
        } catch (e) {
            console.error("Failed to change mute value", e);
        }
    }

    setTypeaheadOpen(open: boolean) {
        globalStore.set(this.typeaheadOpen, open);
    }

    async fetchBookmarkSuggestions(
        query: string,
        reqContext: SuggestionRequestContext
    ): Promise<FetchSuggestionsResponse> {
        const result = await this.env.rpc.FetchSuggestionsCommand(TabRpcClient, {
            suggestiontype: "bookmark",
            query,
            widgetid: reqContext.widgetid,
            reqnum: reqContext.reqnum,
        });
        return result;
    }

    handleUrlWrapperMouseOver(e: React.MouseEvent<HTMLDivElement, MouseEvent>) {
        const urlInputFocused = globalStore.get(this.urlInputFocused);
        if (e.type === "mouseover" && !urlInputFocused) {
            globalStore.set(this.urlWrapperClassName, "hovered");
        }
    }

    handleUrlWrapperMouseOut(e: React.MouseEvent<HTMLDivElement, MouseEvent>) {
        const urlInputFocused = globalStore.get(this.urlInputFocused);
        if (e.type === "mouseout" && !urlInputFocused) {
            globalStore.set(this.urlWrapperClassName, "");
        }
    }

    handleBack(e?: React.MouseEvent<HTMLDivElement, MouseEvent>) {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }
        this.webviewRef.current?.goBack();
    }

    handleForward(e?: React.MouseEvent<HTMLDivElement, MouseEvent>) {
        if (e) {
            e.preventDefault();
            e.stopPropagation();
        }
        this.webviewRef.current?.goForward();
    }

    handleRefresh(e: React.MouseEvent<HTMLDivElement, MouseEvent>) {
        e.preventDefault();
        e.stopPropagation();
        try {
            if (this.webviewRef.current) {
                if (globalStore.get(this.isLoading)) {
                    this.webviewRef.current.stop();
                } else {
                    this.webviewRef.current.reload();
                }
            }
        } catch (e) {
            console.warn("handleRefresh catch", e);
        }
    }

    handleUrlChange(event: React.ChangeEvent<HTMLInputElement>) {
        globalStore.set(this.url, event.target.value);
    }

    handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
        // 输入法用回车确认候选词，部分 Chromium 事件只报告键码 229。
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        const waveEvent = adaptFromReactOrNativeKeyEvent(event);
        if (checkKeyPressed(waveEvent, "Enter")) {
            this.loadUrl(event.currentTarget.value, "enter");
            this.urlInputRef.current?.blur();
            return;
        }
        if (checkKeyPressed(waveEvent, "Escape")) {
            this.webviewRef.current?.focus();
        }
    }

    handleFocus(event: React.FocusEvent<HTMLInputElement>) {
        globalStore.set(this.urlWrapperClassName, "focused");
        globalStore.set(this.urlInputFocused, true);
        this.urlInputRef.current.focus();
        event.target.select();
    }

    handleBlur(event: React.FocusEvent<HTMLInputElement>) {
        globalStore.set(this.urlWrapperClassName, "");
        globalStore.set(this.urlInputFocused, false);
    }

    /**
     * Update the URL in the state when a navigation event has occurred.
     * @param url The URL that has been navigated to.
     */
    handleNavigate(url: string, tabKey = "url") {
        fireAndForget(() =>
            this.env.rpc.SetMetaCommand(TabRpcClient, {
                oref: makeORef("block", this.blockId),
                meta: { [tabKey]: url },
            })
        );
        globalStore.set(this.url, url);
        if (this.searchAtoms) {
            globalStore.set(this.searchAtoms.isOpen, false);
        }
    }

    ensureUrlScheme(url: string, searchTemplate?: string) {
        if (url == null) {
            url = "";
        }

        if (/^(https?|file|blob):/i.test(url) || /^about:blank(?:[?#].*)?$/i.test(url)) {
            // If the URL starts with http: or https:, return it as is
            return url;
        }

        // Check if the URL looks like a local URL
        const host = url.split(/[/?#]/, 1)[0];
        const isLocal = /^(localhost|(\d{1,3}\.){3}\d{1,3})(:\d+)?$/i.test(host);

        if (isLocal) {
            // If it is a local URL, ensure it has http:// scheme
            return `http://${url}`;
        }

        // Check if the URL looks like a domain
        const isDomain = this.isBareDomain(url);

        if (isDomain) {
            // If it looks like a domain, ensure it has https:// scheme
            return `https://${url}`;
        }

        // Otherwise, treat it as a search query
        if (searchTemplate === undefined) return "about:blank";
        if (searchTemplate == null) {
            return `https://www.google.com/search?q=${encodeURIComponent(url)}`;
        }
        return searchTemplate.replace("{query}", encodeURIComponent(url));
    }

    private isBareDomain(url: string) {
        return /^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?$/i.test(url.split(/[/?#]/, 1)[0]);
    }

    willRetryAddressLoad(webview: WebviewTag, event: Electron.DidFailLoadEvent): boolean {
        const httpUrl = this.pendingHttpsFallback.get(webview)?.httpUrl;
        if (!httpUrl || !event.isMainFrame ||
            !["ERR_CONNECTION_REFUSED", "ERR_CONNECTION_TIMED_OUT", "ERR_TIMED_OUT", "ERR_CONNECTION_RESET", "ERR_EMPTY_RESPONSE"].includes(event.errorDescription)) {
            return false;
        }
        // 仅重试用户输入的地址。重定向后的地址及证书错误按原样报告。
        return URL.canParse(event.validatedURL) && new URL(event.validatedURL).href.split("#")[0] === httpUrl;
    }

    loadUrl(newUrl: string, reason: string) {
        if (this.webviewRef.current) fireAndForget(() => this.loadUrlPromise(newUrl, reason));
    }

    async loadUrlPromise(newUrl: string, reason: string): Promise<void> {
        const webview = this.webviewRef.current;
        if (!webview) throw new Error("WebView ref not available");
        if (reason === "enter") newUrl = newUrl?.trim() ?? "";
        const isBareAddress = reason === "enter" && this.isBareDomain(newUrl);
        const defaultSearchAtom = this.env.getSettingsKeyAtom("web:defaultsearch");
        const searchTemplate = globalStore.get(defaultSearchAtom);
        const nextUrl = isBareAddress ? "http://" + newUrl :
            this.ensureUrlScheme(newUrl, reason === "enter" ? searchTemplate ?? null : undefined);
        this.pendingHttpsFallback.delete(webview);
        if (newUrl != nextUrl) {
            globalStore.set(this.url, nextUrl);
        }
        if (webview.getURL() === nextUrl) return;
        if (!isBareAddress || !URL.canParse(nextUrl)) {
            return webview.loadURL(nextUrl);
        }

        const fallback = { httpUrl: new URL(nextUrl).href.split("#")[0] };
        this.pendingHttpsFallback.set(webview, fallback);
        let retry = false;
        const onFailure = (event: Electron.DidFailLoadEvent) => {
            retry ||= this.pendingHttpsFallback.get(webview) === fallback && this.willRetryAddressLoad(webview, event);
        };
        webview.addEventListener("did-fail-load", onFailure);
        try {
            await webview.loadURL(nextUrl);
            return;
        } catch (error) {
            if (!retry || this.pendingHttpsFallback.get(webview) !== fallback) throw error;
        } finally {
            webview.removeEventListener("did-fail-load", onFailure);
            if (this.pendingHttpsFallback.get(webview) === fallback) this.pendingHttpsFallback.delete(webview);
        }
        const httpsUrl = "https://" + newUrl;
        if (this.webviewRef.current === webview) globalStore.set(this.url, httpsUrl);
        await webview.loadURL(httpsUrl);
    }

    /**
     * Get the current URL from the state.
     * @returns The URL from the state.
     */
    getUrl() {
        return globalStore.get(this.url);
    }

    setRefreshIcon(refreshIcon: string) {
        globalStore.set(this.refreshIcon, refreshIcon);
    }

    setIsLoading(isLoading: boolean) {
        globalStore.set(this.isLoading, isLoading);
    }

    giveFocus(): boolean {
        console.log("webview giveFocus");
        if (this.searchAtoms && globalStore.get(this.searchAtoms.isOpen)) {
            console.log("search is open, not giving focus");
            return true;
        }
        const ctrlShiftState = globalStore.get(getSimpleControlShiftAtom());
        if (ctrlShiftState && !this.ctrlShiftUnsubFn) {
            // this is really weird, we don't get keyup events from webview
            this.ctrlShiftUnsubFn = globalStore.sub(getSimpleControlShiftAtom(), () => {
                const state = globalStore.get(getSimpleControlShiftAtom());
                if (!state) {
                    this.ctrlShiftUnsubFn?.();
                    this.ctrlShiftUnsubFn = null;
                    const isStillFocused = globalStore.get(this.nodeModel.isFocused);
                    if (isStillFocused) {
                        this.webviewRef.current?.focus();
                    }
                }
            });
        }
        if (ctrlShiftState) {
            return false;
        }
        setWebviewGuestFocused(true);
        this.webviewRef.current?.focus();
        return true;
    }

    copyUrlToClipboard() {
        const url = this.getUrl();
        if (url != null && url != "") {
            fireAndForget(() => navigator.clipboard.writeText(url));
        }
    }

    clearHistory() {
        for (const guest of this.guests.values()) {
            try {
                guest.clearHistory();
            } catch (error) {
                console.error("Failed to clear browser tab history", error);
            }
        }
    }

    async clearCookiesAndStorage() {
        try {
            const webContentsId = this.webviewRef.current?.getWebContentsId();
            if (webContentsId) {
                await this.env.electron.clearWebviewStorage(webContentsId);
            }
        } catch (e) {
            console.error("Failed to clear cookies and storage", e);
        }
    }

    keyDownHandler(e: WaveKeyboardEvent): boolean {
        if (checkKeyPressed(e, "Cmd:l")) {
            this.urlInputRef?.current?.focus();
            this.urlInputRef?.current?.select();
            return true;
        }
        if (checkKeyPressed(e, "Cmd:r")) {
            this.webviewRef.current?.reload();
            return true;
        }
        if (checkKeyPressed(e, "Cmd:ArrowLeft")) {
            this.handleBack(null);
            return true;
        }
        if (checkKeyPressed(e, "Cmd:ArrowRight")) {
            this.handleForward(null);
            return true;
        }
        if (checkKeyPressed(e, "Cmd:o")) {
            const curVal = globalStore.get(this.typeaheadOpen);
            globalStore.set(this.typeaheadOpen, !curVal);
            return true;
        }
        return false;
    }

    setZoomFactor(factor: number | null) {
        // null is ok (will reset to default)
        if (factor != null && factor < 0.1) {
            factor = 0.1;
        }
        if (factor != null && factor > 5) {
            factor = 5;
        }
        if (this.viewType !== "web") {
            if (!globalStore.get(this.domReady)) return;
            this.webviewRef.current?.setZoomFactor(factor || 1);
        }
        this.env.rpc.SetMetaCommand(TabRpcClient, {
            oref: makeORef("block", this.blockId),
            meta: { "web:zoom": factor }, // allow null so we can remove the zoom factor here
        });
    }

    getSettingsMenuItems(): ContextMenuItem[] {
        const zoomSubMenu: ContextMenuItem[] = [];
        const autoZoomSupported = this.viewType === "web";
        const curZoom = autoZoomSupported
            ? (globalStore.get(this.blockAtom)?.meta?.["web:zoom"] ?? null)
            : globalStore.get(this.domReady)
              ? this.webviewRef.current?.getZoomFactor() || 1
              : 1;
        const makeZoomFactorMenuItem = (label: string, factor: number): ContextMenuItem => {
            return {
                label: label,
                type: "checkbox",
                click: () => {
                    this.setZoomFactor(factor);
                },
                checked: curZoom == factor,
            };
        };
        zoomSubMenu.push(
            autoZoomSupported
                ? {
                      label: "Fit to Width",
                      type: "checkbox",
                      checked: curZoom == null,
                      click: () => this.setZoomFactor(null),
                  }
                : { label: "Reset", click: () => this.setZoomFactor(null) }
        );
        zoomSubMenu.push(makeZoomFactorMenuItem("25%", 0.25));
        zoomSubMenu.push(makeZoomFactorMenuItem("50%", 0.5));
        zoomSubMenu.push(makeZoomFactorMenuItem("70%", 0.7));
        zoomSubMenu.push(makeZoomFactorMenuItem("80%", 0.8));
        zoomSubMenu.push(makeZoomFactorMenuItem("90%", 0.9));
        zoomSubMenu.push(makeZoomFactorMenuItem("100%", 1));
        zoomSubMenu.push(makeZoomFactorMenuItem("110%", 1.1));
        zoomSubMenu.push(makeZoomFactorMenuItem("120%", 1.2));
        zoomSubMenu.push(makeZoomFactorMenuItem("130%", 1.3));
        zoomSubMenu.push(makeZoomFactorMenuItem("150%", 1.5));
        zoomSubMenu.push(makeZoomFactorMenuItem("175%", 1.75));
        zoomSubMenu.push(makeZoomFactorMenuItem("200%", 2));

        // User Agent Type submenu
        const curUserAgentType = globalStore.get(this.userAgentType) || "default";
        const userAgentSubMenu: ContextMenuItem[] = [
            {
                label: "Default",
                type: "checkbox",
                click: () => {
                    fireAndForget(() => {
                        return this.env.rpc.SetMetaCommand(TabRpcClient, {
                            oref: makeORef("block", this.blockId),
                            meta: { "web:useragenttype": null },
                        });
                    });
                },
                checked: curUserAgentType === "default" || curUserAgentType === "",
            },
            {
                label: "Mobile: iPhone",
                type: "checkbox",
                click: () => {
                    fireAndForget(() => {
                        return this.env.rpc.SetMetaCommand(TabRpcClient, {
                            oref: makeORef("block", this.blockId),
                            meta: { "web:useragenttype": "mobile:iphone" },
                        });
                    });
                },
                checked: curUserAgentType === "mobile:iphone",
            },
            {
                label: "Mobile: Android",
                type: "checkbox",
                click: () => {
                    fireAndForget(() => {
                        return this.env.rpc.SetMetaCommand(TabRpcClient, {
                            oref: makeORef("block", this.blockId),
                            meta: { "web:useragenttype": "mobile:android" },
                        });
                    });
                },
                checked: curUserAgentType === "mobile:android",
            },
        ];

        const isNavHidden = globalStore.get(this.hideNav);
        const devToolsGuest = globalStore.get(this.domReady) ? this.webviewRef.current : null;
        const devToolsTab = devToolsGuest?.dataset.browserTab;
        const devToolsOpen = devToolsTab ? globalStore.get(this.devToolsTabs)[devToolsTab] != null : devToolsGuest?.isDevToolsOpened();
        return [
            ...(this.viewType === "web" ? [
                {
                    label: "CDP and Proxy Settings",
                    click: () => globalStore.set(this.browserSettingsOpen, true),
                },
                { type: "separator" as const },
            ] : []),
            {
                label: "Copy URL to Clipboard",
                click: () => this.copyUrlToClipboard(),
            },
            {
                type: "separator",
            },
            {
                label: "User Agent Type",
                submenu: userAgentSubMenu,
            },
            {
                type: "separator",
            },
            {
                label: isNavHidden ? "Un-Hide Navigation" : "Hide Navigation",
                click: () =>
                    fireAndForget(() => {
                        return this.env.rpc.SetMetaCommand(TabRpcClient, {
                            oref: makeORef("block", this.blockId),
                            meta: { "web:hidenav": !isNavHidden },
                        });
                    }),
            },
            {
                label: "Set Zoom Factor",
                submenu: zoomSubMenu,
            },
            {
                label: devToolsOpen ? "Close DevTools" : "Open DevTools",
                enabled: devToolsGuest != null,
                click: () => {
                    if (!devToolsGuest?.isConnected) return;
                    if (devToolsTab) {
                        const id = devToolsGuest.getWebContentsId();
                        fireAndForget(() => this.env.electron.setBrowserDevToolsOpen(id, !devToolsOpen));
                    } else if (devToolsOpen) {
                        devToolsGuest.closeDevTools();
                    } else {
                        devToolsGuest.openDevTools();
                    }
                },
            },
            {
                type: "separator",
            },
            {
                label: "Clear History",
                click: () => this.clearHistory(),
            },
            ...(this.viewType === "web" ? [
                {
                    label: "Clear Cookies and Storage",
                    click: () => fireAndForget(() => this.clearCookiesAndStorage()),
                },
            ] : []),
        ];
    }
}

const BookmarkTypeahead = memo(
    ({ model, blockRef }: { model: WebViewModel; blockRef: React.RefObject<HTMLDivElement> }) => {
        const env = useWaveEnv<WebViewEnv>();
        const openBookmarksJson = () => {
            fireAndForget(async () => {
                const path = `${env.electron.getConfigDir()}/presets/bookmarks.json`;
                const blockDef: BlockDef = {
                    meta: {
                        view: "preview",
                        file: path,
                    },
                };
                await env.createBlock(blockDef, false, true);
                model.setTypeaheadOpen(false);
            });
        };
        return (
            <BlockHeaderSuggestionControl
                blockRef={blockRef}
                openAtom={model.typeaheadOpen}
                onClose={() => model.setTypeaheadOpen(false)}
                onSelect={(suggestion) => {
                    if (suggestion == null || suggestion.type != "url") {
                        return true;
                    }
                    model.loadUrl(suggestion["url:url"], "bookmark-typeahead");
                    return true;
                }}
                fetchSuggestions={model.fetchBookmarkSuggestions}
                placeholderText="Open Bookmark..."
            >
                <SuggestionControlNoData>
                    <div className="text-center">
                        <p className="text-lg font-bold text-gray-100">No Bookmarks Configured</p>
                        <p className="text-sm text-gray-400 mt-1">
                            Edit your <code className="font-mono">bookmarks.json</code> file to configure bookmarks.
                        </p>
                        <button
                            onClick={openBookmarksJson}
                            className="mt-3 px-4 py-2 text-sm font-medium text-black bg-accent hover:bg-accenthover rounded-lg cursor-pointer"
                        >
                            Open bookmarks.json
                        </button>
                    </div>
                </SuggestionControlNoData>

                <SuggestionControlNoResults>
                    <div className="text-center">
                        <p className="text-sm text-gray-400">No matching bookmarks</p>
                        <button
                            onClick={openBookmarksJson}
                            className="mt-3 px-4 py-2 text-sm font-medium text-black bg-accent hover:bg-accenthover rounded-lg cursor-pointer"
                        >
                            Edit bookmarks.json
                        </button>
                    </div>
                </SuggestionControlNoResults>
            </BlockHeaderSuggestionControl>
        );
    }
);

interface WebViewProps {
    blockId: string;
    model: WebViewModel;
    onFailLoad?: (url: string) => void;
    blockRef: React.RefObject<HTMLDivElement>;
    contentRef: React.RefObject<HTMLDivElement>;
    initialSrc?: string;
}

function getWebPreviewDisplayUrl(url?: string | null): string {
    return url?.trim() || "about:blank";
}

function WebViewPreviewFallback({ url }: { url?: string | null }) {
    const displayUrl = getWebPreviewDisplayUrl(url);

    return (
        <div className="flex h-full w-full items-center justify-center bg-panel">
            <div className="mx-6 flex max-w-[720px] flex-col gap-3 rounded-lg border border-dashed border-border bg-background px-6 py-5 shadow-sm">
                <div className="text-xs font-mono text-muted">preview mock · electron webview unavailable</div>
                <div className="text-sm text-foreground">web widget placeholder</div>
                <div className="rounded-md border border-border bg-panel px-3 py-2 font-mono text-xs text-foreground break-all">
                    {displayUrl}
                </div>
            </div>
        </div>
    );
}

function getBrowserTabs(meta: Record<string, unknown> | undefined, url: string, enabled: boolean) {
    const tabs = enabled
        ? Object.entries(meta ?? {})
              .filter((entry): entry is [string, string] => entry[0].startsWith("web:tab:") && typeof entry[1] === "string")
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([key, url]) => ({ key, url }))
        : [];
    if (!enabled || !meta?.["web:hide-first"] || !tabs.length) tabs.unshift({ key: "url", url });
    return tabs;
}

function browserTabLabel(url: string) {
    if (!url || url === "about:blank") return "New tab";
    try {
        const parsed = new URL(url);
        if (!parsed.hostname) return url;
        const path = parsed.pathname === "/" ? "" : parsed.pathname;
        return parsed.hostname + path;
    } catch {
        return url || "New tab";
    }
}

type BrowserGuestProps = React.ComponentPropsWithoutRef<"webview"> & {
    tabKey: string;
    trackTitle: boolean;
    register: (key: string, guest: WebviewTag | null) => void;
    updateTitle: (key: string, title: string) => void;
};

const BrowserGuest = memo(({ tabKey, trackTitle, register, updateTitle, ...props }: BrowserGuestProps) => {
    const attach = useCallback((guest: WebviewTag | null) => {
        if (!guest) return;
        register(tabKey, guest);
        const onTitle = (event: Electron.PageTitleUpdatedEvent) =>
            updateTitle(tabKey, event.explicitSet ? event.title.trim() : "");
        const onNavigate = (event: Electron.DidStartNavigationEvent) => {
            if (event.isMainFrame && !event.isInPlace) updateTitle(tabKey, "");
        };
        if (trackTitle) {
            guest.addEventListener("page-title-updated", onTitle);
            guest.addEventListener("did-start-navigation", onNavigate);
        }
        return () => {
            if (trackTitle) {
                guest.removeEventListener("page-title-updated", onTitle);
                guest.removeEventListener("did-start-navigation", onNavigate);
                updateTitle(tabKey, "");
            }
            register(tabKey, null);
        };
    }, [register, tabKey, trackTitle, updateTitle]);
    return <webview {...props} ref={attach} />;
});
BrowserGuest.displayName = "BrowserGuest";

const WebView = memo(({ model, onFailLoad, blockRef, initialSrc }: WebViewProps) => {
    const env = useWaveEnv<WebViewEnv>();
    const t = uiText(useAtomValue(env.getSettingsKeyAtom("app:uilanguage")));
    const blockData = useAtomValue(model.blockAtom);
    const defaultUrl = useAtomValue(model.homepageUrl);
    let metaUrl = blockData?.meta?.url || defaultUrl || "";
    if (metaUrl) {
        metaUrl = model.ensureUrlScheme(metaUrl);
    }
    const isBrowser = model.viewType === "web" && !initialSrc;
    const meta = blockData?.meta as Record<string, unknown> | undefined;
    const tabs = getBrowserTabs(meta, metaUrl, isBrowser);
    const navigation = useAtomValue(model.navigation);
    const tabBarHost = useAtomValue(model.tabBarHost);
    const activeKey = tabs.find(({ key }) => key === meta?.["web:active-tab"])?.key ?? tabs[0].key;
    const initialUrls = useRef(new Map<string, string>());
    const [pageTitles, setPageTitles] = useState<Record<string, string>>({});
    const registerGuest = useCallback((key: string, guest: WebviewTag | null) => {
        if (guest) model.guests.set(key, guest);
        else model.guests.delete(key);
    }, [model]);
    const updatePageTitle = useCallback((key: string, title: string) => {
        setPageTitles((previous) => {
            if ((previous[key] ?? "") === title) return previous;
            if (title) return { ...previous, [key]: title };
            const next = { ...previous };
            delete next[key];
            return next;
        });
    }, []);
    const focusNewTab = useRef<string | null>(null);
    const domReady = useAtomValue(model.domReady);
    useEffect(() => {
        if (!domReady || focusNewTab.current !== activeKey) return;
        focusNewTab.current = null;
        const input = model.urlInputRef.current;
        input?.focus();
        input?.select();
    }, [activeKey, domReady, model]);
    const setTabMeta = (updates: Record<string, string | boolean | null>) =>
        env.rpc.SetMetaCommand(TabRpcClient, { oref: makeORef("block", model.blockId), meta: updates });
    const addBlankTab = () => {
        const key = "web:tab:" + uuidv7();
        focusNewTab.current = key;
        fireAndForget(() => setTabMeta({ [key]: "about:blank", "web:active-tab": key }));
    };
    const chooseTab = (key: string) => fireAndForget(() => setTabMeta({ "web:active-tab": key }));
    const closeTab = (key: string) => {
        const next = tabs.find(({ key: candidate }) => candidate !== key);
        if (!next) {
            uxCloseBlock(model.blockId);
            return;
        }
        const updates = key === "url" ? { "web:hide-first": true } : { [key]: null };
        fireAndForget(() => setTabMeta(key === activeKey ? { ...updates, "web:active-tab": next.key } : updates));
    };
    const metaUrlRef = useRef(metaUrl);
    const zoomFactor = useAtomValue(env.getBlockMetaKeyAtom(model.blockId, "web:zoom")) ?? null;
    const partitionOverride = useAtomValueSafe(model.partitionOverride);
    const metaPartition = useAtomValue(env.getBlockMetaKeyAtom(model.blockId, "web:partition"));
    const webPartition = isBrowser ? browserPartition(model.tabModel.tabId) : partitionOverride || metaPartition || undefined;
    const settingsOpen = useAtomValue(model.browserSettingsOpen);
    const devToolsId = useAtomValue(model.devToolsTabs)[activeKey];
    useEffect(() => {
        if (!isBrowser) return;
        return env.electron.onBrowserDevToolsChanged((id, open) => {
            const tabs = globalStore.get(model.devToolsTabs);
            if (!open) {
                const key = Object.keys(tabs).find((candidate) => tabs[candidate] === id);
                if (key == null) return;
                const next = { ...tabs };
                delete next[key];
                globalStore.set(model.devToolsTabs, next);
                return;
            }
            for (const [key, guest] of model.guests) {
                try {
                    if (guest.getWebContentsId() !== id) continue;
                    globalStore.set(model.devToolsTabs, { ...tabs, [key]: id });
                    break;
                } catch {
                    // 网页标签可能仍在挂载。
                }
            }
        });
    }, [env.electron, isBrowser, model]);
    const workspaceId = useAtomValue(env.atoms.workspaceId);
    const waveTab = useAtomValue(model.tabModel.tabAtom);
    const workspacePrefix = (workspaceId ?? model.tabModel.tabId).slice(0, 8);
    const sessionName = `${workspacePrefix}_${waveTab?.name || model.tabModel.tabId}`.replace(/[^\p{L}\p{N}._+-]/gu, "_");
    const [profileState, setProfileState] = useState<{ ready: boolean; error?: string }>({ ready: false });
    const prepare = useCallback(async () => {
        try {
            const error = await env.electron.prepareBrowserSession(model.blockId);
            setProfileState({ ready: true, error });
            return error == null;
        } catch (error) {
            console.error("Could not prepare the browser session", error);
            setProfileState((state) => ({ ...state, error: "Could not prepare the browser session." }));
            return false;
        }
    }, [env.electron, model.blockId]);

    const canPrepareBrowser = isBrowser && blockData != null;
    useEffect(() => {
        if (canPrepareBrowser) void prepare();
    }, [canPrepareBrowser, prepare]);

    async function saveBrowserSetting(key: keyof BrowserSettings, value: BrowserSettings[keyof BrowserSettings] | null) {
        try {
            await env.rpc.SetMetaCommand(TabRpcClient, { oref: makeORef("tab", model.tabModel.tabId), meta: { [key]: value } });
            return await prepare();
        } catch (error) {
            console.error("Could not save browser settings", error);
            setProfileState((state) => ({ ...state, error: "Could not save browser settings." }));
            return false;
        }
    }
    const userAgentType = useAtomValue(model.userAgentType) || "default";

    // Determine user agent string based on type
    let userAgent: string | undefined = undefined;
    if (userAgentType === "mobile:iphone") {
        userAgent = USER_AGENT_IPHONE;
    } else if (userAgentType === "mobile:android") {
        userAgent = USER_AGENT_ANDROID;
    }

    // Search
    const searchProps = useSearch({ anchorRef: model.webviewRef, viewModel: model });
    const searchVal = useAtomValue<string>(searchProps.searchValue);
    const setSearchIndex = useSetAtom(searchProps.resultsIndex);
    const setNumSearchResults = useSetAtom(searchProps.resultsCount);
    searchProps.onSearch = useCallback((search: string) => {
        if (!globalStore.get(model.domReady)) {
            return;
        }
        try {
            if (search) {
                model.webviewRef.current?.findInPage(search, { findNext: true });
            } else {
                model.webviewRef.current?.stopFindInPage("clearSelection");
            }
        } catch (e) {
            console.error("Failed to search", e);
        }
    }, []);
    searchProps.onNext = useCallback(() => {
        if (!globalStore.get(model.domReady)) {
            return;
        }
        try {
            console.log("search next", searchVal);
            model.webviewRef.current?.findInPage(searchVal, { findNext: false, forward: true });
        } catch (e) {
            console.error("Failed to search next", e);
        }
    }, [searchVal]);
    searchProps.onPrev = useCallback(() => {
        if (!globalStore.get(model.domReady)) {
            return;
        }
        try {
            console.log("search prev", searchVal);
            model.webviewRef.current?.findInPage(searchVal, { findNext: false, forward: false });
        } catch (e) {
            console.error("Failed to search prev", e);
        }
    }, [searchVal]);
    const onFoundInPage = useCallback((event: any) => {
        const result = event.result;
        console.log("found in page", result);
        if (!result) {
            return;
        }
        setNumSearchResults(result.matches);
        setSearchIndex(result.activeMatchOrdinal - 1);
    }, []);
    // End Search

    // The initial value of the block metadata URL when the component first renders. Used to set the starting src value for the webview.

    const prevUserAgentTypeRef = useRef(userAgentType);



    const [loadErrors, setLoadErrors] = useState<Record<string, { url: string; description: string }>>({});
    const loadError = loadErrors[activeKey];
    const clearLoadError = useCallback(() => {
        setLoadErrors((previous) => {
            if (!previous[activeKey]) return previous;
            const next = { ...previous };
            delete next[activeKey];
            return next;
        });
    }, [activeKey]);

    function setBgColor() {
        const webview = model.webviewRef.current;
        if (!webview) {
            return;
        }
        setTimeout(() => {
            webview
                .executeJavaScript(
                    `!!document.querySelector('meta[name="color-scheme"]') && document.querySelector('meta[name="color-scheme"]').content?.includes('dark') || false`
                )
                .then((hasDarkMode) => {
                    if (hasDarkMode) {
                        webview.style.backgroundColor = "black"; // Dark mode background
                    } else {
                        webview.style.backgroundColor = "white"; // Light mode background
                    }
                })
                .catch((e) => {
                    webview.style.backgroundColor = "black"; // Dark mode background
                    console.log("Error getting color scheme, defaulting to dark", e);
                });
        }, 100);
    }

    useLayoutEffect(() => {
        const guest = model.guests.get(activeKey);
        model.webviewRef.current = guest ?? null;
        let url = "";
        try {
            url = guest?.getURL() ?? "";
        } catch {
            // Electron 需要先收到 dom-ready。
        }
        globalStore.set(model.domReady, !!url);
        globalStore.set(model.url, url || tabs.find(({ key }) => key === activeKey)?.url);
        model.setIsLoading(false);
        model.setRefreshIcon("rotate-right");
    }, [model, activeKey, profileState.ready]);

    useLayoutEffect(() => {
        return () => {
            const webview = model.webviewRef.current;
            if (webview?.isDevToolsOpened()) {
                webview.closeDevTools();
            }
        };
    }, []);

    useEffect(() => {
        return () => {
            globalStore.set(model.domReady, false);
        };
    }, []);

    useEffect(() => {
        if (model.webviewRef.current == null || !domReady) {
            return;
        }
        try {
            const wcId = model.webviewRef.current.getWebContentsId?.();
            if (wcId) {
                model.webviewRef.current.dataset.webcontentsid = String(wcId);
                if (model.viewType !== "web" && model.webviewRef.current.getZoomFactor() !== (zoomFactor ?? 1)) {
                    model.webviewRef.current.setZoomFactor(zoomFactor ?? 1);
                }
            }
        } catch (e) {
            console.error("Failed to get webcontentsid / setzoomlevel (webview)", e);
        }
    }, [model, activeKey, domReady, zoomFactor]);

    useEffect(() => {
        const webview = model.webviewRef.current;
        if (model.viewType !== "web" || !domReady || webview == null) return;
        return watchWebViewZoom(webview, zoomFactor);
    }, [model, activeKey, domReady, zoomFactor]);

    // Load a new URL if the block metadata is updated.
    useEffect(() => {
        if (initialSrc) {
            // Skip URL loading if initialSrc is provided (it's already loaded via src attribute)
            return;
        }
        if (activeKey === "url" && metaUrlRef.current != metaUrl) {
            metaUrlRef.current = metaUrl;
            model.loadUrl(metaUrl, "meta");
        }
    }, [metaUrl, initialSrc, activeKey]);

    // Reload webview when user agent type changes
    useEffect(() => {
        if (prevUserAgentTypeRef.current !== userAgentType && domReady && model.webviewRef.current) {
            let newUserAgent: string | undefined = undefined;
            if (userAgentType === "mobile:iphone") {
                newUserAgent = USER_AGENT_IPHONE;
            } else if (userAgentType === "mobile:android") {
                newUserAgent = USER_AGENT_ANDROID;
            }

            if (newUserAgent) {
                model.webviewRef.current.setUserAgent(newUserAgent);
            } else {
                model.webviewRef.current.setUserAgent("");
            }
            model.webviewRef.current.reload();
        }
        prevUserAgentTypeRef.current = userAgentType;
    }, [userAgentType, domReady]);

    useEffect(() => {
        const webview = model.webviewRef.current;
        if (!webview) {
            return;
        }
        const navigateListener = (e: Electron.DidFrameNavigateEvent | Electron.DidNavigateInPageEvent) => {
            if (!e.isMainFrame) return;
            clearLoadError();
            // 这是 WebView 已完成的导航。元数据回传时无需再次加载。
            if (activeKey === "url") metaUrlRef.current = e.url;
            model.handleNavigate(e.url, activeKey);
        };
        const startLoadingHandler = () => {
            clearLoadError();
            model.setRefreshIcon("xmark-large");
            model.setIsLoading(true);
            webview.style.backgroundColor = "transparent";
        };
        const stopLoadingHandler = () => {
            model.setRefreshIcon("rotate-right");
            model.setIsLoading(false);
            setBgColor();
        };
        const failLoadHandler = (e: Electron.DidFailLoadEvent) => {
            if (!e.isMainFrame || e.errorCode === -3 || model.willRetryAddressLoad(webview, e)) return;
            setLoadErrors((previous) => ({
                ...previous,
                [activeKey]: { url: e.validatedURL, description: e.errorDescription },
            }));
            onFailLoad?.(e.validatedURL);
        };
        const webviewFocus = () => {
            setWebviewGuestFocused(true);
            env.electron.setWebviewFocus(webview.getWebContentsId());
            model.nodeModel.focusNode();
        };
        const webviewBlur = () => {
            setWebviewGuestFocused(false);
            env.electron.setWebviewFocus(null);
        };
        const handleDomReady = () => {
            globalStore.set(model.domReady, true);
            setBgColor();
        };
        const handleMediaPlaying = () => {
            model.setMediaPlaying(true);
        };
        const handleMediaPaused = () => {
            model.setMediaPlaying(false);
        };

        webview.addEventListener("did-frame-navigate", navigateListener);
        webview.addEventListener("did-navigate-in-page", navigateListener);
        webview.addEventListener("did-start-loading", startLoadingHandler);
        webview.addEventListener("did-stop-loading", stopLoadingHandler);
        webview.addEventListener("did-fail-load", failLoadHandler);
        webview.addEventListener("focus", webviewFocus);
        webview.addEventListener("blur", webviewBlur);
        webview.addEventListener("dom-ready", handleDomReady);
        webview.addEventListener("media-started-playing", handleMediaPlaying);
        webview.addEventListener("media-paused", handleMediaPaused);
        webview.addEventListener("found-in-page", onFoundInPage);

        // Clean up event listeners on component unmount
        return () => {
            webview.removeEventListener("did-frame-navigate", navigateListener);
            webview.removeEventListener("did-navigate-in-page", navigateListener);
            webview.removeEventListener("did-fail-load", failLoadHandler);
            webview.removeEventListener("did-start-loading", startLoadingHandler);
            webview.removeEventListener("did-stop-loading", stopLoadingHandler);
            webview.removeEventListener("focus", webviewFocus);
            webview.removeEventListener("blur", webviewBlur);
            webview.removeEventListener("dom-ready", handleDomReady);
            webview.removeEventListener("media-started-playing", handleMediaPlaying);
            webview.removeEventListener("media-paused", handleMediaPaused);
            webview.removeEventListener("found-in-page", onFoundInPage);
        };
    }, [model, activeKey, onFailLoad, onFoundInPage, clearLoadError, profileState.ready]);

    const tabBar = (
        <div className="wave-browser-tabs">
            <div role="tablist" aria-label={t("Browser tabs")} className="wave-browser-tab-list">
                {tabs.map(({ key, url }) => (
                    <div key={key} className={clsx("wave-browser-tab", key === activeKey && "is-active")}>
                        <button type="button" role="tab" aria-selected={key === activeKey} title={pageTitles[key] ? `${pageTitles[key]}\n${url}` : url}
                            className="wave-browser-tab-label" onClick={() => chooseTab(key)}>
                            <i className="fa-solid fa-globe" aria-hidden="true" />
                            <span>{pageTitles[key] || t(browserTabLabel(url))}</span>
                        </button>
                        <button type="button" aria-label={t("Close browser tab")} title={t("Close browser tab")} className="px-1" onClick={() => closeTab(key)}>×</button>
                    </div>
                ))}
            </div>
            <button type="button" aria-label={t("New browser tab")} title={t("New browser tab")} className="wave-browser-new-tab"
                onClick={addBlankTab}>+</button>
        </div>
    );

    return (
        <div className="relative flex h-full min-h-0 w-full flex-col">
            <MockBoundary fallback={<WebViewPreviewFallback url={metaUrl} />}>
                {isBrowser && (tabBarHost ? createPortal(tabBar, tabBarHost) : tabBar)}
                {isBrowser && navigation.length > 0 && (
                    <div className="wave-browser-navigation">{renderHeaderElements(navigation, false)}</div>
                )}
                {loadError && (
                    <div role="status" className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-1 text-xs text-secondary">
                        <span className="min-w-0 flex-1 truncate" title={loadError.url}>
                            {t("Page failed to load")} ({loadError.description})
                        </span>
                        <button type="button" onClick={() => {
                            // Electron 同时发送 did-fail-load 并拒绝 loadURL。
                            void model.webviewRef.current?.loadURL(loadError.url).catch(() => {});
                        }}>{t("Retry")}</button>
                        <button type="button" aria-label={t("Dismiss loading message")} onClick={clearLoadError}>×</button>
                    </div>
                )}
                <div className="relative min-h-0 flex-1">
                    {isBrowser && settingsOpen && (
                        <div className="absolute inset-0 z-10 bg-background">
                            <BrowserSettingsContent
                                settings={waveTab?.meta as BrowserSettings}
                                t={t}
                                sessionName={sessionName}
                                error={profileState.error}
                                onClose={() => globalStore.set(model.browserSettingsOpen, false)}
                                save={saveBrowserSetting}
                            />
                        </div>
                    )}
                    {isBrowser && profileState.error && !settingsOpen && (
                        <div role="alert" className="flex items-center gap-2 border-b border-border px-2 py-1 text-xs">
                            {t(profileState.error)}
                            <button type="button" onClick={() => void prepare()}>{t("Retry")}</button>
                        </div>
                    )}
                    {(!isBrowser || profileState.ready) && tabs.map(({ key, url }) => {
                        if (key !== activeKey && !initialUrls.current.has(key)) return null;
                        if (!initialUrls.current.has(key)) initialUrls.current.set(key, initialSrc || model.ensureUrlScheme(url));
                        return (
                            <BrowserGuest
                                key={key}
                                tabKey={key}
                                trackTitle={isBrowser}
                                register={registerGuest}
                                updateTitle={updatePageTitle}
                                className="webview"
                                style={{ display: key === activeKey && !settingsOpen ? undefined : "none" }}
                                src={initialUrls.current.get(key)}
                                data-blockid={key === activeKey ? model.blockId : undefined}
                                data-browser-block={isBrowser ? model.blockId : undefined}
                                data-browser-tab={isBrowser ? key : undefined}
                                preload={getWebviewPreloadUrl(env)}
                                // @ts-expect-error Electron expects a string for allowpopups.
                                allowpopups="true"
                                partition={webPartition}
                                useragent={userAgent}
                            />
                        );
                    })}
                </div>
                {isBrowser && !settingsOpen && devToolsId != null && (
                    <BrowserDevToolsDock key={devToolsId} id={devToolsId} electron={env.electron} t={t} />
                )}
            </MockBoundary>
            <Search {...searchProps} />
            <BookmarkTypeahead model={model} blockRef={blockRef} />
        </div>
    );
});

export { WebView, WebViewPreviewFallback, getWebPreviewDisplayUrl };
