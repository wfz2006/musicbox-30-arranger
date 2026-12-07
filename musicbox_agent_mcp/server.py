"""MCP stdio server exposing Thirty-Note Music Box Workbench tools, resources, and prompts."""
from __future__ import annotations

import json
from typing import Annotated, Any, Literal, Union

from mcp.server import MCPServer
from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .client import LoopbackAgentClient

_SERVER_INSTRUCTIONS = (
    "你正在通过本地回环 MCP 适配器协同编辑「三十音八音盒（30-Note Music Box）」工作台的当前乐谱。\n"
    "严格遵守以下规则与编曲工作流：\n"
    "1. 连接与恢复：开始协作、切换聊天或工具重新连接后，先调用 musicbox_get_context 尝试恢复已有授权。仅在 NOT_CONNECTED 时请用户提供新配对码，"
    "通过 musicbox_connect(pair_code) 连接；收到 SESSION_CLOSED 或 PROCESS_RESTARTED 时，先再读一次上下文检查是否已有新配对；"
    "若遇到 SESSION_SUSPENDED 或 WORKBENCH_TIMEOUT，恢复后先用 musicbox_request_status(request_id) 核对已提交批次的回执。\n"
    "2. 先看全局再下刀：读取上下文后，优先调用 musicbox_get_overview 获取全曲逐小节密度、音域、和弦走向、重复段落与冲突热力图；"
    "需要深入某段时再用 musicbox_inspect_score（单次最多 16 小节，每音含 beat_in_measure 与 measure_offset_q，可选 include_occupancy=true 查看 1q 同音冷却占用）。"
    "若遇到 REVISION_CONFLICT，先重新调用 musicbox_get_context 获取最新 revision。\n"
    "3. 善用编曲级原语与预演：提交编辑使用 musicbox_apply_batch（单批最多 128 条操作，支持 dry_run=true 先预演冲突而不落盘）。"
    "优先使用 clear_range / copy_range / transpose_range / set_velocity_curve / set_tempo / create_track 等高层原语，"
    "add_note 支持 onset_q 或 (measure + measure_offset_q) 相对拍位以减少拍点计算误差；"
    "每批成功后检查回执返回的 live_hints（若截断再用 musicbox_validate 核查）。\n"
    "4. 候选对照试听：用户要求乐句试改、不同伴奏织体对比或局部精修时，在 apply_batch 单独提交 propose_phrase（支持内置模式及 mode='custom' 自由音符列表，默认 lock_melody=true 保护主旋律）。"
    "propose_phrase 与 dry_run 在用户正在试听播放时也可安全提交。\n"
    "5. 自动编曲分析复用：对已导入钢琴原谱的工程，可调用 musicbox_arrange_preview 查看当前方案的 analysis/changes、原谱声部角色建议或参数化预览新编曲。\n"
    "6. 30 音八音盒音乐性要点（详见资源 musicbox://guide/30-note-arranging）：\n"
    "   - 低音区仅 F3/G3/C4 可用且八音盒无制音器，低音换音宜留 ≥2q 避免共鸣浑浊；\n"
    "   - 中音区 D4–A4 无升降号，全半音覆盖在 Bb4–F6；\n"
    "   - 避免伴奏高于主旋律造成单音色掩蔽，拉开主旋律（92–112）与伴奏（52–75）力度层次。\n"
    "7. 验收闭环：完成一轮编配后务必调用 musicbox_validate(expected_revision, include_musicality=true)，确认硬性机芯规则通过并结合软性音乐性建议向用户汇报对照。"
)

