# 三十音八音盒 AI Agent 编曲工作台升级设计方案（路线 B：渐进式双模）

- **日期**：2026-12-05
- **选定路线**：路线 B · 渐进式双模工作台（Phase 1 实时协作脚手架升级 → Phase 2 Python 共享引擎与 Headless 无头模式 → Phase 3 音乐性评估与试听闭环）
- **核心目标**：在不破坏现有 30 音物理规则护栏、一键撤销、回环安全与人类在环试听体验的前提下，将工作台从“逐音符修补台”升级为 **AI Agent 顺手、高效、可验证、可独立运行的编曲脚手架**。

---

## 1. 现状与核心约束

基于当前仓库源码核查：

1. **安全与规则底座已成型**：精确有理数 IR（Python `Fraction` / 前端 `BigInt`）、实时提示 [liveMechanismHints.ts](../../web/src/liveMechanismHints.ts)、后端权威校验与导出回读 [service.py](../../musicbox_web/service.py)、回环隔离 + 一次性配对码 + 短时写租约 + 幂等 `request_id` + 原子撤销栈 [agent_bridge.py](../../musicbox_web/agent_bridge.py)。
2. **当前 AI 编曲的 5 个主要瓶颈**：
   - **颗粒度过低**：[agentEdits.ts](../../web/src/agentEdits.ts) 仅提供 5 个单音级操作（`add_note / update_note / delete_note / assign_track / append_measures`），且双边硬编码 `MAX_BATCH_OPS = 32`、`MAX_APPEND_MEASURES_PER_OP = 4`。改 BPM、建分轨、清空/复制/移调乐句、画力度包络均缺失。
   - **提案能力受限**：`propose_phrase`（[phrase.ts](../../web/src/phrase.ts)）只支持 4 种固定规则变换，AI 无法提交自由编排的候选音符列表供人类 A/B 对照试听；且 `agentLink.ts:447` 的 `capabilities.operations` 漏报了 `propose_phrase`。
   - **缺少宏观音乐感知**：`musicbox_get_context` 仅给小节头（>64 小节截断）和前 24 条规则提示；`musicbox_inspect_score` 每次最多 8 小节/128 音，仅返回绝对分数拍 `onset_q`（缺 `beat_in_measure` 和原谱 `source_ref`）。[arrange.py](../../musicbox_core/arrange.py) 中现成的和声窗口、声部角色、改动溯源分析未对 AI 暴露。
   - **试错成本高 & 试听阻塞**：缺少 `dry_run` 预演与 30 音 1q 冷却占用查询，AI 写伴奏只能“落盘 → 看冲突 → 再修补”，污染撤销栈；同时 `App.tsx` 的 `isEditorBusyNow()` 在用户播放试听时直接拒收所有 `apply_batch`（连非破坏性的 `propose_phrase` 也会返回 `EDITOR_BUSY`）。
   - **强绑前端窗口**：所有 AI 命令执行寄生在 ~7000 行单体 [App.tsx](../../web/src/App.tsx) 中，无法无头批处理编曲或做自动化编曲评测。
3. **兼容性硬约束**：
   - [test_w8_mcp.py](../../tests/test_w8_mcp.py) 精确断言 `list_tools()` 工具名列表；升级工具集时需同步更新契约测试与 [agent/USAGE.md](../../agent/USAGE.md)。
   - `server.py` 已经只通过 `client.connect()` 和 `client.invoke_tool(kind, payload)` 两个方法通信，天然支持注入不同后端实现（Live vs Headless）。
   - 现有 6 个工具名称与既有参数保持 **100% 向后兼容**（仅新增可选字段与新 op）。

---

## 2. 目标总体架构

