# MoYu Reader

在 OpenIDEA 的右侧工具窗口阅读本地 TXT 和 EPUB。顶部图标依次是搜索、目录、上一章、下一章、书架、划线和想法、设置。整章正文可连续滚动，到章尾后需要手动换章。

## 安装和打开

在 OpenIDEA 的插件市场搜索 **MoYu Reader**，或从 [GitHub Releases](https://github.com/xingleq/openidea-moyu-reader/releases) 下载 `.oiplugin`，通过「设置 → 插件 → 从磁盘安装插件」安装。安装后打开右侧工具窗口的 **MoYu Reader**。插件 ID 为 `xingleq.chapter-reader`。

- 书架里点「打开书籍」，支持 UTF-8、GB18030 和带 BOM 的 UTF-16 TXT，以及无 DRM 的可重排 EPUB。大小上限是 64 MiB。单本至多 40 MiB 可尝试持久保存在书架，书架受 OpenIDEA 插件总存储配额限制。超过配额时可在本次会话内打开。
- 搜索遍历整本书。TXT 按独占一行的章节标题分章，无章标题时按整本显示。EPUB 按出版物阅读顺序和目录定位，可显示常见内嵌位图。
- 搜索可点击按钮或按 Enter。字体可跟随 OpenIDEA 界面字体，也可以选择系统已安装的 JetBrains Mono NL、JetBrains Mono 或填写自定义字体名称。
- 正文中的脚注标记可点击，跳转后点「返回引用处」。TXT 支持正文 `[1]` 与同章另起一行的 `[1]注释内容`，EPUB 支持通过书内链接跳到正文锚点，包括书内另一章。
- 选中文字后，点击「划线」或「写想法」。顶部「划线和想法」可按书筛选，并从记录定位到原文。记录保存在 OpenIDEA 插件的本地存储，按书籍的文件内容关联。重新打开相同文件可恢复划线。
- 设置支持字号、颜色、行距、字体和阅读区老板键。全局命令在 OpenIDEA 按键映射中搜索 `Toggle Boss Key`，Windows/Linux 默认 `Ctrl+Alt+R`，macOS 默认 `⌘+⌥+R`。按键在正文和代码预览之间切换。

## 构建

前端采用 HTML、CSS、JavaScript 和 fflate ZIP 解压库。Rust/Wasm 只负责书架和设置存储及 IDE 全局命令。使用 OpenIDEA 0.1.58/0.1.59 的插件 API 1.21。

```sh
cargo test --locked
openidea-plugin build
openidea-plugin pack .
openidea-plugin check xingleq.chapter-reader-0.4.1.oiplugin
```

fflate 0.8.2 随包提供，许可证在 `web/vendor/fflate.LICENSE`。

## 本地存储

插件申请 OpenIDEA 的 `storage` 能力，用于保存书架里的本地书籍副本、阅读设置、划线和想法。书籍通过 OpenIDEA 文件选择器打开，搜索与内容解析都在阅读面板完成，无需联网。

插件会记录已存入书架的书籍、章节、屏数、显示行号和原文字符位置。再次打开阅读器会续读最近阅读过的书。宽度或字号变化时优先按原文字位置定位，无文本锚点时按章节滚动比例定位。
