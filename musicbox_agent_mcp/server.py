"""MCP stdio server exposing the fixed 6 W8 Thirty-Note Music Box Workbench tools."""
from __future__ import annotations

from typing import Annotated, Any, Literal, Union

from mcp.server import MCPServer
from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field

from .client import LoopbackAgentClient

_SERVER_INSTRUCTIONS = (
    "你正在通过本地回环 MCP 适配器协同编辑「三十音八音盒（30-Note Music Box）」工作台的当前乐谱。\n"
    "严格遵守以下规则：\n"
    "1. 开始协作、切换聊天或工具重新连接后，先调用 musicbox_get_context 尝试恢复已有授权。仅在 NOT_CONNECTED 时请用户提供新配对码，"
    "通过 musicbox_connect(pair_code) 连接；收到 SESSION_CLOSED 或 PROCESS_RESTARTED 时，先再读一次上下文以检查另一个适配器是否已完成新配对。\n"
    "2. 修改前读取最新 revision 和权限（editable / paused / allow_source_read）。暂停或撤销后等待用户在工作台恢复写入。"
    "SESSION_SUSPENDED、WORKBENCH_TIMEOUT 和 WORKBENCH_UNREACHABLE 属于暂时不可用；恢复后先通过 "
    "musicbox_request_status(request_id) 核对已提交批次的回执，再重新读上下文。\n"
    "3. 使用 musicbox_inspect_score 分段检查需要的小节（单次最多 8 小节，必要时用 next_cursor 翻页），修改时引用准确 note_id；若遇到 REVISION_CONFLICT，先重新调用 musicbox_get_context 获取最新 revision。\n"
    "4. 提交编辑时使用 musicbox_apply_batch，必须携带最新 expected_revision、唯一 request_id、简短中文 reason 和不超过 32 条 operations。"
    "每批成功后，立即按回执返回的新 revision 检查其中的 live_hints 与 live_hint_count（若 live_hints_truncated 为 true，须用 musicbox_validate(expected_revision) 查看完整问题）。\n"
    "用户要求乐句试改、对照试听或减少某段伴奏时，在 apply_batch 单独提交 propose_phrase，指定小节范围和 lock_melody。"
    "回执 proposed 表示候选已送到工作台，由用户试听并采用。\n"
    "5. 修谱原则：结合问题码（如 repeat_gap / duplicate_strike / pitch_not_in_profile）、event_ids、midi、onset_q、previous_onset_q、gap_q 检查所涉小节与全轨同音间隔，"
    "分小批修正，优先保留主旋律线条与原始节奏；若某个问题无法安全消除，不要盲删主音，向用户明确报告所在小节与原因。\n"
    "6. 客户侧 live_hints 仅作即时反馈，权威校验绑定当时谱面版本。完成一轮编配或结束前，务必调用 musicbox_validate(expected_revision) 确认通过（MIDI/MusicXML 导出以全谱全轨合流后的同一后端校验为准），再向用户汇报修改前后对照。"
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
    onset_q: str = Field(description="精确分数拍起点（如 '16'、'33/2'、'67/4'）。")
    duration_q: str = Field(description="精确分数拍时值（如 '1/2'、'3/4'、'1'）。")
    velocity: int | None = Field(default=None, ge=1, le=127, description="可选力度（1..127，默认 80）。")
    track_id: str | None = Field(
        default=None,
        description="可选试听音轨 ID（如 'melody'、'accompaniment' 或自定义轨 ID；省略时使用工作台当前目标轨）。",
    )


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
    count: int = Field(ge=1, le=4, description="在谱尾追加空小节数量（单次 1..4）。")


class ProposePhraseOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["propose_phrase"]
    from_measure: int = Field(ge=1)
    to_measure: int = Field(ge=1)
    mode: Literal["thin_accompaniment", "octave_up", "octave_down", "match_register"] = "thin_accompaniment"
    lock_melody: bool = True
    name: str | None = Field(default=None, max_length=80)
    track_id: str | None = None
    melody_track_id: str | None = None
    selected_note_ids: list[str] | None = None
    reference_from_measure: int | None = Field(default=None, ge=1)


AgentOperation = Union[
    AddNoteOp,
    UpdateNoteOp,
    DeleteNoteOp,
    AssignTrackOp,
    AppendMeasuresOp,
    ProposePhraseOp,
]


def build_mcp_server(client: LoopbackAgentClient) -> MCPServer:
    """Create and configure an MCPServer bound exclusively to the given loopback client."""
    mcp = MCPServer(
        name="musicbox-workbench",
        instructions=_SERVER_INSTRUCTIONS,
        version="0.1.0",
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
            "总小节数、拍号、速度、可用试听音轨、机芯 30 音支持表、当前机芯问题摘要及最近一次请求回执。"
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
        name="musicbox_inspect_score",
        title="分段读取乐谱音符",
        description=(
            "按小节范围分页读取工作草稿（working）或关联原谱（source，需用户明确勾选授权）的音符列表。"
            "单次跨度最多 8 小节、每页最多 128 个音符；超出时返回 next_cursor 供同一 revision 下翻页。"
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
        to_measure: Annotated[int, Field(ge=1, description="结束小节号（须 >= from_measure，且单次最多查询 8 小节）。")],
        target: Annotated[
            Literal["working", "source"],
            Field(description="'working' 读取当前可编辑工作草稿；'source' 读取关联参考原谱（需用户授权）。"),
        ] = "working",
        track_id: Annotated[str | None, Field(description="可选音轨 ID 过滤，如 'melody' 或 'accompaniment'。")] = None,
        cursor: Annotated[str | None, Field(description="上一页返回的 next_cursor 分页令牌。")] = None,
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
        return await client.invoke_tool("inspect_score", payload)

    @mcp.tool(
        name="musicbox_apply_batch",
        title="原子提交乐谱编辑批次",
        description=(
            "将一批针对真实音符事件与试听音轨的操作（最多 32 条）作为单次可撤销事务提交到工作台当前草稿。"
            "必须携带最新 expected_revision 与唯一 request_id（同 request_id 相同内容可幂等重放）。"
            "支持 add_note / update_note / delete_note / assign_track / append_measures。"
            "也可单独提交 propose_phrase 生成待试听候选，默认保护主旋律，用户采用后才改变当前谱面。"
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
            Field(description="原子编辑操作数组（最多 32 条），任一条失败整批回滚。"),
        ],
    ) -> dict[str, Any]:
        serialized_ops = [op.model_dump(exclude_none=True) for op in operations]
        return await client.invoke_tool(
            "apply_batch",
            {
                "request_id": request_id,
                "expected_revision": expected_revision,
                "reason": reason,
                "operations": serialized_ops,
            },
        )

    @mcp.tool(
        name="musicbox_validate",
        title="运行后端权威机芯校验",
        description=(
            "基于当前工作草稿触发后端 30 音机芯权威校验，返回最新机芯问题列表（issues）与问题计数。"
            "导出 MIDI / MusicXML 仍以所有音轨全谱合流后的后端权威校验为准。"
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
    ) -> dict[str, Any]:
        return await client.invoke_tool("validate", {"expected_revision": expected_revision})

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

    return mcp