```mermaid
flowchart TB
    LLM["外部 MCP 客户端<br/>(Claude / Cursor / Codex / 本地模型)"]
    MCP["musicbox_agent_mcp/server.py<br/>统一 MCP 工具 + Resources + Prompts"]
    PROTO["WorkbenchBackend Protocol<br/>connect() / invoke_tool(kind, args)"]

    LIVE["LoopbackAgentClient<br/>(Live 窗口模式 · 默认)"]
    HEADLESS["HeadlessAgentSession<br/>(Headless 无头模式 · --headless --workspace)"]

    BRIDGE["musicbox_web/agent_bridge.py<br/>回环 HTTP 桥 + 写租约 + 长轮询"]
    UI["Web / Desktop GUI<br/>App.tsx → agentCommandRunner.ts<br/>实时卷帘 · Tone.js 试听 · A/B 乐句对比 · Ctrl+Z"]

    CORE["musicbox_core 共享领域层"]
    OPS["musicbox_core/agent_ops.py<br/>批量编辑原语 + dry_run (Phase 2)"]
    ANALYSIS["musicbox_core/analysis.py<br/>全曲概览 · 冷却占用 · 音乐性体检 (复用 arrange.py)"]
    CORE_API["POST /api/v1/analyze-score<br/>POST /api/v1/arrange / validate / export"]
    CONFORM["tests/fixtures/agent_ops_conformance.json<br/>TS & Python 双端黄金一致性夹具"]

    LLM <-->|stdio JSON-RPC| MCP
    MCP --> PROTO
    PROTO --> LIVE
    PROTO --> HEADLESS

    LIVE <-->|127.0.0.1 HTTP| BRIDGE
    BRIDGE <-->|poll / authorize / result| UI
    UI -->|只读分析 / 校验 / 编曲| CORE_API
    CORE_API --> CORE

    HEADLESS --> OPS
    HEADLESS --> ANALYSIS
    HEADLESS --> CORE
    CORE --> ANALYSIS

    CONFORM -.->|Vitest 校验| UI
    CONFORM -.->|unittest 校验| OPS
```

**关键架构原则**：
1. **分析与评估只写一份（Single Source of Truth in Python）**：全曲结构概览（含和弦窗口推断）、音高冷却窗分析、音乐性软体检全部落在 `musicbox_core/analysis.py`，Live 模式通过同源 `/api/v1/analyze-score` 调用，Headless 模式直接内存调用，避免前后端重复实现乐理算法。
2. **编辑原语双端同契约防漂移**：Phase 1 先在前端 `agentEdits.ts` 实现新原语（同步从 `App.tsx` 抽出 `agentCommandRunner.ts`）；Phase 2 在 Python 实现 `musicbox_core/agent_ops.py` 供 Headless 使用，并用 `tests/fixtures/agent_ops_conformance.json` 让 Vitest 与 Python `unittest` 共同校验逐字节/逐事件一致。
3. **Live 与 Headless 权限严格隔离**：Live 模式**绝不**暴露本地文件系统读写工具（仍由浏览器 IndexedDB + 用户原生保存对话框兜底）；`musicbox_workspace` 文件工具仅在显式传入 `--headless --workspace <dir>` 时注册，且严格限制路径在 `<dir>` 沙箱内（防 `..`、符号链接逃逸与硬链接覆写）。

---

## 3. MCP 工具面与知识脚手架设计

### 3.1 工具清单（克制收敛，不制造 Tool Explosion）

