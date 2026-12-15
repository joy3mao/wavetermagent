// [INPUT]: 使用 ReactMarkdown 的图片输出及文件接口替身。
// [OUTPUT]: 验证图片文件名与文件流地址的编码。
// [POS]: 覆盖 Files 预览的图片路径回归。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { resolveRemoteFile } from "@/app/element/markdown-util";
import { RpcApi } from "@/app/store/wshclientapi";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { expect, it, vi } from "vitest";

vi.mock("@/app/store/wshclientapi", () => ({ RpcApi: { FileJoinCommand: vi.fn() } }));
vi.mock("@/app/store/wshrpcutil", () => ({ TabRpcClient: {} }));
vi.mock("@/util/endpoints", () => ({ getWebServerEndpoint: () => "http://localhost" }));

it.each([
    ["图片/image005.png", "图片/image005.png", "local"],
    ["../图片/a%20b%23c.png", "../图片/a b#c.png", "sshhost"],
    ["/图片/%2520.png", "/图片/%20.png", "local"],
])("解析 Markdown 图片 %s", async (source, filename, connName) => {
    const markup = renderToStaticMarkup(createElement(ReactMarkdown, { children: `![](${source})` }));
    const src = markup.match(/<img[^>]* src="([^"]+)"/)?.[1];
    expect(src).toBeTruthy();
    const path = filename.startsWith("/") ? filename : "/docs/" + filename;
    vi.mocked(RpcApi.FileJoinCommand).mockResolvedValue({ path } as FileInfo);
    const url = await resolveRemoteFile(src!, { baseDir: "/docs", connName });
    expect(RpcApi.FileJoinCommand).toHaveBeenLastCalledWith({}, [`wsh://${connName}//docs`, filename]);
    expect(new URL(url!).searchParams.get("path")).toBe(`wsh://${connName}/${path}`);
});