_ARRANGING_GUIDE_MD = """# 三十音八音盒（30-Note Music Box）AI 编曲法则

## 1. 音列与音区分布（精确 30 音）
- **低音稀疏区（3 音）**：`F3 (53)`, `G3 (55)`, `C4 (60)` — 适合稳重根音/持续低音，换音间隔宜 ≥ 2q。
- **中音自然音区（5 音，无半音）**：`D4 (62)`, `E4 (64)`, `F4 (65)`, `G4 (67)`, `A4 (69)` — 仅白键可用，编配降号/升号调时注意避开缺失半音（如 F#4、Bb3、C#4 均不存在）。
- **核心全半音区（20 音）**：`Bb4 (70)` 至 `F6 (89)` 连续半音齐全（`Bb4, B4, C5, Db5, D5, Eb5, E5, F5, Gb5, G5, Ab5, A5, Bb5, B5, C6, Db6, D6, Eb6, E6, F6`）— 主旋律与和声核心黄金区。
- **高音稀疏区（2 音）**：`G6 (91)`, `A6 (93)` — 仅作高潮点缀，避免连续高频密集击音。

## 2. 物理与声学硬约束
- **速度范围**：`100 – 220 BPM`（四分音符）。
- **同音冷却**：同一 MIDI 音高在**全谱所有音轨合流后**相邻起音间距必须 `>= 1q`（一个四分音符）。
- **无制音器共鸣**：所有音拨响后自然衰减，无法“突然截断”，因此低音密集换音与相邻半音/大七度叠加极易发浑发刺。

## 3. 推荐织体与分层
- **力度分层**：主旋律 `92–112`；低音根音 `72–88`；中声部分解和弦/填充 `52–70`。
- **常用伴奏织体**：
  - *简洁版*：每小节第 1 拍低音根音 + 第 3 拍（或强弱拍）轻和弦音，留白充分。
  - *流动 4/4*：八分音符分解和弦（根-五-八-五 / 阿尔贝蒂低音），主旋律长音处填补呼吸。
  - *华尔兹 3/4*：第 1 拍低音根音 + 第 2、3 拍中音双音轻伴奏。
  - *副歌推进*：用 `copy_range` 复用 A 段伴奏框架，再通过高八度点缀与 `set_velocity_curve` 做渐强推进。
- **防碰撞流程**：写伴奏前调用 `musicbox_inspect_score(..., include_occupancy=true)` 查看窗口内前后 1q 占用，先用 `apply_batch(..., dry_run=true)` 零风险试算。
"""

_PROFILE_JSON = json.dumps(
    {
        "name": "30-Note Music Box",
        "min_bpm": 100,
        "max_bpm": 220,
        "min_repeat_q": "1",
        "allowed_midi": [
            53, 55, 60, 62, 64, 65, 67, 69, 70, 71,
            72, 73, 74, 75, 76, 77, 78, 79, 80, 81,
            82, 83, 84, 85, 86, 87, 88, 89, 91, 93,
        ],
        "zones": {
            "bass_sparse": [53, 55, 60],
            "mid_diatonic_only": [62, 64, 65, 67, 69],
            "core_chromatic": list(range(70, 90)),
            "treble_sparse": [91, 93],
        },
    },
    ensure_ascii=False,
    indent=2,
)


class NoteUpdateChanges(BaseModel):
    model_config = ConfigDict(extra="forbid")

    midi: int | None = Field(default=None, ge=0, le=127, description="可选新 MIDI 音高（0..127）。")
    onset_q: str | None = Field(
        default=None,
        description="可选新起拍位置，精确有理数拍字符串（以四分音符为 1q，如 '16'、'33/2'、'67/4'）。",
    )
    duration_q: str | None = Field(
        default=None,
        description="可选新时值，精确有理数拍字符串（如 '1/4'、'1/2'、'3/4'、'1'）。",
    )
    velocity: int | None = Field(default=None, ge=1, le=127, description="可选新试听力度（1..127）。")


class AddNoteOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["add_note"]
    midi: int = Field(ge=0, le=127, description="MIDI 音高，须在工作台支持机芯音高列表内。")
    onset_q: str | None = Field(
        default=None,
        description="精确分数拍起点（如 '16'、'33/2'）；也可省略改用 measure + measure_offset_q。",
    )
    measure: int | None = Field(default=None, ge=1, description="可选 1-based 小节号（与 measure_offset_q 搭配替代 onset_q）。")
    measure_offset_q: str | None = Field(
        default=None,
        description="可选小节内相对四分音符偏移（如 '0'、'1/2'、'3/2'，与 measure 搭配）。",
    )
    duration_q: str = Field(description="精确分数拍时值（如 '1/2'、'3/4'、'1'）。")
    velocity: int | None = Field(default=None, ge=1, le=127, description="可选力度（1..127，默认 80）。")
    track_id: str | None = Field(
        default=None,
        description="可选试听音轨 ID（如 'melody'、'accompaniment' 或自定义轨 ID；省略时使用工作台当前目标轨）。",
    )

    @model_validator(mode="after")
    def _require_onset_or_measure(self) -> "AddNoteOp":
        has_abs = self.onset_q is not None and bool(self.onset_q.strip())
        has_rel = self.measure is not None
        if not has_abs and not has_rel:
            raise ValueError("add_note 必须提供 onset_q 或 measure（配可选 measure_offset_q）。")
        return self


class UpdateNoteOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["update_note"]
    note_id: str = Field(min_length=1, description="要更新的已有音符 ID。")
    changes: NoteUpdateChanges = Field(description="要变更的字段（至少包含一项）。")


class DeleteNoteOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["delete_note"]
    note_id: str = Field(min_length=1, description="要删除的已有音符 ID。")


class AssignTrackOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["assign_track"]
    note_id: str = Field(min_length=1, description="要变更试听音轨归属的已有音符 ID。")
    track_id: str = Field(min_length=1, description="目标编辑轨 ID（从当前工作台获取，支持自定义轨）。")


class AppendMeasuresOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["append_measures"]
    count: int = Field(ge=1, le=32, description="在谱尾追加空小节数量（单次 1..32）。")


class ClearRangeOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["clear_range"]
    from_measure: int = Field(ge=1, description="起始小节号（1-based）。")
    to_measure: int = Field(ge=1, description="结束小节号（须 >= from_measure）。")
    track_id: str | None = Field(default=None, description="可选仅清空指定音轨。")
    preserve_melody: bool = Field(default=True, description="默认 true 保护旋律音符不被误删。")


class CopyRangeOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["copy_range"]
    from_measure: int = Field(ge=1, description="源起始小节号。")
    to_measure: int = Field(ge=1, description="源结束小节号。")
    target_measure: int = Field(ge=1, description="目标起始小节号（若超出谱尾将自动扩充小节）。")
    source_track_id: str | None = Field(default=None, description="可选仅复制指定源音轨。")
    target_track_id: str | None = Field(default=None, description="可选复制到指定目标音轨。")
    transpose_semitones: int = Field(default=0, ge=-36, le=36, description="可选半音移调（默认 0）。")
    snap_to_allowed: Literal["error", "nearest_octave", "skip"] = Field(
        default="error",
        description="移调后若不在 30 音列表内时的处理策略：error（整批报错）/ nearest_octave（折返最近合法八度）/ skip（跳过）。",
    )
    overwrite_target: bool = Field(default=False, description="是否在粘贴前清空目标区间的目标轨音符。")
    preserve_melody: bool = Field(default=True, description="overwrite_target=true 时默认保护主旋律。")


class TransposeRangeOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["transpose_range"]
    from_measure: int = Field(ge=1, description="起始小节号。")
    to_measure: int = Field(ge=1, description="结束小节号。")
    semitones: int = Field(ge=-36, le=36, description="半音偏移（如 +12 升八度、-12 降八度，不可为 0）。")
    track_id: str | None = Field(default=None, description="可选仅移调指定音轨。")
    note_ids: list[str] | None = Field(default=None, description="可选仅移调指定音符 ID。")
    preserve_melody: bool = Field(default=False, description="是否跳过受保护的旋律音符。")


class SetVelocityCurveOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["set_velocity_curve"]
    from_measure: int = Field(ge=1, description="起始小节号。")
    to_measure: int = Field(ge=1, description="结束小节号。")
    start_velocity: int = Field(ge=1, le=127, description="起始力度（1..127）。")
    end_velocity: int = Field(ge=1, le=127, description="结束力度（1..127）。")
    curve: Literal["linear", "ease_in", "ease_out"] = Field(default="linear", description="力度包络曲线。")
    track_id: str | None = Field(default=None, description="可选仅作用于指定音轨。")
    accent_downbeat: int = Field(default=0, ge=-20, le=20, description="可选小节第 1 拍力度加权（-20..20）。")


class SetTempoOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["set_tempo"]
    bpm: str | int = Field(description="四分音符速度（100..220，支持精确分数字符串）。")
    onset_q: str = Field(default="0", description="生效拍位（默认 '0'）。")
    mode: Literal["replace_single", "upsert_point", "remove_point"] = Field(
        default="replace_single",
        description="replace_single（设为全曲单速度）/ upsert_point（新增或更新变速点）/ remove_point（删除指定拍位变速点）。",
    )


class CreateTrackOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["create_track"]
    name: str = Field(min_length=1, max_length=40, description="新音轨显示名称。")
    timbre: Literal["inherit", "music_box", "music_box_warm", "soft_music_box", "piano", "glockenspiel"] = "inherit"
    volume: float = Field(default=1.0, ge=0.0, le=1.0, description="音轨音量（0..1）。")
    track_id: str | None = Field(default=None, max_length=64, description="可选自定义 track_id。")


class CustomPhraseNote(BaseModel):
    model_config = ConfigDict(extra="forbid")

    midi: int = Field(ge=0, le=127)
    onset_q: str | None = None
    measure: int | None = Field(default=None, ge=1)
    measure_offset_q: str | None = None
    duration_q: str
    velocity: int | None = Field(default=None, ge=1, le=127)
    track_id: str | None = None


class ProposePhraseOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["propose_phrase"]
    from_measure: int = Field(ge=1)
    to_measure: int = Field(ge=1)
    mode: Literal["thin_accompaniment", "octave_up", "octave_down", "match_register", "custom"] = "thin_accompaniment"
    lock_melody: bool = True
    name: str | None = Field(default=None, max_length=80)
    track_id: str | None = None
    melody_track_id: str | None = None
    selected_note_ids: list[str] | None = None
    reference_from_measure: int | None = Field(default=None, ge=1)
    notes: list[CustomPhraseNote] | None = Field(
        default=None,
        description="仅 mode='custom' 时使用：替换目标轨在选区内的自由编排候选音符列表（最多 256 音）。",
    )
    require_clean: bool = Field(
        default=True,
        description="mode='custom' 时是否要求候选不引入新的机芯规则冲突（默认 true）。",
    )


AgentOperation = Union[
    AddNoteOp,
    UpdateNoteOp,
    DeleteNoteOp,
    AssignTrackOp,
    AppendMeasuresOp,
    ClearRangeOp,
    CopyRangeOp,
    TransposeRangeOp,
    SetVelocityCurveOp,
    SetTempoOp,
    CreateTrackOp,
    ProposePhraseOp,
]


