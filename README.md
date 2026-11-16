# 三十音八音盒编曲工具

将支持的钢琴 MusicXML 分析、改编并导出为三十音八音盒 MusicXML 和 MIDI。工具提供简洁与流动两种伴奏，并检查音高、速度、同音间隔及导出一致性，适合由能够运行命令行的 agent 调用；同时提供 Windows 本机浏览器工作台（`start-musicbox.ps1` → `http://127.0.0.1:41735/`），支持 Chrome / Edge 中的空白手工编谱、钢琴 MIDI/MusicXML 改编对照、工程保存与双格式导出。

> **速览：** 第一次使用请先看下方「[首次安装](#首次安装仅首次需要联网取包)」；装好后日常只需要运行 `.\start-musicbox.ps1` 启动，用 `.\start-musicbox.ps1 -Stop` 停止；浏览器草稿自动存放在当前浏览器及固定本机地址下，换浏览器迁移请使用「保存工程 (`.musicbox.json`)」。

当前是早期 MVP，旋律采用每个起音时刻取选定声部最高音的启发式，听感和其他曲目的泛化效果仍需实际评估。反复跳转、未定时装饰音等无法解释的结构会报告为不支持。

## 安装与运行

需要 Python 3.11+，并安装依赖：

```bash
python -m pip install -r requirements.txt
python musicbox.py analyze --input input.musicxml --out analysis-output
python musicbox.py arrange --input input.musicxml --out arrangement-output --texture both
python -B tests/test_mvp.py -v
```

输出目录应为新的空目录。编曲输出包括两版 `.musicxml`、`.mid`、事件与修改记录、校验报告。自动移调与时间比例通过省略相应参数启用。其他调用选项见 [agent 使用指南](agent/USAGE.md)。

## 乐器规则

实际音高仅允许：F3、G3、C4、D4、E4、F4、G4、A4、Bb4、B4、C5、Db5、D5、Eb5、E5、F5、Gb5、G5、Ab5、A5、Bb5、B5、C6、Db6、D6、Eb6、E6、F6、G6、A6。四分音符速度为 100–220 BPM，相同实际音高的相邻起音间距至少为一个四分音符。

本仓库不包含原始参考乐谱、用户作品或生成的成品乐谱。程序化检查不能代替试听、谱面审核及实体八音盒测试。

## 本机 Web 工作台（Windows Chrome / Edge）

工作台完全运行在 Windows 本机，后端通过 `127.0.0.1:41735` 提供同源 API 与前端构建产物，所有音色（八音盒、钢琴、钟琴）均由浏览器 Web Audio / Tone.js 在本地实时合成，**安装构建完成后无需外网即可离线使用**。

### 首次安装（仅首次需要联网取包）

在仓库根目录（支持含空格或中文字符的路径）使用 PowerShell 执行一次即可；依赖仅安装在工作区私有目录 `.venv` 与 `web/node_modules`，不污染全局 Python：

```powershell
# 1. 创建工作区私有 Python 虚拟环境并安装核心与 Web 依赖
uv venv .venv --python 3.14
uv pip install --python .\.venv\Scripts\python.exe -r requirements-web.txt

# 2. 按锁文件安装前端依赖并产出静态页面（web/dist）
npm.cmd --prefix web ci
npm.cmd --prefix web run build
```

> 若未安装过 Playwright 浏览器测试驱动，无需额外下载即可用本机已安装的 **Chrome / Edge** 打开工作台；只有跑自动化 E2E 时才按 Playwright 本地通道调用系统 Edge/Chrome。

### 日常启动、停止与重启（可从任意工作目录调用）

安装与构建完成后，后续直接运行根目录的 `start-musicbox.ps1`（内部通过脚本自身位置定位 `.venv` 与 `web/dist`）：

```powershell
# 日常启动：后台拉起 127.0.0.1:41735，确认是本次启动的进程在监听后自动打开默认浏览器
.\start-musicbox.ps1

# 仅启动服务不自动弹浏览器（适合手动粘贴地址到 Chrome/Edge 或自动化验收）
.\start-musicbox.ps1 -NoOpen

# 查看当前安装目录的运行状态与归属核验（外部或跨目录复制记录不会标为本目录托管）
.\start-musicbox.ps1 -Status

# 仅停止由当前安装目录启动并经过目录、进程创建时间与健康令牌多重核验的工作台服务（绝不按端口或跨目录误杀其他实例）
.\start-musicbox.ps1 -Stop

# 安全重启由当前安装目录启动的服务（若状态属于其他目录或校验失败则拒绝动作）
.\start-musicbox.ps1 -Restart
```

- **端口占用保护：** 固定监听 `http://127.0.0.1:41735/` 以保证浏览器本地草稿不因端口变化而丢失。若 `41735` 端口已被其他程序占用，启动器会打印占用进程 PID 并直接退出，**不会更换端口、不会打开占用者的页面，也不会杀掉占用进程**。
- **缺环境 / 缺构建提示：** 缺少 `.venv` 或 `web/dist/index.html` 时会直接给出下一步安装或构建命令并退出。

### 草稿存放在哪里、如何迁移

- **浏览器自动草稿（IndexedDB）：** 浏览器端最近编辑的工程与草稿保存在 **对应浏览器（Chrome 与 Edge 互相独立、不同用户配置 Profile 互相独立）** 的 IndexedDB 中，并绑定固定本机地址 **`http://127.0.0.1:41735`**。停止服务端再重启并用**同一浏览器及配置**重新打开 `http://127.0.0.1:41735/`，即可自动恢复最近草稿。
- **跨浏览器 / 长期保存：** 若要在 Chrome 与 Edge 之间切换、换电脑或备份当前修改状态，请使用工作台的 **「保存工程」导出 `.musicbox.json`**，在目标浏览器中通过 **「打开工程」** 导入恢复。

### 工作台四类功能与文件的区别

| 功能 / 产物 | 用途与约束 | 说明 |
|---|---|---|
| **手编 / 打开盒谱**（「新建」「打开盒谱」） | 直接进入可编辑八音盒目标谱，可保留既有越界音作为草稿慢慢修改 | 导出成品前仍须通过 30 音、100–220 BPM 与同音 ≥1q 规则校验 |
| **钢琴谱改编**（「导入钢琴谱」） | 接 `.mid/.midi/.musicxml/.xml/.mxl`，原谱始终只读，按所选轨/谱表/声部生成「简洁版 / 流动版」 | 可在原谱与候选间同段对照试听、单独切仅主旋律/仅伴奏；无自动解时可复制选定源声部为未校验草稿（已有草稿受保护不会被普通复制覆盖） |
| **保存工程**（`.musicbox.json`） | 保存完整编辑状态（源谱、多组候选与各版手改、未校验草稿及播放设置） | **无需通过机芯规则也可随时保存**，适合备份与跨浏览器迁移 |
| **导出成品**（`.mid` / `.musicxml`） | 生成最终给制谱软件或打孔流程使用的乐谱文件 | **必须通过机芯规则与服务端独立回读校验**才允许下载；即使试听开启了仅主旋律/仅伴奏，下载仍包含完整全曲；MusicXML 目前尚未在本地 MuseScore Studio 实机打开互操作复核（本机未预装），主观音乐听感与实体 30 音机芯打孔试奏仍待人工与硬件验证 |

### 依赖锁定与第三方许可摘要

- **Python 依赖：** [requirements.txt](requirements.txt) 与 [requirements-web.txt](requirements-web.txt) 精确钉住直接依赖版本（`music21==10.5.2` / BSD-3-Clause、`mido==1.3.3` / MIT、`fastapi==0.163.1` / MIT、`uvicorn==0.54.0` / BSD-3-Clause、`python-multipart==0.0.33` / Apache-2.0、`httpx==0.28.1` / BSD-3-Clause、`pytest==9.2.0` / MIT）；其余 38 个传递依赖（共 45 个包）由 `uv pip install` 按兼容约束安装，仓库不另存全量 Python lockfile。
- **前端依赖：** [web/package-lock.json](web/package-lock.json) 精确锁定 163 个 npm 包；运行时直接依赖为 `@audio-ui/react 0.16.2` (MIT)、`react 19.3.1` (MIT)、`react-dom 19.3.1` (MIT)、`tone 15.1.22` (MIT)，开发构建链为 `vite 7.3.8` (MIT)、`typescript 5.9.3` (Apache-2.0)、`vitest 3.2.7` (MIT)、`@playwright/test 1.65.1` (Apache-2.0)。真实曲谱、`.musicbox.json`、下载产物及 `verification/` 验收证据均在 Git 追踪外。

### 开发者验证命令

```powershell
# 后端单元测试、接口契约与启动器回归测试（请先确保 41735 端口空闲）
.\.venv\Scripts\python.exe -B -m unittest discover -s tests -p "test_*.py" -v

# 前端单元与生产构建检查
npm.cmd --prefix web run test
npm.cmd --prefix web run build

# 针对本机已运行生产服务执行全套 Playwright 回归（Chrome / Edge）
.\start-musicbox.ps1 -NoOpen
$env:MUSICBOX_E2E_URL = "http://127.0.0.1:41735"
$env:MUSICBOX_BROWSER_CHANNEL = "chrome"   # 或 "msedge"
npm.cmd --prefix web run test:e2e
.\start-musicbox.ps1 -Stop
```

