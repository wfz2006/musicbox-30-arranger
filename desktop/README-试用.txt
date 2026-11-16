====================================================================
三十音八音盒工作台 Windows 本地试用版 (v0.1.0-preview.2)
====================================================================

1. 运行环境要求
- 操作系统：Windows 11 (x64)
- 必需组件：Microsoft Edge WebView2 Runtime（Windows 11 通常已自带）。
  若启动提示缺少 WebView2，可按提示打开微软官方下载页安装 Evergreen Runtime：
  https://developer.microsoft.com/en-us/microsoft-edge/webview2/
- 无需预先安装 Python、Node.js 或启动浏览器/终端，全部功能均可在离线状态下本地运行。

2. 使用方法
1) 将本压缩包完整解压到一个可写目录（例如桌面或 D:\MusicBoxWorkbench；请勿直接在压缩包预览窗口中双击运行，且保持 MusicBoxWorkbench.exe 与 _internal 文件夹在同一目录下）。
2) 双击目录中的 `MusicBoxWorkbench.exe` 启动独立桌面窗口。
3) 可执行的操作：
   - 直接从空白画布手工写音，切换三种本地合成音色并调节音量、局部循环试听；
   - 通过「导入」菜单导入钢琴 MIDI (.mid) 或 MusicXML (.musicxml / .mxl) 原谱，选择主旋律声部并生成「简洁版 / 流动版」，在卷帘中对照试听与局部改编；
   - 点击「保存工程」将工程保存为 `.musicbox.json` 文件，或从菜单导出验证通过的 `.mid` / `.musicxml`；桌面端均会弹出 Windows 原生文件保存对话框。

3. 数据保存与路径说明
- 本程序默认占用本地回环端口 `127.0.0.1:41745`。重复启动会自动聚焦到已打开的窗口，若端口被其他程序占用会给出明确提示而不会强行关闭对方进程。
- 自动草稿与 WebView2 本地状态默认存放在当前 Windows 用户的本地应用数据目录：
  `%LOCALAPPDATA%\MusicBoxWorkbench\`（包含 `logs\desktop.log` 和 `webview2\`）。
  即使更换工作台解压目录（同台电脑同一用户下），之前自动暂存的草稿仍可恢复。
- 请同时使用「保存工程」将重要 `.musicbox.json` 工程文件自行备份到文档目录。

4. 开源许可说明
- 本软件打包的第三方组件许可信息见同目录下的 `THIRD-PARTY-LICENSES.txt`。
