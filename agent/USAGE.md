# Agent 使用指南

安装 `requirements.txt` 后，从仓库根目录运行：

```bash
python musicbox.py analyze --input path/to/piano.musicxml --out new-analysis-dir
python musicbox.py arrange --input path/to/piano.musicxml --out new-output-dir --texture both
```

`--texture` 可选 `sparse`、`flowing`、`both`。可指定 `--melody-part P1`、`--transpose 6` 或 `--time-scale 2`；省略移调或时间比例时自动搜索。输出目录必须是不存在的目录或空目录。

命令返回 JSON：退出码 0 表示成功，1 表示无可行方案或导出未通过检查，2 表示输入、依赖或支持范围问题。查看 `analysis.json`、`candidates.json`、`changes.json` 和 `validation.json` 了解旋律选择、改动及限制。MusicXML 和 MIDI 从同一事件表生成，机械检查通过不代表听感已验收。

---

## 实时 AI 编曲协作（MCP stdio 本地回环适配器）

自 W8 起，外部 MCP 客户端可通过独立控制台适配器（stdio 协议）实时连接正在运行的三十音八音盒工作台窗口，读取音符、提交可一键撤销的原子编配批次，并在工作台查看改动记录与机芯验证。

三个组件职责与所需环境互不混同：

1. **工作台（`MusicBoxWorkbench.exe` 或 `.\start-musicbox.ps1`）**：提供图形界面与本机回环 HTTP 协作桥。独立桌面版为无控制台窗口，不需本机 Python；脚本版运行于 `http://127.0.0.1:41735`。
2. **本机 MCP 适配器（`MusicBoxAgent.exe` 或 `musicbox-agent-mcp`）**：独立控制台 stdio 进程，只把 MCP `stdout` JSON-RPC 暴露给客户端，诊断日志写向 `stderr`，并通过本机回环接口与工作台通信。默认指向 `http://127.0.0.1:41745`，可通过 `--workbench-url` 或环境变量 `MUSICBOX_WORKBENCH_URL` 指定为 `http://127.0.0.1:41735`。
3. **外部 MCP 客户端（由用户自备）**：如 Claude Desktop、Claude Code、Cursor、Codex 或本地大模型 MCP 客户端。

---

### 方案 A · 便携桌面包启动（推荐终版用户，从任意当前目录启动，无需 Python / 无需仓库）

Windows 桌面压缩包解压后，目录内会同时包含 `MusicBoxWorkbench.exe`、`MusicBoxAgent.exe` 与共享运行时 `_internal\`。

在你的 MCP 客户端中，**将 `command` 设为解压目录里 `MusicBoxAgent.exe` 的绝对路径**（无论外部客户端的工作目录在 `C:\` 还是任何其他目录都可直接拉起，也不依赖仓库 `.venv`）：

```json
{
  "mcpServers": {
    "musicbox": {
      "command": "D:\\你的解压目录\\MusicBoxWorkbench\\MusicBoxAgent.exe",
      "args": []
    }
  }
}
```

- 默认连接独立桌面窗口 `http://127.0.0.1:41745`。若要改为连接脚本启动的网页工作台，仅需传入参数：`"args": ["--workbench-url", "http://127.0.0.1:41735"]`。
- Windows 上可给同一个可信 MCP 客户端设置 `"args": ["--remember-session", "codex"]`。只要原工作台协作会话有效，Codex 换聊天或重启适配器时可继续使用原授权。为其他客户端分别指定独立的小写配置名。
- 从解包目录之外快速自检：`D:\你的解压目录\MusicBoxWorkbench\MusicBoxAgent.exe --help` 应正常打印参数说明。

---

### 方案 B · 源码开发安装启动（无需先 `cd` 进仓库目录）

如果你正在源码仓库 `D:\...\musicbox-web-dev` 中开发，希望在**任意工作目录**下从 `.venv` 或系统脚本启动适配器，可任选其一：

1. **推荐：先将本仓库安装到你的 Python 环境中**（主工作台 `.venv` 或最小代理独立环境）：

```bash
pip install -r D:\path\to\musicbox-web-dev\requirements-agent.txt
pip install --no-deps -e D:\path\to\musicbox-web-dev
```

安装后（无论当前工作目录在哪），可直接使用控制台入口或 `-m`：

```json
{
  "mcpServers": {
    "musicbox": {
      "command": "D:\\path\\to\\musicbox-web-dev\\.venv\\Scripts\\musicbox-agent-mcp.exe",
      "args": ["--workbench-url", "http://127.0.0.1:41735"]
    }
  }
}
```

（也可用 `"command": "D:\\path\\to\\musicbox-web-dev\\.venv\\Scripts\\python.exe"`, `"args": ["-B", "-m", "musicbox_agent_mcp", "--workbench-url", "http://127.0.0.1:41735"]`。）

2. **免安装兜底（直接指定入口脚本绝对路径，不依赖工作目录）**：

```json
{
  "mcpServers": {
    "musicbox": {
      "command": "D:\\path\\to\\musicbox-web-dev\\.venv\\Scripts\\python.exe",
      "args": [
        "-B",
        "D:\\path\\to\\musicbox-web-dev\\musicbox_agent_mcp\\__main__.py",
        "--workbench-url",
        "http://127.0.0.1:41735"
      ]
    }
  }
}
```