| 工具名 | 状态 | 模式 | 核心职责 |
|---|---|---|---|
| `musicbox_connect` | 已有 | Live | 使用一次性配对码建立回环授权（凭据不回显模型） |
| `musicbox_get_context` | 增强 | Live / Headless | 当前 revision、权限、音轨、速度、30 音 profile、**方案组分析摘要**、**待采用乐句候选列表**、完整 `capabilities`（含 `propose_phrase` 与新原语） |
| `musicbox_get_overview` | **新增** | Live / Headless | **全曲望远镜**：一次返回全曲逐小节结构摘要（不截断 64 小节）、调性/和弦走向、密度曲线、音域、规则问题热力图与重复段落线索 |
| `musicbox_inspect_score` | 增强 | Live / Headless | 分段读音符（上限 `8→16` 小节，`128→256` 音/页）；每音补 `beat_in_measure`、`measure_offset_q`、`source_ref`；可选 `include_occupancy=true` 返回 30 音冷却占用窗 |
| `musicbox_apply_batch` | 增强 | Live / Headless | 原子批量编辑（上限 `32→128` 条）；支持 **`dry_run: true`** 预演不落盘；新增 6 个编曲级原语；`propose_phrase` 支持 **`mode: "custom"`** 自由音符提案 |
| `musicbox_validate` | 增强 | Live / Headless | 权威 30 音机械规则校验；新增可选 `include_musicality=true` 返回软性音乐性体检报告（不阻断导出） |
| `musicbox_request_status` | 已有 | Live / Headless | 按 `request_id` 查批次最终回执（Headless 同步返回内存记录） |
| `musicbox_arrange_preview` | **新增** | Live / Headless | 复用 `musicbox_core` 编曲引擎：查看原谱声部建议/自动编曲 `analysis` & `changes`，或按指定参数生成候选方案（Live 中需 `commit_as_group=true` 才新增方案组，默认只返回预览摘要） |
| `musicbox_workspace` | **新增** | **仅 Headless** | 工程生命周期：`new_score`、`import_file`、`open_project`、`save_project`、`export_file`（含回读校验）、`undo`、`redo`、`list_variants`、`switch_variant`、`adopt_phrase` |

### 3.2 MCP Resources & Prompts（领域知识脚手架）

在 `server.py` 注册只读资源与可复用提示模板，把领域常识沉淀进脚手架而非消耗每轮对话：
- **Resource `musicbox://guide/30-note-arranging`**：
  - 30 音精确音高与分区表（低音稀疏区 `F3/G3/C4`、中音自然音区 `D4–A4` 无半音、核心全音阶+半音区 `Bb4–F6`、高音稀疏区 `G6/A6`）；
  - 八音盒无制音器物理特性（所有拨响音自然延音共鸣，低音频繁换和弦易浑浊、小二度/大七度紧邻堆积发刺）；
  - 经典织体配方（简洁柱式/根五低音、华尔兹 3/4 邦-恰-恰、流动 8 分分解/阿尔贝蒂低音、副歌高八度叠音呼应）；
  - 力度分层建议（主旋律 `92–112`、低音根音 `72–88`、内声部填充 `52–70`）。
- **Resource `musicbox://profile/30-note`**：结构化 JSON（允许 MIDI/音名、缺音列表、每个音级拥有的八度数 `cardinality`、BPM 范围、最小同音间隔 `1q`）。
- **Prompt `arrange_from_piano` / `reharmonize_section` / `polish_and_fix`**：标准编曲 SOP（先 `get_overview` → 定段落与织体规划 → 查 `include_occupancy` → `dry_run` 预演 → `propose_phrase(custom)` 或 `apply_batch` → `validate(include_musicality=true)`）。

---

## 4. 关键接口 Schema 详细设计

### 4.1 `musicbox_get_overview`

**入参**：
```python
target: Literal["working", "source"] = "working"
from_measure: int | None = None   # 省略则全曲
to_measure: int | None = None     # 省略则全曲
include_harmony: bool = True      # 复用 arrange._infer_chord_for_window
```

**返回（`data`）**：
```json
{
  "target": "working",
  "revision": "win_1:flowing:1:4",
  "measure_count": 32,
  "total_q": "128",
  "note_count": 318,
  "tempos": [{ "onset_q": "0", "quarter_bpm": "132" }],
  "key_hint": { "tonic": "C", "mode": "major", "confidence": 0.84 },
  "pitch_range": { "min_midi": 53, "min_pitch": "F3", "max_midi": 88, "max_pitch": "E6" },
  "used_pitches_count": 21,
  "arrangement_meta": {
    "transpose": 2,
    "time_scale": "1",
    "melody_part": "P1",
    "octave_adjusted_count": 4
  },
  "issue_summary": {
    "total": 2,
    "by_code": { "repeat_gap": 2 },
    "measures_with_issues": [12, 24]
  },
  "measures": [
    {
      "measure": 1,
      "meter": "4/4",
      "start_q": "0",
      "end_q": "4",
      "total_notes": 9,
      "by_track": { "melody": 4, "accompaniment": 5 },
      "density_per_q": 2.25,
      "melody_range": ["C5", "G5"],
      "bass_pitch": "C4",
      "chords": ["C", "G"],
      "issue_count": 0
    }
  ],
  "repeat_sections_hint": [
    { "measures": [1, 4], "similar_to": [9, 12], "similarity": 0.92 }
  ]
}
```
> **Token 预算控制**：每小节仅约 35–45 tokens，一首 64 小节完整曲目总览仅 ~2.5k tokens，一次调用即可替代原先 8–12 次分页翻谱。

