"""Human-readable import diagnostics. Each lossy interpretation requires explicit opt-in."""
from typing import Any

from musicbox_core.importer import IMPORT_CHOICE_CODES


CHOICE_LABELS = {
    "written_order": "按纸面小节顺序演奏一次，略过跳转与反复",
    "omit_grace": "略过装饰小音符，保留其余音符的拍位",
    "written_notes": "装饰记号仅演奏写出的主音",
    "written_pitch": "八度线段使用文件音符中记录的实际音高",
    "written_tempo": "仅使用数值速度，略过文字速度提示",
    "repair_ties": "断开的延音按独立音符演奏，保留正常延音",
}

REASONS = {
    "unresolved_grace": "装饰小音符的演奏时值未确定",
    "unresolved_ornament": "装饰记号的演奏音符未写明",
    "unexpanded_navigation": "反复或跳转的播放路径需要确认",
    "unresolved_octave_shift": "八度线的实际演奏音区需要确认",
    "unresolved_playback_text": "文字演奏提示需要确认",
    "orphan_tie_stop": "延音终点没有可续接的同音",
    "broken_tie_chain": "延音尚未结束时出现了新的起音",
    "unclosed_tie": "延音起点没有对应的终点",
    "conditional_tie": "延音只在指定遍次生效",
    "conditional_sound": "演奏标记只在指定遍次生效",
    "missing_initial_tempo": "原谱缺少起始速度",
    "unresolved_metronome": "节拍器标记不能换算为速度",
    "underfull_measure": "小节拍数不足，未标作不完全小节",
    "overfull_measure": "小节时值超过拍号",
    "unsupported_meter": "当前无法处理该拍号",
    "part_measure_length_mismatch": "各声部在该小节的长度不一致",
    "part_measure_number_mismatch": "各声部的小节编号不一致",
    "part_measure_count_mismatch": "各声部小节总数不同",
    "tie_sound_notation_mismatch": "演奏延音与印谱延音不一致",
    "unsupported_tie_notation": "延音记号需要手工确认",
    "tempo_conflict": "同一拍出现相互冲突的速度",
    "unpitched_or_unknown_note": "未识别为有音高的音符或休止符",
    "missing_divisions": "音符缺少拍长单位",
    "invalid_note_duration": "音符时值无效",
    "invalid_cursor_duration": "声部移动时值无效",
    "negative_cursor": "音符拍位超出小节起点",
    "orphan_chord": "和弦标记前没有主音",
    "unresolved_performance_timing": "音符带有额外的起奏或延迟时间",
    "unresolved_midmeasure_transposition": "小节中的移调需要核对",
    "unsupported_transposition_doubling": "移调标记含双重音高",
}


def describe_import_issue(issue: dict[str, Any]) -> dict[str, Any]:
    code = issue["code"]
    result = {**issue, "message": REASONS.get(code, issue["message"])}
    choice = next((key for key, codes in IMPORT_CHOICE_CODES.items() if code in codes), None)
    if code == "unresolved_playback_text" and any(
        text in issue.get("text", "") for text in ("d.c.", "d.s.", "da capo", "dal segno")
    ):
        choice = "written_order"
    if choice:
        result.update(resolution=choice, resolution_label=CHOICE_LABELS[choice])
    return result
