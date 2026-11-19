====================================================================
三十音八音盒工作台 Windows 本地试用版 (v0.1.0-w10-rc.1)
====================================================================

1. 运行环境要求
- 操作系统：Windows 11 (x64)
- 必需组件：Microsoft Edge WebView2 Runtime（Windows 11 通常已自带）。
  若启动提示缺少 WebView2，可按提示打开微软官方下载页安装 Evergreen Runtime：
  https://developer.microsoft.com/en-us/microsoft-edge/webview2/
- 工作台界面、音频合成、规则校验与双格式导出均可在不安装 Python、Node.js 且完全离线环境下运行；随包附带的 `MusicBoxAgent.exe` 为本机 MCP stdio 适配器（同样免 Python），需配合用户自备的外部 MCP 客户端（如 Claude Code / Cursor / Claude Desktop / 本地大模型客户端）使用。

2. 使用方法
1) 将本压缩包完整解压到一个可写目录（例如桌面或 D:\MusicBoxWorkbench；支持中文和空格路径；请勿直接在压缩包预览窗口中双击运行，且保持 MusicBoxWorkbench.exe、MusicBoxAgent.exe 与 _internal 文件夹在同一目录下）。
2) 双击目录中的 `MusicBoxWorkbench.exe` 启动独立桌面窗口（无控制台黑窗）。
3) 若需启用外部 AI 实时编曲协作：
   - 在外部 MCP 客户端的 `mcpServers` 配置中，直接将 `command` 设为本解压目录中 `MusicBoxAgent.exe` 的**绝对路径**，例如：
     {
       "mcpServers": {
         "musicbox": {
           "command": "D:\\MusicBoxWorkbench\\MusicBoxAgent.exe",
           "args": []
         }
       }
     }
   - 默认通过本机回环连接 `http://127.0.0.1:41745`（若需连仓库脚本工作台可传 `--workbench-url http://127.0.0.1:41735`），无论外部客户端的当前工作目录在哪里都可直接启动；`stdout` 仅输出 MCP 协议，日志输出到 `stderr`。
   - 在工作台左侧「AI 协作」面板点击「开启 AI 配对」获取一次性配对码并发送给你的 MCP 客户端，即可实时读写工作草稿，并随时暂停/恢复、Ctrl+Z 撤销整批或断开会话；支持断网/挂起后的有限窗口期自动恢复、可开关的「跟随 AI 改谱」、以及写入回执中的实时机芯规则提示。
4) 工作台常规操作：
   - 直接从空白画布手工写音（支持 Shift+←/→ 改时值、Alt 微调、Shift+标尺拖选循环、Ctrl+滚轮缩放、底栏力度条与实时机芯提醒；播放时发声轮廓即时高亮并按 65% 锚点平滑跟随），切换五种本地合成音色（清亮/柔和/柔起音八音盒、钢琴、钟琴）并调节音量；
   - 在左侧音轨栏新建、重命名、设置逐轨音色/音量/静音/独听并跨轨移动所选音符；试听设置存工程，主导出仍输出完整 30 音机芯谱；
   - 通过「导入」菜单导入钢琴 MIDI (.mid) 或 MusicXML (.musicxml / .mxl) 原谱，选择主旋律声部并生成「简洁版 / 流动版」，在卷帘中对照试听与局部改编；
   - 钢琴原谱可分析旋律、低音与伴奏。在原谱中独听、框选改派和锁定，再按当前声部生成简洁版和流动版；已有改稿保留在原候选组。
   - 「保存工程」保存包括空轨在内的编辑状态。用「编曲 MIDI（保留分轨）」跨软件继续编辑；用机芯 MIDI 或 MusicXML 交付机芯谱。三个成品出口都校验全部音符；轨道试听设置仅存工程。桌面保存使用 Windows 原生对话框。

3. 数据保存与路径说明
- 本程序默认占用本地回环端口 `127.0.0.1:41745`。重复启动会自动聚焦到已打开的窗口，若端口被其他程序占用会给出明确提示而不会强行关闭对方进程。
- 自动草稿与 WebView2 本地状态默认存放在当前 Windows 用户的本地应用数据目录：
  `%LOCALAPPDATA%\MusicBoxWorkbench\`（包含 `logs\desktop.log` 和 `webview2\`）。
  即使更换工作台解压目录（同台电脑同一用户下），之前自动暂存的草稿仍可恢复。
- 请同时使用「保存工程」将重要 `.musicbox.json` 工程文件自行备份到文档目录。

4. 开源许可说明
- 本软件打包的第三方组件许可信息见同目录下的 `THIRD-PARTY-LICENSES.txt`。