> 若连接独立桌面端 `MusicBoxWorkbench.exe`，将 `--workbench-url` 改为 `http://127.0.0.1:41745`（或省略以使用默认值）。

---

### 3. 日常配对与协作操作

1. 让 Agent 先读工作台上下文。首次连接或原授权终止后，在工作台左侧「AI 协作」面板点击 **开启 AI 配对**（生成 3 分钟内有效的一次性配对码，形如 `XXXXX-XXXXX`）。
2. 在你的 MCP 客户端用自然语言下发指令（例如：`配对码 ABCDE-FGHIJ，保留第 1–4 小节和全部主旋律，给第 5–8 小节伴奏减密度`）。
3. 适配器向模型暴露 **8 个固定工具**、**2 个内置只读资源**与 **3 个常用编曲提示词模板**：
   - **工具**：`musicbox_connect`、`musicbox_get_context`、`musicbox_get_overview`（全曲逐小节结构/和声/密度与冲突热力图）、`musicbox_inspect_score`（最多 16 小节 / 256 音，附 `beat_in_measure` 与可选 `include_occupancy=true` 1q 冷却占用窗）、`musicbox_apply_batch`（单批最多 128 条操作，含 `clear_range` / `copy_range` / `transpose_range` / `set_velocity_curve` / `set_tempo` / `create_track`、`add_note` 相对拍位、`dry_run=true` 预演以及 `propose_phrase(mode="custom")` 自由音符候选）、`musicbox_validate`（权威机芯校验 + 默认附带非阻断软性音乐性体检）、`musicbox_arrange_preview`（查看当前方案分析、原谱声部角色建议或参数化预览新编曲）、`musicbox_request_status`。
   - **资源（MCP Resources）**：`musicbox://guide/30-note-arranging`（《30 音八音盒 AI 编曲法则》）、`musicbox://profile/30-note`（精确 30 音表与物理约束 JSON）。
   - **提示词（MCP Prompts）**：`arrange_from_piano`、`reharmonize_section`、`polish_and_fix`。
4. 工作台支持随时介入：
   - **暂停 / 恢复 AI**：暂停后后端拒收未获写入许可的指令，窗口提交前同步再验授权，恢复后模型须先重新调用 `musicbox_get_context` 获取新 `revision`；试听播放期间仍允许只读预演（`dry_run=true`）与待采用候选提案（`propose_phrase`），不打断用户试听；
   - **一键撤销（Ctrl+Z 或工具栏撤销）**：每批 `apply_batch` 仅记一条撤销历史，撤销同时递增授权代次并自动暂停 AI；已过期或会话已失效的迟到命令不得落谱或改历史；
   - **断开 / 切版 / 切换工程**：立即吊销会话并中止待处理轮询与写入授权。

### 4. 安全与隐私提示

- 适配器所有诊断日志仅输出到 `stderr`，`stdout` 严格保留给 MCP JSON-RPC。会话凭据默认保留在适配器内存中；启用 `--remember-session` 后，Windows 凭据管理器在同一登录会话内按客户端配置名和工作台地址保留凭据。工作台重启、主动断开、切换工程或切换授权版本后，原授权失效。凭据不进入配置、日志或模型返回值。
- 适配器强制仅接受 `127.0.0.1` / `localhost` / `[::1]` 的 `http://` 本地回环地址；本地桥接强制校验 `Host` 与 `Origin` 同源回环，忽略系统代理变量（`trust_env=False`），且**不会**读取未勾选「允许读取关联原谱」时的原谱数据。
- 若你使用的是连接云端大模型的 MCP 客户端，模型读取到的小节工作草稿音符数据取决于客户端自身的传输策略；若需全链路离线运行，请配合本地大模型 MCP 客户端使用。

---

### 5. Headless 无头模式（批处理 / 自动化评测 / 脱离窗口运行）

如果希望 AI Agent 无需打开浏览器或桌面窗口即可独立导入原谱、自动编曲、精修、校验并导出 MIDI / MusicXML / `.musicbox.json` 工程，可使用 `--headless --workspace <目录>` 启动：

```json
{
  "mcpServers": {
    "musicbox-headless": {
      "command": "D:\\path\\to\\musicbox-web-dev\\.venv\\Scripts\\python.exe",
      "args": [
        "-B",
        "-m",
        "musicbox_agent_mcp",
        "--headless",
        "--workspace",
        "D:\\path\\to\\arranging-workspace"
      ]
    }
  }
}
```

- 独立便携包同样支持：`MusicBoxAgent.exe --headless --workspace D:\path\to\arranging-workspace`。
- Headless 模式下会额外注册 **`musicbox_workspace`** 工具（Live 模式**绝不**注册），支持 `new_score` / `import_file` / `open_project` / `save_project` / `export_file`（含 30 音规则与独立回读校验） / `render_wav`（纯 Python 离线合成八音盒 WAV 试听片段） / `undo` / `redo` / `list_variants` / `switch_variant` / `adopt_phrase`。
- 所有读写路径均严格限制在 `--workspace` 沙箱目录内（拦截 `..` 路径穿越、符号链接逃逸与覆写已导入的原谱源文件）。无头模式保存的 `.musicbox.json` 可直接拖入桌面/网页工作台打开试听与精修。


