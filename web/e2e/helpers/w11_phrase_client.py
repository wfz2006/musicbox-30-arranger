"""Exercise the public stdio MCP schema and idempotent proposal against a live editor."""
import asyncio
import json
import os
from pathlib import Path
import sys

from mcp.client.session import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client


async def main():
    exe = os.environ.get("MUSICBOX_E2E_AGENT")
    args = [] if exe else ["-m", "musicbox_agent_mcp"]
    params = StdioServerParameters(command=exe or sys.executable,
                                  args=args + ["--workbench-url", sys.argv[1]],
                                  cwd=str(Path(__file__).resolve().parents[3]))
    async with stdio_client(params) as (reader, writer), ClientSession(reader, writer) as client:
        await client.initialize()

        async def call(name, payload):
            result = await client.call_tool("musicbox_" + name, payload)
            body = json.loads(result.content[0].text)
            assert body.get("ok"), (name, body.get("error"))
            return body["data"]

        await call("connect", {"pair_code": os.environ["MUSICBOX_TEST_PAIR"]})
        revision = (await call("get_context", {}))["revision"]
        notes = [{"op": "append_measures", "count": 4}]
        for beat in range(0, 20, 4):
            notes.append({"op": "add_note", "midi": 72, "onset_q": str(beat), "duration_q": "2", "track_id": "melody"})
            for offset in (0, 1, 2):
                notes.append({"op": "add_note", "midi": 60, "onset_q": str(beat + offset),
                              "duration_q": "1", "track_id": "accompaniment"})
        setup = await call("apply_batch", {"request_id": "phrase-seed", "expected_revision": revision,
                                         "reason": "准备五小节对照谱", "operations": notes})
        base = setup["revision"]
        payload = {"request_id": "phrase-one", "expected_revision": base, "reason": "锁定旋律，为后四小节减伴奏",
                   "operations": [{"op": "propose_phrase", "from_measure": 2, "to_measure": 5,
                                   "name": "后四小节减伴奏", "mode": "thin_accompaniment", "lock_melody": True}]}
        proposal = await call("apply_batch", payload)
        replay = await call("apply_batch", payload)
        assert proposal["status"] == "proposed" and proposal["awaiting_user_adoption"]
        assert replay["candidate_id"] == proposal["candidate_id"] and proposal["changed_note_count"] == 4
        assert (await call("get_context", {}))["revision"] == base
        print(json.dumps({"changed": 4, "revisionPreserved": True, "replayReturnedSameCandidate": True}))


if __name__ == "__main__":
    asyncio.run(main())