### 4.2 `musicbox_inspect_score` 增强字段

- 单次最大跨度：`MAX_INSPECT_SPAN`: `8 → 16`；单页最大音符：`MAX_INSPECT_PAGE_NOTES`: `128 → 256`。
- 新增可选入参：
  - `include_source_refs: bool = False`（默认 `false` 省 token，开启时返回首条 `source_ref` 便于对照原谱与八度折返）
  - `include_occupancy: bool = False`（开启时返回查询区间内每个已出现 MIDI 音高的击发点列表，以及按 `occupancy_grid_q`（默认 `"1/2"`）计算的跨轨冷却阻塞状态）
- 每条音符新增只读计算字段（**向后兼容，不改已有字段**）：
  ```json
  {
    "id": "usr_00012",
    "midi": 72,
    "pitch": "C5",
    "onset_q": "17/2",
    "duration_q": "1/2",
    "velocity": 96,
    "measure": 3,
    "measure_offset_q": "1/2",
    "beat_in_measure": "3/2",
    "on_strong_beat": false,
    "track_id": "melody",
    "role": "melody",
    "voice": "1"
  }
  ```
  其中 `measure_offset_q = onset_q - measure.start_q`（以四分音符为单位），`beat_in_measure = 1 + measure_offset_q * beat_type / 4`（1-based 乐理拍号位置，例如 4/4 拍第 3 小节 `onset_q=17/2` → `measure_offset_q="1/2"` → `beat_in_measure="3/2"` 即第 1.5 拍；6/8 拍则以八分音符为 1 拍）。
- `include_occupancy: true` 返回：
  ```json
  "occupancy": {
    "min_repeat_q": "1",
    "strikes_by_midi": {
      "72": ["7", "17/2", "10"]
    },
    "edge_buffer_q": "1"
  }
  ```
  注意包含 `[from_measure.start_q - 1q, to_measure.end_q + 1q]` 边界前后 1q 内的邻接击音，防止 AI 在小节交界处写音时踩中上一小节尾音或下一小节头音的 1q 冷却！

### 4.3 `musicbox_apply_batch` 新增原语与 `dry_run`

- **顶层参数增强**：
  - `MAX_BATCH_OPS`: `32 → 128`（前后端常量同步，按“操作条数”计；为防止单批范围操作膨胀，追加结果音符总增量护栏 `MAX_BATCH_NOTE_DELTA = 1024`）。
  - `dry_run: bool = False`：
    - 在内存副本上执行整批 `operations`，计算 `stats`、新增/消除的 `live_hints` diff（`added_hints`、`resolved_hints`、`remaining_hint_count`）；
    - **不申请写租约、不修改 `editorSession`、不入 Undo 栈、不递增 `revision`、不记录 `appliedAgentRequests`**；
    - **允许在用户播放试听时运行**（不触发 `EDITOR_BUSY`）。
- **新增 6 个编曲级原语**（全部为纯函数、原子事务、失败整批回滚、作为单条 Undo 记录）：