def build_mcp_server(client: Any, *, headless: bool | None = None) -> MCPServer:
    """Create and configure an MCPServer bound exclusively to the given workbench backend."""
    is_headless = bool(getattr(client, "is_headless", False)) if headless is None else bool(headless)
    mcp = MCPServer(
        name="musicbox-workbench",
        instructions=_SERVER_INSTRUCTIONS,
        version="0.3.0" if is_headless else "0.2.0",
    )

    @mcp.resource(
        "musicbox://guide/30-note-arranging",
        name="30-note-arranging-guide",
        description="三十音八音盒音列分区、物理共鸣特性与编曲织体指南。",
        mime_type="text/markdown",
    )
    def resource_arranging_guide() -> str:
        return _ARRANGING_GUIDE_MD

    @mcp.resource(
        "musicbox://profile/30-note",
        name="30-note-profile",
        description="三十音八音盒精确 MIDI 音高列表、BPM 范围与同音冷却参数 JSON。",
        mime_type="application/json",
    )
    def resource_profile() -> str:
        return _PROFILE_JSON

    @mcp.prompt(
        name="arrange_from_piano",
        title="从钢琴原谱精修八音盒编曲",
        description="标准工作流：读取全曲概览与自动编曲分析，规划段落织体、预演并交付可试听精修稿。",
    )
    def prompt_arrange_from_piano(style: str = "温暖流动") -> str:
        return (
            f"请按以下流程协助将当前工作台乐谱精修为「{style}」风格的三十音八音盒作品：\n"
            "1. 调用 musicbox_get_context 与 musicbox_get_overview 把握全曲段落、和弦与密度分布；\n"
            "2. 如已授权原谱，调用 musicbox_arrange_preview(mode='status') 查看自动编曲的改动溯源；\n"
            "3. 先给出简短的段落编排计划，待逐段用 include_occupancy=true 检查冷却窗并用 dry_run=true 预演无冲突后再落盘或用 propose_phrase(mode='custom') 提供对照候选；\n"
            "4. 完成后运行 musicbox_validate(expected_revision, include_musicality=true) 汇报结果。"
        )

    @mcp.prompt(
        name="reharmonize_section",
        title="为指定段落提供两版伴奏织体对比",
        description="保护主旋律，使用 propose_phrase(mode='custom') 生成不同织体候选供用户在工作台 A/B 试听。",
    )
    def prompt_reharmonize_section(from_measure: int = 1, to_measure: int = 8) -> str:
        return (
            f"请保护主旋律不变，读取第 {from_measure}–{to_measure} 小节（含 include_occupancy=true），"
            "结合当前和声走向，用 propose_phrase(mode='custom', lock_melody=true) 分别提交一版「简洁留白」和一版「流动分解和弦」伴奏候选，"
            "让用户在工作台直接对照试听并选用。"
        )

    @mcp.prompt(
        name="polish_and_fix",
        title="消除机芯冲突并优化八音盒听感",
        description="先消除所有硬性机芯冲突，再结合 musicality 建议优化力度分层、低音共鸣与声部间距。",
    )
    def prompt_polish_and_fix() -> str:
        return (
            "请先调用 musicbox_get_context 和 musicbox_validate(expected_revision, include_musicality=true)：\n"
            "1. 优先保留主旋律线条，逐项消除 pitch_not_in_profile / duplicate_strike / repeat_gap 等硬性冲突；\n"
            "2. 再根据 musicality 建议处理 voice_crossing、low_register_mud 与力度分层（可用 set_velocity_curve）；\n"
            "3. 最后再次调用 musicbox_validate 确认 passed=true 后总结前后变化。"
        )

    @mcp.tool(
        name="musicbox_connect",
        title="连接三十音八音盒工作台",
        description=(
            "在 musicbox_get_context 确认没有可用授权后，使用工作台「AI 协作」面板显示的一次性配对码连接。"
            "凭据不会返回给模型。"
        ),
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=False,
            openWorldHint=False,
        ),
    )
    async def musicbox_connect(
        pair_code: Annotated[str, Field(min_length=1, max_length=32, description="工作台显示的一次性配对码（如 XXXXX-XXXXX）。")],
    ) -> dict[str, Any]:
        return await client.connect(pair_code)

    @mcp.tool(
        name="musicbox_get_context",
        title="获取工作台当前上下文",
        description=(
            "优先调用此工具恢复已有授权并读取当前协作窗口的实时状态、最新 revision、协作权限（editable / paused / allow_source_read / auth_epoch）、"
            "总小节数、拍号、速度、可用试听音轨、方案组分析摘要、待采用乐句候选、机芯 30 音支持表及当前机芯问题摘要。"
        ),
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def musicbox_get_context() -> dict[str, Any]:
        return await client.invoke_tool("get_context", {})

    @mcp.tool(
        name="musicbox_get_overview",
        title="获取全曲结构与和声概览",
        description=(
            "全曲望远镜：一次返回全曲（或指定小节区间）逐小节音符数、分轨密度、旋律音域、低音根音、推断和弦、调性提示、重复段落线索与冲突小节分布。"
            "编曲前优先调用此工具把握全局，避免盲目逐页翻音符。"
        ),
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def musicbox_get_overview(
        target: Annotated[
            Literal["working", "source"],
            Field(description="'working' 分析当前工作草稿；'source' 分析关联参考原谱（需用户授权）。"),
        ] = "working",
        from_measure: Annotated[int | None, Field(ge=1, description="可选起始小节号（省略则从第 1 小节开始）。")] = None,
        to_measure: Annotated[int | None, Field(ge=1, description="可选结束小节号（省略则到全曲末尾）。")] = None,
        include_harmony: Annotated[bool, Field(description="是否推断每小节和弦走向（默认 true）。")] = True,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "target": target,
            "include_harmony": include_harmony,
        }
        if from_measure is not None:
            payload["from_measure"] = from_measure
        if to_measure is not None:
            payload["to_measure"] = to_measure
        return await client.invoke_tool("get_overview", payload)

    @mcp.tool(
        name="musicbox_inspect_score",
        title="分段读取乐谱音符与冷却占用",
        description=(
            "按小节范围分页读取工作草稿（working）或关联原谱（source，需用户授权）的音符列表。"
            "单次跨度最多 16 小节、每页最多 256 个音符，每条音符附带 beat_in_measure 与 measure_offset_q；"
            "开启 include_occupancy=true 可同时查看窗口及前后 1q 边界内的 30 音冷却占用点。"
        ),
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def musicbox_inspect_score(
        from_measure: Annotated[int, Field(ge=1, description="起始小节号（从 1 开始）。")],
        to_measure: Annotated[int, Field(ge=1, description="结束小节号（须 >= from_measure，且单次最多查询 16 小节）。")],
        target: Annotated[
            Literal["working", "source"],
            Field(description="'working' 读取当前可编辑工作草稿；'source' 读取关联参考原谱（需用户授权）。"),
        ] = "working",
        track_id: Annotated[str | None, Field(description="可选音轨 ID 过滤，如 'melody' 或 'accompaniment'。")] = None,
        cursor: Annotated[str | None, Field(description="上一页返回的 next_cursor 分页令牌。")] = None,
        include_source_refs: Annotated[bool, Field(description="是否附带音符对应原谱的 source_ref 溯源信息（默认 false）。")] = False,
        include_occupancy: Annotated[bool, Field(description="是否附带当前窗口及前后 1q 边界的各 MIDI 音高击发时间表（默认 false）。")] = False,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "target": target,
            "from_measure": from_measure,
            "to_measure": to_measure,
        }
        if track_id is not None:
            payload["track_id"] = track_id
        if cursor is not None:
            payload["cursor"] = cursor
        if include_source_refs:
            payload["include_source_refs"] = True
        if include_occupancy:
            payload["include_occupancy"] = True
        return await client.invoke_tool("inspect_score", payload)

    @mcp.tool(
        name="musicbox_apply_batch",
        title="原子提交或预演乐谱编辑批次",
        description=(
            "将一批针对真实音符、乐句范围、速度与试听音轨的操作（最多 128 条）作为单次可撤销事务提交到工作台当前草稿。"
            "支持 dry_run=true 先预演统计与新增/消除的机芯冲突而不落盘（试听播放时也可预演）。"
            "支持 add_note / update_note / delete_note / assign_track / append_measures / clear_range / copy_range / transpose_range / set_velocity_curve / set_tempo / create_track。"
            "也可单独提交 propose_phrase（支持内置模式与 mode='custom' 自由音符）生成待试听候选，用户采用后才改变当前谱面。"
        ),
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def musicbox_apply_batch(
        request_id: Annotated[str, Field(min_length=1, max_length=128, description="本次批量请求的唯一幂等 ID。")],
        expected_revision: Annotated[str, Field(min_length=1, description="基于其作改动的当前协作 revision 令牌。")],
        reason: Annotated[str, Field(min_length=1, max_length=200, description="向用户展示的简短中文操作说明。")],
        operations: Annotated[
            list[AgentOperation],
            Field(description="原子编辑操作数组（最多 128 条），任一条失败整批回滚。"),
        ],
        dry_run: Annotated[
            bool,
            Field(description="设为 true 时仅在内存副本中试算改动统计与机芯冲突变化，不落盘也不进撤销栈。"),
        ] = False,
    ) -> dict[str, Any]:
        serialized_ops = [op.model_dump(exclude_none=True) for op in operations]
        payload: dict[str, Any] = {
            "request_id": request_id,
            "expected_revision": expected_revision,
            "reason": reason,
            "operations": serialized_ops,
        }
        if dry_run:
            payload["dry_run"] = True
        return await client.invoke_tool("apply_batch", payload)

    @mcp.tool(
        name="musicbox_validate",
        title="运行后端权威机芯校验与音乐性体检",
        description=(
            "基于当前工作草稿触发后端 30 音机芯权威校验，返回最新机芯问题列表（issues）与问题计数。"
            "默认同时附带非阻断性的软性音乐性体检（musicality：声部交叉、低音浑浊、尖锐撞音、密度突变、力度分层）。"
        ),
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def musicbox_validate(
        expected_revision: Annotated[str, Field(min_length=1, description="要校验的当前协作 revision 令牌。")],
        include_musicality: Annotated[bool, Field(description="是否附带软性音乐性体检报告（默认 true，不影响 passed 判定）。")] = True,
    ) -> dict[str, Any]:
        return await client.invoke_tool(
            "validate",
            {"expected_revision": expected_revision, "include_musicality": include_musicality},
        )

    @mcp.tool(
        name="musicbox_arrange_preview",
        title="查看或预览自动编曲引擎分析",
        description=(
            "复用内置三十音编曲引擎：mode='status' 查看当前方案组的 analysis/changes（含八度折返与和弦窗口记录）；"
            "mode='suggest_roles' 查看关联原谱的声部角色建议（需授权原谱）；"
            "mode='preview' 按给定选项试跑自动编曲并返回候选统计（显式 commit_as_group=true 时才会新增方案组且不切走当前协作槽位）。"
        ),
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def musicbox_arrange_preview(
        mode: Annotated[
            Literal["status", "suggest_roles", "preview"],
            Field(description="status（读当前方案分析）/ suggest_roles（分析原谱声部角色）/ preview（按参数试跑编曲）。"),
        ] = "status",
        options: Annotated[
            dict[str, Any] | None,
            Field(description="可选编曲参数：texture、melody_part、melody_staff、melody_voice、transpose、time_scale、source_roles。"),
        ] = None,
        commit_as_group: Annotated[
            bool,
            Field(description="仅 mode='preview' 有效：设为 true 时将可行结果追加为工作台新方案组，且保持当前协作会话不断开。"),
        ] = False,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "mode": mode,
            "commit_as_group": commit_as_group,
        }
        if options is not None:
            payload["options"] = options
        return await client.invoke_tool("arrange_preview", payload)

    @mcp.tool(
        name="musicbox_request_status",
        title="查询批量提交回执状态",
        description="当 apply_batch 返回等待超时时，按 request_id 查询该批次在工作台中的最终执行回执。",
        annotations=ToolAnnotations(
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
    )
    async def musicbox_request_status(
        request_id: Annotated[str, Field(min_length=1, max_length=128, description="此前传给 musicbox_apply_batch 的 request_id。")],
    ) -> dict[str, Any]:
        return await client.invoke_tool("request_status", {"request_id": request_id})

    if is_headless:
        @mcp.tool(
            name="musicbox_workspace",
            title="无头工程与文件管理（仅 Headless 模式）",
            description=(
                "仅在 --headless --workspace 模式下可用，所有读写路径严格限制在沙箱工作区目录内。\n"
                "支持 action：new_score / import_file / open_project / save_project / export_file（含 30 音规则与独立回读校验）"
                " / render_wav（离线合成八音盒 WAV 试听片段） / undo / redo / list_variants / switch_variant / adopt_phrase。"
            ),
            annotations=ToolAnnotations(
                readOnlyHint=False,
                destructiveHint=False,
                idempotentHint=False,
                openWorldHint=False,
            ),
        )
        async def musicbox_workspace(
            action: Annotated[
                Literal[
                    "new_score",
                    "import_file",
                    "open_project",
                    "save_project",
                    "export_file",
                    "render_wav",
                    "undo",
                    "redo",
                    "list_variants",
                    "switch_variant",
                    "adopt_phrase",
                ],
                Field(description="工程生命周期操作类型。"),
            ],
            path: Annotated[str | None, Field(description="工作区相对路径（import_file / open_project / save_project / export_file / render_wav 必填）。")] = None,
            title: Annotated[str | None, Field(description="new_score 可选作品标题。")] = None,
            measure_count: Annotated[int | None, Field(ge=1, le=5000, description="new_score 可选初始小节数（默认 4）。")] = None,
            beats: Annotated[int | None, Field(ge=1, le=16, description="new_score 可选拍号分子（默认 4）。")] = None,
            beat_type: Annotated[int | None, Field(ge=1, le=16, description="new_score 可选拍号分母（默认 4）。")] = None,
            bpm: Annotated[str | None, Field(description="new_score 可选初始速度（100..220，默认 '120'）。")] = None,
            initial_bpm: Annotated[str | None, Field(description="import_file 导入缺少速度标记的 MusicXML 时的初始 BPM。")] = None,
            format: Annotated[Literal["midi", "musicxml"] | None, Field(description="export_file 导出格式（省略时按扩展名推断）。")] = None,
            layout: Annotated[Literal["arrangement"] | None, Field(description="export_file 可选 'arrangement'（分轨编曲 MIDI）。")] = None,
            from_measure: Annotated[int | None, Field(ge=1, description="render_wav 可选起始小节号。")] = None,
            to_measure: Annotated[int | None, Field(ge=1, description="render_wav 可选结束小节号。")] = None,
            sample_rate: Annotated[Literal[16000, 22050, 44100] | None, Field(description="render_wav 采样率（默认 22050）。")] = None,
            variant: Annotated[str | None, Field(description="switch_variant 目标槽位（sparse / flowing / custom_draft）。")] = None,
            group_id: Annotated[str | None, Field(description="switch_variant 可选方案组 ID。")] = None,
            candidate_id: Annotated[str | None, Field(description="adopt_phrase 要采用的乐句候选 ID。")] = None,
        ) -> dict[str, Any]:
            payload: dict[str, Any] = {"action": action}
            for k, v in (
                ("path", path),
                ("title", title),
                ("measure_count", measure_count),
                ("beats", beats),
                ("beat_type", beat_type),
                ("bpm", bpm),
                ("initial_bpm", initial_bpm),
                ("format", format),
                ("layout", layout),
                ("from_measure", from_measure),
                ("to_measure", to_measure),
                ("sample_rate", sample_rate),
                ("variant", variant),
                ("group_id", group_id),
                ("candidate_id", candidate_id),
            ):
                if v is not None:
                    payload[k] = v
            return await client.invoke_tool("workspace", payload)

    return mcp
