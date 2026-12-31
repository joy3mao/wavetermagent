// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 读取项目版本和内置配置。
// [OUTPUT]: 提供完整的预览配置快照。
// [POS]: 预览环境无需启动后端即可加载默认配置。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { version } from "../../../package.json";
import agentsJson from "../../../pkg/wconfig/defaultconfig/agents.json";
import backgroundsJson from "../../../pkg/wconfig/defaultconfig/backgrounds.json";
import mimetypesJson from "../../../pkg/wconfig/defaultconfig/mimetypes.json";
import presetsJson from "../../../pkg/wconfig/defaultconfig/presets.json";
import settingsJson from "../../../pkg/wconfig/defaultconfig/settings.json";
import termthemesJson from "../../../pkg/wconfig/defaultconfig/termthemes.json";
import widgetsJson from "../../../pkg/wconfig/defaultconfig/widgets.json";

export const DefaultFullConfig: FullConfigType = {
    settings: settingsJson as SettingsType,
    mimetypes: mimetypesJson as unknown as { [key: string]: MimeTypeConfigType },
    defaultwidgets: widgetsJson as unknown as { [key: string]: WidgetConfigType },
    widgets: {},
    presets: presetsJson as unknown as { [key: string]: MetaType },
    termthemes: termthemesJson as unknown as { [key: string]: TermThemeType },
    connections: {},
    bookmarks: {},
    agents: agentsJson as unknown as { [key: string]: AcpAgentConfigType },
    backgrounds: backgroundsJson as { [key: string]: BackgroundConfigType },
    configerrors: [],
    version,
    buildtime: "",
};