| `op` | 字段 | 语义与安全护栏 |
|---|---|---|
| `clear_range` | `from_measure`, `to_measure`, `track_id?`, `preserve_melody: bool = true` | 删除起拍落在 `[from, to]` 内的目标音符；`preserve_melody=true` 时保护旋律音（`role=="melody"` 或归属 `melody` 轨），避免误删主旋律 |
| `copy_range` | `from_measure`, `to_measure`, `target_measure`, `source_track_id?`, `target_track_id?`, `transpose_semitones: int = 0`, `snap_to_allowed: Literal["error","nearest_octave","skip"] = "error"`, `overwrite_target: bool = false`, `preserve_melody: bool = true` | 按小节内相对偏移复制乐句到 `target_measure`（要求目标拍长匹配或自动截断告警；谱尾不足时自动扩充小节，受 `MAX_SCORE_MEASURES` 限制）；`transpose_semitones` 默认要求结果全部落入 30 音，超界按 `snap_to_allowed` 策略明确处理 |
| `transpose_range` | `from_measure`, `to_measure`, `semitones: int`（非 0，`-36..36`）, `track_id?`, `note_ids?`, `preserve_melody: bool = false` | 对指定范围/音轨/音符集批量移调或移八度；任意目标音不在 30 音内则整批报错返回 `DISALLOWED_PITCH` 与 offending `note_id` |
| `set_velocity_curve` | `from_measure`, `to_measure`, `start_velocity: 1..127`, `end_velocity: 1..127`, `curve: Literal["linear","ease_in","ease_out"] = "linear"`, `track_id?`, `accent_downbeat: int = 0`（`-20..20`） | 一键做渐强（crescendo）、渐弱（diminuendo）与强拍重音，显著提升八音盒试听表现力 |
| `set_tempo` | `bpm: str \| int`（`100..220` 精确有理数）, `onset_q: str = "0"`, `mode: Literal["replace_single","upsert_point","remove_point"] = "replace_single"` | 改全曲单一速度，或在指定拍位新增/修改/删除变速点；严格校验 `100 <= bpm <= 220` 与 `onset_q >= 0` |
| `create_track` | `name: str`（1..40 字）, `timbre: AuditionTimbre \| "inherit" = "inherit"`, `volume: float = 1.0`, `track_id?: str` | 复用 [editorTracks.ts](../../web/src/editorTracks.ts) `addTrackOnScore`（受 `MAX_EDITOR_TRACKS = 8` 限制），返回新建 `track_id` 供同批或后续 `add_note`/`assign_track` 使用 |

- **放宽 `append_measures`**：`count: 1..32`（单批总小节受 `MAX_SCORE_MEASURES = 5000` 保护）。
- **增强 `add_note` 的 `onset_q` 可选写法**：保持 `onset_q` 精确分数拍必填向后兼容；新增可选 `measure: int` + `measure_offset_q: str` 二选一语法糖（例如 `{"op":"add_note","midi":72,"measure":5,"measure_offset_q":"1/2","duration_q":"1/2"}`），极大降低 LLM 跨 20+ 小节心算绝对分数拍出错率！

### 4.4 `propose_phrase` 支持自由音符提案（`mode: "custom"`）

扩展 [phrase.ts](../../web/src/phrase.ts) 的 `PhraseMode`：
```ts
export type PhraseMode =
  | "thin_accompaniment"
  | "octave_up"
  | "octave_down"
  | "match_register"
  | "custom";
```
当 `mode === "custom"` 时：
- 允许传入 `notes: Array<{ midi: number; onset_q?: string; measure?: number; measure_offset_q?: string; duration_q: string; velocity?: number; track_id?: string }>`（上限 256 个音），替换 `[from_measure, to_measure]` 内目标 `track_id` 的音符；
- `lock_melody: true`（默认）时严格保证主旋律音符集合（midi / onset / duration）与原谱完全一致，任何越权改动直接拒绝；
- 自动调用 `collectLiveMechanismHints(after, profile)` 校验并附带 `mechanism_issue_count` 与 `issues`（允许用户看到是否有冲突后再决定是否采用，或设 `require_clean: true` 默认要求无新增冲突）；
- **扩展 `describePhraseChanges`**：除音高修改与删除外，支持展示新增音符（`fromMidi: null, toMidi: midi`），以便 [PhrasePanel.tsx](../../web/src/PhrasePanel.tsx) 正确高亮显示 AI 新写的分解和弦/对位旋律；
- **解除试听期阻塞**：在 `App.tsx` 中，当 `apply_batch` 仅包含 `propose_phrase` 或 `dry_run === true` 时，**仅检查弹窗/拖拽手势忙，不再因 `isAuditionActive`（正在播放试听）返回 `EDITOR_BUSY`**——让用户可以边循环听曲子边等 AI 推新候选！

