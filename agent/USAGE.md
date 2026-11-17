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

自 W8 起，外部 MCP 客户端可通过独立控制台进程 `musicbox_agent_mcp`（stdio 协议）实时连接正在运行的三十音八音盒工作台窗口，读取音符、提交可一键撤销的原子编配批次，并在工作台查看改动记录与机芯验证。

### 1. 安装轻量依赖（可选独立虚拟环境）

工作台主 `.venv` 已包含所需依赖；若要给外部 Agent 使用最小独立环境：

```bash
pip install -r requirements-agent.txt
```

### 2. 配置本地 MCP 客户端

- **连接脚本启动的网页工作台**（`.\start-musicbox.ps1` 默认端口 `41735`）：
  - 命令：`D:\...\musicbox-web-dev\.venv\Scripts\python.exe`（或已安装 `requirements-agent.txt` 的 Python）
  - 参数：`["-B", "-m", "musicbox_agent_mcp", "--workbench-url", "http://127.0.0.1:41735"]`
- **连接 Windows 独立桌面端**（`MusicBoxWorkbench.exe` 默认端口 `41745`，适配无控制台窗口模式）：
  - 参数：`["-B", "-m", "musicbox_agent_mcp", "--workbench-url", "http://127.0.0.1:41745"]`
  - 也可通过环境变量 `MUSICBOX_WORKBENCH_URL` 指定，但适配器强制仅接受 `127.0.0.1` / `localhost` / `[::1]` 的 `http://` 本地回环地址。

标准 `mcpServers` JSON 配置示例（适用于 Claude Code / Claude Desktop / Cursor / Codex 等支持 stdio MCP 的客户端）：

```json
{
  "mcpServers": {
    "musicbox": {
      "command": "D:\\workc\\music\\musicbox-web-dev\\.venv\\Scripts\\python.exe",
      "args": ["-B", "-m", "musicbox_agent_mcp", "--workbench-url", "http://127.0.0.1:41745"]
    }
  }
}
```

### 3. 日常配对与协作操作

1. 在工作台左侧「AI 协作」面板点击 **开启 AI 配对**（会生成 3 分钟内有效的一次性配对码，形如 `XXXXX-XXXXX`）。
2. 在你的 MCP 客户端用自然语言下发指令（例如：`配对码 ABCDE-FGHIJ，保留第 1–4 小节和全部主旋律，给第 5–8 小节伴奏减密度`）。
3. 适配器仅将这 6 个固定工具暴露给模型：`musicbox_connect`、`musicbox_get_context`、`musicbox_inspect_score`、`musicbox_apply_batch`、`musicbox_validate`、`musicbox_request_status`。
4. 工作台支持随时介入：
   - **暂停 / 恢复 AI**：暂停后拒收新写入，恢复后模型必须重新调用 `musicbox_get_context` 获取新 `revision`；
   - **一键撤销（Ctrl+Z 或工具栏撤销）**：每批 `apply_batch` 仅记一条撤销历史，撤销同时自动暂停 AI 以防迟到写入覆盖用户操作；
   - **断开会话**：立即吊销当前连接凭据；旧标签页关闭、切换工程/版本也会作废旧凭据。

### 4. 安全与隐私提示

- 适配器所有诊断日志仅输出到 `stderr`，`stdout` 严格保留给 MCP JSON-RPC；`agent_token` 仅保存在适配器进程内存中，不落盘、不写入模型对话返回值。
- 本地桥接强制校验请求 `Host` 与浏览器 `Origin` 同源回环，忽略系统代理变量（`trust_env=False`），且**不会**读取未勾选「允许读取关联原谱」时的原谱数据。
- 若你使用的是连接云端大模型的 MCP 客户端，模型读取到的小节工作草稿音符数据取决于客户端自身的模型传输策略；若需全链路离线不联网，请配合本地大模型客户端使用。