### 4.5 软性音乐性体检（`musicbox_validate(..., include_musicality=true)`）

由 `musicbox_core/analysis.py` 计算，**独立于硬性机芯规则 `passed`（绝不阻断导出）**：

```json
"musicality": {
  "metrics": {
    "avg_density_per_q": 2.4,
    "peak_density_per_q": 5.0,
    "peak_density_measure": 17,
    "voice_crossing_count": 3,
    "low_register_mud_count": 2,
    "close_dissonance_count": 1,
    "silent_measures": [16],
    "register_balance": { "low_F3_B4": 0.24, "mid_C5_B5": 0.52, "high_C6_A6": 0.24 },
    "melody_accomp_velocity_gap": 24.5
  },
  "suggestions": [
    {
      "code": "low_register_mud",
      "severity": "advisory",
      "measure": 6,
      "onset_q": "21",
      "message": "第 6 小节低音区（≤E4）1 拍内出现多次换音，八音盒无制音器易产生共鸣浑浊，建议拉长根音间隔。",
      "event_ids": ["acc_00018", "acc_00019"]
    }
  ]
}
```
覆盖的启发式检测项（全部基于物理声学与 30 音特征，纯确定性计算）：
1. `voice_crossing`：同一时刻伴奏音高 ≥ 主旋律音高（导致八音盒单音色下旋律被掩蔽）；
2. `low_register_mud`：`midi <= 64`（E4 及以下）在 `< 2q` 窗口内出现非同度/非八度的密集低音碰撞；
3. `close_dissonance`：同拍或 `<= 1/2q` 延音窗内出现小二度（1 半音）或大七度（11 半音）强撞音；
4. `density_spike`：单小节击音密度超过全曲均值 2.2 倍且 `>= 5/q`；
5. `high_register_crowding`：`midi >= 86`（D6 及以上）连续高频密集击音（实体机芯尖锐刺耳）；
6. `flat_velocity_layering`：主旋律与伴奏平均试听力度差 `< 10`（层次感不足）。

### 4.6 Headless 无头模式（`musicbox_workspace`）

启动方式（[musicbox_agent_mcp/__main__.py](../../musicbox_agent_mcp/__main__.py)）：
```bash
# Live 模式（默认，行为不变）
musicbox-agent-mcp --workbench-url http://127.0.0.1:41735

# Headless 模式（无需浏览器/桌面窗口）
musicbox-agent-mcp --headless --workspace D:\path\to\arranging-dir
```

安全与状态模型：
- `HeadlessAgentSession` 在进程内持有：当前 `ProjectV1`（完全复用 `.musicbox.json` v1 schema，**无头编完的工程可直接拖进桌面/浏览器工作台打开试听与手改！**）、单步 Undo/Redo 历史（最多 200 步）、`phrase_candidates` 列表、`request_id` 幂等表与递增 `revision` 令牌（`headless:<slot>:<gen>`）。
- 所有 `import_file` / `open_project` / `save_project` / `export_file` 路径均强制解析后校验 `workspace_root in resolved.parents`（或相等），禁止越界读取、符号链接逃逸和硬链接覆写源文件。
- `export_file` 直接调用 [service.py](../../musicbox_web/service.py) 的 `export_wire_revision`，保证与 GUI 导出 **100% 相同的 30 音规则 + 独立回读校验**。
- `musicbox_connect` 在 Headless 模式下返回 `{"ok": true, "data": {"connected": true, "mode": "headless"}}`，或直接不注册；推荐仍保留并返回 `mode: "headless"` 提示，以减少通用 prompt 适配分支。

---

## 5. `App.tsx` 解耦策略（随升级顺势瘦身）

不推倒重写 `App.tsx`，按“只抽本次改动的逻辑”做外科手术式拆分：
1. 新建 `web/src/agentCommandRunner.ts`：把 [App.tsx](../../web/src/App.tsx#L4413-L4850) 中 ~440 行的 `executePolledAgentCommand` 移出，改为接收显式 `AgentRunnerDeps` 接口（refs 只读视图与提交回调），使所有 Live 命令分发逻辑可在 Vitest 中直接单测（不再只能靠慢速 Playwright）。
2. 新建 `musicbox_core/analysis.py`：承载 `build_score_overview`、`build_pitch_occupancy`、`evaluate_musicality`，复用 `arrange.py` 中的 `CHORD_TEMPLATES` / `_infer_chord_for_window`。
3. 新建 `musicbox_core/agent_ops.py`（Phase 2）：实现与 `web/src/agentEdits.ts` 完全同构的批量操作执行器与 `dry_run`、`build_phrase_candidate`。
4. 新建 `musicbox_agent_mcp/headless.py`（Phase 2）：实现 `HeadlessAgentSession` 与 `.musicbox.json` 读写（兼容前端 gzip+base64 与明文 JSON v1 两种编码）。

---

## 6. 分期实施路线与验收标准

### Phase 1 · 实时协作脚手架升级（预计 1–2 个迭代，立竿见影）

| 子任务 | 涉及文件 | 验收标准 |
|---|---|---|
| **1A. Python 共享分析引擎与 API** | 新增 `musicbox_core/analysis.py`；修改 `musicbox_web/service.py`、`musicbox_web/app.py` | 新增 `POST /api/v1/analyze-score`（支持 `overview` / `musicality`）；单测覆盖 4/4、3/4、6/8、>64 小节、变速谱与全部 6 项音乐性指标 |
| **1B. MCP 感知增强与知识资源** | `musicbox_agent_mcp/server.py`、`musicbox_web/agent_bridge.py`、`web/src/agentLink.ts` | 新增 `musicbox_get_overview`；`inspect_score` 放宽至 16 小节/256 音，补 `beat_in_measure`、`measure_offset_q`、`include_source_refs`、`include_occupancy`（含前后 1q 边界）；注册 `musicbox://guide/30-note-arranging` 与 `musicbox://profile/30-note`；补全 `capabilities.operations` |
| **1C. 批量编曲原语与 `dry_run`** | `web/src/agentEdits.ts`、`musicbox_web/agent_bridge.py`、`musicbox_agent_mcp/server.py` | `MAX_BATCH_OPS=128`、`append_measures<=32`、`add_note` 支持 `measure+measure_offset_q`；实现 `clear_range / copy_range / transpose_range / set_velocity_curve / set_tempo / create_track`；实现 `dry_run: true`（不改谱、不入 Undo、试听期可用） |
| **1D. 自由音符 `propose_phrase` + 解除试听阻塞** | `web/src/phrase.ts`、`web/src/PhrasePanel.tsx`、`web/src/agentCommandRunner.ts`（从 `App.tsx` 抽出） | 支持 `mode: "custom"` 自由音符提案（默认锁旋律），UI 正确展示新增/修改/删除 diff 并支持 A/B 试听与采用；播放试听时允许 `propose_phrase` 与 `dry_run` |
| **1E. `musicbox_arrange_preview` + 契约/E2E 回归** | `server.py`、`agent_bridge.py`、`agentCommandRunner.ts`、`tests/test_w8_mcp.py`、`agent/USAGE.md` | AI 可读取当前方案组 `analysis`/`changes`、查询 `suggest_source_roles`、预览/生成自动编曲方案组；更新 `test_w8_mcp.py` 与文档，全量单测 + 前端构建 + 关键 Playwright E2E 通过 |

### Phase 2 · Python 共享编辑层与 Headless 无头模式（预计 1–2 个迭代）

| 子任务 | 涉及文件 | 验收标准 |
|---|---|---|
| **2A. 双端黄金一致性夹具** | 新增 `tests/fixtures/agent_ops_conformance.json`；Vitest + Python 驱动 | 覆盖全部 11 种 op 的正常路径、原子回滚、`measure+measure_offset_q`、`dry_run` 与错误码 |
| **2B. `musicbox_core/agent_ops.py` & `.musicbox.json` Python 编解码** | 新增 `musicbox_core/agent_ops.py`、`musicbox_core/project_io.py` | 100% 通过黄金夹具；Python 写出的 `.musicbox.json` 在前端 `decodeProjectFile` 零误差打开，反之亦然 |
| **2C. `HeadlessAgentSession` 与 `musicbox_workspace`** | 新增 `musicbox_agent_mcp/headless.py`；修改 `musicbox_agent_mcp/__main__.py`、`server.py` | 支持 `--headless --workspace <dir>` 端到端跑通：`import_file` → `arrange_preview` → `get_overview` → 多轮 `apply_batch` → `propose_phrase` → `adopt_phrase` → `validate` → `save_project` → `export_file`；路径穿越/符号链接/硬链接覆写全部被拦截 |
| **2D. 打包适配** | `desktop/MusicBoxWorkbench.spec` | `MusicBoxAgent.exe --headless --workspace ...` 在独立桌面便携包内脱离仓库 `.venv` 正常运行 |

### Phase 3 · 进阶体验与自动评测（按需扩展）

1. **轻量级离线 WAV 渲染（Headless 可选）**：提供纯 Python（简单正弦+泛音衰减合成）或复用现有 Web Audio 渲染，让多模态音频模型或批处理评测脚本能直接产出试听片段。
2. **AI 编曲基准评测集（Eval Harness）**：准备 5–8 首不同风格/拍号/速度的合成参考 MIDI（含 3/4 华尔兹、慢曲 48 BPM、密集重复音、变调曲），自动统计 AI 编曲的工具调用轮数、一次通过率、机械冲突归零率与 `musicality` 指标。
3. **可选 `App.tsx` 播放头性能拆解**：将 RAF 60fps 播放头读数下沉为订阅 `playheadSource` 的独立子组件，改善 AI 实时协作 + 人类连续试听时的 CPU 占用。

---

## 7. 风险与防护

| 风险 | 影响 | 防护措施 |
|---|---|---|
| 前后端 `agentEdits` 语义漂移（Phase 2） | 同一批 `operations` 在 Live 和 Headless 结果不同 | 黄金 JSON 一致性夹具纳入双端 CI/单测；有理数全部规范化最简分数字符串 |
| `copy_range` / `MAX_BATCH_OPS=128` 放大单批改动 | AI 一次写入大量音符导致性能卡顿或误删 | 增设 `MAX_BATCH_NOTE_DELTA=1024` 与 `MAX_SCORE_MEASURES=5000` 护栏；`clear_range` 默认 `preserve_melody=true`；整批仍绑定单条 `Ctrl+Z` 撤销 |
| 放开试听期 `propose_phrase` 引发状态竞态 | 正在播放候选时候选列表更新 | `propose_phrase` 只向候选列表追加新 `entry`，绝不修改当前正在播放的 `targetRevision` 或切换播放源 |
| Headless 文件工具路径逃逸 | 读取/覆写工作区外文件 | 严格 `resolve()` + 禁止符号链接越界 + `os.path.samefile` 禁止覆写输入源谱；Live 模式完全不注册该工具 |
| 桌面包 `MusicBoxAgent.exe` 体积膨胀（Phase 2） | `MusicBoxAgent.exe` 需加载 `musicbox_core` | 便携包本身已与 `MusicBoxWorkbench.exe` 共享 `_internal\` 目录，零重复打包体积增量 |

---

## 8. 关键决策确认点

1. **Phase 1 是否先落 `musicbox_arrange_preview` 的“只读分析 + 预览”，还是同时允许 AI 写入新方案组？**（建议：支持只读分析/预览，写入新方案组作为显式参数 `commit_as_group=true`，且不自动切走当前已授权的协作槽位，避免触发跨方案自动断开。）
2. **工具命名与数量**：Live 模式从 6 个扩到 8 个（新增 `musicbox_get_overview`、`musicbox_arrange_preview`），Headless 额外加 1 个 `musicbox_workspace`；是否接受同步更新 [test_w8_mcp.py](../../tests/test_w8_mcp.py) 中固定 6 工具的断言？
3. **实施节奏**：建议先完成 **Phase 1（1A → 1B → 1C → 1D → 1E）** 并用真实 MCP 客户端试编一首曲子验收体感，再启动 **Phase 2（Headless 双模）**。
